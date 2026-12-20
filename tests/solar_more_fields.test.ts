// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
/** The further readings of a solar node (chemistry of a port, identity and clock of a battery, phases of an inverter) are taken, and nothing unknown beside them. */
import assert from "node:assert/strict";
import test from "node:test";

import { parseSolarBattery, parseSolarInverter } from "../src/solar.js";

const battery = (more: Record<string, unknown> = {}, module: Record<string, unknown> = {}) => ({
  kind: "battery", node_id: "solar-1", device: "battery-1", timestamp_ms: 1_700_000_000_000, modules: 1,
  stack: [{ n: 1, present: true, ...module }], ...more,
});
const inverter = (more: Record<string, unknown> = {}) => ({
  kind: "inverter", node_id: "solar-1", device: "inverter-1", timestamp_ms: 1_700_000_000_000, mode: "line", grid_v: 230, grid_hz: 50, out_v: 230, out_hz: 50, out_va: 400, out_w: 350,
  load_percent: 8, battery_v: 52, battery_a: 0, battery_percent: 90, pv_v: 300, pv_a: 2, pv_w: 600, heatsink_c: 30, ac_charging: false, pv_charging: true, load_on: true, warnings: [], ...more,
});

test("a battery port that is not the usual LFP says its chemistry and cell limits", () => {
  const limits = { low_alarm_v: 1.8, low_warn_v: 2.0, high_warn_v: 2.7, high_alarm_v: 2.8 };
  const read = parseSolarBattery(battery({ chemistry: "lto", nominal_v: 48, cell_limits: limits, manufacturer: "Turbo Energy", manufacturer_source: "configured" }));
  assert.equal(read.chemistry, "lto");
  assert.deepEqual(read.cell_limits, limits);
  assert.throws(() => parseSolarBattery(battery({ chemistry: "lead" })));
  assert.throws(() => parseSolarBattery(battery({ cell_limits: { ...limits, other: 1 } })));
});

test("a module may carry the date it was made, its clock and the charge of every cell", () => {
  const read = parseSolarBattery(battery({}, { manufacture_date: "2022-03-28", battery_time: "2025-03-09 19:01:42", cells_capacity_mah: [33424, 33400] }));
  assert.equal(read.stack[0].battery_time, "2025-03-09 19:01:42");
  assert.throws(() => parseSolarBattery(battery({}, { battery_time: "yesterday" })));
  assert.throws(() => parseSolarBattery(battery({}, { unknown_figure: 1 })));
});

test("an inverter may tell its three phases, or only which way the power goes at the grid", () => {
  const read = parseSolarInverter(inverter({ phases: [{ n: 1, voltage_v: 230, current_a: 2, va: 460 }, { n: 2 }, { n: 3 }] }));
  assert.equal(read.phases?.length, 3);
  assert.equal(parseSolarInverter(inverter({ grid_direction: "export" })).grid_direction, "export");
  assert.throws(() => parseSolarInverter(inverter({ phases: [{ n: 1, watts: 2 }] })));
});
