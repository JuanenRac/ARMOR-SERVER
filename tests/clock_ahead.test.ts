// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// A node whose clock ran a day ahead sends one message and then the right ones: in every store that keeps what a node says, the right ones still count.
import assert from "node:assert/strict";
import test from "node:test";
import { BatteryService, parseServiceState } from "../src/battery_service.js";
import { EnergyHistory } from "../src/energy_history.js";
import type { ElectricalMessage } from "../src/electrical.js";
import { NodeHealthStore, type NodeHealthMessage } from "../src/node_health.js";
import { tempDir } from "./helpers.js";

const NOW = Date.UTC(2030, 0, 1, 10), DAY = 86_400_000;

test("the state of a battery session dated a day ahead does not freeze the session", () => {
  const service = new BatteryService({ enabled: () => true, known: () => true, publish: () => undefined, audit: { record: () => undefined }, now: () => NOW });
  const state = (timestamp: number, phase: string) => service.handleState(parseServiceState({ kind: "solar_service_state", node_id: "solar-1", timestamp_ms: timestamp, session_id: "c3c3c3c312345678", device: "battery-1", case: "short", phase, group_data: "reading", elapsed_s: 1, overdue: false, question: "none", by: "owner", battery: { serial: "PPTBH01234567", brand: "pylontech" }, position: 4 }), "solar-1");
  state(NOW + DAY, "preparing");
  state(NOW, "removed");
  assert.equal(service.sessions()[0].phase, "removed");
  state(NOW - 10_000, "preparing");   // an old state that came late is still refused
  assert.equal(service.sessions()[0].phase, "removed");
});

test("a health report dated a day ahead does not shut the node out", () => {
  const store = new NodeHealthStore({ now: () => NOW, onReport: () => undefined, onForget: () => undefined });
  const report = (timestamp: number, heap: number): NodeHealthMessage => ({ kind: "node_health", node_id: "alarm-1", timestamp_ms: timestamp, family: "alarm", firmware: "0.3.6", board: "s3-eth", uptime_s: 3600, reset_reason: "power_on", heap_free: heap, heap_min: 10_000, link: "ethernet", link_up: true, broker_reconnects: 1, low_stack_tasks: 0 });
  store.ingest(report(NOW + DAY, 100_000));
  store.ingest(report(NOW, 142_000));
  assert.equal(store.get("alarm-1")?.report.heap_free, 142_000);
});

test("the energy history counts by the clock of the server, whatever day a reading says it is from", async () => {
  const clock = { now: NOW };
  const history = new EnergyHistory({ dir: tempDir(), years: 5, maxGapMs: 120_000, idleBelowA: 0.5, maxBytes: 1024 ** 2, now: () => clock.now });
  const meter = (timestamp: number) => ({ kind: "electrical", node_id: "board-1", timestamp_ms: timestamp, channels: [{ id: "grid", domain: "ac", power_w: 3600 }] }) as unknown as ElectricalMessage;
  history.recordElectrical(meter(NOW + DAY));
  clock.now += 60_000;
  history.recordElectrical(meter(NOW + 60_000));
  const answer = await history.query({ kind: "grid", subject: "board-1", step: "1h", from: NOW, to: NOW + 3_600_000, compare: false });
  assert.deepEqual([answer.totals.covered_s, answer.totals.import_wh], [60, 60], "one minute between the two readings, as they arrived");
});
