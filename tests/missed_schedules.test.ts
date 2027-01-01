// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
/** A timetable entry the server did not see, and the notices of nodes and cameras: what is armed over, and what is told. */
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { ArmingModes, type ArmingModesDocument } from "../src/arming_modes.js";
import { alertMessageFor } from "../src/notify.js";
import { BatteryService, parseServiceState, type BookEntry } from "../src/battery_service.js";
import { ArmorStore } from "../src/store.js";
import { startServer, tempDir } from "./helpers.js";

const schedule = (at: string): ArmingModesDocument => ({ modes: { away: {}, home: { defends: ["device:door"] }, night: {} }, schedule: [{ mode: "home", days: [1, 2, 3, 4, 5, 6, 7], at }] });

function engine(options: { dir?: string; catchUpMin?: number; at: string; doc?: ArmingModesDocument }) {
  const state = { armed: false, reports: [] as string[] };
  const clock = { now: Date.parse(options.at) };
  const modes = new ArmingModes({
    file: path.join(options.dir ?? tempDir(), "arming-modes.json"), now: () => clock.now, catchUpMin: options.catchUpMin ?? 15, timers: { set: () => 0, clear: () => undefined },
    enabled: () => true, scheduleEnabled: () => true, scheduleMayLower: () => false, universe: () => [{ type: "device", id: "door" }], locationOf: () => undefined,
    isArmed: () => state.armed, setArmed: armed => { state.armed = armed; },
    afterSwitch: () => undefined, afterExit: () => undefined, report: what => state.reports.push(`${what.applied} ${what.mode}${what.reason ? ` ${what.reason}` : ""}`),
  });
  if (options.doc) modes.replace(options.doc, undefined, "test");
  return { modes, state, clock };
}

test("an entry that went by while the server was down is applied when it starts again, once", () => {
  const dir = tempDir();
  engine({ dir, at: "2026-01-05T20:00:00Z", doc: schedule("23:30") });
  const late = engine({ dir, at: "2026-01-05T23:36:10Z" });
  late.modes.tick();
  assert.deepEqual([late.modes.current(), late.state.reports], ["home", ["true home applied late"]]);
  late.clock.now += 5_000;
  late.modes.tick();
  assert.equal(late.state.reports.length, 1);
});

test("a late entry never undoes what somebody chose after its time, nothing older than the window, and nothing when it is off", () => {
  const dir = tempDir();
  const first = engine({ dir, at: "2026-01-05T20:00:00Z", doc: schedule("23:30") });
  first.clock.now = Date.parse("2026-01-05T23:30:01Z");
  first.modes.tick();
  assert.equal(first.modes.current(), "home");
  first.clock.now = Date.parse("2026-01-05T23:32:00Z");
  first.modes.apply("disarmed", { by: "owner" });
  const again = engine({ dir, at: "2026-01-05T23:35:00Z" });
  again.modes.tick();
  assert.equal(again.modes.current(), "disarmed");

  for (const [at, catchUpMin] of [["2026-01-05T23:50:00Z", 15], ["2026-01-05T23:36:00Z", 0]] as const) {
    const other = tempDir();
    engine({ dir: other, at: "2026-01-05T20:00:00Z", doc: schedule("23:30") });
    const started = engine({ dir: other, at, catchUpMin });
    started.modes.tick();
    assert.equal(started.modes.current(), "disarmed", `${at} ${catchUpMin}`);
  }
});

test("a time the spring change skips is due at the jump", () => {
  const before = process.env.ARMOR_TZ;
  process.env.ARMOR_TZ = "Europe/Madrid";
  try {
    const { modes, clock } = engine({ at: "2026-03-28T12:00:00Z", catchUpMin: 0, doc: schedule("02:30") });
    clock.now = Date.parse("2026-03-29T00:59:30Z");   // 01:59 in Madrid
    modes.tick();
    assert.equal(modes.current(), "disarmed");
    clock.now = Date.parse("2026-03-29T01:00:30Z");   // 03:00: 02:30 did not exist
    modes.tick();
    assert.equal(modes.current(), "home");
  } finally { process.env.ARMOR_TZ = before; }
});

test("a node or camera already down when arming is told, a plain alarm of theirs is not told twice", () => {
  const alarm = { id: 1, type: "alarm", at: "2026-01-05T00:00:00Z", alarm_id: "alm-1", state: "raised", severity: "warning", source: "radar", source_type: "node", code: "node_down" } as const;
  assert.equal(alertMessageFor(alarm, "armed"), null);
  assert.equal(alertMessageFor({ ...alarm, announce: true }, "armed")?.node_id, "radar");
  assert.equal(alertMessageFor({ ...alarm, announce: true, source_type: "camera", source: "gate", code: "camera_down" }, "armed")?.camera_id, "gate");
});

test("arming over a node that is already down raises an alarm that reaches the outside, and a node the mode leaves alone is not told", async () => {
  const running = await startServer({ ARMOR_ALERT_DWELL_MS: "0" });
  try {
    const { context } = running.app;
    const told: string[] = [];
    context.notifier.setPublisher((_topic, payload) => { const message = JSON.parse(payload) as { event: string; node_id?: string }; told.push(`${message.event} ${message.node_id ?? ""}`); });
    context.store.health({ kind: "health", node_id: "radar-1", timestamp_ms: 1000, online: false } as never);
    context.store.sweep();
    context.store.arm("armed");
    context.alarmRules.onArmed?.();
    assert.ok(told.includes("alarm.raised radar-1"), told.join(","));

    context.securitySettings.update({ "alarm.arming_modes": true });
    context.armingModes.replace({ modes: { away: {}, home: { defends: ["node:radar-1"] }, night: {} }, schedule: [] }, undefined, "test");
    context.store.arm("disarmed");
    context.armingModes.apply("home", { by: "test" });
    told.length = 0;
    for (const node of ["radar-1", "radar-2"]) context.store.health({ kind: "health", node_id: node, timestamp_ms: 2000, online: true } as never);
    context.store.sweep();
    for (const node of ["radar-1", "radar-2"]) context.store.health({ kind: "health", node_id: node, timestamp_ms: 3000, online: false } as never);
    context.store.sweep();
    assert.ok(told.includes("node.offline radar-1"), told.join(","));
    assert.equal(told.includes("node.offline radar-2"), false, told.join(","));
  } finally { await running.stop(); }
});

test("telemetry still on its way does not bring back a node that was said to be gone", () => {
  const events: string[] = [];
  let now = 1_000_000;
  const store = new ArmorStore(undefined, { now: () => now, onEvent: event => { if (event.type === "node") events.push(`${event.from}->${event.to}`); } });
  const telemetry = (timestamp_ms: number) => store.telemetry({ kind: "telemetry", node_id: "radar-1", timestamp_ms, lux: 1, targets: [] } as never);
  telemetry(10);
  store.health({ kind: "health", node_id: "radar-1", timestamp_ms: 11, online: false } as never);
  store.sweep();
  events.length = 0;
  for (const at of [12, 13, 14]) { now += 100; telemetry(at); store.sweep(); }
  assert.deepEqual(events, []);
  assert.equal(store.snapshot().nodes["radar-1"]!.online, false);
  store.health({ kind: "health", node_id: "radar-1", timestamp_ms: 15, online: true } as never);
  store.sweep();
  assert.deepEqual(events, ["offline->online"]);
});

test("a closed battery session delivered again after a restart is not written twice in the book", () => {
  let kept: BookEntry[] = [];
  const store = { load: () => structuredClone(kept), save: (entries: BookEntry[]) => { kept = structuredClone(entries); } };
  const make = () => new BatteryService({ enabled: () => true, known: () => true, publish: () => undefined, audit: { record: () => undefined }, now: () => 1_000_000, store });
  const closed = parseServiceState({ kind: "solar_service_state", node_id: "solar-1", timestamp_ms: 9, session_id: "c3c3c3c312345678", device: "battery-1", case: "short", phase: "closed", outcome: "reinstated",
    group_data: "reading", elapsed_s: 5, overdue: false, question: "none", by: "owner", battery: { serial: "PPTBH01234567", brand: "pylontech" }, position: 4 });
  make().handleState(closed, "solar-1");
  const once = kept[0]!.events.map(event => event.kind);
  assert.ok(once.includes("reinstated"));
  make().handleState(closed, "solar-1");
  assert.deepEqual(kept[0]!.events.map(event => event.kind), once);
});
