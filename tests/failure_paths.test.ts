// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// What happens when things go wrong in a real house: a damaged file, a power cut, a camera that goes mute, a clock that jumps, a phone that stops reporting, a device that does not answer.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createServer, connect, type Socket } from "node:net";
import path from "node:path";
import test from "node:test";
import { AlarmZoneFeed, ZoneFeedSigner } from "../src/alarm_zone_feed.js";
import { parseCameraInput } from "../src/cameras/model.js";
import { ArmProfileStore } from "../src/arm_profiles.js";
import { createAuditLog } from "../src/audit.js";
import { AutomationEngine, REVERSAL_RETRY_MS, type Action } from "../src/automations.js";
import { BackupService } from "../src/backup.js";
import { CaptureOnDetect } from "../src/capture_on_detect.js";
import type { Device } from "../src/devices/registry.js";
import { auditBetween, buildIncident, verifyIncident } from "../src/incident_export.js";
import { LoadShedding } from "../src/load_shedding.js";
import { EvidenceLibrary } from "../src/media/evidence.js";
import { RelayManager } from "../src/media/relay.js";
import { stampOf } from "../src/mqtt.js";
import { attachCommandLinks, buildRoutes } from "../src/mqtt_routes.js";
import { routeMessage, type RouteTable } from "../src/mqtt_router.js";
import { PanelRegistry } from "../src/node_panel_proxy.js";
import { NoticeStore } from "../src/notices.js";
import { PresenceStore, PRESENCE_FRESH_MS } from "../src/presence.js";
import { remoteMayUseAdminRoute } from "../src/remote_admin_gate.js";
import { SolarStore } from "../src/solar.js";
import { ArmorStore } from "../src/store.js";
import { SECRETS, startServer, studioCookie, tempDir, type Running } from "./helpers.js";

const json = { "Content-Type": "application/json" };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const call = async (running: Running, cookie: string, method: string, route: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const response = await fetch(`${running.base}${route}`, { method, headers: { ...json, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, unknown> };
};
async function signedIn(running: Running, admin: string, name: string, role: string): Promise<string> {
  assert.equal((await call(running, admin, "POST", "/api/v1/users", { username: name, password: `${name}-password-123`, role })).status, 201);
  const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username: name, password: `${name}-password-123` }) });
  return (login.headers.getSetCookie()[0] ?? "").split(";")[0];
}

test("every settings file that cannot be read is kept aside, not written over with the defaults", () => {
  const dir = tempDir();
  const cases: Array<[string, (file: string) => unknown]> = [
    ["arm-profiles.json", file => new ArmProfileStore(file)],
    ["alarm-zone-links.json", file => new AlarmZoneFeed(file, { publish: () => undefined, devices: () => [] })],
    ["backup.json", () => new BackupService({ dataDir: dir, stateDir: dir })],
    ["load-shedding.json", file => new LoadShedding({ file, enabled: () => false, gridW: () => null, device: () => undefined, command: async () => undefined })],
    ["presence.json", file => new PresenceStore(file)],
    ["capture-on-detect.json", file => new CaptureOnDetect({ file } as ConstructorParameters<typeof CaptureOnDetect>[0])],
    ["notice-settings.json", file => new NoticeStore(file)],
    ["node_panels.json", file => new PanelRegistry(file)],
  ];
  for (const [name, load] of cases) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "{ cut");
    load(file);
    assert.equal(fs.existsSync(`${file}.damaged`), true, name);
    assert.equal(fs.readFileSync(`${file}.damaged`, "utf8"), "{ cut", name);
    assert.equal(fs.existsSync(file), false, name);
  }
});

test("the arming modes and a file that is JSON but not what it should be are kept aside too", async () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "arming-modes.json"), "{ \"modes\": 5 }");
  fs.writeFileSync(path.join(dir, "backup-key.json"), "{ \"salt\": \"x\" }");
  const running = await startServer({ ARMOR_DATA_DIR: dir });
  try {
    assert.equal(fs.readFileSync(path.join(dir, "arming-modes.json.damaged"), "utf8"), "{ \"modes\": 5 }");
    assert.equal(fs.existsSync(path.join(dir, "backup-key.json.damaged")), true);
  } finally { await running.stop(); }
});

test("a cause taken off the list while it goes on is news again after a disarm and a new arming", async () => {
  const running = await startServer();
  try {
    const { devices, alarms, store } = running.app.context;
    devices.create({ id: "front-door", name: "Front door", kind: "door" });
    devices.applyState("front-door", { open: true });
    const open = () => alarms.active().filter(alarm => alarm.source.id === "front-door" && !alarm.cleared_at);
    store.arm("armed");
    assert.equal(open().length, 1);
    alarms.remove(open()[0]!.id);
    assert.equal(open().length, 0);
    store.arm("disarmed");
    store.arm("armed");
    assert.equal(open().length, 1, "the door is still open: it is said again");
  } finally { await running.stop(); }
});

test("load shedding leaves alone a load that is already off or has not said, and never switches it on", async () => {
  const states: Record<string, boolean | undefined> = { heater: false, boiler: undefined, washer: true };
  const calls: string[] = [];
  let clock = 1_000_000, grid = 6000;
  const service = new LoadShedding({
    file: path.join(tempDir(), "load-shedding.json"), enabled: () => true, now: () => clock, gridW: () => grid,
    device: id => ({ exists: true, critical: false, ...(states[id] === undefined ? {} : { on: states[id] }) }),
    command: async (id, command) => { calls.push(`${id}=${command}`); states[id] = command === "on"; },
  });
  service.configure({ limit_w: 4000, restore_w: 3000, hold_s: 30, step_s: 20, loads: ["heater", "boiler", "washer"] });
  const run = async (seconds: number) => { for (let index = 0; index < seconds; index += 1) { clock += 1000; await service.tick(); } };
  await run(120);
  assert.deepEqual(calls, ["washer=off"]);
  grid = 100;
  await run(200);
  assert.deepEqual(calls, ["washer=off", "washer=on"]);
});

test("a switch-back that fails is kept and tried again until it works", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const file = path.join(tempDir(), "automations.json");
  const ran: string[] = [];
  let broken = true;
  const engine = new AutomationEngine({
    file, mode: () => "disarmed", run: async (action: Action) => { if (action.type !== "device") return; if (broken && action.command === "off") throw new Error("no broker"); ran.push(`${action.device_id}=${action.command}`); },
  });
  const settle = async () => { for (let index = 0; index < 10; index += 1) await new Promise(resolve => setImmediate(resolve)); };
  const pending = () => { engine.flush(); return (JSON.parse(fs.readFileSync(file, "utf8")) as { pending: unknown[] }).pending.length; };
  engine.create({ name: "siren", enabled: true, trigger: { type: "mode", mode: "armed" }, when_mode: "any", actions: [{ type: "device", device_id: "siren-1", command: "on", for_s: 1 }] });
  engine.handleMode("armed");
  await settle();
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(pending(), 1, "it failed: still to be done");
  broken = false;
  t.mock.timers.tick(REVERSAL_RETRY_MS[0]!);
  await settle();
  assert.deepEqual(ran, ["siren-1=on", "siren-1=off"]);
  assert.equal(pending(), 0);
  engine.close();
});

test("a person whose last word was home and then went silent is not counted as away", () => {
  let now = 1_000_000_000;
  const presence = new PresenceStore(path.join(tempDir(), "presence.json"), () => now);
  presence.set("ana", "home");
  presence.set("luis", "home");
  now += PRESENCE_FRESH_MS + 1;
  presence.set("luis", "away");
  assert.equal(presence.sum(), "unknown", "Ana may well be at home");
  presence.set("ana", "away");
  assert.equal(presence.sum(), "everyone_away");
  now += PRESENCE_FRESH_MS + 1;
  presence.set("luis", "away");
  assert.equal(presence.sum(), "everyone_away", "an old 'away' says nothing against it");
});

test("a radar intrusion at an entry is not told outside before its delay ends, and a disarm in time tells nobody", async () => {
  const running = await startServer({ ARMOR_ALERT_DWELL_MS: "0" });
  try {
    const { context } = running.app;
    const told: string[] = [];
    context.notifier.notify = (event => { told.push(event.type === "alert" ? `alert:${event.to}` : event.type); }) as typeof context.notifier.notify;
    const cookie = await studioCookie(running.base);
    await call(running, cookie, "PUT", "/api/v1/alarm/modes", { modes: { away: {}, home: { defends: ["node:garden"], entry: ["node:garden"], entry_delay_s: 60 }, night: {} } });
    await call(running, cookie, "PUT", "/api/v1/security/settings", { "alarm.arming_modes": true });
    await call(running, cookie, "POST", "/api/v1/mode", { mode: "home", confirm_unassigned: true });
    const response = await fetch(`${running.base}/api/v1/telemetry`, { method: "POST", headers: { ...json, Authorization: `Bearer ${SECRETS.ARMOR_INGEST_TOKEN}` },
      body: JSON.stringify({ node_id: "garden", timestamp_ms: Date.now(), lux: 100, targets: [1, 2, 3, 4].map(track_id => ({ sensor_id: 1, track_id, x_mm: 1000, y_mm: 1000, speed_mm_s: 0 })) }) });
    assert.equal(response.status, 202);
    await pause(100);
    assert.equal(context.store.snapshot().nodes.garden?.alert_level, "high", "the radar did see an intruder");
    await call(running, cookie, "POST", "/api/v1/mode", { mode: "disarmed" });
    assert.deepEqual(told.filter(item => item === "alert:high" || item === "alarm"), []);
  } finally { await running.stop(); }
});

class MuteProcess extends EventEmitter {
  stdout = new EventEmitter(); stderr = new EventEmitter(); stdin = { writable: true, write: () => true };
  killed: string[] = [];
  kill(signal: string = "SIGTERM") { this.killed.push(signal); setImmediate(() => this.emit("close", null)); return true; }
}
const mute = { id: "cam-1", name: "x", host: "127.0.0.1", snapshotUrl: "", rtspPath: "live", onvifPort: 80, rtspPort: 1, secrets: { username: "u", password: "p" } };

test("a camera that goes mute without closing ends its recording, which is kept, and its live picture", async () => {
  const processes: MuteProcess[] = [];
  const spawn = ((_program: string, args: string[]) => { const child = new MuteProcess(); processes.push(child); const output = args[args.length - 1]!; if (output.endsWith(".part.mp4")) setTimeout(() => fs.writeFileSync(output, Buffer.alloc(9000, 1)), 10); return child; }) as never;
  const library = new EvidenceLibrary({ root: path.join(tempDir(), "media"), ffmpegPath: "ffmpeg", spawn, maxBytes: 1e9, retentionMs: 0, stallMs: 150 });
  await library.startRecording(mute);
  await pause(700);
  assert.equal(library.isRecording("cam-1"), false);
  assert.deepEqual(processes[0]!.killed, ["SIGKILL"]);
  assert.equal(((await library.list()) as Array<{ kind: string }>).filter(item => item.kind === "recording").length, 1);

  const relays = new RelayManager({ ffmpegPath: "ffmpeg", maxRelays: 1, spawn, stallMs: 150 });
  let ended = false;
  relays.attach(mute, { write: () => true, end: () => { ended = true; }, writableEnded: false, writableNeedDrain: false } as never);
  await pause(700);
  assert.deepEqual(processes[1]!.killed, ["SIGKILL"]);
  assert.equal(ended, true, "the viewer is let go, to connect again");
});

test("a large incident document can be checked", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const answer = await call(running, cookie, "POST", "/api/v1/admin/incident/verify", { filler: "x".repeat(200_000) });
    assert.equal(answer.status, 200);
    assert.equal(answer.body.genuine, false);
  } finally { await running.stop(); }
});

test("an automation that switches a circuit is not enabled, run or deleted by an operator, and one cannot be prepared for a device nobody knows", async () => {
  const running = await startServer();
  try {
    const admin = await studioCookie(running.base);
    running.app.context.devices.create({ id: "pump", name: "Well pump", kind: "smart_plug", risk: "critical" });
    const made = await call(running, admin, "POST", "/api/v1/automations", { name: "open", enabled: false, trigger: { type: "mode", mode: "disarmed" }, when_mode: "any", actions: [{ type: "device", device_id: "pump", command: "off" }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = made.body.id as string, operator = await signedIn(running, admin, "guard", "operator");
    for (const [method, route, body] of [["PATCH", `/api/v1/automations/${id}`, { enabled: true }], ["PATCH", `/api/v1/automations/${id}`, { actions: [{ type: "notify" }] }], ["POST", `/api/v1/automations/${id}/run`, {}], ["DELETE", `/api/v1/automations/${id}`, undefined]] as const) {
      const answer = await call(running, operator, method, route, body);
      assert.deepEqual([answer.status, answer.body.code], [403, "admin_required"], `${method} ${route}`);
    }
    const later = await call(running, operator, "POST", "/api/v1/automations", { name: "later", trigger: { type: "mode", mode: "armed" }, when_mode: "any", actions: [{ type: "device", device_id: "not-yet", command: "on" }] });
    assert.equal(later.status, 403);
  } finally { await running.stop(); }
});

test("renaming your own account takes your notice level and your phones with you", async () => {
  const running = await startServer();
  try {
    const admin = await studioCookie(running.base), guard = await signedIn(running, admin, "guard", "operator");
    const { context } = running.app;
    context.notices.setUserMin("guard", 7);
    const moved: string[] = [];
    context.fcmDevices.rename = ((from: string, to: string) => { moved.push(`${from}>${to}`); }) as typeof context.fcmDevices.rename;
    assert.equal((await call(running, guard, "PATCH", "/api/v1/account", { username: "keeper", currentPassword: "guard-password-123" })).status, 200);
    assert.deepEqual(moved, ["guard>keeper"]);
    assert.equal(context.notices.userMin("keeper"), 7);
    assert.equal(context.notices.userMin("guard"), undefined);
  } finally { await running.stop(); }
});

test("a clock that runs ahead neither dates what it says nor shuts the node out afterwards", () => {
  const now = Date.now();
  assert.equal(stampOf(now + 3_600_000, now), now);
  assert.equal(stampOf(now + 1_000, now), now + 1_000);
  let clock = now + 3_600_000;
  const store = new ArmorStore(undefined, { now: () => clock });
  const say = (timestamp_ms: number, lux: number) => store.telemetry({ node_id: "garden", timestamp_ms, lux, targets: [] } as never);
  say(clock, 1);
  clock = now;   // what was kept is an hour ahead of this
  say(now, 2);
  assert.equal(store.snapshot().nodes.garden?.lux, 2);
});

test("the paths found for a camera are not written over one that changed meanwhile", async () => {
  // The camera answers only once the test says so: the change happens while the search is running.
  let open: () => void = () => undefined, asked: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { open = resolve; }), reached = new Promise<void>(resolve => { asked = resolve; });
  const sockets: Socket[] = [];
  const server = createServer(socket => {
    sockets.push(socket);
    socket.on("error", () => undefined);
    socket.on("data", () => { asked(); void gate.then(() => { if (!socket.destroyed) socket.write("RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n"); }); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const port = (server.address() as { port: number }).port;
    const camera = { id: "cam-1", name: "Gate", host: "127.0.0.1", username: "admin", password: "first-password", rtspPath: "live", onvifPort: 80, rtspPort: port };
    assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "devices.allow_loopback": true })).status, 200);
    running.app.context.vault.save(parseCameraInput(camera)!);
    const looking = call(running, cookie, "POST", "/api/v1/cameras/cam-1/discover-rtsp", {});
    await reached;
    assert.equal((await call(running, cookie, "DELETE", "/api/v1/cameras/cam-1")).status, 204);
    open();
    const answer = await looking;
    assert.deepEqual([answer.status, answer.body.code], [409, "camera_changed"]);
    assert.equal(running.app.context.vault.get("cam-1"), undefined, "a removed camera stays removed");
  } finally {
    await running.stop();
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

test("the load of a parallel system is added to the energy of the day once, by what the system says", () => {
  let clock = Date.parse("2026-03-01T10:00:00Z");
  const solar = new SolarStore({ now: () => clock });
  const port = (device: string) => ({ kind: "inverter", node_id: "roof", device, timestamp_ms: clock, mode: "line", grid_v: 230, grid_hz: 50, out_v: 230, out_hz: 50, out_va: 300, out_w: 300, total_out_w: 1000, load_percent: 10,
    battery_v: 52, battery_a: 0, battery_percent: 50, pv_v: 0, pv_a: 0, pv_w: 0, temperature_c: 30, warnings: [], units: [{ serial: "unit-1" }, { serial: "unit-2" }] }) as never;
  for (let minute = 0; minute <= 60; minute += 1) { solar.ingest(port("port-a")); solar.ingest(port("port-b")); clock += 60_000; }
  const [day] = solar.energy(1);
  assert.ok(Math.abs(day!.load_kwh - 1) < 0.05, `one hour of 1000 W, not ${day!.load_kwh}`);
});

test("the token of a node is a secret: a session from outside proves itself again, and a restricted policy does not give it out", async () => {
  assert.equal(remoteMayUseAdminRoute("operate", "GET", "/api/v1/admin/nodes/:id/token"), false);
  const running = await startServer({ ARMOR_LOCAL_NETWORKS: "10.99.0.0/16" });
  try {
    const cookie = await studioCookie(running.base);
    const answer = await call(running, cookie, "GET", "/api/v1/admin/nodes/radar-1/token");
    assert.deepEqual([answer.status, answer.body.code], [403, "elevation_required"]);
  } finally { await running.stop(); }
});

/** The status line of the answer to a WebSocket upgrade, or "" when the connection is just closed. */
const upgrade = (running: Running, route: string): Promise<string> => new Promise(resolve => {
  const port = Number(new URL(running.base).port);
  let got = "";
  const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${route} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nAuthorization: Bearer ${SECRETS.ARMOR_CONTROL_TOKEN}\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
  const done = () => { socket.destroy(); resolve(got.split("\r\n")[0] ?? ""); };
  socket.on("data", chunk => { got += chunk.toString("latin1"); if (got.includes("\r\n\r\n")) done(); });
  socket.on("close", done);
  socket.on("error", done);
});

test("the live socket is gated from outside the house like every request", async () => {
  const outside = await startServer({ ARMOR_HOST: "0.0.0.0", ARMOR_LOCAL_NETWORKS: "10.99.0.0/24" });
  try { assert.equal(await upgrade(outside, "/api/v1/events"), ""); } finally { await outside.stop(); }
  const inside = await startServer({ ARMOR_HOST: "0.0.0.0", ARMOR_LOCAL_NETWORKS: "127.0.0.0/8" });
  try { assert.match(await upgrade(inside, "/api/v1/events"), / 101 /); } finally { await inside.stop(); }
});

test("the number of the zone messages does not go back after a restart with the clock behind", () => {
  const file = path.join(tempDir(), "links.json");
  const sent: number[] = [];
  let clock = 1_700_000_000_000;
  const signer = new ZoneFeedSigner(path.join(path.dirname(file), "zone-feed.key"));
  const feed = () => new AlarmZoneFeed(file, { publish: (topic, payload) => { if (topic.endsWith("/zigbee")) sent.push((JSON.parse(payload) as { seq: number }).seq); },
    devices: () => [{ id: "d1", kind: "door", online: true, state: { open: true } } as unknown as Device], now: () => clock, signer: () => signer });
  const first = feed();
  first.set([{ device_id: "d1", node_id: "alarm-1", zone_id: "z1" }]);
  clock += 5_000; first.refresh();
  clock -= 3 * 3_600_000;
  feed().refresh();
  assert.ok(sent.at(-1)! > Math.max(...sent.slice(0, -1)), sent.join(" "));
});

test("a half line left by a power cut loses only itself, and is counted", async () => {
  const dir = tempDir(), file = path.join(dir, "audit.log");
  fs.writeFileSync(file, `{"at":"2026-03-01T10:00:00.000Z","action":"a","outcome":"allowed"}\n{"at":"2026-03-01T10:00:01`);
  createAuditLog(dir, () => undefined, () => new Date("2026-03-01T10:00:02Z")).record({ action: "after.cut", outcome: "allowed" });
  const trail = auditBetween(dir, Date.parse("2026-03-01T09:00:00Z"), Date.parse("2026-03-01T11:00:00Z"));
  assert.deepEqual(trail.lines.map(line => line.action), ["a", "after.cut"]);
  assert.equal(trail.unreadable, 1);
  const document = buildIncident("secret", { fromMs: 0, toMs: 1, events: [], eventsTruncated: false, audit: trail, files: [], filesTruncated: false });
  assert.equal(document.audit_unreadable, 1);
  assert.equal(verifyIncident(["secret"], JSON.parse(JSON.stringify(document))), true);
  const running = await startServer({ ARMOR_DATA_DIR: dir });
  try {
    const answer = await call(running, await studioCookie(running.base), "GET", "/api/v1/audit");
    assert.equal(answer.body.unreadable, 1);
  } finally { await running.stop(); }
});

/** A context whose every method only writes down that it was called. */
function recording(calls: string[], name = "context"): never {
  const target = function () { /* a stand-in */ };
  return new Proxy(target, {
    get: (_target, key) => (key === "then" || typeof key !== "string" ? undefined : recording(calls, `${name}.${key}`)),
    set: () => true,
    apply: () => { calls.push(name); return false; },
  }) as never;
}

test("every row of the broker table takes the message of its own node, refuses one that names another and listens on a topic of its own", () => {
  const calls: string[] = [], rejected: string[] = [];
  const routes: RouteTable = buildRoutes(recording(calls));
  assert.equal(routes.length, 16);
  assert.equal(new Set(routes.flatMap(route => route.subscribe)).size, routes.length, "no two rows listen to the same");
  const log = { ok: () => undefined, rejected: () => undefined } as never;
  for (const route of routes) {
    const topic = route.subscribe[0]!.replace("+", "node-1").replace("+", "dev-1");
    // the bodies are read by the parsers of each kind, tested on their own: here the table is what is tried
    const table: RouteTable = routes.map(item => ({ ...item, parse: (body: unknown) => body, ...(item === route ? { intercept: undefined } : {}) }));
    const send = (node: string) => { calls.length = 0; routeMessage(table, log, name => { rejected.push(name); }, topic, Buffer.from(JSON.stringify({ node_id: node, device: "dev-1", timestamp_ms: 1 }))); return calls.filter(name => !name.endsWith(".isOwn")); };
    rejected.length = 0;
    assert.equal(send("node-1").length, 1, `${topic} is applied`);
    assert.deepEqual(rejected, []);
    assert.deepEqual(send("node-2"), [], `${topic} names another node`);
    assert.deepEqual(rejected, [topic]);
  }
});

test("the copy of an alarm state this server published itself is not taken again", () => {
  const applied: string[] = [];
  const routes = buildRoutes({ alarmStateSigner: { isOwn: () => true }, alarmNodes: { ingest: () => { applied.push("state"); } } } as never);
  const route = routes.find(item => item.subscribe[0] === "armor/alarm/+/state")!;
  assert.equal(routeMessage([route], { ok: () => undefined, rejected: () => undefined } as never, () => undefined, "armor/alarm/node-1/state", Buffer.from("{}")), true);
  assert.deepEqual(applied, []);
});

test("an order to a node is sent once, never retained, and refused while the broker is away", () => {
  const sent: Array<[string, unknown]> = [];
  const context = { switchLink: {}, alarmLink: {}, controlLink: {}, batteryLink: {} } as Record<string, { publish?: (topic: string, payload: string) => void }>;
  const mqtt = { connected: true, publish: (topic: string, _payload: string, options: unknown) => { sent.push([topic, options]); } };
  attachCommandLinks(context as never, mqtt as never);
  for (const [name, link] of Object.entries(context)) link.publish!(`armor/${name}`, "{}");
  assert.deepEqual(sent.map(([, options]) => options), Array.from({ length: 4 }, () => ({ qos: 0, retain: false })));
  mqtt.connected = false;
  for (const link of Object.values(context)) assert.throws(() => link.publish!("armor/x", "{}"), /not connected/);
  assert.equal(sent.length, 4);
});

test("the siren is silenced with the right PIN of the user, and the order reaches the panel", async () => {
  const running = await startServer({ ARMOR_ALARM_COMMANDS: "1", ARMOR_DISARM_PIN: "required" });
  try {
    const cookie = await studioCookie(running.base);
    const sent: string[] = [];
    running.app.context.alarmLink.publish = topic => { sent.push(topic); };
    const state = await fetch(`${running.base}/api/v1/alarm/state`, { method: "POST", headers: { ...json, Authorization: `Bearer ${SECRETS.ARMOR_INGEST_TOKEN}` },
      body: JSON.stringify({ kind: "alarm", node_id: "alarm-1", timestamp_ms: Date.now(), phase: "alarm", mode: "away", siren: true, locked_out: false, commands_enabled: true, zones: [], open_zones: [], events: [] }) });
    assert.equal(state.status, 202);
    const me = ((await call(running, cookie, "GET", "/api/v1/users")).body.users as Array<{ id: string; current: boolean }>).find(user => user.current)!.id;
    assert.equal((await call(running, cookie, "PUT", `/api/v1/users/${me}/pin`, { pin: "2468", duress_pin: "" })).status, 200);
    const answer = await call(running, cookie, "POST", "/api/v1/alarm/command", { node: "alarm-1", action: "silence", pin: "2468" });
    assert.equal(answer.status, 202, JSON.stringify(answer.body));
    assert.deepEqual(sent.filter(topic => topic.endsWith("/command")), ["armor/alarm/alarm-1/command"]);
  } finally { await running.stop(); }
});

test("a second opening within the entry delay does not put the alarm off", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const { devices, alarmRules, alarms } = running.app.context;
    devices.create({ id: "front-door", name: "Front door", kind: "door" });
    await call(running, cookie, "PUT", "/api/v1/alarm/modes", { modes: { away: {}, home: { defends: ["device:front-door"], entry: ["device:front-door"], entry_delay_s: 1 }, night: {} } });
    await call(running, cookie, "PUT", "/api/v1/security/settings", { "alarm.arming_modes": true });
    await call(running, cookie, "POST", "/api/v1/mode", { mode: "home" });
    const swing = () => { for (const open of [true, false]) { const change = devices.applyState("front-door", { open }); if (change) alarmRules.handleDevice(change); } };
    swing(); await pause(700); swing(); await pause(700);
    assert.equal(alarms.active().filter(alarm => alarm.source.id === "front-door").length, 1, "the first wait ended 1 s after the first opening");
  } finally { await running.stop(); }
});
