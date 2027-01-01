// Orders and images of the wall screens: a retirement confirmed with the PIN of an administrator, command ids kept per screen and over a restart, the image of the screen that asks,
// how long an old "home" holds and the camera times.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import express, { type RequestHandler } from "express";
import type { ServiceOrder } from "../src/battery_service.js";
import { PanelTakenOrders } from "../src/panel_taken.js";
import { PRESENCE_FRESH_MS, PresenceStore } from "../src/presence.js";
import { registerFirmwareStoreRoutes } from "../src/routes/firmware_store.js";
import type { SolarBattery } from "../src/solar.js";
import { startServer, studioCookie, tempDir, testConfig, type Running } from "./helpers.js";

const BATTERY = { kind: "battery", node_id: "solar-1", device: "pack-1", timestamp_ms: 1, modules: 1, stack: [], voltage_v: 49.7, current_a: 5, soc_percent: 76, cell_min_v: 3.31, cell_max_v: 3.32 } as unknown as SolarBattery;
const json = { "Content-Type": "application/json" };
const start = { node_id: "solar-1", command_id: "a1a1a1a1a1a1a1a1", session_id: "c3c3c3c312345678", device: "pack-1", op: "start", case: "long", expected_minutes: 90, battery: { serial: "PPTBH01234567" }, position: 3, bridge: false };

async function account(running: Running, admin: Record<string, string>, username: string, role: string) {
  const made = await fetch(`${running.base}/api/v1/users`, { method: "POST", headers: admin, body: JSON.stringify({ username, password: `${username}-password-1`, role }) });
  assert.equal(made.status, 201);
  const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username, password: `${username}-password-1` }) });
  return { ...json, cookie: (login.headers.getSetCookie()[0] ?? "").split(";")[0] };
}

const call = async (running: Running, headers: Record<string, string>, body: unknown) => {
  const answer = await fetch(`${running.base}/api/v1/panel/solar/service`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: answer.status, body: (await answer.json().catch(() => ({}))) as Record<string, any> };
};

test("a wall screen retires a battery only with the PIN of an administrator and a confirmation, and it is written down", async () => {
  const running = await startServer();
  try {
    const admin = { ...json, cookie: await studioCookie(running.base) };
    const panel = await account(running, admin, "wall-screen", "panel");
    await account(running, admin, "guard-1", "operator");
    const { users } = running.app.context;
    users.setPin(users.byName("admin")!.id, "4711");
    users.setPin(users.byName("guard-1")!.id, "1234");
    running.app.context.solar.ingest(BATTERY);
    const published: unknown[] = [];
    running.app.context.controlLink.publish = (_topic: string, payload: string) => { published.push(JSON.parse(payload)); };
    assert.equal((await fetch(`${running.base}/api/v1/security/settings`, { method: "PUT", headers: admin, body: JSON.stringify({ "solar.service": true }) })).status, 200);
    assert.equal((await call(running, panel, start)).body.code, "administrator_needed");
    assert.equal((await call(running, panel, { ...start, admin_user: "admin", admin_pin: "4711" })).body.code, "confirm_required");
    assert.equal((await call(running, panel, { ...start, admin_user: "admin", admin_pin: "0000", confirm: true })).body.code, "wrong_pin");
    assert.equal((await call(running, panel, { ...start, admin_user: "guard-1", admin_pin: "1234", confirm: true })).body.code, "wrong_pin", "the PIN of an operator is not enough");
    assert.equal(published.length, 0);
    const sent = await call(running, panel, { ...start, admin_user: "admin", admin_pin: "4711", confirm: true });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    assert.equal(published.length, 1);
    assert.doesNotMatch(JSON.stringify(published[0]), /4711|admin_pin|confirm/);
    const trail = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    assert.match(trail, /start confirmed by the administrator admin/);
    assert.doesNotMatch(trail, /4711/);
  } finally { await running.stop(); }
});

test("the command ids of a wall screen are kept per account and over a restart", () => {
  const file = path.join(tempDir(), "panel-service-orders.json");
  const order = { id: "0011223344556677", node: "solar-1", device: "pack-1", op: "start", session_id: "c3c3c3c312345678", state: "waiting", at_ms: 1, by: "wall-a" } as ServiceOrder;
  new PanelTakenOrders(file).keep("wall-a", "a1a1a1a1a1a1a1a1", order);
  const restarted = new PanelTakenOrders(file);
  assert.equal(restarted.find("wall-a", "a1a1a1a1a1a1a1a1", "start", order.session_id)?.id, order.id);
  assert.equal(restarted.find("wall-b", "a1a1a1a1a1a1a1a1", "start", order.session_id), undefined, "another screen has its own list");
  assert.equal(restarted.find("wall-a", "a1a1a1a1a1a1a1a1", "close", order.session_id), undefined, "another operation is another order");
  assert.equal(restarted.find("wall-a", "a1a1a1a1a1a1a1a1", "start", "ffffffffffffffff"), undefined, "another session is another order");
});

test("the screen that asks gets the image of its own program and no other", async () => {
  const keys = crypto.generateKeyPairSync("ed25519");
  const keyHex = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const app = express();
  const pass: RequestHandler = (_request, _response, next) => next();
  const store = registerFirmwareStoreRoutes(app, {
    audit: { record: () => undefined }, requireAdmin: pass, requireOperator: pass, studioUser: () => ({ role: "panel", username: "wall" }),
    config: { firmwareStore: { dir: tempDir(), keep: 3 } }, firmware: { attachStore: () => undefined }, securitySettings: { get: () => true },
  } as never, { keyHex });
  const add = (project: string, file: string, version: string) => {
    const bytes = Buffer.alloc(120 * 1024, 7);
    bytes[0] = 0xe9;
    bytes.writeUInt32LE(0xabcd5432, 32);
    bytes.fill(0, 48, 112);
    bytes.write(version, 48, "latin1");
    bytes.write(project, 80, "latin1");
    const signature = crypto.sign(null, Buffer.from(`armor-fw/1|${project}|rev3|${version}|${crypto.createHash("sha256").update(bytes).digest("hex")}`), keys.privateKey).toString("hex");
    store.add({ bytes, name: file, signature, by: "admin", source: "upload" });
  };
  add("armor_solar_hmi", "armor_solar_hmi-rev3.bin", "0.9.0");
  add("armor_hmi", "armor_hmi-rev3.bin", "0.6.0");
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1/panel/firmware`;
    const latest = async (query: string) => ((await (await fetch(`${base}?board=rev3${query}`)).json()) as { latest?: { version: string } }).latest?.version;
    assert.equal(await latest("&type=hmi"), "0.6.0");
    assert.equal(await latest("&type=solar-hmi"), "0.9.0");
    assert.equal(await latest(""), "0.9.0", "the solar screen already in use names no type");
    assert.equal((await fetch(`${base}/image?type=hmi&board=rev3&version=0.6.0`)).status, 200);
    assert.equal((await fetch(`${base}/image?type=hmi&board=rev3&version=0.9.0`)).status, 404);
    assert.equal((await fetch(`${base}?type=radar&board=rev3`)).status, 422);
  } finally { server.close(); }
});

test("an old \"home\" holds back \"everyone away\" for a set time, or for good with 0", () => {
  const HOUR = 3_600_000;
  const run = (expiryMs: number, afterMs: number) => {
    let now = 1_000_000;
    const store = new PresenceStore(path.join(tempDir(), "presence.json"), () => now, expiryMs);
    store.set("a", "home");
    now += afterMs;
    return store.set("b", "away").after;
  };
  assert.equal(run(24 * HOUR, PRESENCE_FRESH_MS + 23 * HOUR), "unknown");
  assert.equal(run(24 * HOUR, PRESENCE_FRESH_MS + 25 * HOUR), "everyone_away");
  assert.equal(run(0, 1000 * HOUR), "unknown");
  assert.equal(testConfig().presenceHomeExpiryH, 24);
  assert.equal(testConfig({ ARMOR_PRESENCE_HOME_EXPIRY_H: "0" }).presenceHomeExpiryH, 0);
});

test("the camera times come from the settings", () => {
  assert.deepEqual([testConfig().recordingStallS, testConfig().liveStallS], [30, 20]);
  const changed = testConfig({ ARMOR_RECORDING_STALL_S: "90", ARMOR_LIVE_STALL_S: "0" });
  assert.deepEqual([changed.recordingStallS, changed.liveStallS], [90, 0]);
});
