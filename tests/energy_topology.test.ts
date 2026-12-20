// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { EnergyHistory, EnergyQueryInvalid } from "../src/energy_history.js";
import { mergePaths, ownerOf, parseTopology, pathsDisagree, TopologyConflict, TopologyInvalid, TopologyStore, topologyWarnings, type Topology, type TopologyInverter } from "../src/energy_topology.js";
import type { SolarMessage } from "../src/solar.js";
import { startServer, studioCookie, tempDir } from "./helpers.js";

const HOUR = 3_600_000, MINUTE = 60_000;
const TEN = Date.UTC(2030, 0, 1, 10);

function pack(node: string, amps: number, serial?: string): SolarMessage {
  return {
    kind: "battery", node_id: node, device: "pack", timestamp_ms: 1, modules: 1, state: "charging", alarm: false, voltage_v: 50, current_a: amps, soc_percent: 60, full_capacity_ah: 100,
    stack: [{ n: 1, present: true, voltage_v: 50, current_a: amps, soc_percent: 60, full_capacity_ah: 100, ...(serial ? { serial } : {}) }],
  } as unknown as SolarMessage;
}
const inverter = (node: string, extra: Record<string, unknown> = {}): SolarMessage =>
  ({ kind: "inverter", node_id: node, device: "inv", timestamp_ms: 1, mode: "line", grid_v: 230, out_w: 600, pv_w: 1200, battery_v: 50, battery_a: 12, ...extra }) as unknown as SolarMessage;

function setup() {
  const clock = { now: TEN };
  const dir = tempDir();
  const topology = new TopologyStore(path.join(dir, "energy-topology.json"), () => clock.now);
  const history = new EnergyHistory({ dir: path.join(dir, "history"), years: 5, maxGapMs: 120_000, idleBelowA: 0.5, maxBytes: 1024 ** 2, now: () => clock.now, topology });
  /** One reading of each message a minute apart for `minutes`, from `start` minutes after ten. */
  const feed = (start: number, minutes: number, messages: SolarMessage[]) => {
    for (let at = start; at <= start + minutes; at += 1) { clock.now = TEN + at * MINUTE; for (const message of messages) history.recordSolar(message); }
  };
  return { clock, dir, topology, history, feed };
}

const one: Topology = {
  inverters: [{ id: "big", name: "Big", paths: [{ source: "solar-1/inv" }, { source: "wifi-1/inv" }] }],
  groups: [{ id: "bank", name: "Bank", inverters: ["big"], members: [{ source: "solar-1/pack" }, { source: "solar-2/pack" }] }],
};
const near = (value: number | null | undefined, expected: number, slack = 0.5): void => assert.ok(value !== null && value !== undefined && Math.abs(value - expected) <= slack, `${value} is not ${expected}`);

test("a topology never counts a source twice and refuses what it does not know", () => {
  assert.deepEqual(parseTopology(one), one);
  const group = (id: string, members: Array<{ source: string; serial?: string }>) => ({ id, name: id, inverters: [], members });
  const machine = (id: string, paths: Array<{ source: string; serial?: string }>, prefer?: Record<string, string>) => ({ id, name: id, paths, ...(prefer ? { prefer } : {}) });
  for (const bad of [
    null, [], { groups: [] }, { groups: [], inverters: [], extra: 1 },
    { inverters: [], groups: [group("unassigned", [])] },
    { inverters: [], groups: [group("a", []), group("a", [])] },
    { inverters: [], groups: [group("a", [{ source: "n/d" }]), group("b", [{ source: "n/d" }])] },
    { inverters: [], groups: [group("a", [{ source: "n/d" }]), group("b", [{ source: "n/d/1" }])] },
    { inverters: [], groups: [group("a", [{ source: "n/d", serial: "S1" }]), group("b", [{ source: "m/d", serial: "S1" }])] },
    { inverters: [], groups: [group("a", [{ source: "nodevice" }])] },
    { inverters: [], groups: [{ ...group("a", []), inverters: ["ghost"] }] },
    { inverters: [machine("a", [{ source: "n/d/1" }])], groups: [] },
    { inverters: [machine("a", [{ source: "n/d" }]), machine("b", [{ source: "n/d" }])], groups: [] },
    { inverters: [machine("a", [{ source: "n/d", serial: "S" }]), machine("b", [{ source: "m/d", serial: "S" }])], groups: [] },
    { inverters: [machine("a", [{ source: "n/d" }], { pv: "m/d" })], groups: [] },
    { inverters: [machine("a", [{ source: "n/d" }], { wind: "n/d" })], groups: [] },
    { inverters: [{ id: "a", name: "", paths: [] }], groups: [] },
  ]) assert.throws(() => parseTopology(bad), TopologyInvalid, JSON.stringify(bad));
  // one machine heard twice with its one serial number
  assert.equal(parseTopology({ inverters: [machine("a", [{ source: "n/d", serial: "S" }, { source: "m/d", serial: "S" }])], groups: [] }).inverters[0]!.paths.length, 2);
});

test("the serial number follows the equipment, and another one in its place is nobody's", () => {
  const epoch = parseTopology({ inverters: [], groups: [{ id: "a", name: "a", inverters: [], members: [{ source: "n/pack", serial: "S1" }] }] });
  assert.deepEqual(ownerOf(epoch, "battery", "n/pack", "S1"), { id: "a", source: "n/pack" });
  assert.deepEqual(ownerOf(epoch, "battery", "m/pack", "S1"), { id: "a", source: "n/pack" });
  assert.equal(ownerOf(epoch, "battery", "m/pack/1", "S1"), undefined);   // the module of a stack is not the stack
  assert.equal(ownerOf(epoch, "battery", "n/pack", "S2"), undefined);
  assert.deepEqual(ownerOf(epoch, "battery", "n/pack", undefined), { id: "a", source: "n/pack" });
  assert.equal(ownerOf(undefined, "battery", "n/pack", "S1"), undefined);
});

test("a change takes effect at a full hour, never reaches back, and is kept", () => {
  const clock = { now: TEN + 20 * MINUTE };
  const file = path.join(tempDir(), "energy-topology.json");
  const store = new TopologyStore(file, () => clock.now);
  assert.equal(store.at(TEN / HOUR), undefined);
  assert.equal(store.save(one, 0, "ana").from_hour, TEN / HOUR);   // nothing had an owner: the hour being filled is included
  assert.throws(() => store.save(one, 0, "ana"), TopologyConflict);
  assert.throws(() => store.save(one, 1, "ana", TEN - HOUR), TopologyInvalid);
  assert.throws(() => store.save(one, 1, "ana", "tomorrow"), TopologyInvalid);
  assert.equal(store.save({ groups: [], inverters: [] }, 1, "ana").from_hour, TEN / HOUR + 1);
  // saved again before it started: the pending one is replaced, the one in force stays
  assert.equal(store.save(one, 2, "ana").from_hour, TEN / HOUR + 1);
  assert.equal(store.epochs().length, 2);
  assert.equal(store.at(TEN / HOUR - 1), undefined);
  assert.equal(store.at(TEN / HOUR)!.groups.length, 1);
  const again = new TopologyStore(file, () => clock.now);
  assert.deepEqual([again.revision, again.epochs().length], [3, 2]);
  fs.writeFileSync(file, "{ not json");
  const told: string[] = [];
  assert.equal(new TopologyStore(file, () => clock.now, message => told.push(message)).revision, 2);   // the copy before the last change
  assert.equal(told.length, 1);
});

test("a group adds the batteries of several nodes, and says so when one of them is silent", async () => {
  const { clock, topology, history, feed } = setup();
  topology.save(one, 0, "ana");
  feed(0, 59, [pack("solar-1", 12), pack("solar-2", 24), pack("solar-3", 6)]);
  feed(60, 59, [pack("solar-1", 12), pack("solar-3", 6)]);
  clock.now = TEN + 2 * HOUR;
  const answer = await history.query({ kind: "battery", subject: "@bank", step: "1h", from: TEN, to: clock.now, compare: false });
  near(answer.buckets[0]!.values.charge_ah, 36 * 59 / 60);
  assert.deepEqual([answer.buckets[0]!.sources, answer.buckets[0]!.sources_expected, answer.buckets[0]!.partial], [2, 2, false]);
  assert.deepEqual([answer.buckets[1]!.sources, answer.buckets[1]!.sources_expected, answer.buckets[1]!.partial], [1, 2, true]);
  assert.equal(answer.partial, true);
  assert.equal(answer.totals.soc_first, undefined);   // the charge of two batteries is not averaged
  assert.deepEqual(answer.sources, ["solar-1/pack", "solar-2/pack"]);
  const loose = await history.query({ kind: "battery", subject: "@unassigned", step: "1h", from: TEN, to: clock.now, compare: false });
  assert.deepEqual(loose.sources, ["solar-3/pack"]);
  near(loose.buckets[0]!.values.charge_ah, 6 * 59 / 60);
  await assert.rejects(history.query({ kind: "battery", subject: "@nobody", step: "1h", from: TEN, to: clock.now, compare: false }), (error: unknown) => error instanceof EnergyQueryInvalid && error.status === 404);
  await assert.rejects(history.query({ kind: "grid", subject: "@bank", step: "1h", from: TEN, to: clock.now, compare: false }), EnergyQueryInvalid);
});

test("a battery that changes group leaves its past where it was, and one that moves to another port is followed", async () => {
  const { clock, topology, history, feed } = setup();
  const group = (id: string, members: Array<{ source: string; serial?: string }>) => ({ id, name: id, inverters: [], members });
  topology.save({ inverters: [], groups: [group("a", [{ source: "solar-1/pack", serial: "S1" }]), group("b", [])] }, 0, "ana");
  feed(0, 30, [pack("solar-1", 60, "S1")]);
  clock.now = TEN + 40 * MINUTE;
  topology.save({ inverters: [], groups: [group("a", []), group("b", [{ source: "solar-1/pack", serial: "S1" }])] }, 1, "ana");
  feed(60, 30, [pack("solar-9", 60, "S1")]);   // at eleven it is on another port, and in the other group
  clock.now = TEN + 2 * HOUR;
  const of = async (id: string) => (await history.query({ kind: "battery", subject: `@${id}`, step: "1h", from: TEN, to: clock.now, compare: false })).buckets.map(bucket => bucket.values.charge_ah ?? null);
  const [a, b] = [await of("a"), await of("b")];
  near(a[0], 30);
  assert.equal(a[1], null);
  assert.equal(b[0], null);
  near(b[1], 30);
});

test("the modules of one stack can go to two groups, and the one left over is unassigned", async () => {
  const { clock, topology, history, feed } = setup();
  const two = {
    kind: "battery", node_id: "solar-1", device: "pack", timestamp_ms: 1, modules: 3, voltage_v: 50, current_a: 18, soc_percent: 60,
    stack: [1, 2, 3].map(n => ({ n, present: true, voltage_v: 50, current_a: 6 * n / 2, soc_percent: 60 })),
  } as unknown as SolarMessage;
  topology.save({ inverters: [], groups: [{ id: "a", name: "a", inverters: [], members: [{ source: "solar-1/pack/1" }] }, { id: "b", name: "b", inverters: [], members: [{ source: "solar-1/pack/2" }] }] }, 0, "ana");
  feed(0, 59, [two]);
  clock.now = TEN + HOUR;
  const amps = async (subject: string) => (await history.query({ kind: "battery", subject, step: "1h", from: TEN, to: clock.now, compare: false })).totals.charge_ah;
  near(await amps("@a"), 3 * 59 / 60);
  near(await amps("@b"), 6 * 59 / 60);
  near(await amps("@unassigned"), 9 * 59 / 60);
  near(await amps("total"), 18 * 59 / 60);   // the total of the batteries is still the stack, once
});

test("two paths of one inverter are one inverter: the principal one, and the other while it is silent", async () => {
  const { clock, topology, history, feed } = setup();
  topology.save(one, 0, "ana");
  feed(0, 59, [inverter("solar-1"), inverter("wifi-1", { pv_w: 600 })]);
  feed(60, 59, [inverter("wifi-1", { pv_w: 600 })]);   // the principal path is silent
  clock.now = TEN + 2 * HOUR;
  for (const subject of ["@big", "total"]) {
    const answer = await history.query({ kind: "inverter", subject, step: "1h", from: TEN, to: clock.now, compare: false });
    near(answer.buckets[0]!.values.pv_wh, 1200 * 59 / 60);
    near(answer.buckets[1]!.values.pv_wh, 600 * 59 / 60);
    assert.equal(answer.buckets[0]!.sources, 1);
    assert.deepEqual(answer.sources, ["solar-1/inv", "wifi-1/inv"]);
  }
  const check = await history.check(TEN, clock.now, { pct: 25, minWh: 200 });
  assert.deepEqual(check.paths, [{ inverter: "big", hours_compared: 1, hours_disagree: 1 }]);
});

test("a preferred path answers for its magnitude, and a counter is never taken from two", () => {
  const machine: TopologyInverter = { id: "a", name: "a", paths: [{ source: "n/inv" }, { source: "m/inv" }], prefer: { load: "m/inv" } };
  const hour = (values: Record<string, number>) => new Map(Object.entries(values));
  const merged = mergePaths(machine, new Map([
    ["n/inv", hour({ covered_s: 3600, pv_wh: 100, load_wh: 50, load_counter_wh: 60, pv_counter_gap_wh: 900 })],
    ["m/inv", hour({ covered_s: 3500, pv_wh: 90, load_wh: 55, load_counter_wh: 58, pv_counter_wh: 95 })],
  ]));
  assert.deepEqual(Object.fromEntries(merged), { covered_s: 3600, pv_wh: 100, load_wh: 55, pv_counter_wh: 95, load_counter_wh: 58 });
  assert.equal(mergePaths(machine, new Map()).size, 0);
  assert.equal(mergePaths({ id: "a", name: "a", paths: [{ source: "n/inv" }] }, new Map([["n/inv", hour({ covered_s: 10, pv_counter_gap_wh: 7 })]])).get("pv_counter_gap_wh"), 7);
  assert.equal(pathsDisagree([hour({ covered_s: 3600, pv_wh: 1000 }), hour({ covered_s: 3600, pv_wh: 990 })]), false);
  assert.equal(pathsDisagree([hour({ covered_s: 3600, load_wh: 1000 }), hour({ covered_s: 3600, load_wh: 500 })]), true);
  assert.equal(pathsDisagree([hour({ covered_s: 3600, pv_wh: 1000 }), hour({ covered_s: 100, pv_wh: 10 })]), false);
});

test("what the inverter says of its battery is held against the sum of its group", async () => {
  const run = async (amps: number) => {
    const { clock, topology, history, feed } = setup();
    topology.save(one, 0, "ana");
    feed(0, 59, [pack("solar-1", 6), pack("solar-2", amps), inverter("solar-1")]);
    clock.now = TEN + HOUR;
    return (await history.check(TEN, clock.now, { pct: 25, minWh: 200 })).checks;
  };
  const [good] = await run(6);
  assert.deepEqual([good!.groups, good!.inverters, good!.hours_compared, good!.verdict], [["bank"], ["big"], 1, "ok"]);
  near(good!.group_charge_wh, 600 * 59 / 60);
  const [wrong] = await run(30);
  assert.equal(wrong!.verdict, "mismatch");
  const { clock, topology, history, feed } = setup();
  topology.save(one, 0, "ana");
  feed(0, 59, [pack("solar-1", 6), inverter("solar-1")]);   // one battery of the group is silent: nothing is held against anything
  clock.now = TEN + HOUR;
  assert.equal((await history.check(TEN, clock.now, { pct: 25, minWh: 200 })).checks[0]!.verdict, "no_data");
});

test("a person is told of what nobody owns, what moved, what was replaced and what says nothing", () => {
  const epoch = parseTopology({ inverters: [], groups: [{ id: "a", name: "a", inverters: [], members: [{ source: "n/pack", serial: "S1" }, { source: "m/pack", serial: "S2" }, { source: "q/pack" }] }] });
  const heard = [
    { kind: "battery" as const, source: "n/pack", serial: "S9", last: TEN }, { kind: "battery" as const, source: "p/pack", serial: "S1", last: TEN + 1 },
    { kind: "battery" as const, source: "m/pack", serial: "S2", last: TEN - 2 * HOUR }, { kind: "battery" as const, source: "old/pack", last: TEN - 30 * 24 * HOUR },
    { kind: "inverter" as const, source: "n/inv", last: TEN },
  ];
  const told = topologyWarnings(epoch, heard, TEN).map(item => `${item.code} ${item.source}`).sort();
  assert.deepEqual(told, ["moved p/pack", "serial_changed n/pack", "silent m/pack", "silent q/pack", "unassigned n/inv", "unassigned n/pack"]);
  assert.deepEqual(topologyWarnings(undefined, heard, TEN), []);
});

test("the routes declare the installation, answer by group and give a copy of the history", async () => {
  const clock = { now: TEN };
  const running = await startServer({}, { now: () => clock.now });
  try {
    const url = `${running.base}/api/v1/energy`;
    assert.equal((await fetch(`${url}/topology`)).status, 401);
    const cookie = await studioCookie(running.base);
    const json = { cookie, "Content-Type": "application/json" };
    running.app.context.solar.ingest(pack("solar-1", 36, "S1")); clock.now += MINUTE; running.app.context.solar.ingest(pack("solar-1", 36, "S1"));
    const get = (route: string) => fetch(`${url}/${route}`, { headers: { cookie } });
    const before = await (await get("topology")).json() as { revision: number; effective_from: string | null; sources: Array<{ source: string; owner?: string }>; warnings: unknown[] };
    assert.deepEqual([before.revision, before.effective_from, before.warnings.length], [0, null, 0]);
    const put = (body: unknown) => fetch(`${url}/topology`, { method: "PUT", headers: json, body: JSON.stringify(body) });
    assert.equal((await put({ revision: 0, topology: { groups: 1 } })).status, 400);
    assert.equal((await put({ revision: 7, topology: one })).status, 409);
    const saved = await put({ revision: 0, topology: one });
    assert.equal(saved.status, 200);
    const view = await saved.json() as { revision: number; effective_from: string; topology: Topology; sources: Array<{ source: string; owner?: string }> };
    assert.deepEqual([view.revision, view.effective_from], [1, "2030-01-01T10:00:00.000Z"]);
    assert.equal(view.topology.groups[0]!.members[0]!.serial, "S1");   // stamped, so that it is followed
    assert.equal(view.sources.find(item => item.source === "solar-1/pack")!.owner, "bank");
    const history = await get(`history?kind=battery&subject=%40bank&step=1h&from=${TEN}&to=${clock.now}`);
    assert.equal(history.status, 200);
    near((await history.json() as { totals: { charge_ah: number } }).totals.charge_ah, 0.6, 0.01);
    const csv = await get(`history?kind=battery&subject=%40bank&step=1h&from=${TEN}&to=${clock.now}&format=csv`);
    assert.match(csv.headers.get("content-disposition") ?? "", /energy-battery-bank-1h\.csv/);
    assert.equal((await get("history?kind=battery&subject=%40nobody")).status, 404);
    assert.equal((await get("topology/check")).status, 200);
    assert.equal((await get("topology/check?from=yesterday")).status, 400);
    assert.equal((await get(`topology/check?from=${TEN - 200 * 24 * HOUR}`)).status, 400);
    const copy = await get("export");
    assert.equal(copy.status, 200);
    assert.match(copy.headers.get("content-disposition") ?? "", /energy-history-2030-01-01\.jsonl\.gz/);
    const lines = gunzipSync(Buffer.from(await copy.arrayBuffer())).toString("utf8").trim().split("\n").map(line => JSON.parse(line) as unknown);
    const head = lines[0] as { format: string; topology: { revision: number }; keys: Record<string, unknown> };
    assert.deepEqual([head.format, head.topology.revision, Object.keys(head.keys).length], ["armor-energy-history", 1, 2]);
    assert.equal(lines.length, 3);   // the hour of the stack and the hour of its module
  } finally { await running.stop(); }
});

test("groups that share an inverter are checked together, and the serial numbers heard survive a restart and a written month", async () => {
  const { clock, dir, topology, history, feed } = setup();
  const shared: Topology = {
    inverters: [{ id: "big", name: "Big", paths: [{ source: "solar-1/inv" }] }, { id: "small", name: "Small", paths: [{ source: "solar-2/inv" }] }],
    groups: [
      { id: "a", name: "A", inverters: ["big"], members: [{ source: "solar-1/pack", serial: "S1" }] },
      { id: "b", name: "B", inverters: ["big", "small"], members: [{ source: "solar-2/pack" }] },
      { id: "c", name: "C", inverters: [], members: [] },
    ],
  };
  topology.save(shared, 0, "ana");
  feed(0, 59, [pack("solar-1", 6, "S1"), pack("solar-2", 18), inverter("solar-1"), inverter("solar-2"), inverter("solar-3")]);
  clock.now = TEN + HOUR;
  const check = await history.check(TEN, clock.now, { pct: 25, minWh: 200 });
  assert.deepEqual([check.checks.length, check.checks[0]!.groups, check.checks[0]!.inverters, check.checks[0]!.verdict], [1, ["a", "b"], ["big", "small"], "ok"]);
  const loose = await history.query({ kind: "inverter", subject: "@unassigned", step: "1h", from: TEN, to: clock.now, compare: true });
  assert.deepEqual([loose.sources, loose.previous!.buckets.length], [["solar-3/inv"], 1]);
  const all = await history.query({ kind: "inverter", subject: "total", step: "1h", from: TEN, to: clock.now, compare: false });
  assert.deepEqual([all.buckets[0]!.sources, all.sources.length], [3, 3]);
  // another battery takes that port for a moment: the hour before keeps the number it had then
  clock.now = TEN + 2 * HOUR;
  history.recordSolar(pack("solar-1", 6, "S2"));
  history.flush();
  const again = new EnergyHistory({ dir: path.join(dir, "history"), years: 5, maxGapMs: 120_000, idleBelowA: 0.5, maxBytes: 1024 ** 2, now: () => clock.now, topology });
  const kept = await again.query({ kind: "battery", subject: "@a", step: "1h", from: TEN, to: TEN + HOUR, compare: false });
  near(kept.totals.charge_ah, 6, 0.2);
  near(kept.extras.equivalent_cycles, 0, 0.01);
  assert.equal(again.sources().find(item => item.source === "solar-1/pack")!.serial, "S2");
  const lines: string[] = [];
  for await (const part of again.export()) lines.push(...part.trim().split("\n"));
  assert.ok(lines.length > 6);
  assert.equal((JSON.parse(lines[0]!) as { topology: { epochs: unknown[] } }).topology.epochs.length, 1);
});
