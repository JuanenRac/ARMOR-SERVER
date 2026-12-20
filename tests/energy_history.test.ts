// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { ElectricalMessage } from "../src/electrical.js";
import { EnergyHistory, EnergyQueryInvalid, energyCsv, groupsOf, type EnergyHistoryOptions, type EnergyKind, type EnergyStep } from "../src/energy_history.js";
import type { SolarMessage } from "../src/solar.js";
import { startServer, studioCookie, tempDir } from "./helpers.js";

const HOUR = 3_600_000, MINUTE = 60_000;
/** 2030-01-01 10:00:00 UTC, a Tuesday. */
const TEN = Date.UTC(2030, 0, 1, 10);

function book(extra: Partial<EnergyHistoryOptions> = {}, clock = { now: TEN }) {
  const options: EnergyHistoryOptions = { dir: tempDir(), years: 5, maxGapMs: 120_000, idleBelowA: 0.5, maxBytes: 1024 ** 2, now: () => clock.now, ...extra };
  return { clock, options, history: new EnergyHistory(options) };
}

type BatteryExtra = { node?: string; volts?: number; soc?: number; serial?: string };
function battery(amps: number, extra: BatteryExtra = {}): SolarMessage {
  const volts = extra.volts ?? 50;
  return {
    kind: "battery", node_id: extra.node ?? "solar-1", device: "pack", timestamp_ms: 1, modules: 1, state: "charging", alarm: false, voltage_v: volts, current_a: amps, soc_percent: extra.soc ?? 60,
    temperature_min_c: 20, temperature_max_c: 24, cell_min_v: 3.30, cell_max_v: 3.32, full_capacity_ah: 100,
    stack: [{ n: 1, present: true, voltage_v: volts, current_a: amps, soc_percent: extra.soc ?? 60, temperature_c: 22, cells_v: [3.30, 3.32], full_capacity_ah: 100, ...(extra.serial ? { serial: extra.serial } : {}) }],
  } as unknown as SolarMessage;
}

type InverterExtra = Record<string, unknown>;
function inverter(extra: InverterExtra = {}): SolarMessage {
  return { kind: "inverter", node_id: "solar-1", device: "inv", timestamp_ms: 1, mode: "line", grid_v: 230, out_w: 500, pv_w: 200, battery_v: 50, battery_a: 8, ...extra } as unknown as SolarMessage;
}

const meter = (watts: number, estimated = false): ElectricalMessage =>
  ({ kind: "electrical", node_id: "board-1", timestamp_ms: 1, channels: [{ id: "grid", domain: "ac", power_w: watts, ...(estimated ? { power_estimated: true } : {}) }] }) as unknown as ElectricalMessage;

const ask = (history: EnergyHistory, kind: EnergyKind, subject: string, from: number, to: number, step: EnergyStep = "1h", compare = false) => history.query({ kind, subject, step, from, to, compare });
const near = (value: number | null | undefined, expected: number): void => assert.ok(value !== null && value !== undefined && Math.abs(value - expected) < 0.01, `${value} is not ${expected}`);

test("a battery is added up between close readings, split at the hour, and a silence stays a hole", async () => {
  const { clock, history } = book();
  const at = (minutes: number, amps: number) => { clock.now = TEN + minutes * MINUTE; history.recordSolar(battery(amps)); };
  at(-1, 36); at(0, 36); at(1, 36);
  at(30, 36); at(31, 36);   // 29 minutes of silence: nothing is added for them
  const answer = await ask(history, "battery", "solar-1/pack", TEN - HOUR, clock.now);
  assert.equal(answer.buckets.length, 2);
  near(answer.buckets[0]!.values.charge_ah, 0.6);
  near(answer.buckets[0]!.values.charge_wh, 30);
  near(answer.buckets[1]!.values.charge_ah, 1.2);
  near(answer.buckets[1]!.values.charge_wh, 60);
  assert.equal(answer.buckets[1]!.values.discharge_wh, 0);
  assert.equal(answer.buckets[1]!.values.charge_s, 120);
  assert.equal(answer.buckets[1]!.partial, true);
  near(answer.buckets[1]!.coverage_pct, 6.5);   // two minutes of the thirty-one that have passed
  near(answer.totals.charge_ah, 1.8);
  assert.equal(answer.totals.voltage_min, 50);
  assert.equal(answer.totals.temp_max, 24);
  near(answer.totals.delta_mv_max, 20);
  assert.equal(answer.basis.charge_wh, "integrated");
  assert.equal(answer.extras.round_trip_pct, null);   // the range was not really read
  near(answer.extras.equivalent_cycles, 0);
  const module = await ask(history, "battery", "solar-1/pack/1", TEN - HOUR, clock.now);
  near(module.totals.charge_ah, 1.8);
});

test("discharge, rest, a reading without current and a clock set back", async () => {
  const { clock, history } = book();
  history.recordSolar(battery(-18));
  clock.now += MINUTE; history.recordSolar(battery(-18));
  clock.now += MINUTE; history.recordSolar(battery(0.1));
  clock.now += MINUTE; history.recordSolar(battery(0.1));
  const without = battery(0) as unknown as { current_a?: number; stack: Array<{ current_a?: number }> };
  delete without.current_a; delete without.stack[0]!.current_a;
  clock.now += MINUTE; history.recordSolar(without as unknown as SolarMessage);
  clock.now += MINUTE; history.recordSolar(battery(36));   // nothing before it to add from
  clock.now -= 10 * MINUTE; history.recordSolar(battery(36));
  const answer = await ask(history, "battery", "solar-1/pack", TEN - HOUR, TEN + HOUR);
  near(answer.totals.discharge_ah, 0.3 + (18 - 0.1) / 2 / 60);
  assert.equal(answer.totals.idle_s, 60);
  assert.equal(answer.totals.charge_s, 0);
});

test("a battery that ends as charged as it began, read without holes, gives its round trip and its cycles", async () => {
  const { clock, history } = book();
  for (let minute = 0; minute <= 60; minute += 1) { clock.now = TEN + minute * MINUTE; history.recordSolar(battery(minute < 30 ? 40 : -36, { volts: 50, soc: 60 })); }
  const answer = await ask(history, "battery", "solar-1/pack", TEN, TEN + HOUR);
  assert.equal(answer.partial, false);
  assert.ok(answer.extras.round_trip_pct! > 80 && answer.extras.round_trip_pct! < 100);
  near(answer.extras.equivalent_cycles, 0.18);
});

test("the total counts every stack once, says when one is silent, and a second path to the same modules does not add", async () => {
  const { clock, history } = book();
  const both = (extra: BatteryExtra) => history.recordSolar(battery(36, extra));
  both({ node: "solar-1", serial: "AAA111" }); both({ node: "solar-2", serial: "BBB222" }); both({ node: "wifi-1", serial: "AAA111" });
  clock.now += MINUTE;
  both({ node: "solar-1", serial: "AAA111" }); both({ node: "solar-2", serial: "BBB222" }); both({ node: "wifi-1", serial: "AAA111" });
  let answer = await ask(history, "battery", "total", TEN, clock.now);
  near(answer.totals.charge_ah, 1.2);
  assert.equal(answer.buckets[0]!.sources, 2);
  assert.equal(answer.buckets[0]!.sources_expected, 2);
  assert.equal(answer.totals.soc_last, undefined);   // the charge of different batteries is not averaged
  // an hour later only one of them speaks: the sum is marked as partial
  clock.now = TEN + HOUR; both({ node: "solar-1", serial: "AAA111" });
  clock.now += MINUTE; both({ node: "solar-1", serial: "AAA111" });
  answer = await ask(history, "battery", "total", TEN + HOUR, clock.now);
  assert.equal(answer.buckets[0]!.sources, 1);
  assert.equal(answer.buckets[0]!.sources_expected, 2);
  assert.equal(answer.buckets[0]!.partial, true);
  assert.equal(answer.partial, true);
  near(answer.buckets[0]!.coverage_pct, 50);
});

test("an inverter: panels, load, battery, an estimated grid draw, and the period before", async () => {
  const { clock, history } = book();
  history.recordSolar(inverter()); clock.now += MINUTE; history.recordSolar(inverter());
  clock.now = TEN + HOUR; history.recordSolar(inverter({ mode: "battery", pv_w: 0, battery_a: -10 }));
  clock.now += MINUTE; history.recordSolar(inverter({ mode: "battery", pv_w: 0, battery_a: -10 }));
  const answer = await ask(history, "inverter", "solar-1/inv", TEN + HOUR, clock.now, "1h", true);
  near(answer.totals.load_wh, 500 / 60);
  near(answer.totals.battery_discharge_wh, 500 / 60);
  assert.equal(answer.totals.grid_import_est_wh, 0);   // on the battery nothing is drawn from the grid
  assert.equal(answer.extras.self_sufficiency_pct, null);
  assert.equal(answer.totals.pv_counter_wh, null);
  assert.equal(answer.basis.grid_import_est_wh, "estimated");
  assert.equal(answer.previous!.buckets.length, 1);
  near(answer.previous!.totals.pv_wh, 200 / 60);
  near(answer.previous!.totals.battery_charge_wh, 400 / 60);
  near(answer.previous!.totals.grid_import_est_wh, 700 / 60);
});

test("the counters of the equipment: a restart, a lower reading, a long silence and a jump", async () => {
  const { clock, history } = book();
  const count = (value: number, minutes = 1) => { clock.now += minutes * MINUTE; history.recordSolar(inverter({ pv_energy_total_wh: value, energy: { load_total_wh: value } })); };
  count(1000, 0); count(1500);   // +500
  count(100);                    // started again: +100
  count(90);                     // a little lower: not believed
  count(300);                    // +200
  count(1_000_000_000);          // not possible in a minute: not added
  count(1_000_000_000, 1);
  let answer = await ask(history, "inverter", "solar-1/inv", TEN, clock.now);
  assert.equal(answer.totals.pv_counter_wh, 800);
  assert.equal(answer.totals.load_counter_wh, 800);
  count(1_000_001_000, 180);     // real energy of no known hour
  answer = await ask(history, "inverter", "solar-1/inv", TEN, clock.now);
  assert.equal(answer.totals.pv_counter_wh, 800);
  assert.equal(answer.totals.pv_counter_gap_wh, 1000);
});

test("the ports of a parallel system add its output once", async () => {
  const { clock, history } = book();
  const both = () => { for (const device of ["one", "two"]) history.recordSolar(inverter({ device, total_out_w: 1200, units: [{ unit: 1, serial: "U1", mode: "line" }, { unit: 2, serial: "U2", mode: "line" }] })); };
  both(); clock.now += MINUTE; both();
  const answer = await ask(history, "inverter", "total", TEN, clock.now);
  near(answer.totals.load_wh, 1200 / 60);
  near(answer.totals.pv_wh, 400 / 60);
});

test("the meter of the house: bought, fed in, estimated, and a reading that is set aside", async () => {
  const { clock, history } = book();
  history.recordElectrical(meter(600)); clock.now += MINUTE; history.recordElectrical(meter(600, true));
  clock.now += 10 * MINUTE; history.recordElectrical(meter(-300)); clock.now += MINUTE; history.recordElectrical(meter(-300));
  clock.now += MINUTE; history.recordElectrical(meter(900), () => true);
  history.recordElectrical({ node_id: "board-2", channels: [{ id: "oven", domain: "ac", power_w: 10 }] } as unknown as ElectricalMessage);
  const answer = await ask(history, "grid", "board-1", TEN, clock.now);
  near(answer.totals.import_wh, 10);
  near(answer.totals.export_wh, 5);
  assert.equal(answer.totals.estimated_s, 60);
  assert.deepEqual(history.subjects().map(subject => `${subject.kind}:${subject.id}`), ["grid:board-1"]);
});

test("the hours outlive a restart and are never counted twice", async () => {
  const { clock, options, history } = book();
  clock.now = TEN + 58 * MINUTE; history.recordSolar(battery(36));
  clock.now += MINUTE; history.recordSolar(battery(36));
  clock.now = TEN + HOUR + MINUTE; history.recordSolar(battery(36));
  clock.now += MINUTE; history.recordSolar(battery(36));
  history.flush();   // hour 10 goes to the file of its month; hour 11 stays open and is kept in open.json
  const file = path.join(options.dir, "hours-2030-01.jsonl");
  assert.ok(fs.existsSync(file));
  assert.ok(history.size() > 0);
  fs.appendFileSync(file, `${fs.readFileSync(file, "utf8")}not json\n["x/y",1,[]]\n`);   // the same hours written twice, and rubbish
  const again = new EnergyHistory(options);
  const answer = await ask(again, "battery", "solar-1/pack", TEN, clock.now);
  near(answer.totals.charge_ah, 2.4);   // two minutes in each of the two hours
  assert.equal(again.subjects().length, 2);
  fs.writeFileSync(path.join(options.dir, "open.json"), "{broken");
  assert.equal(new EnergyHistory(options).subjects().length, 2);   // read back from the files of the months
  again.flush();
  again.flush();   // the second one leaves a good copy beside the checkpoint
  fs.writeFileSync(path.join(options.dir, "open.json"), "{broken");
  near((await ask(new EnergyHistory(options), "battery", "solar-1/pack", TEN, clock.now)).totals.charge_ah, 2.4);
  // a write just after the hour, before the next reading, keeps what that reading still adds to the hour
  const edge = book();
  edge.clock.now = TEN + 58 * MINUTE; edge.history.recordSolar(battery(36));
  edge.clock.now += MINUTE; edge.history.recordSolar(battery(36));
  edge.clock.now = TEN + HOUR + 5_000; edge.history.flush();
  edge.clock.now = TEN + HOUR + 30_000; edge.history.recordSolar(battery(36));
  near((await ask(edge.history, "battery", "solar-1/pack", TEN, TEN + HOUR)).totals.charge_ah, 1.2);
  edge.clock.now = TEN + 2 * HOUR; edge.history.flush();
  near((await ask(edge.history, "battery", "solar-1/pack", TEN, TEN + HOUR)).totals.charge_ah, 1.2);
});

test("old months and a size over the limit are taken away, and 0 years records nothing", async () => {
  const { clock, options, history } = book({ years: 1, maxBytes: 10 });
  for (const name of ["hours-2000-01.jsonl", "hours-2029-11.jsonl", "hours-2029-12.jsonl"]) fs.writeFileSync(path.join(options.dir, name), "x".repeat(64));
  history.recordSolar(battery(1)); clock.now += MINUTE; history.flush();
  assert.deepEqual(fs.readdirSync(options.dir).filter(name => name.startsWith("hours-")), ["hours-2029-12.jsonl"]);
  const off = book({ years: 0 });
  off.history.recordSolar(battery(1)); off.history.recordElectrical(meter(1)); off.history.flush();
  assert.deepEqual(off.history.subjects(), []);
  assert.deepEqual(fs.readdirSync(off.options.dir), []);
});

test("a folder that cannot be written is told once", () => {
  const blocked = path.join(tempDir(), "file");
  fs.writeFileSync(blocked, "a file where the folder should be");
  const told: string[] = [];
  const { history } = book({ dir: blocked, warn: message => told.push(message) });
  history.recordSolar(battery(1)); history.flush(); history.flush();
  assert.equal(told.length, 1);
});

test("the periods are the calendar's: six hours, days, weeks from Monday, months", () => {
  const starts = (step: EnergyStep, from: number, to: number) => groupsOf(from, to, step).map(group => new Date(group.from).toISOString().slice(0, 13));
  assert.deepEqual(starts("6h", TEN, TEN + 3 * HOUR), ["2030-01-01T06", "2030-01-01T12"]);
  assert.deepEqual(starts("24h", TEN, TEN + 24 * HOUR), ["2030-01-01T00", "2030-01-02T00"]);
  assert.deepEqual(starts("7d", TEN, TEN + 7 * 24 * HOUR), ["2029-12-31T00", "2030-01-07T00"]);
  assert.deepEqual(starts("month", TEN, TEN + 40 * 24 * HOUR), ["2030-01-01T00", "2030-02-01T00"]);
  assert.throws(() => groupsOf(TEN - 200 * 24 * HOUR, TEN, "1h"), (error: unknown) => error instanceof EnergyQueryInvalid && error.code === "too_many_buckets");
  assert.throws(() => groupsOf(TEN - 2001 * HOUR, TEN, "1h"), EnergyQueryInvalid);
  const zone = process.env.ARMOR_TZ;
  process.env.ARMOR_TZ = "Europe/Madrid";
  try {
    const spring = groupsOf(Date.UTC(2030, 2, 31, 10), Date.UTC(2030, 2, 31, 11), "24h");
    assert.equal((spring[0]!.to - spring[0]!.from) / HOUR, 23);   // the day the clocks go forward
  } finally { process.env.ARMOR_TZ = zone; }
});

test("what a question cannot be is refused", async () => {
  const { history } = book();
  history.recordSolar(battery(1));
  const refused = async (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: unknown) => error instanceof EnergyQueryInvalid && error.code === code);
  await refused(ask(history, "battery", "nobody/pack", TEN, TEN + HOUR), "unknown_subject");
  await refused(ask(history, "battery", "total", TEN, TEN), "invalid_query");
  await refused(ask(history, "battery", "total", 0, TEN), "invalid_query");
  await refused(ask(history, "battery", "total", TEN, TEN + 72 * HOUR), "invalid_query");
  const nothing = await ask(history, "inverter", "total", TEN - 2 * HOUR, TEN);
  assert.equal(nothing.coverage_pct, 0);
  assert.equal(nothing.partial, true);
  assert.equal(nothing.totals.pv_wh, null);   // nobody measured it: not a zero
});

test("the CSV has a line for every period and an empty cell for what nobody said", async () => {
  const { clock, history } = book();
  history.recordSolar(inverter()); clock.now += MINUTE; history.recordSolar(inverter());
  const lines = energyCsv(await ask(history, "inverter", "total", TEN, clock.now)).trim().split("\r\n");
  assert.equal(lines.length, 2);
  const header = lines[0]!.split(","), row = lines[1]!.split(",");
  assert.equal(header.length, row.length);
  assert.equal(row[header.indexOf("pv_counter_wh")], "");
  assert.equal(row[header.indexOf("start")], "2030-01-01T10:00:00.000Z");
});

test("the routes answer an operator with what was recorded, as JSON and as CSV", async () => {
  const clock = { now: TEN };
  const running = await startServer({}, { now: () => clock.now });
  try {
    const url = `${running.base}/api/v1/energy`;
    assert.equal((await fetch(`${url}/subjects`)).status, 401);
    const cookie = await studioCookie(running.base);
    running.app.context.solar.ingest(battery(36)); clock.now += MINUTE; running.app.context.solar.ingest(battery(36));
    const get = (query: string) => fetch(`${url}/${query}`, { headers: { cookie } });
    const subjects = await (await get("subjects")).json() as { subjects: Array<{ kind: string; id: string }>; retention_years: number; max_gap_s: number };
    assert.deepEqual(subjects.subjects.map(item => item.id), ["solar-1/pack", "solar-1/pack/1"]);
    assert.deepEqual([subjects.retention_years, subjects.max_gap_s], [5, 120]);
    const json = await (await get(`history?kind=battery&subject=solar-1/pack&step=1h&from=${TEN}&to=${clock.now}&compare=1`)).json() as { totals: Record<string, number>; previous: { buckets: unknown[] } };
    near(json.totals.charge_ah, 0.6);
    assert.equal(json.previous.buckets.length, 1);
    const csv = await get("history?kind=battery&format=csv&step=24h&from=2030-01-01T00:00:00Z");
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type") ?? "", /text\/csv/);
    assert.match(csv.headers.get("content-disposition") ?? "", /energy-battery-total-24h\.csv/);
    for (const bad of ["history", "history?kind=wind", "history?kind=battery&step=2h", "history?kind=battery&format=xml", "history?kind=battery&subject=../x", "history?kind=battery&from=yesterday", `history?kind=battery&from=${TEN - 300 * 24 * HOUR}`]) {
      assert.equal((await get(bad)).status, 400, bad);
    }
    assert.equal((await get("history?kind=battery&subject=nobody/pack")).status, 404);
  } finally { await running.stop(); }
});

test("the limits of the energy accounting come from the environment and are checked", async () => {
  await assert.rejects(startServer({ ARMOR_ENERGY_HISTORY_YEARS: "21" }));
  await assert.rejects(startServer({ ARMOR_ENERGY_MAX_GAP_S: "1" }));
});
