// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startServer, studioCookie, type Running } from "./helpers.js";

const json = { "Content-Type": "application/json" };
const TOKEN = "m".repeat(32);
const PLAN = "a1b2c3d4e5f60718293a4b5c";
const socketName = () => (process.platform === "win32" ? `\\\\.\\pipe\\armor-bundle-test-${process.pid}-${Date.now()}` : path.join(fs.mkdtempSync(path.join(os.tmpdir(), "armor-bundle-")), "m.sock"));

type Seen = { method: string; url: string; body: Record<string, unknown>; totp: string };
type Fake = { socket: string; seen: Seen[]; uploaded: string[]; state: Record<string, unknown>; planAnswer: { status: number; body: Record<string, unknown> } | null; dataDir: string; close: () => Promise<void> };

const planOf = (downgrade = false) => ({ plan_id: PLAN, name: "spring", downgrade, installable: true, created: 1, expires: 2,
  components: [{ component: "server", installed: "0.8.4.0", version: downgrade ? "0.8.3.0" : "0.8.4.1", action: downgrade ? "downgrade" : "update", changes: ["A new thing."] }] });

/** A stand-in for the maintenance agent: the bundle paths. A plan reads the file the server left, as the real one does. */
async function fakeAgent(): Promise<Fake> {
  const socket = socketName();
  const fake: Fake = { socket, seen: [], uploaded: [], state: { enabled: true, max_mb: 1, busy: false, plan: null, report: null, job: null }, planAnswer: null, dataDir: "", close: async () => {} };
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      fake.seen.push({ method: request.method ?? "", url: request.url ?? "", body: raw ? JSON.parse(raw) as Record<string, unknown> : {}, totp: String(request.headers["x-armor-maint-totp"] ?? "") });
      const send = (status: number, payload: unknown) => { response.writeHead(status, json); response.end(JSON.stringify(payload)); };
      if (request.method === "GET" && request.url === "/v1/bundle") return send(200, fake.state);
      if (request.method === "POST" && request.url === "/v1/bundle/plan") {
        fake.uploaded.push(fs.readFileSync(path.join(fake.dataDir, "update-bundle", "upload.armorbundle"), "utf8"));
        if (fake.planAnswer) return send(fake.planAnswer.status, fake.planAnswer.body);
        fake.state.plan = planOf();
        return send(200, fake.state.plan);
      }
      if (request.method === "POST" && request.url === "/v1/bundle/install") return send(202, { id: "job-7", kind: "bundle", state: "running", percent: 0, steps: [], log: [] });
      return send(404, { error: "not_found" });
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  fake.close = () => new Promise<void>(resolve => server.close(() => resolve()));
  return fake;
}

const answer = async (response: Response) => {
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
};
const call = async (running: Running, cookie: string, method: string, route: string, body?: unknown, headers: Record<string, string> = {}) =>
  answer(await fetch(`${running.base}${route}`, { method, headers: { ...json, cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }));
const upload = async (running: Running, cookie: string, content: string | Blob, type = "application/octet-stream") =>
  answer(await fetch(`${running.base}/api/v1/admin/update-bundle/upload`, { method: "POST", headers: { "Content-Type": type, cookie }, body: content }));
const ON = (agent: Fake) => ({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN, ARMOR_UPDATE_BUNDLE: "1" });
const left = (running: Running) => fs.existsSync(path.join(running.config.dataDir, "update-bundle", "upload.armorbundle"));

async function withServer(env: (agent: Fake) => Record<string, string>, work: (running: Running, agent: Fake, cookie: string) => Promise<void>): Promise<void> {
  const agent = await fakeAgent();
  const running = await startServer(env(agent));
  agent.dataDir = running.config.dataDir;
  try { await work(running, agent, await studioCookie(running.base)); }
  finally { await running.stop(); await agent.close(); }
}

test("updating from a file is off unless the option is on, and the agent is never asked", async () => {
  await withServer(agent => ({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN }), async (running, agent, cookie) => {
    const state = await call(running, cookie, "GET", "/api/v1/admin/update-bundle");
    assert.deepEqual([state.status, state.body.enabled, state.body.reason], [200, false, "switched_off"]);
    const sent = await upload(running, cookie, "a file");
    assert.deepEqual([sent.status, sent.body.error], [403, "update_bundle_disabled"]);
    const asked = await call(running, cookie, "POST", "/api/v1/admin/update-bundle/install", { plan_id: PLAN, confirm: true });
    assert.deepEqual([asked.status, asked.body.error], [403, "update_bundle_disabled"]);
    assert.equal(agent.seen.length, 0);
    assert.equal(left(running), false);
  });
});

test("without a maintenance agent, or with its own switch off, nothing is received", async () => {
  const alone = await startServer({ ARMOR_UPDATE_BUNDLE: "1" });
  try {
    const cookie = await studioCookie(alone.base);
    assert.equal((await call(alone, cookie, "GET", "/api/v1/admin/update-bundle")).body.reason, "not_configured");
    assert.equal((await upload(alone, cookie, "a file")).status, 503);
  } finally { await alone.stop(); }
  await withServer(ON, async (running, agent, cookie) => {
    agent.state.enabled = false;
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/update-bundle")).body.reason, "agent_switched_off");
    const sent = await upload(running, cookie, "a file");
    assert.deepEqual([sent.status, sent.body.error], [403, "agent_switched_off"]);
    assert.equal(agent.uploaded.length, 0);
  });
});

test("the file reaches the agent whole, the answer says what would change, nothing is installed and nothing is left behind", async () => {
  await withServer(ON, async (running, agent, cookie) => {
    const sent = await upload(running, cookie, "the signed file");
    assert.equal(sent.status, 200);
    assert.deepEqual([sent.body.plan_id, sent.body.name, sent.body.components[0].version], [PLAN, "spring", "0.8.4.1"]);
    assert.deepEqual(agent.uploaded, ["the signed file"]);
    assert.equal(left(running), false);
    assert.equal(agent.seen.some(item => item.url === "/v1/bundle/install"), false);
    const state = await call(running, cookie, "GET", "/api/v1/admin/update-bundle");
    assert.deepEqual([state.body.enabled, state.body.max_bytes, state.body.plan.plan_id], [true, 1024 * 1024, PLAN]);
    assert.match(fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8"), /update_bundle\.upload/);
  });
});

test("a file over the limit, of another type or refused by the agent is not kept", async () => {
  await withServer(ON, async (running, agent, cookie) => {
    const large = await upload(running, cookie, new Blob([new Uint8Array(1024 * 1024 + 1)]));
    assert.deepEqual([large.status, large.body.error], [413, "bundle_too_large"]);
    assert.equal((await upload(running, cookie, "x", "text/plain")).status, 415);
    assert.equal(agent.uploaded.length, 0);
    assert.equal(left(running), false);
    agent.planAnswer = { status: 422, body: { error: "bundle_bad_signature" } };
    const unsigned = await upload(running, cookie, "not signed");
    assert.deepEqual([unsigned.status, unsigned.body.error], [422, "bundle_bad_signature"]);
    assert.equal(left(running), false);
    assert.match(fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8"), /bundle_bad_signature/);
  });
});

test("installing wants the identifier that is on the screen and a confirmation, and passes the one-time code on without keeping it", async () => {
  await withServer(ON, async (running, agent, cookie) => {
    const install = (payload: unknown) => call(running, cookie, "POST", "/api/v1/admin/update-bundle/install", payload);
    assert.equal((await install({ plan_id: PLAN, confirm: true })).body.error, "plan_changed");
    await upload(running, cookie, "the signed file");
    assert.equal((await install({ plan_id: "../x", confirm: true })).body.error, "bad_plan");
    assert.equal((await install({ plan_id: PLAN })).body.error, "confirmation_missing");
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/update-bundle/install", { plan_id: PLAN, confirm: true }, { "X-Armor-Maint-Totp": "12ab56" })).body.error, "bad_code");
    assert.equal((await install({ plan_id: "0".repeat(24), confirm: true })).body.error, "plan_changed");
    assert.equal(agent.seen.some(item => item.url === "/v1/bundle/install"), false);
    const started = await call(running, cookie, "POST", "/api/v1/admin/update-bundle/install", { plan_id: PLAN, confirm: true }, { "X-Armor-Maint-Totp": "123456" });
    assert.deepEqual([started.status, started.body.id], [202, "job-7"]);
    const sent = agent.seen.at(-1);
    assert.deepEqual([sent?.url, sent?.body, sent?.totp], ["/v1/bundle/install", { plan_id: PLAN, downgrade_confirmed: false }, "123456"]);
    const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    assert.match(audit, /update_bundle\.install/);
    assert.doesNotMatch(audit, /123456/);
  });
});

test("going back to an older version asks for the password of the administrator again, and guessing is held back", async () => {
  await withServer(ON, async (running, agent, cookie) => {
    agent.state.plan = planOf(true);
    const install = (password?: string) => call(running, cookie, "POST", "/api/v1/admin/update-bundle/install", { plan_id: PLAN, confirm: true, ...(password === undefined ? {} : { password }) });
    assert.deepEqual([(await install()).body.error], ["password_required"]);
    const wrong = await install("not-the-password");
    assert.deepEqual([wrong.status, wrong.body.error], [403, "password_wrong"]);
    assert.equal(agent.seen.some(item => item.url === "/v1/bundle/install"), false);
    assert.equal((await call(running, cookie, "POST", "/api/v1/users", { username: "second", password: "second-password-1", role: "admin" })).status, 201);
    const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username: "second", password: "second-password-1" }) });
    const second = (login.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
    const good = await call(running, second, "POST", "/api/v1/admin/update-bundle/install", { plan_id: PLAN, confirm: true, password: "second-password-1" });
    assert.equal(good.status, 202);
    assert.deepEqual(agent.seen.at(-1)?.body, { plan_id: PLAN, downgrade_confirmed: true });
    for (let attempt = 0; attempt < 4; attempt += 1) await install("still-wrong");
    const held = await install("still-wrong");
    assert.deepEqual([held.status, held.body.error], [429, "too_many_attempts"]);
    assert.doesNotMatch(fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8"), /second-password-1|still-wrong/);
  });
});

test("an operator who is not an administrator cannot reach any of it", async () => {
  await withServer(ON, async (running, agent, cookie) => {
    assert.equal((await call(running, cookie, "POST", "/api/v1/users", { username: "guard", password: "guard-password-1", role: "operator" })).status, 201);
    const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username: "guard", password: "guard-password-1" }) });
    const guard = (login.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
    assert.equal((await call(running, guard, "GET", "/api/v1/admin/update-bundle")).status, 403);
    assert.equal((await upload(running, guard, "x")).status, 403);
    assert.equal((await call(running, guard, "POST", "/api/v1/admin/update-bundle/install", { plan_id: PLAN, confirm: true })).status, 403);
    assert.equal((await fetch(`${running.base}/api/v1/admin/update-bundle`)).status, 401);
    assert.equal(agent.seen.length, 0);
  });
});
