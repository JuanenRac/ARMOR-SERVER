// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// The routes of the phones' push registration with push ON: the limits of a token, what is not a token, the language, the phones of one person and taking a token back.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { MAX_PER_USER } from "../src/push_fcm.js";
import { startServer, studioCookie, tempDir, type Running } from "./helpers.js";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const accountFile = (): string => {
  const file = path.join(tempDir(), "service-account.json");
  fs.writeFileSync(file, JSON.stringify({ project_id: "armor-test-1", client_email: "push@armor-test-1.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), token_uri: "https://oauth2.googleapis.com/token" }));
  return file;
};
const token = (length: number, fill = "a"): string => fill.repeat(length);

async function withPush(run: (call: (route: string, method: string, body?: unknown, raw?: string) => Promise<{ status: number; body: any }>, running: Running) => Promise<void>): Promise<void> {
  const running = await startServer({ ARMOR_FCM_SERVICE_ACCOUNT: accountFile() });
  try {
    const cookie = await studioCookie(running.base);
    const call = async (route: string, method: string, body?: unknown, raw?: string) => {
      const response = await fetch(`${running.base}${route}`, { method, headers: { Cookie: cookie, ...(body !== undefined || raw !== undefined ? { "Content-Type": "application/json" } : {}) }, ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    };
    await run(call, running);
  } finally { await running.stop(); }
}

test("with push on, a token is accepted from 20 to 4096 characters of its alphabet and nothing else", async () => {
  await withPush(async call => {
    assert.deepEqual((await call("/api/v1/push/status", "GET")).body, { enabled: true, devices: 0 });
    for (const bad of [token(19), token(4097), `${token(30)} ${token(5)}`, `${token(30)}/`, "", "é".repeat(30)]) {
      const refused = await call("/api/v1/push/register", "POST", { token: bad });
      assert.equal(refused.status, 400, `length ${bad.length}`);
      assert.deepEqual(refused.body, { error: "invalid_token", code: "invalid_token" });
    }
    for (const notAToken of [undefined, null, 5, true, Number.NaN, [], {}, [token(30)]]) assert.equal((await call("/api/v1/push/register", "POST", { token: notAToken })).status, 400);
    assert.equal((await call("/api/v1/push/register", "POST", [token(30)])).status, 400, "a list is not an object with a token");
    assert.equal((await call("/api/v1/push/register", "POST", null)).status, 400);
    assert.equal((await call("/api/v1/push/register", "POST", "just-a-string-of-thirty-characters")).status, 400);
    assert.equal((await call("/api/v1/push/register", "POST")).status, 400, "no body at all");
    assert.equal((await call("/api/v1/push/status", "GET")).body.devices, 0, "nothing refused was kept");
    assert.equal((await call("/api/v1/push/register", "POST", { token: token(20) })).status, 201, "the shortest token");
    assert.equal((await call("/api/v1/push/register", "POST", { token: token(4096, "A") })).status, 201, "the longest token");
    assert.equal((await call("/api/v1/push/register", "POST", { token: "a:b_c.d-e".padEnd(40, "z") })).status, 201, "every character of the alphabet");
  });
});

test("registering the same token again answers 200, and a language that is not one of the eight is ignored", async () => {
  await withPush(async (call, running) => {
    const first = await call("/api/v1/push/register", "POST", { token: token(30), language: "es" });
    assert.equal(first.status, 201);
    assert.deepEqual(first.body, { registered: true, devices: 1 });
    const again = await call("/api/v1/push/register", "POST", { token: token(30), language: "es" });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body, { registered: true, devices: 1 });
    assert.equal((await call("/api/v1/push/register", "POST", { token: token(30), language: "xx" })).status, 200);
    assert.equal((await call("/api/v1/push/register", "POST", { token: token(30), language: 7 })).status, 200);
    assert.equal((await call("/api/v1/push/register", "POST", { token: token(30), language: null })).status, 200);
    assert.equal((await call("/api/v1/push/register", "POST", { token: token(31), language: "klingon" })).status, 201, "a new phone with an unknown language is still registered");
    assert.equal((await call("/api/v1/push/status", "GET")).body.devices, 2);
    const stored = JSON.parse(fs.readFileSync(path.join(running.config.dataDir, "fcm-devices.json"), "utf8")) as Array<{ token: string; language?: string }>;
    assert.equal(stored.find(item => item.token === token(30))?.language, "es", "an unknown language did not wipe the language the phone had");
    assert.equal(stored.find(item => item.token === token(31))?.language, undefined);
  });
});

test("one person keeps at most MAX_PER_USER phones: the oldest makes room, and the count never passes the limit", async () => {
  await withPush(async call => {
    for (let index = 0; index < MAX_PER_USER; index += 1) assert.equal((await call("/api/v1/push/register", "POST", { token: token(25, String.fromCharCode(97 + index)) })).status, 201);
    assert.equal((await call("/api/v1/push/status", "GET")).body.devices, MAX_PER_USER, "exactly at the limit nothing is dropped");
    const over = await call("/api/v1/push/register", "POST", { token: token(25, "z") });
    assert.equal(over.status, 201);
    assert.equal(over.body.devices, MAX_PER_USER, "one more pushes the oldest out");
    assert.equal((await call("/api/v1/push/register", "POST", { token: token(25, "a") })).status, 201, "the oldest was forgotten, so it is new again");
    assert.equal((await call("/api/v1/push/status", "GET")).body.devices, MAX_PER_USER);
  });
});

test("a phone takes its token back by DELETE or POST; what is not a known token changes nothing", async () => {
  await withPush(async call => {
    await call("/api/v1/push/register", "POST", { token: token(30) });
    await call("/api/v1/push/register", "POST", { token: token(31) });
    for (const notAToken of [undefined, null, 5, true, Number.NaN, [token(30)], {}, ""]) {
      const answer = await call("/api/v1/push/register", "DELETE", { token: notAToken });
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body, { registered: false, devices: 2 });
    }
    assert.deepEqual((await call("/api/v1/push/register", "DELETE")).body, { registered: false, devices: 2 }, "no body at all");
    assert.equal((await call("/api/v1/push/register", "DELETE", null)).status, 400, "the JSON parser refuses a bare null before the route");
    assert.deepEqual((await call("/api/v1/push/register", "DELETE", { token: token(40) })).body, { registered: false, devices: 2 }, "a token nobody registered");
    assert.deepEqual((await call("/api/v1/push/register", "DELETE", { token: token(30) })).body, { registered: false, devices: 1 });
    assert.deepEqual((await call("/api/v1/push/register", "DELETE", { token: token(30) })).body, { registered: false, devices: 1 }, "taking it back twice is harmless");
    assert.deepEqual((await call("/api/v1/push/unregister", "POST", { token: token(31) })).body, { registered: false, devices: 0 });
  });
});
