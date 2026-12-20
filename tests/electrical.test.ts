// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// The readings of the ARMOR-NODE-ELECTRICAL nodes: the parser against the shared vectors, the store, and the routes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { ElectricalStore, electricalTopic, parseElectricalMessage, type ElectricalMessage } from "../src/electrical.js";
import { SECRETS, startServer, studioCookie } from "./helpers.js";

const message = (extra: Partial<ElectricalMessage> = {}): ElectricalMessage => ({
  kind: "electrical", node_id: "electrical-1", timestamp_ms: 5000,
  channels: [{ id: "grid", domain: "ac", voltage_v: 231.4, current_a: 12.6, power_w: 2810.5, energy_kwh: 5230.4, frequency_hz: 49.98, power_factor: 0.97, state: "closed", alarm: false }], ...extra,
});

const directory = path.resolve(import.meta.dirname, "..", "..", "ARMOR-COMMON", "conformance");
test("electrical parsing agrees with every shared conformance vector", { skip: fs.existsSync(path.join(directory, "electrical.json")) ? false : "ARMOR-COMMON is not checked out next to this repository" }, () => {
  const { vectors } = JSON.parse(fs.readFileSync(path.join(directory, "electrical.json"), "utf8")) as { vectors: Array<{ name: string; valid: boolean; payload: unknown }> };
  assert.ok(vectors.length >= 30);
  for (const vector of vectors) {
    if (vector.valid) assert.doesNotThrow(() => parseElectricalMessage(vector.payload), `should accept: ${vector.name}`);
    else assert.throws(() => parseElectricalMessage(vector.payload), `should reject: ${vector.name}`);
  }
});

test("a channel is named once, and the topic names a node and nothing else", () => {
  assert.throws(() => parseElectricalMessage(message({ channels: [{ id: "grid", domain: "ac" }, { id: "grid", domain: "dc" }] })), /once/);
  assert.equal(electricalTopic("armor/electrical/electrical-1/state"), "electrical-1");
  for (const topic of ["armor/electrical/state", "armor/electrical/electrical-1/set", "armor/solar/electrical-1/state", "armor/electrical/Node/state", "armor/electrical/-x/state", "armor/electrical/a/b/state"]) {
    assert.equal(electricalTopic(topic), undefined, topic);
  }
});

test("the store keeps the latest reading, samples now and then, goes stale, comes back and refuses too many nodes", () => {
  let clock = 1_000_000;
  const told: string[] = [];
  const store = new ElectricalStore({ now: () => clock, staleAfterMs: 60_000, sampleEveryMs: 30_000, maxNodes: 2, onMessage: item => told.push(`message ${item.node_id}`), onStale: (node, stale) => told.push(`${stale ? "stale" : "back"} ${node}`) });
  store.ingest(message());
  clock += 10_000; store.ingest(message({ channels: [{ id: "grid", domain: "ac", power_w: 3000 }] }));   // too soon for another sample
  clock += 30_000; store.ingest(message({ channels: [{ id: "grid", domain: "ac", power_w: 3200, energy_kwh: 5231 }] }));
  assert.equal(store.history("electrical-1", "grid", 60)!.length, 2);
  assert.equal(store.history("electrical-1", "nope", 60), undefined);
  assert.equal(store.history("other", "grid", 60), undefined);
  assert.deepEqual(store.totals(), { nodes: 1, channels: 1, stale: 0, stale_readings: 0, grid_w: 3200, grid_estimated: false, grid_kwh: 5231, alarms: 0 });
  clock += 61_000;
  assert.equal(store.list()[0].stale, true);
  assert.deepEqual(store.totals(), { nodes: 1, channels: 1, stale: 1, stale_readings: 0, grid_w: null, grid_estimated: false, grid_kwh: null, alarms: 0 });   // a silent node counts for nothing
  store.ingest(message({ node_id: "electrical-1" }));
  assert.equal(store.list()[0].stale, false);
  assert.deepEqual(told.filter(item => item !== "message electrical-1"), ["stale electrical-1", "back electrical-1"]);
  store.ingest(message({ node_id: "electrical-2" }));
  assert.throws(() => store.ingest(message({ node_id: "electrical-3" })), /too many/);
  assert.equal(store.remove("electrical-2"), true);
  assert.equal(store.remove("electrical-2"), false);
});

test("the sums count the grid channel of the nodes that report and the alarms they raise", () => {
  const store = new ElectricalStore();
  store.ingest(message({ channels: [{ id: "grid", domain: "ac", power_w: -800, energy_kwh: 10.5 }, { id: "heater", domain: "ac", power_w: 1500, alarm: true, alarm_code: "over_current" }, { id: "dc-bus", domain: "dc", power_w: 400 }] }));
  assert.deepEqual(store.totals(), { nodes: 1, channels: 3, stale: 0, stale_readings: 0, grid_w: -800, grid_estimated: false, grid_kwh: 10.5, alarms: 1 });
});

test("a grid figure made from an estimated power says that it is an estimate", () => {
  const store = new ElectricalStore();
  store.ingest(message({ channels: [{ id: "grid", domain: "ac", power_w: 2100, power_estimated: true }] }));
  assert.equal(store.totals().grid_estimated, true);
  assert.equal(store.totals().grid_w, 2100);
  assert.throws(() => parseElectricalMessage(JSON.parse(JSON.stringify({ ...message(), channels: [{ id: "grid", domain: "ac", power_estimated: "yes" }] }))), /power_estimated/);
});

test("the routes take a node's reading with the ingest token and give it to an operator", async () => {
  const running = await startServer();
  try {
    const post = (body: unknown, token?: string) => fetch(`${running.base}/api/v1/electrical/readings`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
    assert.equal((await post(message())).status, 401);
    assert.equal((await post(message(), "wrong")).status, 401);
    assert.equal((await post({ ...message(), command: "close" }, SECRETS.ARMOR_INGEST_TOKEN)).status, 400);
    assert.equal((await post({ ...message(), channels: [{ id: "grid", domain: "ac", voltage_v: 5000 }] }, SECRETS.ARMOR_INGEST_TOKEN)).status, 400);
    assert.equal((await post(message(), SECRETS.ARMOR_INGEST_TOKEN)).status, 202);
    const cookie = await studioCookie(running.base);
    assert.equal((await fetch(`${running.base}/api/v1/electrical/readings`)).status, 401);
    const seen = await (await fetch(`${running.base}/api/v1/electrical/readings`, { headers: { cookie } })).json() as { nodes: Array<{ node_id: string; stale: boolean; reading: ElectricalMessage }>; totals: { grid_w: number } };
    assert.deepEqual([seen.nodes.length, seen.nodes[0].node_id, seen.nodes[0].stale, seen.totals.grid_w], [1, "electrical-1", false, 2811]);
    const history = await fetch(`${running.base}/api/v1/electrical/history?node=electrical-1&channel=grid&minutes=30`, { headers: { cookie } });
    assert.equal(history.status, 200);
    assert.equal(((await history.json()) as { samples: unknown[] }).samples.length, 1);
    assert.equal((await fetch(`${running.base}/api/v1/electrical/history?node=electrical-1&channel=nope`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${running.base}/api/v1/electrical/history?node=Bad&channel=grid`, { headers: { cookie } })).status, 400);
  } finally { await running.stop(); }
});

test("the alarms: a meter's own alarm, the mains out of range with a recovery margin, the grid lost, and a silent node", async () => {
  const { AlarmCentre, AlarmRules } = await import("../src/alarms.js");
  const os = await import("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "armor-electrical-alarms-"));
  const centre = new AlarmCentre({ file: path.join(dir, "alarms.json") });
  const rules = new AlarmRules(centre, () => "disarmed");        // these alarms do not depend on the security mode
  const codes = () => centre.active().filter(alarm => !alarm.cleared_at).map(alarm => alarm.code).sort();
  const at = (volts: number, extra: Record<string, unknown> = {}, id = "grid"): ElectricalMessage => message({ channels: [{ id, domain: "ac", voltage_v: volts, ...extra }] });
  rules.handleElectrical(at(231));
  assert.deepEqual(codes(), []);
  rules.handleElectrical(at(231, { alarm: true }, "heater"));
  assert.deepEqual(codes(), ["electrical_alarm"]);
  rules.handleElectrical(at(231, { alarm: false }, "heater"));
  assert.deepEqual(codes(), []);
  // the voltage: low and high raise, and end only inside the margin
  rules.handleElectrical(at(190));
  assert.deepEqual(codes(), ["electrical_voltage"]);
  rules.handleElectrical(at(197));
  assert.deepEqual(codes(), ["electrical_voltage"]);              // back above the limit, not yet inside the margin
  rules.handleElectrical(at(201));
  assert.deepEqual(codes(), []);
  rules.handleElectrical(at(256));
  assert.deepEqual(codes(), ["electrical_voltage"]);
  rules.handleElectrical(at(251));
  assert.deepEqual(codes(), ["electrical_voltage"]);
  rules.handleElectrical(at(249));
  assert.deepEqual(codes(), []);
  // the grid lost is one alarm and not a "voltage out of range" as well; it ends when the supply is back
  rules.handleElectrical(at(0));
  assert.deepEqual(codes(), ["electrical_grid_lost"]);
  rules.handleElectrical(at(60));
  assert.deepEqual(codes(), ["electrical_grid_lost"]);            // 60 V: still lost (it ends at 100 V), and not an out-of-range voltage as well
  rules.handleElectrical(at(110));
  assert.deepEqual(codes(), ["electrical_voltage"]);              // the supply is back but far too low: now it is a voltage alarm
  rules.handleElectrical(at(230));
  assert.deepEqual(codes(), []);
  // a channel that is not the grid and has no supply is not a grid alarm; DC channels and channels with no voltage say nothing about the mains
  rules.handleElectrical(at(0, {}, "heater"));
  assert.deepEqual(codes(), []);
  rules.handleElectrical(message({ channels: [{ id: "dc-bus", domain: "dc", voltage_v: 5 }, { id: "oven", domain: "ac", power_w: 900 }] }));
  assert.deepEqual(codes(), []);
  // a silent node
  rules.handleElectricalStale("electrical-1", true);
  assert.deepEqual(codes(), ["electrical_offline"]);
  rules.handleElectricalStale("electrical-1", false);
  assert.deepEqual(codes(), []);
  rules.handleElectrical(at(190, { alarm: true }));
  assert.deepEqual(centre.active().filter(alarm => !alarm.cleared_at).map(alarm => alarm.source.type), ["electrical", "electrical"]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a channel whose own reading is old is set aside from the grid figure and the graph while the option is on, and taken as sent when it is off", () => {
  let aside = true, clock = 1_000_000;
  const store = new ElectricalStore({ now: () => clock, sampleEveryMs: 1_000, setAsideOldReadings: () => aside });
  const old = message({ channels: [{ id: "grid", domain: "ac", power_w: 1500, energy_kwh: 20, reading_age_ms: 600_000, errors: 7 }, { id: "heater", domain: "ac", power_w: 900, reading_age_ms: 800 }] });
  assert.doesNotThrow(() => parseElectricalMessage(JSON.parse(JSON.stringify(old))));
  store.ingest(old);
  assert.deepEqual(store.list()[0]!.stale_channels, ["grid"]);
  assert.deepEqual([store.totals().grid_w, store.totals().grid_kwh, store.totals().stale_readings], [null, null, 1], "an old number is not the grid figure of now");
  assert.equal(store.history("electrical-1", "grid", 60)!.length, 0, "and it is not a point of the graph");
  assert.equal(store.history("electrical-1", "heater", 60)!.length, 1);
  aside = false; clock += 2_000;
  store.ingest(old);
  assert.equal(store.list()[0]!.stale_channels, undefined);
  assert.deepEqual([store.totals().grid_w, store.totals().stale_readings], [1500, 0], "off: the numbers are taken as the node sends them");
});

test("the option to set old readings aside is on by default and is one of the security options", async () => {
  const { SECURITY_DEFAULTS } = await import("../src/security_settings.js");
  assert.equal(SECURITY_DEFAULTS["electrical.set_aside_old_readings"], true);
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const headers = { "Content-Type": "application/json", cookie };
    const read = await (await fetch(`${running.base}/api/v1/security/settings`, { headers })).json() as { settings: Record<string, unknown> };
    assert.equal(read.settings["electrical.set_aside_old_readings"], true);
    running.app.context.electricalNodes.ingest(message({ channels: [{ id: "grid", domain: "ac", power_w: 1500, reading_age_ms: 600_000 }] }));
    const view = await (await fetch(`${running.base}/api/v1/electrical/readings`, { headers })).json() as { nodes: Array<{ stale_channels?: string[] }>; totals: { stale_readings: number } };
    assert.deepEqual([view.nodes[0]!.stale_channels, view.totals.stale_readings], [["grid"], 1]);
    running.app.context.securitySettings.update({ "electrical.set_aside_old_readings": false });
    const off = await (await fetch(`${running.base}/api/v1/electrical/readings`, { headers })).json() as { nodes: Array<{ stale_channels?: string[] }>; totals: { stale_readings: number } };
    assert.deepEqual([off.nodes[0]!.stale_channels, off.totals.stale_readings], [undefined, 0]);
  } finally { await running.stop(); }
});
