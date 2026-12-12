// The orders of the battery service mode that a wall screen kept while it could not reach the server: the route is closed unless the option solar.service is on, takes the account of a wall
// panel only, writes the origin "screen" itself, gives an operator's rights, and takes the same command twice as one order.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { SolarBattery } from "../src/solar.js";
import { startServer, studioCookie, type Running } from "./helpers.js";

const BATTERY = { kind: "battery", node_id: "solar-1", device: "pack-1", timestamp_ms: 1, modules: 1, stack: [], voltage_v: 49.7, current_a: 5, soc_percent: 76, cell_min_v: 3.31, cell_max_v: 3.32 } as unknown as SolarBattery;
const SESSION = "c3c3c3c312345678";
const COMMAND = "a1a1a1a1a1a1a1a1";
const json = { "Content-Type": "application/json" };

async function people(running: Running) {
  const admin = { ...json, cookie: await studioCookie(running.base) };
  const make = async (username: string, role: string) => {
    const made = await fetch(`${running.base}/api/v1/users`, { method: "POST", headers: admin, body: JSON.stringify({ username, password: `${username}-password-1`, role }) });
    assert.equal(made.status, 201);
    const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username, password: `${username}-password-1` }) });
    return { ...json, cookie: (login.headers.getSetCookie()[0] ?? "").split(";")[0] };
  };
  return { admin, panel: await make("wall-screen", "panel"), operator: await make("guard-1", "operator") };
}

const call = async (running: Running, headers: Record<string, string>, body: unknown) => {
  const answer = await fetch(`${running.base}/api/v1/panel/solar/service`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: answer.status, body: (await answer.json().catch(() => ({}))) as Record<string, any> };
};
const start = { kind: "solar_service_command", node_id: "solar-1", timestamp_ms: 5, command_id: COMMAND, session_id: SESSION, device: "pack-1", op: "start", by: "owner", origin: "screen",
  case: "short", expected_minutes: 90, battery: { serial: "PPTBH01234567" }, position: 3, bridge: false };

test("a wall screen hands over its kept orders only while solar.service is on, as the account of a wall panel, once for each command", async () => {
  const running = await startServer();
  try {
    const who = await people(running);
    running.app.context.solar.ingest(BATTERY);
    const published: Array<Record<string, unknown>> = [];
    running.app.context.controlLink.publish = (_topic: string, payload: string) => { published.push(JSON.parse(payload) as Record<string, unknown>); };
    // off: the screen does not get past the guard
    assert.equal((await call(running, who.panel, start)).status, 403);
    const on = await fetch(`${running.base}/api/v1/security/settings`, { method: "PUT", headers: who.admin, body: JSON.stringify({ "solar.service": true }) });
    assert.equal(on.status, 200);
    // only the account of a wall panel: an operator and an administrator use the route of Studio
    assert.equal((await call(running, who.operator, start)).body.code, "panel_account_only");
    assert.equal((await call(running, who.admin, start)).body.code, "panel_account_only");
    assert.equal((await fetch(`${running.base}/api/v1/panel/solar/service`, { method: "POST", headers: json, body: JSON.stringify(start) })).status, 401);
    assert.equal(published.length, 0);
    // a start from the screen: the origin is the screen's, the fields the server does not take are left out, the account that signed in is the author
    const sent = await call(running, who.panel, start);
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.op, sent.body.state, sent.body.by], ["start", "waiting", "wall-screen"]);
    assert.equal(published.length, 1);
    assert.deepEqual([published[0].op, published[0].origin, published[0].by, published[0].case, published[0].session_id], ["start", "screen", "wall-screen", "short", SESSION]);
    // the same command again (the screen did not hear the answer): the same order, nothing sent again
    const again = await call(running, who.panel, start);
    assert.equal(again.status, 200);
    assert.equal(again.body.id, sent.body.id);
    assert.equal(published.length, 1);
    // what the node took, the next order of the same session goes: the origin of a step is not carried, the screen's own fields are read and left out
    const state = running.app.context.batteryService;
    state.handleResult({ kind: "solar_service_result", node_id: "solar-1", timestamp_ms: 6, command_id: sent.body.id, session_id: SESSION, device: "pack-1", op: "start", accepted: true, refusal: "none" } as never, "solar-1");
    const step = await call(running, who.panel, { kind: "solar_service_command", node_id: "solar-1", timestamp_ms: 7, command_id: "b2b2b2b2b2b2b2b2", session_id: SESSION, device: "pack-1", op: "step", by: "owner", origin: "screen", to: "group_off" });
    assert.notEqual(step.status, 400, JSON.stringify(step.body));
    // retiring a battery is for an administrator, whoever asks from a screen
    const retire = await call(running, who.panel, { ...start, command_id: "c3c3c3c3c3c3c3c3", session_id: "d4d4d4d412345678", device: "pack-2", case: "long" });
    assert.ok([403, 404].includes(retire.status), JSON.stringify(retire.body));
    // a body that is not an order is refused whole
    assert.equal((await call(running, who.panel, { node_id: "solar-1" })).status, 400);
    assert.equal((await call(running, who.panel, { ...start, command_id: "not hex" })).status, 400);
    assert.equal((await call(running, who.panel, [start])).status, 400);
    const trail = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { action: string; outcome: string });
    assert.ok(trail.some(event => event.action === "panel.solar_service" && event.outcome === "denied"), "a refusal is in the audit trail");
    assert.ok(trail.some(event => event.action === "panel.solar_service" && event.outcome === "allowed"), "a taken order is in the audit trail");
  } finally { await running.stop(); }
});

test("a long case from a screen is an administrator's even when the group is known", async () => {
  const running = await startServer();
  try {
    const who = await people(running);
    running.app.context.solar.ingest(BATTERY);
    running.app.context.controlLink.publish = () => undefined;
    assert.equal((await fetch(`${running.base}/api/v1/security/settings`, { method: "PUT", headers: who.admin, body: JSON.stringify({ "solar.service": true }) })).status, 200);
    const retire = await call(running, who.panel, { ...start, command_id: "c3c3c3c3c3c3c3c3", case: "long" });
    assert.equal(retire.status, 403);
    assert.equal(retire.body.code, "administrator_needed");
  } finally { await running.stop(); }
});
