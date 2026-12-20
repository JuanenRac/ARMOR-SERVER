// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// What a node says about its own health is read from the wire: each block is accepted as a whole or refused as a whole. One accepted body per block, and one change at a time that
// makes it a lie: every change is refused for its own reason.
import assert from "node:assert/strict";
import test from "node:test";
import { parseBootReport, parseConfigCheck, parseCoredumpFact, parseMemoryGate, parseRadarFacts, parseSensors, RESET_REASON_WORDS, BOOT_CAUSES } from "../src/node_diag_contract.js";

type Body = Record<string, unknown>;

function table(parse: (value: unknown) => unknown, good: Body, wrong: Array<[Body | unknown, RegExp]>): void {
  assert.doesNotThrow(() => parse(good));
  for (const [change, reason] of wrong) {
    const value = typeof change === "object" && change !== null && !Array.isArray(change) ? { ...good, ...(change as Body) } : change;
    assert.throws(() => parse(value), reason, JSON.stringify(change));
  }
}

test("a boot report is refused for each thing it says that cannot be", () => {
  const good = { cause: BOOT_CAUSES[0], reset_reason: RESET_REASON_WORDS[0], coredump: false, deliberate: false, guard: false };
  table(parseBootReport, good, [
    [null, /./], [[], /./], ["boot", /./],
    [{ extra: 1 }, /./], [{ cause: "because" }, /cause/], [{ reset_reason: "because" }, /reset_reason/],
    [{ uptime_before_s: -1 }, /uptime_before_s/], [{ uptime_before_s: "7" }, /uptime_before_s/], [{ coredump: "no" }, /coredump/], [{ deliberate: 0 }, /deliberate/], [{ guard: undefined }, /guard/],
    [{ heap_internal_free: 100 }, /come together/], [{ heap_internal_largest: 100 }, /come together/], [{ heap_internal_free: 10, heap_internal_largest: 11 }, /biggest internal block/],
    [{ cause: "panic", guard: true }, /panic is not a restart/],
  ]);
  assert.doesNotThrow(() => parseBootReport({ ...good, uptime_before_s: 0, heap_internal_free: 10, heap_internal_largest: 10 }));
});

test("the memory gate, the core dump, the configuration check and the radar facts are refused one field at a time", () => {
  const gate = { closed: false, transitions: 0, close_free: 1, close_block: 1, open_free: 2, open_block: 2 };
  table(parseMemoryGate, gate, [[{ closed: 1 }, /closed/], [{ transitions: -1 }, /transitions/], [{ close_free: Number.NaN }, /close_free/], [{ close_block: "1" }, /close_block/], [{ open_free: null }, /open_free/], [{ open_block: -5 }, /open_block/], [{ other: 1 }, /./]]);
  table(parseCoredumpFact, { present: true, size: 1 }, [[{ present: "yes" }, /present/], [{ size: 0 }, /size/], [{ size: 1.5 }, /size/], [{ present: false }, /goes with a core dump/], [{ other: 1 }, /./]]);
  assert.deepEqual(parseCoredumpFact({ present: false }), { present: false });
  table(parseConfigCheck, {}, [[{ snapshot: "lost" }, /snapshot/], [{ reverted: "yes" }, /reverted/], [{ other: 1 }, /./], [null, /./]]);
  const radar = { perimeter_enabled: true, masked: false, wifi_jam: false, bridge_open: false, events_buffered: 0, sensor_bluetooth_off: true };
  table(parseRadarFacts, radar, [[{ masked: "no" }, /masked/], [{ sensor_bluetooth_off: undefined }, /sensor_bluetooth_off/], [{ events_buffered: -1 }, /events_buffered/], [{ events_buffered: 1001 }, /events_buffered/], [{ events_buffered: 1.5 }, /events_buffered/], [{ other: 1 }, /./]]);
  assert.doesNotThrow(() => parseRadarFacts({ ...radar, events_buffered: 1000 }));
});

test("the sensors of a node are at most three, each told once, and a Bluetooth address only while it is open", () => {
  const sensor = { sensor_id: 1, model: "ld2450", state: "reporting", firmware_known: false, bluetooth: "closed" };
  assert.deepEqual(parseSensors([]), []);
  assert.equal(parseSensors([sensor, { ...sensor, sensor_id: 2 }, { ...sensor, sensor_id: 3 }]).length, 3);
  const refuse = (value: unknown, reason: RegExp) => assert.throws(() => parseSensors(value), reason, JSON.stringify(value));
  refuse(sensor, /at most three/);
  refuse([sensor, sensor, sensor, sensor], /at most three/);
  refuse([sensor, sensor], /told once/);
  refuse([null], /./);
  for (const [change, reason] of [
    [{ sensor_id: 0 }, /sensor_id/], [{ sensor_id: 4 }, /sensor_id/], [{ model: "ld9999" }, /model/], [{ state: "fine" }, /state/], [{ firmware_known: "no" }, /firmware_known/],
    [{ firmware: "1.0" }, /goes with firmware_known/], [{ firmware_known: true }, /goes with firmware_known/], [{ firmware_known: true, firmware: "x\ny" }, /firmware/],
    [{ bluetooth: "on" }, /bluetooth/], [{ mac: "AA:BB:CC:DD:EE:FF" }, /only while/], [{ bluetooth: "open", mac: "not an address" }, /mac/], [{ bluetooth: "open", mac: "0123456789ABCDEF01" }, /mac/], [{ bluetooth_alert: "yes" }, /bluetooth_alert/],
    [{ bluetooth_alert: true }, /alert needs/], [{ quirk: "odd" }, /quirk/], [{ extra: 1 }, /./],
  ] as Array<[Body, RegExp]>) refuse([{ ...sensor, ...change }], reason);
  assert.doesNotThrow(() => parseSensors([{ ...sensor, bluetooth: "open", mac: "AA:BB:CC:DD:EE:FF", bluetooth_alert: true }]));
  assert.doesNotThrow(() => parseSensors([{ ...sensor, bluetooth: "unknown", bluetooth_alert: true }]));
});
