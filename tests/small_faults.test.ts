// Small faults of real use: a restart in the middle of an entry delay, times of the house, addresses with an interface, a camera that moves but does not answer, loads that cannot be
// released, a disk that does not write, the limits of the live channel and the traces of who did what.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { alertText } from "../src/alert_text.js";
import { PtzController } from "../src/cameras/ptz.js";
import type { CameraConnection } from "../src/cameras/model.js";
import { MAX_STOPPED_H } from "../src/energy_balance.js";
import { LoadShedding } from "../src/load_shedding.js";
import { decodedPath } from "../src/node_panel_proxy.js";
import { parseRanges } from "../src/origin.js";
import { lowers } from "../src/security_settings.js";
import { SolarStore } from "../src/solar.js";
import { TotpStore } from "../src/totp.js";
import { UserStore } from "../src/users.js";
import { CATALOG } from "../src/services.js";
import { SECRETS, startServer, studioCookie, tempDir, type Running } from "./helpers.js";

const json = { "Content-Type": "application/json" };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const call = async (running: Running, cookie: string, method: string, route: string, body?: unknown) => {
  const response = await fetch(`${running.base}${route}`, { method, headers: { ...json, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, type: response.headers.get("content-type") ?? "", body: await response.json().catch(() => ({})) as Record<string, any> };
};

test("a restart in the middle of an entry delay does not forget who came in", async () => {
  const dir = tempDir();
  const first = await startServer({ ARMOR_DATA_DIR: dir });
  try {
    const cookie = await studioCookie(first.base);
    first.app.context.devices.create({ id: "front-door", name: "Front door", kind: "door", location: "Hall" });
    assert.equal((await call(first, cookie, "PUT", "/api/v1/alarm/modes", { modes: { away: {}, home: { defends: ["zone:Hall"], entry: ["device:front-door"], entry_delay_s: 2 }, night: {} }, schedule: [] })).status, 200);
    assert.equal((await call(first, cookie, "PUT", "/api/v1/security/settings", { "alarm.arming_modes": true })).status, 200);
    assert.equal((await call(first, cookie, "POST", "/api/v1/mode", { mode: "home" })).status, 200);
    first.app.context.devices.applyState("front-door", { open: true });
    first.app.context.devices.applyState("front-door", { open: false });
  } finally { await first.stop(); }
  const second = await startServer({ ARMOR_DATA_DIR: dir });
  try {
    const cookie = await studioCookie(second.base);
    await pause(2600);
    const alarms = (await call(second, cookie, "GET", "/api/v1/alarms")).body;
    assert.ok([...alarms.active, ...alarms.recent].some((alarm: { code: string; source: { id: string } }) => alarm.code === "door_open" && alarm.source.id === "front-door"), JSON.stringify(alarms));
  } finally { await second.stop(); }
});

test("the moment of a notice is the one of the house", () => {
  const text = alertText({ event: "alert.test", at: "2026-07-01T22:30:00.000Z", mode: "armed" } as never, "en");
  assert.match(text, /01\/07\/2026, 22:30:00$/);   // the tests run in ARMOR_TZ=UTC
  assert.doesNotMatch(text, /T22:30:00\.000Z/);
});

test("an address with its interface is read, and an encoded address of a node is decoded before it is judged", () => {
  assert.doesNotThrow(() => parseRanges("fe80::1%eth0/128"));
  assert.equal(decodedPath("%61pi/v1/reboot"), "api/v1/reboot");
  assert.equal(decodedPath("%"), "api/v1/config");
});

test("a camera that moves but does not answer is still stopped", async () => {
  const sent: unknown[] = [];
  const ptz = new PtzController({ maxMoveMs: 20, move: async (_camera, command) => { sent.push(command); if (command !== "stop") throw new Error("no answer"); } });
  await assert.rejects(ptz.move({ id: "gate" } as CameraConnection, "left"));
  await pause(60);
  assert.deepEqual(sent, ["left", "stop"]);
  ptz.close();
});

test("loads that cannot be released write one line and are tried once every step", async () => {
  let now = 1_000_000, on = true, tried = 0, broker = true;
  const lines: string[] = [];
  const shedding = new LoadShedding({
    file: path.join(tempDir(), "shed.json"), enabled: () => on, gridW: () => 9000, now: () => now, device: () => ({ exists: true, critical: false, on: true }),
    command: async () => { tried++; if (!broker) throw new Error("no broker"); }, onEvent: entry => lines.push(entry.action),
  });
  shedding.configure({ limit_w: 3000, restore_w: 1000, hold_s: 10, step_s: 30, loads: ["oven"] });
  await shedding.tick(); now += 60_000; await shedding.tick();
  on = false; broker = false; tried = 0; lines.length = 0;
  for (let second = 0; second < 600; second++) { now += 1000; await shedding.tick(); }
  assert.deepEqual(lines, ["failed"]);
  assert.ok(tried <= 21, `${tried} tries`);
});

test("the watch of a stopped appliance stays inside the day of readings that is kept", () => {
  assert.equal(MAX_STOPPED_H, 22);
});

test("a user that could not be written does not exist", () => {
  const dir = tempDir(), file = path.join(dir, "users.json");
  const users = new UserStore({ file, seed: { username: "admin", password: SECRETS.ARMOR_STUDIO_PASSWORD }, minPasswordLength: 10 });
  fs.mkdirSync(`${file}.${process.pid}.tmp`);   // the temporary file cannot be written over a folder
  assert.throws(() => users.create({ username: "nuevo", password: "una-clave-larga-1", role: "admin" }));
  assert.equal(users.byName("nuevo"), undefined);
});

test("the duress PIN is recognised also while the PIN of the user is locked", () => {
  const users = new UserStore({ file: path.join(tempDir(), "users.json"), seed: { username: "admin", password: SECRETS.ARMOR_STUDIO_PASSWORD }, minPasswordLength: 10 });
  const id = users.byName("admin")!.id;
  users.setPin(id, "2468", "1357");
  for (let i = 0; i < 3; i++) users.verifyPin(id, "0000");
  assert.equal(users.verifyPin(id, "1357"), "locked");
  assert.equal(users.isDuressPin(id, "1357"), true);
  assert.equal(users.isDuressPin(id, "2468"), false);
});

test("wrong codes of the second factor survive a restart", () => {
  const options = { file: path.join(tempDir(), "totp.json"), secret: "s".repeat(40), now: () => 1_800_000_000_000 };
  const first = new TotpStore(options);
  const { secret } = first.begin("u1", "admin");
  assert.ok(secret);
  const file = JSON.parse(fs.readFileSync(options.file, "utf8"));
  file.users.u1.secret = file.users.u1.pending;
  fs.writeFileSync(options.file, JSON.stringify(file));
  const second = new TotpStore(options);
  for (let i = 0; i < 5; i++) assert.equal(second.verify("u1", "000000x"), false);
  assert.ok(new TotpStore(options).waitFor("u1") > 0);
});

test("removing a solar gateway forgets also the history that waited for a device", () => {
  const solar = new SolarStore();
  solar.importHistory({ schema: 1, devices: { "x/y": { samples: [], coarse: [] } } } as never);
  assert.equal(solar.removeNode("x"), true);
  assert.equal(JSON.stringify(solar.exportHistory()).includes("x/y"), false);
});

test("renewing a session with the key of the phone alone, or for longer, is said to lower the security", () => {
  assert.equal(lowers("client.trusted_devices", false, true), true);
  assert.equal(lowers("client.trusted_devices", true, false), false);
  assert.equal(lowers("client.trusted_session_h", 24, 720), true);
  assert.equal(lowers("client.trusted_session_h", 720, 24), false);
});

test("the catalogue of services shows the agents the installer puts in", () => {
  for (const unit of ["armor-maintenance.service", "armor-admin.service"]) assert.ok(CATALOG.some(entry => entry.unit === unit), unit);
});

test("who deletes the history is written, a large energy layout is read, and the live channel has a limit", async () => {
  const running = await startServer({ ARMOR_MAX_LIVE_CLIENTS: "1" });
  try {
    const cookie = await studioCookie(running.base);
    assert.equal((await call(running, cookie, "DELETE", "/api/v1/history?scope=all&confirm=delete")).status, 200);
    const line = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8").split("\n").find(item => item.includes('"history.delete"'))!;
    assert.equal(JSON.parse(line).actor, "admin");
    assert.notEqual((await call(running, cookie, "PUT", "/api/v1/energy/topology", { padding: "x".repeat(70_000) })).status, 413);
    const open = () => new Promise<WebSocket | undefined>(resolve => {
      const socket = new WebSocket(`${running.base.replace("http", "ws")}/api/v1/events`, { headers: { Authorization: `Bearer ${SECRETS.ARMOR_CONTROL_TOKEN}` } });
      socket.once("open", () => resolve(socket)); socket.once("error", () => resolve(undefined));
    });
    const first = await open(), second = await open();
    assert.ok(first);
    assert.equal(second, undefined, "one more than the limit is refused");
    first.close();
  } finally { await running.stop(); }
});
