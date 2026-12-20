// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { alertText, ALERT_LANGUAGES } from "../src/alert_text.js";
import { createAuditLog } from "../src/audit.js";
import { skipUsers, type NotifyChannel } from "../src/channels.js";
import { ALWAYS_CODES, CODE_LEVELS, DEFAULT_GROUP_MAX_LEVEL, DEFAULT_GROUP_WINDOW_S, DEFAULT_MIN_LEVEL, HIGH_SEVERITY_LEVELS, MESSAGE_LEVELS, NOTICE_GROUPS } from "../src/notice_levels.js";
import { NoticeStore } from "../src/notices.js";
import { AlertNotifier, type AlertMessage } from "../src/notify.js";
import { FcmDevices, fcmChannel } from "../src/push_fcm.js";
import { ALARM_CODE_WORDS } from "../src/alarm_codes.js";
import { SECRETS, startServer, studioCookie, tempDir, type Running } from "./helpers.js";

const TOKEN = "123456789:AAH-abcdefghijklmnopqrstuvwxyz012345";
const json = { "Content-Type": "application/json" };
const base = { service: "armor-server" as const, at: "2000-01-01T10:00:00.000Z", mode: "armed" as const };

async function fakeTelegram() {
  const texts: string[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { text?: string };
      texts.push(body.text ?? "");
      response.writeHead(200, json); response.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, texts, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

async function withTelegram(run: (running: Running, texts: string[]) => Promise<void>): Promise<void> {
  const telegram = await fakeTelegram();
  process.env.ARMOR_TELEGRAM_API = telegram.url;
  const running = await startServer({ ARMOR_TELEGRAM_BOT_TOKEN: TOKEN, ARMOR_TELEGRAM_CHAT_IDS: "123456789", ARMOR_ALERT_LANGUAGE: "es" });
  try { await run(running, telegram.texts); }
  finally { await running.stop(); delete process.env.ARMOR_TELEGRAM_API; await telegram.close(); }
}

const device = (index: number): string => `aa:bb:cc:00:00:${index.toString(16).padStart(2, "0")}`;
let eventId = 0;
const openPort = (running: Running, index: number, port: number): void => running.app.context.alarmRules.handleNetworkEvent("net-1", { id: `e${++eventId}`, kind: "port_opened", device_id: device(index), port, at_ms: Date.now() }, () => false);
const settle = async (running: Running): Promise<void> => { running.app.context.noticeGate.flush(); await running.app.context.notifier.idle(); };

const call = async (running: Running, cookie: string, method: string, url: string, body?: unknown) => {
  const reply = await fetch(`${running.base}${url}`, { method, headers: { ...json, Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: reply.status, body: await reply.json().catch(() => ({})) as Record<string, any> };   // eslint-disable-line @typescript-eslint/no-explicit-any
};

const shared = path.resolve(import.meta.dirname, "..", "..", "ARMOR-COMMON", "src", "armor_common", "notice_levels.json");

test("the server's levels are the shared table, and every alarm code has one", { skip: fs.existsSync(shared) ? false : "ARMOR-COMMON is not checked out next to this repository" }, () => {
  const table = JSON.parse(fs.readFileSync(shared, "utf8"));
  assert.deepEqual(CODE_LEVELS, table.codes);
  assert.deepEqual(MESSAGE_LEVELS, table.messages);
  assert.deepEqual(HIGH_SEVERITY_LEVELS, table.high_severity_levels);
  assert.deepEqual([...ALWAYS_CODES], table.always_codes);
  assert.deepEqual(NOTICE_GROUPS, table.groups);
  assert.deepEqual([DEFAULT_MIN_LEVEL, DEFAULT_GROUP_WINDOW_S, DEFAULT_GROUP_MAX_LEVEL], [table.default_min_level, table.default_group_window_s, table.default_group_max_level]);
  assert.deepEqual(Object.keys(CODE_LEVELS).sort(), Object.keys(ALARM_CODE_WORDS).sort());
});

test("fifty devices that open ports do not flood: the normal ones say nothing and the risky ones are told once, all together", async () => {
  await withTelegram(async (running, texts) => {
    for (let index = 0; index < 50; index += 1) { openPort(running, index, 8080); openPort(running, index, 80); openPort(running, index, 23); }
    await running.app.context.notifier.idle();
    assert.equal(texts.length, 0, "nothing goes out while the window is open");
    await settle(running);
    assert.equal(texts.length, 1, texts.join("\n"));
    assert.match(texts[0]!, /50 puertos abiertos en 50 equipos/);
    // every alarm is still there, with its level, and the history says why each was not told on its own
    assert.equal(running.app.context.alarms.active().length, 150);
    assert.deepEqual([...new Set(running.app.context.alarms.active().map(alarm => alarm.level))].sort(), [3, 6]);
    const lines = running.app.context.events.list({ type: "alarm", limit: 200 }) as Array<Record<string, unknown>>;
    assert.ok(lines.some(line => line.count === 50 && line.devices === 50 && line.level === 6 && line.quiet === undefined));
    assert.ok(lines.some(line => line.held === "grouped" && line.quiet === "silenced"));
    assert.ok(lines.some(line => line.held === "level" && line.level === 3));
  });
});

test("with a lower minimum the normal ports are one summary of their own, and without grouping each is told", async () => {
  await withTelegram(async (running, texts) => {
    running.app.context.notices.update({ min_level: 1 });
    for (let index = 0; index < 8; index += 1) openPort(running, index % 5, 1000 + index);
    await settle(running);
    assert.equal(texts.length, 1);
    assert.match(texts[0]!, /8 puertos abiertos en 5 equipos/);
    running.app.context.notices.update({ group_window_s: 0 });
    openPort(running, 1, 2000); openPort(running, 2, 2001);
    await settle(running);
    assert.equal(texts.length, 3);
  });
});

test("a silenced device raises no notice for its ports, and what is critical still goes out", async () => {
  await withTelegram(async (running, texts) => {
    running.app.context.notices.update({ group_window_s: 0, min_level: 10 });
    running.app.context.networkNotes.set(device(1), { trusted: true, mute_ports: true });
    openPort(running, 1, 23); openPort(running, 2, 23);
    await settle(running);
    assert.equal(texts.length, 0, "under the minimum of 10, and the first is silenced");
    running.app.context.notices.update({ min_level: 1 });
    openPort(running, 1, 3389); openPort(running, 3, 3389);
    await settle(running);
    assert.equal(texts.length, 1);
    const lines = running.app.context.events.list({ type: "alarm", limit: 50 }) as Array<Record<string, unknown>>;
    assert.equal(lines.filter(line => line.held === "muted").length, 2);
    assert.equal(running.app.context.alarms.active().filter(alarm => alarm.source.id === `net-1/${device(1)}`).length, 2, "still on the list");
    running.app.context.notices.update({ min_level: 10 });
    running.app.context.alarms.raise("smoke-test", { source: { type: "device", id: "smoke-1" }, severity: "critical", code: "smoke" });
    running.app.context.alarms.raiseDuress("ana");
    await settle(running);
    assert.equal(texts.length, 3);
  });
});

test("what is under the minimum reaches no place, but the phone of a person who lowered their own; critical, duress and escalations always", async () => {
  const store = new NoticeStore(path.join(tempDir(), "notice-settings.json"));
  const got: Record<string, AlertMessage[]> = { fcm: [], ntfy: [] };
  const channel = (id: "fcm" | "ntfy"): NotifyChannel => ({ id, quiet: true, async deliver(message) { got[id]!.push(message); return { ok: true, detail: "" }; } });
  const published: string[] = [];
  const notifier = new AlertNotifier({ audit: createAuditLog(tempDir(), () => undefined), channels: [channel("fcm"), channel("ntfy")], notices: store });
  notifier.setPublisher((_topic, payload) => published.push(payload));
  const port: AlertMessage = { ...base, event: "alarm.raised", severity: "warning", code: "network_port_opened", network_id: "n/d" };
  notifier.send({ ...port });
  await notifier.idle();
  assert.deepEqual([got.fcm!.length, got.ntfy!.length, published.length], [0, 0, 0]);
  store.setUserMin("ana", 2);
  notifier.send({ ...port });
  await notifier.idle();
  assert.deepEqual([got.fcm!.length, got.ntfy!.length, published.length], [1, 0, 0]);
  store.update({ min_level: 10 });
  for (const message of [{ ...port, severity: "critical" as const }, { ...port, event: "alarm.escalated" as const }, { ...port, code: "duress_disarm", silent: true as const }]) notifier.send(message);
  await notifier.idle();
  assert.equal(got.ntfy!.length, 3);
  notifier.close();
});

test("each person's phones follow their own minimum", async () => {
  const dir = tempDir();
  const devices = new FcmDevices(path.join(dir, "fcm.json"));
  const low = "low".padEnd(30, "a"), high = "high".padEnd(30, "b");
  devices.add(low, "ana"); devices.add(high, "bob");
  const store = new NoticeStore(path.join(dir, "notice-settings.json"));
  store.setUserMin("ana", 1); store.setUserMin("bob", 9);
  const sent: string[] = [];
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const channel = fcmChannel({
    account: { project_id: "armor-test-project", client_email: "a@example.org", private_key: privateKey, token_uri: "https://example.org/token" }, devices,
    wants: (user, message) => store.always(message) || (message.level ?? 10) >= store.effectiveMin(user),
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/token")) return new Response(JSON.stringify({ access_token: "t" }));
      sent.push((JSON.parse(String(init?.body)) as { message: { token: string } }).message.token);
      return new Response("{}");
    }) as typeof fetch,
  });
  const message: AlertMessage = { ...base, event: "alarm.raised", severity: "warning", code: "network_new_device", level: 5 };
  assert.equal(skipUsers.get(message), undefined);
  await channel.deliver(message, "text", "en", AbortSignal.timeout(3000));
  assert.deepEqual(sent, [low]);
  await channel.deliver({ ...message, severity: "critical" }, "text", "en", AbortSignal.timeout(3000));
  assert.deepEqual(sent.slice(1).sort(), [high, low].sort());
});

test("the summary is said in the eight languages with its numbers", () => {
  for (const language of ALERT_LANGUAGES) {
    for (const code of ["network_port_opened", "device_offline"]) {
      const text = alertText({ ...base, event: "alarm.summary", severity: "warning", code, count: 8, devices: 5 }, language);
      assert.doesNotMatch(text, /\{\d\}/, language);
      assert.ok(text.includes("8") && text.includes("5"), language);
    }
  }
});

test("the settings are read by everyone, changed by an administrator, kept in their file, and each person changes their own minimum", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const read = await call(running, cookie, "GET", "/api/v1/notices");
    assert.equal(read.status, 200);
    assert.deepEqual([read.body.min_level, read.body.group_window_s, read.body.group_max_level, read.body.levels], [5, 60, 6, {}]);
    assert.equal(read.body.defaults["network_port_opened.high"], 6);
    assert.deepEqual(read.body.mine, { min_level: null, server_min_level: 5, effective_min_level: 5 });
    assert.equal((await call(running, "", "GET", "/api/v1/notices")).status, 401);
    for (const bad of [{ min_level: 11 }, { min_level: 2.5 }, { group_window_s: -1 }, { levels: { nothing: 3 } }, { levels: { smoke: 0 } }, { other: 1 }, []]) assert.equal((await call(running, cookie, "PUT", "/api/v1/notices", bad)).status, 400, JSON.stringify(bad));
    const saved = await call(running, cookie, "PUT", "/api/v1/notices", { min_level: 7, levels: { network_port_opened: 8, smoke: 10 } });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.levels, { network_port_opened: 8 }, "a level that is the default is not kept as a change");
    const kept = new NoticeStore(path.join(running.config.dataDir, "notice-settings.json"));
    assert.deepEqual([kept.settings().min_level, kept.levelOfCode("network_port_opened")], [7, 8]);

    const made = await call(running, cookie, "POST", "/api/v1/users", { username: "family", password: "a-long-password-1", role: "viewer" });
    assert.equal(made.status, 201);
    const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username: "family", password: "a-long-password-1" }) });
    const viewer = (login.headers.getSetCookie()[0] ?? "").split(";")[0]!;
    assert.equal((await call(running, viewer, "PUT", "/api/v1/notices", { min_level: 1 })).status, 403);
    assert.equal((await call(running, viewer, "GET", "/api/v1/notices")).status, 200);
    const own = await call(running, viewer, "PUT", "/api/v1/notices/me", { min_level: 3 });
    assert.deepEqual([own.status, own.body], [200, { min_level: 3, server_min_level: 7, effective_min_level: 3 }]);
    assert.equal((await call(running, viewer, "PUT", "/api/v1/notices/me", { min_level: 0 })).status, 400);
    assert.equal((await call(running, viewer, "PUT", "/api/v1/notices/me", { min_level: null })).body.effective_min_level, 7);
    // the service token has no person
    assert.equal((await fetch(`${running.base}/api/v1/notices/me`, { headers: { Authorization: `Bearer ${SECRETS.ARMOR_OPERATOR_TOKEN}` } })).status, 403);

    // silencing a device is an administrator's, and only for one marked as known
    const note = `/api/v1/network/devices/${device(7)}`;
    assert.equal((await call(running, cookie, "PUT", note, { mute_ports: true })).status, 400);
    assert.equal((await call(running, cookie, "PUT", note, { trusted: true, mute_ports: true })).body.note.mute_ports, true);
    assert.equal((await call(running, viewer, "PUT", note, { mute_ports: false })).status, 403);
    assert.equal((await call(running, cookie, "PUT", note, { trusted: false })).body.note.mute_ports, undefined);
  } finally { await running.stop(); }
});
