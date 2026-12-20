// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// With nodes.admin_only_changes on, forgetting a node and replacing the rules of the zones are an administrator's; off (the default) an operator may, as it always was.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { SECURITY_DEFAULTS, lowers } from "../src/security_settings.js";
import { SECRETS, startServer, studioCookie } from "./helpers.js";

test("the option is off by default and turning it off again is told as a loss", () => {
  assert.equal(SECURITY_DEFAULTS["nodes.admin_only_changes"], false);
  assert.equal(lowers("nodes.admin_only_changes", true, false), true);
  assert.equal(lowers("nodes.admin_only_changes", false, true), false);
});

const RULES = { zones: [], dwell_ms: 1000 };

async function session(on: boolean) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "armor-admin-only-"));
  if (on) fs.writeFileSync(path.join(dataDir, "security-settings.json"), JSON.stringify({ schema: 1, settings: { "nodes.admin_only_changes": true } }));
  const running = await startServer({ ARMOR_DATA_DIR: dataDir });
  const json = { "Content-Type": "application/json" };
  const admin = { ...json, cookie: await studioCookie(running.base) };
  assert.equal((await fetch(`${running.base}/api/v1/users`, { method: "POST", headers: admin, body: JSON.stringify({ username: "u-operator", password: "operator-password-12345", role: "operator" }) })).status, 201);
  const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username: "u-operator", password: "operator-password-12345" }) });
  const operator = { ...json, cookie: (login.headers.getSetCookie()[0] ?? "").split(";")[0] };
  const service = { ...json, Authorization: `Bearer ${SECRETS.ARMOR_OPERATOR_TOKEN}` };
  return { running, admin, operator, service };
}

test("off: an operator account and a service token forget a node and replace the rules", async () => {
  const { running, operator, service } = await session(false);
  try {
    assert.equal((await fetch(`${running.base}/api/v1/nodes/gone-1`, { method: "DELETE", headers: operator })).status, 404, "allowed: the node is just not known");
    assert.equal((await fetch(`${running.base}/api/v1/rules`, { method: "PUT", headers: operator, body: JSON.stringify(RULES) })).status, 200);
    assert.equal((await fetch(`${running.base}/api/v1/rules`, { method: "PUT", headers: service, body: JSON.stringify(RULES) })).status, 200);
  } finally { await running.stop(); }
});

test("on: only an administrator forgets a node and replaces the rules; everybody still reads them", async () => {
  const { running, admin, operator, service } = await session(true);
  try {
    assert.equal((await fetch(`${running.base}/api/v1/nodes/gone-1`, { method: "DELETE", headers: operator })).status, 403);
    assert.equal((await fetch(`${running.base}/api/v1/nodes/gone-1`, { method: "DELETE", headers: service })).status, 401);
    assert.equal((await fetch(`${running.base}/api/v1/rules`, { method: "PUT", headers: operator, body: JSON.stringify(RULES) })).status, 403);
    assert.equal((await fetch(`${running.base}/api/v1/rules`, { method: "PUT", headers: service, body: JSON.stringify(RULES) })).status, 401);
    assert.equal((await fetch(`${running.base}/api/v1/nodes/gone-1`, { method: "DELETE", headers: admin })).status, 404, "an administrator is let in: the node is just not known");
    assert.equal((await fetch(`${running.base}/api/v1/rules`, { method: "PUT", headers: admin, body: JSON.stringify(RULES) })).status, 200);
    assert.equal((await fetch(`${running.base}/api/v1/rules`, { headers: operator })).status, 200, "reading stays an operator's");
  } finally { await running.stop(); }
});
