// The figures of the view of the system and of the long charts: the summary a solar node publishes (armor/solar/{node}/system), what an inverter does not report (never a 0 on a curve or
// in a total), the grid power an inverter measures, labelled temperatures of a module reaching a wall screen, and histories of seven and thirty days averaged over equal steps.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import test from "node:test";
import { averageSteps, type Sample } from "../src/history.js";
import { PANEL_HISTORY_LONG_POINTS, PANEL_HISTORY_MINUTES, PANEL_HISTORY_POINTS, panelDevice, panelDevices, panelHistory } from "../src/panel_solar.js";
import { parseSolarBattery, parseSolarInverter, parseSolarSystem, solarSystemTopic, SolarStore, type SolarDeviceView } from "../src/solar.js";

const inverter = (changes: Record<string, unknown> = {}) => ({
  kind: "inverter", node_id: "solar-1", device: "axpert-1", timestamp_ms: 1, mode: "line", grid_v: 232, grid_hz: 50, out_v: 230, out_hz: 50, out_va: 161, out_w: 119, load_percent: 3,
  battery_v: 52, battery_a: 2, battery_percent: 90, pv_v: 103.8, pv_a: 14, pv_w: 856, heatsink_c: 40, ac_charging: false, pv_charging: true, load_on: true, warnings: [], ...changes,
});

test("the summary of a solar node is read strictly and kept by node", () => {
  let now = 1_000_000;
  const store = new SolarStore({ now: () => now });
  const summary = parseSolarSystem({ kind: "system", node_id: "solar-1", timestamp_ms: 5, inverters: 1, batteries: 2, pv_w: 856, load_w: 119, soc_percent: 88.5, balance_w: 737, alerts: [{ code: "soc_low", device: "pack-1" }] });
  store.ingestSystem(summary);
  assert.equal(store.systems().length, 1);
  assert.equal(store.systems()[0].summary.alerts[0].code, "soc_low");
  assert.equal(store.systems()[0].stale, false);
  now += 10 * 60_000;
  assert.equal(store.systems()[0].stale, true, "a summary older than the staleness of a device is stale");
  assert.throws(() => parseSolarSystem({ ...summary, colour: "red" }));
  assert.throws(() => parseSolarSystem({ ...summary, alerts: [{ code: "fire", device: "pack-1" }] }));
  assert.equal(solarSystemTopic("armor/solar/solar-1/system"), "solar-1");
  assert.equal(solarSystemTopic("armor/solar/solar-1/axpert/state"), undefined);
  assert.equal(solarSystemTopic("armor/solar/Solar/system"), undefined);
});

test("what an inverter does not report stays out of the totals and of the curves", () => {
  const store = new SolarStore({ now: () => 100_000 });
  store.ingest(parseSolarInverter(inverter({ device: "gridtie-1", battery_v: 0, battery_a: 0, battery_percent: 0, out_v: 0, out_hz: 0, not_reported: ["battery_v", "battery_a", "battery_percent", "out_v", "out_hz"] })));
  const totals = store.totals();
  assert.equal(totals.battery_w, null, "no battery power from an inverter without a battery");
  assert.equal(totals.soc_percent, null, "no state of charge of 0 %");
  const sample = store.history("solar-1", "gridtie-1", 60)!.samples[0];
  for (const key of ["battery_v", "battery_a", "battery_percent", "out_v", "out_hz"]) assert.ok(!(key in sample), key);
  assert.equal(sample.out_w, 119);
  assert.equal(sample.grid_hz, 50);
});

test("the grid power an inverter measures is summed, and never estimated", () => {
  const store = new SolarStore({ now: () => 100_000 });
  store.ingest(parseSolarInverter(inverter()));
  assert.equal(store.totals().grid_w, null);
  store.ingest(parseSolarInverter(inverter({ device: "axpert-2", grid_w: -950, grid_a: 4.1, battery_w: 120 })));
  assert.equal(store.totals().grid_w, -950);
  const sample = store.history("solar-1", "axpert-2", 60)!.samples[0];
  assert.equal(sample.grid_w, -950);
  assert.equal(sample.grid_a, 4.1);
  assert.throws(() => parseSolarInverter(inverter({ not_reported: ["serial"] })));
  assert.throws(() => parseSolarInverter(inverter({ pv_a_source: "guessed" })));
});

test("labelled temperatures and the hardware of a module reach a wall screen; the list carries the view of the system", () => {
  const battery = parseSolarBattery({ kind: "battery", node_id: "solar-1", device: "pack-1", timestamp_ms: 1, modules: 1, mix_notes: ["master_older"], stack: [{ n: 1, present: true, temperature_low_c: 21, temperature_high_c: 23,
    temperature_sensors: [{ kind: "bms", c: 24 }, { kind: "cells", label: "1-5", c: 21 }, { kind: "mos", c: 26, state: "High" }], hardware: { source: "deduced_serial", year: 2021, plant: "K", revision: "C3", cells_series: 15, family: "us_c" } }] });
  assert.throws(() => parseSolarBattery({ ...battery, stack: [{ n: 1, present: true, temperature_sensors: [{ kind: "bms", c: 24, where: "inside" }] }] }));
  assert.throws(() => parseSolarBattery({ ...battery, stack: [{ n: 1, present: true, hardware: { source: "reported", chip: "x" } }] }));
  const view: SolarDeviceView = { node_id: "solar-1", device: "pack-1", kind: "battery", reading: battery, received_at: "2030-01-01T00:00:00.000Z", stale: false, example: false };
  const module = (panelDevice(view, undefined).reading.stack as Array<Record<string, unknown>>)[0];
  assert.equal((module.temperature_sensors as unknown[]).length, 3);
  assert.equal((module.hardware as Record<string, unknown>).revision, "C3");
  assert.deepEqual(panelDevices([view], () => undefined).devices[0].reading.mix_notes, ["master_older"]);
  const inv = parseSolarInverter(inverter({ out_a: 0.6, grid_w: 300, pv2_v: 300, pv2_w: 400 }));
  const listed = panelDevices([{ ...view, device: "axpert-1", kind: "inverter", reading: inv }], () => undefined).devices[0].reading;
  for (const key of ["out_v", "out_hz", "out_a", "grid_hz", "grid_w", "pv_v", "pv_a", "pv2_v", "pv2_w"]) assert.ok(key in listed, key);
});

test("the direction of the grid power the node tells reaches the list and the detail of a wall screen; a node that does not tell it still works", () => {
  for (const [grid_w, grid_direction] of [[2300, "import"], [-950, "export"], [12, "idle"]] as const) {
    const reading = parseSolarInverter(inverter({ grid_w, grid_direction }));
    assert.equal(reading.grid_direction, grid_direction);
    const view: SolarDeviceView = { node_id: "solar-1", device: "axpert-1", kind: "inverter", reading, received_at: "2030-01-01T00:00:00.000Z", stale: false, example: false };
    assert.equal(panelDevices([view], () => undefined).devices[0].reading.grid_direction, grid_direction);
    assert.equal(panelDevice(view, undefined).reading.grid_direction, grid_direction);
  }
  assert.throws(() => parseSolarInverter(inverter({ grid_w: 2300, grid_direction: "in" })));
  assert.throws(() => parseSolarInverter(inverter({ grid_w: 2300, grid_direction: 1 })));
  const older = parseSolarInverter(inverter({ grid_w: 300 }));   // a node from before the field
  const view: SolarDeviceView = { node_id: "solar-1", device: "axpert-1", kind: "inverter", reading: older, received_at: "2030-01-01T00:00:00.000Z", stale: false, example: false };
  const listed = panelDevices([view], () => undefined).devices[0].reading;
  assert.equal(listed.grid_w, 300);
  assert.ok(!("grid_direction" in listed));
});

test("a long history is averaged over equal steps, never picked one point in many", () => {
  const now = 30 * 86_400_000;
  const samples: Sample[] = Array.from({ length: 8640 }, (_, i) => ({ t: now - 30 * 86_400_000 + i * 300_000, out_w: i % 2 === 0 ? 0 : 1000, mode: "line" }));
  const { samples: out, step_s } = averageSteps(samples, 43_200, 180, now);
  assert.equal(out.length, 180);
  assert.equal(step_s, 14_400);
  assert.ok(out.every(sample => sample.out_w === 500), "the mean of the step, not one of the two values");
  assert.equal(out[0].mode, "line");
  assert.deepEqual(averageSteps(samples.slice(0, 10), 43_200, 180, now).samples.length, 10, "fewer samples than the most are given as they are");
});

test("a wall screen may ask for thirty days and gets at most 192 points", () => {
  assert.equal(PANEL_HISTORY_MINUTES, 43_200);
  const now = 30 * 86_400_000;
  const samples: Sample[] = Array.from({ length: 8640 }, (_, i) => ({ t: now - 30 * 86_400_000 + i * 300_000, pv_w: 1000, out_w: 500, battery_v: 52.1, battery_a: 3.2, grid_v: 231, out_v: 230 }));
  const month = panelHistory(samples, 43_200, now);
  assert.ok(month.samples.length <= PANEL_HISTORY_LONG_POINTS && month.samples.length >= 150);
  const week = panelHistory(samples.slice(-2016), 10_080, now);
  assert.ok(week.samples.length <= PANEL_HISTORY_LONG_POINTS);
  assert.ok(JSON.stringify(month.samples).length < 56_000);
  const day = panelHistory(samples.slice(-288), 1440, now);
  assert.ok(day.samples.length <= PANEL_HISTORY_POINTS);
});
