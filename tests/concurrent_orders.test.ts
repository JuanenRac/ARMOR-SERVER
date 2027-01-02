// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// Two orders at the same time: the house ends in one state, the same in the audit trail, in the answer of the server and in what was sent, and an answer that comes late
// does not undo a later order.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { AuditLog } from "../src/audit.js";
import { ElectricalStore, type ElectricalMessage, type ElectricalResult } from "../src/electrical.js";
import { SwitchingError, SwitchingService } from "../src/electrical_switching.js";
import { startServer, studioCookie } from "./helpers.js";

test("two people arming and disarming at once leave one mode, the one the last line of the trail says", async () => {
  const running = await startServer();
  try {
    const headers = { "Content-Type": "application/json", cookie: await studioCookie(running.base) };
    for (let round = 0; round < 3; round += 1) {
      const answers = await Promise.all(["armed", "disarmed", "armed", "disarmed"].map(async mode => {
        const answer = await fetch(`${running.base}/api/v1/mode`, { method: "POST", headers, body: JSON.stringify({ mode }) });
        return { status: answer.status, asked: mode, got: ((await answer.json()) as { mode: string }).mode };
      }));
      for (const answer of answers) assert.deepEqual([answer.status, answer.got], [200, answer.asked], "each order is answered with its own result");
      const last = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8").trim().split("\n").map(line => (JSON.parse(line) as { action: string }).action).filter(action => action === "control.arm" || action === "control.disarm").at(-1);
      assert.equal(running.app.context.store.armed, last === "control.arm");
    }
  } finally { await running.stop(); }
});

test("two orders to one circuit at once are both sent, and the trail lists them in the order they went out", async () => {
  const running = await startServer();
  try {
    const headers = { "Content-Type": "application/json", cookie: await studioCookie(running.base) };
    const made = await fetch(`${running.base}/api/v1/devices`, { method: "POST", headers, body: JSON.stringify({ id: "plug", name: "plug", protocol: "zigbee", kind: "smart_plug", commands: { mqtt: { topic: "armor/device/plug/set", on: "ON", off: "OFF" } }, source: { type: "push" } }) });
    assert.equal(made.status, 201);
    const sent: string[] = [];
    running.app.context.deviceLink.publish = (_topic, payload) => { sent.push(payload); };
    const both = await Promise.all(["on", "off"].map(command => fetch(`${running.base}/api/v1/devices/plug/command`, { method: "POST", headers, body: JSON.stringify({ command }) })));
    assert.deepEqual(both.map(answer => answer.status), [200, 200]);
    const trail = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { action: string; target?: string }).filter(line => line.action === "device.command");
    assert.deepEqual(trail.map(line => line.target), sent.map(payload => `plug=${payload.toLowerCase()}`));
  } finally { await running.stop(); }
});

test("an arm whose answer arrives after an open was ordered arms nothing", () => {
  let counter = 0;
  const sent: string[] = [];
  const audit: AuditLog = { record: () => undefined };
  const nodes = new ElectricalStore({ now: () => 1_000_000 });
  nodes.ingest({ kind: "electrical", node_id: "electrical-1", timestamp_ms: 1000, switching_enabled: true, channels: [], switches: [{ id: "transfer", kind: "transfer", a_closed: true, b_closed: false, selected: "a", wanted: "a", closing: false, armed: false, fault: "none" }] } as ElectricalMessage);
  const service = new SwitchingService({ enabled: true, nodes, audit, now: () => 1_000_000, random: () => `c${String(++counter).padStart(15, "0")}`, publish: (_topic, payload) => { sent.push(payload); } });
  const arm = service.request("electrical-1", "transfer", "arm", "ana").command_id;
  const open = service.request("electrical-1", "transfer", "open", "bruno").command_id;
  service.handleResult({ kind: "electrical_result", node_id: "electrical-1", timestamp_ms: 9, switch: "transfer", command_id: open, action: "open", accepted: true, refusal: "none" } as ElectricalResult, "electrical-1");
  service.handleResult({ kind: "electrical_result", node_id: "electrical-1", timestamp_ms: 9, switch: "transfer", command_id: arm, action: "arm", accepted: true, refusal: "none", token: "0123456789abcdef" } as ElectricalResult, "electrical-1");
  assert.throws(() => service.request("electrical-1", "transfer", "close_a", "ana"), (error: unknown) => error instanceof SwitchingError && error.code === "not_armed");
  assert.equal(sent.length, 2, "nothing was sent after the open");
});
