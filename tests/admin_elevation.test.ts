// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// From outside the house, changing the machine through the administration asks for a new proof of identity first.
import assert from "node:assert/strict";
import test from "node:test";
import { SECRETS, startServer, studioCookie } from "./helpers.js";

const ROUTES: [string, string][] = [
  ["POST", "/api/v1/admin/services/server/restart"], ["PUT", "/api/v1/admin/files/server-env"], ["POST", "/api/v1/admin/mqtt/relays/siren"], ["POST", "/api/v1/admin/firewall/field-http"],
  ["POST", "/api/v1/admin/lan-ca"], ["POST", "/api/v1/admin/mqtt/accounts"], ["DELETE", "/api/v1/admin/mqtt/accounts/node-1"], ["POST", "/api/v1/admin/nodes/provision"], ["POST", "/api/v1/admin/nodes/settings"], ["POST", "/api/v1/admin/firmware/screen-push"],
];

test("every administration route that changes the machine asks an outside session to prove itself again", async () => {
  const running = await startServer({ ARMOR_LOCAL_NETWORKS: "10.99.0.0/16" });
  try {
    const cookie = await studioCookie(running.base);
    const call = (method: string, url: string, body: unknown = {}) => fetch(`${running.base}${url}`, { method, headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });
    for (const [method, url] of ROUTES) {
      const refused = await call(method, url);
      assert.deepEqual([refused.status, ((await refused.json()) as { code?: string }).code], [403, "elevation_required"], url);
    }
    assert.equal((await call("POST", "/api/v1/studio/elevate", { password: SECRETS.ARMOR_STUDIO_PASSWORD })).status, 200);
    for (const [method, url] of ROUTES) assert.notEqual(((await (await call(method, url)).json().catch(() => ({}))) as { code?: string }).code, "elevation_required", url);
  } finally { await running.stop(); }
});
