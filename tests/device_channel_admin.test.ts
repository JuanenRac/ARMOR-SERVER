// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// A device with a command channel is made, changed and removed by an administrator only; an operator keeps the rest.
import assert from "node:assert/strict";
import test from "node:test";
import { SECRETS, startServer, studioCookie } from "./helpers.js";

test("an operator cannot make, remake or remove a device on a command channel", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const as = (auth: Record<string, string>) => (method: string, url: string, body?: unknown) => fetch(`${running.base}${url}`, { method, headers: { "Content-Type": "application/json", ...auth }, body: body === undefined ? undefined : JSON.stringify(body) });
    const admin = as({ cookie }), operator = as({ Authorization: `Bearer ${SECRETS.ARMOR_OPERATOR_TOKEN}` });
    const commands = { mqtt: { topic: "house/pump/set", on: "ON", off: "OFF" } };
    assert.equal((await admin("POST", "/api/v1/devices", { id: "pump", name: "Pump", kind: "smart_breaker", commands, risk: "critical" })).status, 201);

    const refused = async (response: Response) => assert.deepEqual([response.status, ((await response.json()) as { code: string }).code], [403, "admin_required"]);
    await refused(await operator("POST", "/api/v1/devices", { id: "pump-2", name: "Same pump", kind: "smart_breaker", commands, risk: "low" }));
    await refused(await operator("DELETE", "/api/v1/devices/pump"));
    await refused(await operator("PATCH", "/api/v1/devices/pump", { commands: { mqtt: { topic: "house/other/set" } } }));
    await refused(await operator("PATCH", "/api/v1/devices/pump", { commands: {} }));

    assert.equal((await operator("PATCH", "/api/v1/devices/pump", { name: "Pool pump" })).status, 200, "the name stays an operator's");
    assert.equal((await operator("PATCH", "/api/v1/devices/pump", { name: "Pump", commands })).status, 200, "the same channel sent back is not a change");
    assert.equal((await operator("POST", "/api/v1/devices", { id: "door", name: "Door", kind: "door" })).status, 201, "a sensor has no channel");
    const kept = ((await (await admin("GET", "/api/v1/devices")).json()) as { devices: Array<{ id: string; name: string; kind: string; risk: string; can_command: boolean }> }).devices.find(device => device.id === "pump")!;
    assert.deepEqual([kept.name, kept.kind, kept.risk, kept.can_command], ["Pump", "smart_breaker", "critical", true], "what a change does not name stays");
    await refused(await operator("PATCH", "/api/v1/devices/door", { commands }));
    assert.equal((await operator("DELETE", "/api/v1/devices/door")).status, 204);
    assert.equal((await admin("DELETE", "/api/v1/devices/pump")).status, 204);
  } finally { await running.stop(); }
});
