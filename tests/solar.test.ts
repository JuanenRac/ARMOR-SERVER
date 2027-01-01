// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// Solar inverters and batteries: the store, the routes and the alarms they raise.
import assert from "node:assert/strict";
import test from "node:test";
import { AlarmCentre, AlarmRules } from "../src/alarms.js";
import { parseSolarMessage, SolarStore, solarTopic, type SolarBattery, type SolarInverter } from "../src/solar.js";
import { stackCapacity } from "../src/solar_totals.js";
import { IngestLog } from "../src/ingest_log.js";
import { routeMessage, type RouteTable } from "../src/mqtt_router.js";
import { SECRETS, startServer, studioCookie, tempDir } from "./helpers.js";
import fs from "node:fs";
import path from "node:path";
import { SolarRegistry, slug } from "../src/solar_registry.js";
import { ENERGY_ALARM_DEFAULTS, EnergyAlarmStore, EnergySettingsInvalid, parseEnergyAlarmSettings } from "../src/energy_alarms.js";

const inverter = (extra: Partial<SolarInverter> = {}): SolarInverter => ({
  kind: "inverter", node_id: "solar-1", device: "axpert-1", timestamp_ms: 1000, mode: "line", grid_v: 232, grid_hz: 50, out_v: 230, out_hz: 50, out_va: 161, out_w: 119, load_percent: 3,
  battery_v: 57.5, battery_a: 12, battery_percent: 100, pv_v: 103.8, pv_a: 14, pv_w: 856, heatsink_c: 69, ac_charging: false, pv_charging: true, load_on: true, warnings: [], ...extra,
});
const battery = (extra: Partial<SolarBattery> = {}): SolarBattery => ({
  kind: "battery", node_id: "solar-1", device: "us3000-1", timestamp_ms: 3000, modules: 2, state: "discharging", voltage_v: 49.87, current_a: -2.59, temperature_min_c: 19.5,
  temperature_max_c: 25, cell_min_v: 3.328, cell_max_v: 3.349, soc_percent: 88, alarm: false, stack: [{ n: 1, present: true, soc_percent: 88 }, { n: 2, present: false }], ...extra,
});

test("the topic names a node and a device, and nothing else", () => {
  assert.deepEqual(solarTopic("armor/solar/solar-1/axpert-1/state"), ["solar-1", "axpert-1"]);
  for (const topic of ["armor/solar/solar-1/state", "armor/solar/solar-1/axpert-1/set", "armor/node/solar-1/axpert-1/state", "armor/solar/Solar/axpert-1/state", "armor/solar/solar-1/-x/state", "armor/solar/solar-1/axpert-1/state/x"]) {
    assert.equal(solarTopic(topic), undefined, topic);
  }
});

test("the store keeps the latest reading, the sums and a bounded history", () => {
  let now = 1_000_000;
  const store = new SolarStore({ now: () => now, sampleEveryMs: 30_000, keepSamples: 3 });
  store.ingest(inverter());
  store.ingest(battery());
  const totals = store.totals();
  assert.deepEqual([totals.inverters, totals.batteries, totals.pv_w, totals.load_w, totals.grid_present, totals.mode], [1, 1, 856, 119, true, "line"]);
  assert.equal(totals.soc_percent, 88);                 // the stack's own charge is preferred to the inverter's
  assert.equal(totals.battery_w, Math.round(49.87 * -2.59));
  assert.deepEqual(store.list().map(entry => [entry.kind, entry.device, entry.stale]), [["inverter", "axpert-1", false], ["battery", "us3000-1", false]]);
  // history: one sample per interval, the oldest dropped beyond the limit, `minutes` bounds how far back
  for (let i = 0; i < 6; i += 1) { now += 31_000; store.ingest(inverter({ pv_w: 100 * (i + 1) })); }
  const history = store.history("solar-1", "axpert-1", 1440);
  assert.equal(history?.samples.length, 3);
  assert.deepEqual(history?.samples.map(sample => sample.pv_w), [400, 500, 600]);
  assert.equal(store.history("solar-1", "axpert-1", 1)?.samples.length, 2);   // the last minute holds the last two (31 s apart)
  assert.equal(store.history("solar-1", "nobody", 60), undefined);
  // a second panel input is kept only for an inverter that says it
  assert.equal(history?.samples.some(sample => "pv2_w" in sample), false);
  now += 31_000; store.ingest(inverter({ device: "two", pv_w: 900, pv2_w: 300 }));
  assert.equal(store.history("solar-1", "two", 60)?.samples[0]?.pv2_w, 300);
  // with no stack the inverter's battery numbers stand in
  const alone = new SolarStore({ now: () => now });
  alone.ingest(inverter({ battery_percent: 40, battery_v: 50, battery_a: -10 }));
  assert.deepEqual([alone.totals().soc_percent, alone.totals().battery_w], [40, -500]);
  assert.deepEqual([new SolarStore().totals().soc_percent, new SolarStore().totals().battery_w, new SolarStore().totals().mode], [null, null, null]);
});

test("a device that goes quiet is stale, is left out of the sums, and is announced both ways", () => {
  let now = 0;
  const told: string[] = [];
  const store = new SolarStore({ now: () => now, staleAfterMs: 60_000, onStale: (node, device, stale) => told.push(`${node}/${device}:${stale}`) });
  store.ingest(inverter());
  now += 59_000; store.sweep();
  assert.deepEqual(told, []);
  now += 2_000; store.sweep();
  assert.deepEqual(told, ["solar-1/axpert-1:true"]);
  assert.equal(store.totals().pv_w, 0);
  assert.equal(store.list()[0].stale, true);
  store.sweep();
  assert.deepEqual(told, ["solar-1/axpert-1:true"]);                     // said once
  store.ingest(inverter());
  assert.deepEqual(told, ["solar-1/axpert-1:true", "solar-1/axpert-1:false"]);
  assert.equal(store.totals().pv_w, 856);
});

test("the store refuses a new device beyond its limit, but keeps updating the ones it has", () => {
  const store = new SolarStore({ maxDevices: 2 });
  store.ingest(inverter({ device: "a" })); store.ingest(inverter({ device: "b" }));
  assert.throws(() => store.ingest(inverter({ device: "c" })), /too many/);
  assert.doesNotThrow(() => store.ingest(inverter({ device: "a", pv_w: 5 })));
});

test("the parser is strict: a missing, unknown or out-of-range field is refused", () => {
  assert.deepEqual(parseSolarMessage(inverter()), inverter());
  assert.deepEqual(parseSolarMessage(battery()), battery());
  const { soc_percent: _omitted, ...withoutCharge } = battery();
  assert.doesNotThrow(() => parseSolarMessage(withoutCharge));
  for (const bad of [{ ...inverter(), extra: 1 }, { ...inverter(), mode: "sleeping" }, { ...inverter(), pv_w: -1 }, { ...inverter(), battery_percent: 101 }, { ...inverter(), warnings: ["Line fail"] },
    { ...inverter(), device: "Axpert" }, { ...battery(), modules: 17 }, { ...battery(), soc_percent: null }, { ...battery(), state: "full" }, { ...battery(), stack: [{ n: 0, present: true }] }, { kind: "toaster" }, 5]) {
    assert.throws(() => parseSolarMessage(bad), JSON.stringify(bad).slice(0, 60));
  }
});

test("the alarms: a fault, a low battery with a recovery level, a stack that reports an alarm, and a silent device", () => {
  const dir = tempDir();
  const centre = new AlarmCentre({ file: path.join(dir, "alarms.json") });
  const rules = new AlarmRules(centre, () => "disarmed");        // solar alarms do not depend on the security mode
  const codes = () => centre.active().filter(alarm => !alarm.cleared_at).map(alarm => alarm.code).sort();
  rules.handleSolar(inverter());
  assert.deepEqual(codes(), []);
  rules.handleSolar(inverter({ warnings: ["line_fail"] }));      // a warning that is not a fault
  assert.deepEqual(codes(), []);
  rules.handleSolar(inverter({ mode: "fault" }));
  assert.deepEqual(codes(), ["solar_fault"]);
  rules.handleSolar(inverter({ warnings: ["over_temperature"] }));
  assert.deepEqual(codes(), ["solar_fault"]);                     // still the same alarm
  rules.handleSolar(inverter());
  assert.deepEqual(codes(), []);                                  // the cause ended
  rules.handleSolar(inverter({ battery_percent: 19 }));
  assert.deepEqual(codes(), ["solar_battery_low"]);
  rules.handleSolar(inverter({ battery_percent: 25 }));
  assert.deepEqual(codes(), ["solar_battery_low"]);               // not yet above the recovery level
  rules.handleSolar(inverter({ battery_percent: 30 }));
  assert.deepEqual(codes(), []);
  rules.handleSolar(battery({ alarm: true }));
  assert.deepEqual(codes(), ["solar_battery_alarm"]);
  rules.handleSolar(battery({ alarm: false, soc_percent: 10 }));
  assert.deepEqual(codes(), ["solar_battery_low"]);
  rules.handleSolar(battery({ modules: 0, stack: [], alarm: undefined, soc_percent: undefined }));
  assert.deepEqual(codes(), ["solar_battery_low"]);               // a stack that does not answer says nothing about its charge
  rules.handleSolarStale("solar-1", "axpert-1", true);
  assert.deepEqual(codes(), ["solar_battery_low", "solar_offline"]);
  rules.handleSolarStale("solar-1", "axpert-1", false);
  assert.deepEqual(codes(), ["solar_battery_low"]);
  assert.deepEqual(centre.active().filter(alarm => !alarm.cleared_at).map(alarm => alarm.source.type), ["solar"]);
});

test("the routes: a node posts with the ingest token, an operator reads, the history validates its questions", async () => {
  const running = await startServer();
  try {
    const post = (body: unknown, token?: string) => fetch(`${running.base}/api/v1/solar`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
    });
    assert.equal((await post(inverter())).status, 401);
    assert.equal((await post(inverter(), "x".repeat(32))).status, 401);
    assert.equal((await post({ ...inverter(), mode: "sleeping" }, SECRETS.ARMOR_INGEST_TOKEN)).status, 400);
    for (const message of [inverter(), battery()]) {
      const answer = await post(message, SECRETS.ARMOR_INGEST_TOKEN);
      assert.equal(answer.status, 202, await answer.text());
    }
    assert.equal((await fetch(`${running.base}/api/v1/solar`)).status, 401);
    const cookie = await studioCookie(running.base);
    const list = await (await fetch(`${running.base}/api/v1/solar`, { headers: { cookie } })).json() as { devices: Array<{ device: string; stale: boolean }>; totals: { pv_w: number; soc_percent: number } };
    assert.deepEqual(list.devices.map(d => d.device), ["axpert-1", "us3000-1"]);
    assert.deepEqual([list.totals.pv_w, list.totals.soc_percent], [856, 88]);
    const history = (query: string) => fetch(`${running.base}/api/v1/solar/history${query}`, { headers: { cookie } });
    assert.equal((await history("")).status, 400);
    assert.equal((await history("?node=Solar&device=x")).status, 400);
    assert.equal((await history("?node=solar-1&device=nobody")).status, 404);
    const ok = await (await history("?node=solar-1&device=axpert-1&minutes=99999")).json() as { minutes: number; kind: string; samples: unknown[] };
    assert.deepEqual([ok.kind, ok.minutes, ok.samples.length], ["inverter", 43200, 1]);
    assert.equal((await fetch(`${running.base}/api/v1/solar/history?node=solar-1&device=axpert-1`)).status, 401);
  } finally { await running.stop(); }
});

test("a stack with cells, capacities, a model and cycles is kept whole and its capacities are summed", () => {
  const detailed = battery({
    model: "US3000C", capacity_ah: 125.1, full_capacity_ah: 148, energy_kwh: 6.24, cycles: 340,
    stack: [
      { n: 1, present: true, soc_percent: 88, capacity_ah: 65.1, full_capacity_ah: 74, cycles: 312, cells_v: [3.324, 3.325, 3.323, 3.33, 3.329, 3.326, 3.327, 3.325, 3.324, 3.348, 3.326, 3.325, 3.324, 3.327, 3.326], temperatures_c: [22, 22.5, 23] },
      { n: 2, present: true, capacity_ah: 60, full_capacity_ah: 74, cycles: 340 },
    ],
  });
  const parsed = parseSolarMessage(detailed) as SolarBattery;
  assert.equal(parsed.stack[0].cells_v?.length, 15);
  assert.deepEqual(parsed.stack[0].temperatures_c, [22, 22.5, 23]);
  const store = new SolarStore();
  store.ingest(parsed);
  store.ingest(battery({ device: "us3000-2", capacity_ah: 50, full_capacity_ah: 74, energy_kwh: 2.5 }));
  const totals = store.totals();
  assert.deepEqual([totals.capacity_ah, totals.full_capacity_ah, totals.energy_kwh], [175.1, 222, 8.74]);
  assert.equal(new SolarStore().totals().capacity_ah, null);
  for (const bad of [{ ...detailed, model: "" }, { ...detailed, cycles: 1.5 }, { ...detailed, capacity_ah: -1 }, { ...detailed, stack: [{ n: 1, present: true, cells_v: Array(33).fill(3.3) }] },
    { ...detailed, stack: [{ n: 1, present: true, cells_v: [10.5] }] }, { ...detailed, stack: [{ n: 1, present: true, temperatures_c: Array(9).fill(20) }] }]) {
    assert.throws(() => parseSolarMessage(bad));
  }
  const samples = store.history("solar-1", "us3000-1", 60)?.samples ?? [];
  assert.equal(samples[0].energy_kwh, 6.24);
});

test("an operator declares solar equipment, it waits for its first reading, an example fills it in and a real reading replaces the example", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const json = { "Content-Type": "application/json", cookie };
    const call = (method: string, url: string, body?: unknown, headers: Record<string, string> = json) => fetch(`${running.base}${url}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    assert.equal((await fetch(`${running.base}/api/v1/solar/devices`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
    // declared: it shows as waiting, and the identifier comes from the name
    const created = await call("POST", "/api/v1/solar/devices", { kind: "battery", name: "Baterías del garaje", node_id: "solar-1", model: "pylontech-us3000", connection: "rs485" });
    assert.equal(created.status, 201);
    const registration = await created.json() as { device: string; model: string };
    assert.deepEqual([registration.device, registration.model], ["baterias-del-garaje", "pylontech-us3000"]);
    const before = await (await call("GET", "/api/v1/solar")).json() as { devices: unknown[]; waiting: Array<{ device: string }>; catalog: { battery_models: string[] } };
    assert.deepEqual([before.devices.length, before.waiting.map(item => item.device)], [0, ["baterias-del-garaje"]]);
    assert.ok(before.catalog.battery_models.includes("ant-bms"));
    // the catalogue: the inverter families with the dialect each answers in, the Pylontech models and the ANT-BMS presets (cells x current)
    const catalog = (await (await call("GET", "/api/v1/solar")).json() as { catalog: { inverter_models: string[]; battery_models: string[]; labels: Record<string, string>; inverter_dialects: Record<string, string> } }).catalog;
    assert.ok(catalog.inverter_models.includes("infinisolar-v") && catalog.inverter_models.includes("axpert-mks") && catalog.inverter_models.at(-1) === "other");
    assert.deepEqual([catalog.inverter_dialects["infinisolar-v"], catalog.inverter_dialects["axpert-mks"], catalog.inverter_dialects["revo-vm-iii"], catalog.inverter_dialects.voltronic], ["pi18", "pi30", "revo", "auto"]);
    assert.ok(catalog.battery_models.includes("pylontech-up5000") && catalog.battery_models.includes("pytes-e-box") && catalog.battery_models.includes("ant-bms-16s-100a"));
    assert.ok(catalog.battery_models.filter(model => model.startsWith("ant-bms-")).length >= 90);
    assert.deepEqual([catalog.labels["ant-bms-16s-100a"], catalog.labels["pylontech-force-l2"], catalog.labels["axpert-king"]], ["ANT-BMS 16S · 100 A", "Pylontech Force L2", "Voltronic Axpert King"]);
    // a combination that is not a preset is accepted when it is within the limits, and refused when it is not
    for (const [model, status] of [["ant-bms-13s-80a", 201], ["ant-bms-99s-80a", 400], ["ant-bms-16s-5a", 400], ["constructor", 400], ["ant-bms-16s", 400]] as const) {
      assert.equal((await call("POST", "/api/v1/solar/devices", { kind: "battery", name: `bms ${model}`, node_id: "solar-1", device: `t-${status}-${model.length}`, model })).status, status, model);
    }
    assert.equal((await call("POST", "/api/v1/solar/devices", { kind: "inverter", name: "infini", node_id: "solar-1", device: "infini-1", model: "infinisolar-v" })).status, 201);
    assert.equal((await call("POST", "/api/v1/solar/devices", { kind: "inverter", name: "infini", node_id: "solar-1", device: "infini-2", model: "ant-bms-16s-100a" })).status, 400);
    assert.equal((await call("DELETE", "/api/v1/solar/devices/solar-1/t-201-15")).status, 204);
    assert.equal((await call("DELETE", "/api/v1/solar/devices/solar-1/infini-1")).status, 204);
    // wrong input is refused, and the same node and device cannot change kind
    for (const bad of [{ kind: "toaster", name: "x", node_id: "solar-1" }, { kind: "battery", name: "", node_id: "solar-1" }, { kind: "battery", name: "x", node_id: "Bad Node" }, { kind: "battery", name: "x", node_id: "solar-1", model: "axpert" }]) {
      assert.equal((await call("POST", "/api/v1/solar/devices", bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await call("POST", "/api/v1/solar/devices", { kind: "inverter", name: "x", node_id: "solar-1", device: "baterias-del-garaje" })).status, 409);
    // an example reading: the device leaves the waiting list, is marked as an example, has its cells and capacities, and raises no alarm
    assert.equal((await call("POST", "/api/v1/solar/devices/solar-1/nobody/example")).status, 404);
    assert.equal((await call("POST", "/api/v1/solar/devices/solar-1/baterias-del-garaje/example")).status, 202);
    const after = await (await call("GET", "/api/v1/solar")).json() as { devices: Array<{ example: boolean; registered?: { name: string }; reading: { stack: Array<{ cells_v: number[] }>; capacity_ah: number; full_capacity_ah: number } }>; waiting: unknown[] };
    assert.equal(after.waiting.length, 0);
    assert.deepEqual([after.devices[0].example, after.devices[0].registered?.name, after.devices[0].reading.stack.length, after.devices[0].reading.stack[0].cells_v.length, after.devices[0].reading.full_capacity_ah], [true, "Baterías del garaje", 2, 15, 148]);
    // the example can be taken away to wait for the real readings: the device goes back to the waiting list, still declared; a second try finds nothing
    assert.equal((await call("DELETE", "/api/v1/solar/devices/solar-1/nobody/example")).status, 404);
    assert.equal((await call("DELETE", "/api/v1/solar/devices/solar-1/baterias-del-garaje/example")).status, 204);
    assert.equal((await call("DELETE", "/api/v1/solar/devices/solar-1/baterias-del-garaje/example")).status, 404);
    const waitingAgain = await (await call("GET", "/api/v1/solar")).json() as { devices: unknown[]; waiting: unknown[] };
    assert.deepEqual([waitingAgain.devices.length, waitingAgain.waiting.length], [0, 1]);
    // every example at once, and none that reports for real
    assert.equal((await call("POST", "/api/v1/solar/devices/solar-1/baterias-del-garaje/example")).status, 202);
    assert.deepEqual(await (await call("DELETE", "/api/v1/solar/examples")).json(), { removed: 1 });
    assert.deepEqual(await (await call("DELETE", "/api/v1/solar/examples")).json(), { removed: 0 });
    assert.equal((await call("POST", "/api/v1/solar/devices/solar-1/baterias-del-garaje/example")).status, 202);
    // the first real reading replaces the example
    const real = await fetch(`${running.base}/api/v1/solar`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRETS.ARMOR_INGEST_TOKEN}` }, body: JSON.stringify(battery({ device: "baterias-del-garaje" })) });
    assert.equal(real.status, 202);
    const replaced = await (await call("GET", "/api/v1/solar")).json() as { devices: Array<{ example: boolean }> };
    assert.equal(replaced.devices[0].example, false);
    // removing it forgets the declaration and the reading
    assert.equal((await call("DELETE", "/api/v1/solar/devices/solar-1/baterias-del-garaje")).status, 204);
    assert.equal((await call("DELETE", "/api/v1/solar/devices/solar-1/baterias-del-garaje")).status, 404);
    const gone = await (await call("GET", "/api/v1/solar")).json() as { devices: unknown[]; waiting: unknown[] };
    assert.deepEqual([gone.devices.length, gone.waiting.length], [0, 0]);
  } finally { await running.stop(); }
});

test("the registry survives a restart and ignores a damaged file", () => {
  const directory = tempDir();
  const file = path.join(directory, "solar-devices.json");
  const first = new SolarRegistry(file);
  first.save({ kind: "inverter", name: "Axpert 5 kW", node_id: "solar-1", model: "voltronic", connection: "rs232", notes: "roof" });
  assert.deepEqual(new SolarRegistry(file).list().map(item => [item.device, item.model, item.notes]), [["axpert-5-kw", "voltronic", "roof"]]);
  fs.writeFileSync(file, "{ not json");
  assert.deepEqual(new SolarRegistry(file).list(), []);
  assert.equal(slug("  Ñandú / Casa 2 "), "nandu-casa-2");
});

test("the history survives a restart, reaches back past a day with five-minute averages, and the energy of the days is added up", () => {
  let now = new Date(2026, 9, 10, 10, 0, 0).getTime();
  const store = new SolarStore({ now: () => now, sampleEveryMs: 30_000 });
  store.ingest(inverter({ pv_w: 1000, out_w: 400, battery_v: 50, battery_a: 10 }));
  for (let step = 0; step < 120; step += 1) { now += 30_000; store.ingest(inverter({ pv_w: 1000, out_w: 400, battery_v: 50, battery_a: step < 60 ? 10 : -4 })); }   // an hour: half of it charging, then the same discharging
  store.ingest(battery({ voltage_v: 50, current_a: 2 }));
  const energy = store.energy(1)[0];
  assert.equal(energy.date, "2026-10-10");
  assert.ok(Math.abs(energy.pv_kwh - 1.0) < 0.03, `pv ${energy.pv_kwh}`);            // 1000 W for an hour
  assert.ok(Math.abs(energy.load_kwh - 0.4) < 0.03, `load ${energy.load_kwh}`);
  assert.ok(Math.abs(energy.battery_in_kwh - 0.25) < 0.02 && Math.abs(energy.battery_out_kwh - 0.1) < 0.02, `${energy.battery_in_kwh} ${energy.battery_out_kwh}`);   // from the inverter's own battery figures
  const day = store.history("solar-1", "axpert-1", 1440)!.samples.length;
  const coarse = store.history("solar-1", "axpert-1", 4320)!.samples;
  assert.ok(coarse.length >= 10 && coarse.length < day);                              // five-minute averages: far fewer than the fine samples
  // a restart: a new store reads what the old one wrote and gives it to the device when it reports again
  const saved = JSON.parse(JSON.stringify(store.exportHistory())) as ReturnType<SolarStore["exportHistory"]>;
  const next = new SolarStore({ now: () => now, sampleEveryMs: 30_000 });
  next.importHistory(saved);
  assert.equal(next.history("solar-1", "axpert-1", 60), undefined);                   // not reported yet: nothing to show
  next.ingest(inverter());
  assert.equal(next.history("solar-1", "axpert-1", 1440)!.samples.length, day + 1);
  assert.deepEqual(next.energy(1)[0].date, "2026-10-10");
  next.importHistory({ devices: { "../x/y": { samples: [], coarse: [] } }, energy: { "not-a-date": { pv: 1, load: 1, bin: 1, bout: 1, ibin: 1, ibout: 1 } } });   // a damaged file adds nothing
  assert.equal(next.energy(400).length, 1);
});

test("solar parsing agrees with every shared conformance vector", t => {
  const directory = path.resolve(import.meta.dirname, "..", "..", "ARMOR-COMMON", "conformance");
  for (const kind of ["solar_inverter", "solar_battery"]) {
    const file = path.join(directory, `${kind}.json`);
    if (!fs.existsSync(file)) { assert.ok(!process.env.ARMOR_REQUIRE_SIBLINGS, `${file} is missing`); t.skip("ARMOR-COMMON is not checked out next to this repository"); return; }
    const { vectors } = JSON.parse(fs.readFileSync(file, "utf8")) as { vectors: Array<{ name: string; valid: boolean; payload: unknown }> };
    assert.ok(vectors.length > 20, kind);
    for (const vector of vectors) {
      if (vector.valid) assert.doesNotThrow(() => parseSolarMessage(structuredClone(vector.payload)), `${kind} should accept: ${vector.name}`);
      else assert.throws(() => parseSolarMessage(structuredClone(vector.payload)), `${kind} should reject: ${vector.name}`);
    }
  }
});

test("the levels of the alarms of batteries and inverters are the operator's: cells, temperature, wear, a hot inverter and the charge levels", () => {
  const dir = tempDir();
  const centre = new AlarmCentre({ file: path.join(dir, "alarms.json") });
  let level = { ...ENERGY_ALARM_DEFAULTS };
  const rules = new AlarmRules(centre, () => "disarmed", () => level);
  const codes = () => centre.active().filter(alarm => !alarm.cleared_at).map(alarm => alarm.code).sort();
  const stack = (extra: Partial<SolarBattery> = {}) => battery({ cell_min_v: 3.32, cell_max_v: 3.34, temperature_min_c: 20, temperature_max_c: 28, soc_percent: 80, health_percent: 90, state: "idle", ...extra });
  rules.handleSolar(stack());
  assert.deepEqual(codes(), []);
  rules.handleSolar(stack({ cell_max_v: 3.46 }));                                  // 140 mV apart: over 100
  rules.handleSolar(stack({ cell_max_v: 3.461 }));                                 // seen in a second reading
  assert.deepEqual(codes(), ["solar_cells_unbalanced"]);
  rules.handleSolar(stack({ cell_max_v: 3.39 }));                                  // 70 mV: under 100 but not yet under 80 % of it? it is: 70 < 80
  assert.deepEqual(codes(), []);
  level = { ...level, cell_spread_mv: 50 };                                         // the operator is stricter
  rules.handleSolar(stack({ cell_max_v: 3.39 }));
  rules.handleSolar(stack({ cell_max_v: 3.391 }));
  assert.deepEqual(codes(), ["solar_cells_unbalanced"]);
  level = { ...ENERGY_ALARM_DEFAULTS };
  rules.handleSolar(stack());
  rules.handleSolar(stack({ temperature_max_c: 56 }));
  assert.deepEqual(codes(), ["solar_battery_hot"]);
  rules.handleSolar(stack({ temperature_max_c: 53 }));                             // 2 degrees under the level: a margin of 3 is needed
  assert.deepEqual(codes(), ["solar_battery_hot"]);
  rules.handleSolar(stack({ temperature_max_c: 40 }));
  assert.deepEqual(codes(), []);
  rules.handleSolar(stack({ temperature_min_c: -3, state: "idle" }));              // cold, but not charging: nothing
  assert.deepEqual(codes(), []);
  rules.handleSolar(stack({ temperature_min_c: -3, state: "charging" }));          // charging while frozen
  assert.deepEqual(codes(), ["solar_battery_cold"]);
  rules.handleSolar(stack({ temperature_min_c: -3, state: "idle" }));
  assert.deepEqual(codes(), []);
  rules.handleSolar(stack({ health_percent: 55 }));
  assert.deepEqual(codes(), ["solar_battery_worn"]);
  rules.handleSolar(stack({ health_percent: 62 }));                                // 2 over the level, 5 needed
  assert.deepEqual(codes(), ["solar_battery_worn"]);
  rules.handleSolar(stack({ health_percent: 70 }));
  assert.deepEqual(codes(), []);
  rules.handleSolar(inverter({ heatsink_c: 88 }));
  assert.deepEqual(codes(), ["solar_inverter_hot"]);
  rules.handleSolar(inverter({ heatsink_c: 82 }));
  assert.deepEqual(codes(), ["solar_inverter_hot"]);
  rules.handleSolar(inverter({ heatsink_c: 70 }));
  assert.deepEqual(codes(), []);
  level = { ...level, soc_low: 40, soc_ok: 50 };                                    // the charge levels are the operator's too
  rules.handleSolar(inverter({ battery_percent: 35 }));
  assert.deepEqual(codes(), ["solar_battery_low"]);
  rules.handleSolar(inverter({ battery_percent: 45 }));
  assert.deepEqual(codes(), ["solar_battery_low"]);
  rules.handleSolar(inverter({ battery_percent: 55 }));
  assert.deepEqual(codes(), []);
});

test("the settings of the energy alarms are checked, kept across runs and changed by an operator", async () => {
  assert.deepEqual(parseEnergyAlarmSettings({}), ENERGY_ALARM_DEFAULTS);
  assert.equal(parseEnergyAlarmSettings({ cell_spread_mv: 60 }).cell_spread_mv, 60);
  for (const bad of [null, [], { soc_low: 0 }, { soc_low: 95 }, { soc_low: 50, soc_ok: 40 }, { cell_spread_mv: "100" }, { cell_spread_mv: 5 }, { battery_temp_low_c: 30 }, { colour: 1 }, { health_low_percent: Number.NaN }]) {
    assert.throws(() => parseEnergyAlarmSettings(bad), EnergySettingsInvalid, JSON.stringify(bad));
  }
  const file = path.join(tempDir(), "energy-alarms.json");
  const store = new EnergyAlarmStore(file);
  assert.deepEqual(store.get(), ENERGY_ALARM_DEFAULTS);
  store.set({ soc_low: 25, soc_ok: 35 });
  assert.equal(new EnergyAlarmStore(file).get().soc_low, 25);                      // read back by the next run
  fs.writeFileSync(file, "not json");
  assert.deepEqual(new EnergyAlarmStore(file).get(), ENERGY_ALARM_DEFAULTS);        // a damaged file: the defaults

  const running = await startServer();
  try {
    assert.equal((await fetch(`${running.base}/api/v1/solar/alarms`)).status, 401);
    const cookie = await studioCookie(running.base);
    const put = (body: unknown) => fetch(`${running.base}/api/v1/solar/alarms`, { method: "PUT", headers: { "Content-Type": "application/json", cookie }, body: JSON.stringify(body) });
    assert.equal((await put({ soc_low: 0 })).status, 400);
    const ok = await put({ soc_low: 30, soc_ok: 40, cell_spread_mv: 80 });
    assert.equal(ok.status, 200);
    const read = await (await fetch(`${running.base}/api/v1/solar/alarms`, { headers: { cookie } })).json() as { settings: { soc_low: number; cell_spread_mv: number; heatsink_high_c: number }; defaults: { soc_low: number } };
    assert.deepEqual([read.settings.soc_low, read.settings.cell_spread_mv, read.settings.heatsink_high_c, read.defaults.soc_low], [30, 80, 85, 20]);
  } finally { await running.stop(); }
});

test("an inverter may say that its warnings are unknown, and only with a boolean", () => {
  const known = parseSolarMessage(JSON.parse(JSON.stringify(inverter({ warnings_known: false }))));
  assert.equal((known as SolarInverter).warnings_known, false);
  assert.throws(() => parseSolarMessage(JSON.parse(JSON.stringify({ ...inverter(), warnings_known: "no" }))), /warnings_known/);
});

// Three sockets of Pylontech batteries with eight batteries in all, of 15 cells each: what each socket says is what its node adds up, with the batteries that say less than the others.
const pylon = (device: string, count: number, soc: number, silent: number[] = []): SolarBattery => {
  const stack = Array.from({ length: count }, (_, index) => ({
    n: index + 1, present: true, soc_percent: soc, voltage_v: 49.5, current_a: -1, cells_v: Array.from({ length: 15 }, () => 3.3), full_capacity_ah: 50, ...(silent.includes(index + 1) ? {} : { capacity_ah: 50 * soc / 100 }),
  }));
  const said = stack.reduce((sum, module) => sum + (module.capacity_ah ?? 0), 0);   // what the node adds up: only the batteries that say it
  return battery({ device, modules: count, stack, soc_percent: soc, voltage_v: 49.5, current_a: -count, capacity_ah: said, full_capacity_ah: 50 * count, energy_kwh: Math.round(said * 49.5 / 10) / 100 });
};

test("several sockets of Pylontech batteries add up battery by battery, and the charge is weighted by what each socket holds", () => {
  const store = new SolarStore();
  store.ingest(pylon("bank-a", 1, 100));
  store.ingest(pylon("bank-b", 3, 60, [2]));
  store.ingest(pylon("bank-c", 4, 40));
  const totals = store.totals();
  assert.equal(totals.batteries, 3);                                    // the sockets
  assert.equal(totals.full_capacity_ah, 400);                           // eight batteries of 50 Ah
  assert.equal(totals.capacity_ah, 220);                                // 50 + 3 * 30 + 4 * 20, with the battery that only says its percentage
  assert.equal(totals.soc_percent, 55);                                 // 220 of 400, not the mean of the three sockets (67)
  assert.equal(totals.energy_kwh, 10.9);
  assert.equal(totals.battery_w, Math.round(49.5 * -8));
});

// Packs in which only some batteries have said their sheet (`info`): 2 of 8 and 7 of 8. The node adds up the ones that did, or, a newer one, leaves the total out or estimates it.
const sheets = (device: string, withSheet: number[], total: "partial" | "none" | "estimated", other: Record<string, unknown> = {}): SolarBattery => {
  const stack = Array.from({ length: 8 }, (_, index) => ({
    n: index + 1, present: true, soc_percent: 100, capacity_ah: 50, ...(withSheet.includes(index + 1) ? { model: "US2000C", full_capacity_ah: 50 } : {}), ...(index === 7 ? other : {}),
  }));
  const full = total === "partial" ? { full_capacity_ah: 50 * withSheet.length } : total === "estimated" ? { full_capacity_ah: 400 } : {};
  const reading = battery({ device, modules: 8, stack, soc_percent: 100, voltage_v: 50, current_a: 0, capacity_ah: 400, energy_kwh: 20, model: "US2000C", ...full });
  if (total === "none") delete (reading as { full_capacity_ah?: number }).full_capacity_ah;
  return reading;
};

test("a stack in which some batteries have not said their capacity counts them as the others when they are all alike", () => {
  for (const total of ["partial", "none", "estimated"] as const) {
    const store = new SolarStore();
    store.ingest(sheets("bank-a", [1, 2], total));
    store.ingest(sheets("bank-b", [1, 2, 3, 4, 5, 6, 8], total));
    const totals = store.totals();
    assert.deepEqual([totals.capacity_ah, totals.full_capacity_ah, totals.energy_kwh], [800, 800, 40], total);
  }
  // another capacity or another model among the batteries: nothing is assumed, only the ones that said it are added up
  for (const other of [{ model: "US3000C" }, { full_capacity_ah: 74 }]) {
    const reading = sheets("bank-a", [1, 2], "none", other);
    const held = stackCapacity(reading);
    assert.equal(held.full_capacity_ah, "full_capacity_ah" in other ? 174 : 100);
  }
});

test("an example stays out of the totals while a real stack reports, and a parallel system counts its output once", () => {
  const store = new SolarStore();
  store.ingest(pylon("bank-a", 2, 50));
  store.ingest(pylon("bank-x", 8, 90), { example: true });
  assert.deepEqual([store.totals().batteries, store.totals().full_capacity_ah, store.totals().soc_percent], [1, 100, 50]);
  const units = [{ unit: 0, mode: "line" as const, serial: "92000000000001" }, { unit: 1, mode: "line" as const, serial: "92000000000002" }];
  store.ingest(inverter({ units, total_out_w: 900, out_w: 450 }));
  store.ingest(inverter({ device: "axpert-2", units, total_out_w: 900, out_w: 450 }));
  assert.equal(store.totals().load_w, 900);
});

// Ten modules with every detail a node reads and a hundred cells balancing at once (and the largest stack the contract names): the whole message was refused when the cells balancing could not pass 64.
test("a large stack with many cells balancing is taken whole, over MQTT and over HTTP", async () => {
  const stack = (modules: number) => Array.from({ length: modules }, (_, index) => ({
    n: index + 1, present: true, model: "US3000C", state: "Charge", voltage_v: 51.2, current_a: 90.5, temperature_c: 24.5, soc_percent: 93,
    cells_v: Array.from({ length: 16 }, () => 3.456), soh_counts: Array.from({ length: 16 }, () => 0), soh_abnormal: [], capacity_ah: 68.82, full_capacity_ah: 74, cycles: 120, health_percent: 100,
    cell_count: 16, serial: `TEST00000000${String(index).padStart(4, "0")}`, board: "NF4.E2", chip: "newer" as const, specification: "48V/74AH",
    counters: Object.fromEntries(Array.from({ length: 44 }, (_, counter) => [`counter_${counter}_times`, 1234567])),
    last_event: { index: 4000, time: "26-01-01 12:00:00", voltage_v: 51.2, current_a: 9.5, temperature_c: 24.5, percent: 93, base_state: "Charge", voltage_state: "Normal", current_state: "Normal", temperature_state: "Normal", coulomb_state: "Normal", power_events: "0x0", battery_events: "0x4 BVNOR", system_fault: "0x0" },
  }));
  const large = (modules: number, balancing: number) => battery({ device: `bank-${modules}`, modules, balancing, current_a: modules * 90.5, state: "charging", stack: stack(modules) });
  const messages = [large(10, 100), large(16, 256)];

  const store = new SolarStore();
  const refused: string[] = [];
  const routes: RouteTable = [{ subscribe: ["armor/solar/+/+/state"], named: solarTopic, parse: parseSolarMessage, fallback: "invalid solar payload",
    matches: (message: ReturnType<typeof parseSolarMessage>, named: [string, string]) => message.node_id === named[0] && message.device === named[1], apply: message => store.ingest(message) }];
  for (const message of messages) routeMessage(routes, new IngestLog(), (_topic, _raw, error) => refused.push(String(error)), `armor/solar/solar-1/${message.device}/state`, Buffer.from(JSON.stringify(message)));
  assert.deepEqual(refused, []);
  assert.deepEqual(store.list().map(view => view.reading.kind === "battery" ? [view.reading.modules, view.reading.balancing, view.reading.stack.length] : []).sort((a, b) => a[0]! - b[0]!), [[10, 100, 10], [16, 256, 16]]);

  const running = await startServer();
  try {
    for (const message of messages) {
      const answer = await fetch(`${running.base}/api/v1/solar`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${SECRETS.ARMOR_INGEST_TOKEN}` }, body: JSON.stringify(message) });
      assert.equal(answer.status, 202, await answer.text());
    }
    const cookie = await studioCookie(running.base);
    const list = await (await fetch(`${running.base}/api/v1/solar`, { headers: { cookie } })).json() as { devices: Array<{ device: string; reading: { balancing?: number } }> };
    assert.deepEqual(list.devices.map(view => [view.device, view.reading.balancing]), [["bank-10", 100], ["bank-16", 256]]);
  } finally { await running.stop(); }
});
