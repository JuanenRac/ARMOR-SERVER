// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fromBase32, stepOf, totpCode } from "../src/totp.js";
import { SECRETS, startServer, studioCookie, type Running } from "./helpers.js";

const json = { "Content-Type": "application/json" };
const TOKEN = "m".repeat(32);
const socketName = () => (process.platform === "win32" ? `\\\\.\\pipe\\armor-maint-test-${process.pid}-${Date.now()}` : path.join(fs.mkdtempSync(path.join(os.tmpdir(), "armor-msock-")), "m.sock"));

type Seen = { method: string; url: string; body: Record<string, unknown>; token: string; totp: string };

/** A stand-in for the maintenance agent: the same paths and answers, recording what it was asked. */
async function fakeAgent(consoleEnabled = true, demandsCode = false): Promise<{ socket: string; seen: Seen[]; close: () => Promise<void> }> {
  const socket = socketName(), seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const token = String(request.headers["x-armor-maint-token"] ?? "");
      seen.push({ method: request.method ?? "", url: request.url ?? "", body, token, totp: String(request.headers["x-armor-maint-totp"] ?? "") });
      const send = (status: number, payload: unknown) => { response.writeHead(status, json); response.end(JSON.stringify(payload)); };
      if (token !== TOKEN) return send(401, { error: "unauthorized" });
      const url = request.url ?? "";
      // As the real agent with its second factor on: an order is refused without the code of the administrator's authenticator; looking is free, except for the key of a peer.
      if (demandsCode && (request.method !== "GET" || url.startsWith("/v1/remote/wireguard/peers/")) && request.headers["x-armor-maint-totp"] !== "123456") return send(403, { error: "totp_required" });
      if (request.method === "GET" && url.startsWith("/v1/overview")) return send(200, { agent: "0.1.0", components: [{ id: "server", installed: "0.5.4", latest: "0.5.5", status: "update_available" }], os: { packages: [] }, console: consoleEnabled, running: [], history: [] });
      if (request.method === "POST" && url === "/v1/updates") return send(202, { id: "job-1", kind: "update", state: "running", percent: 0, steps: [], log: [] });
      if (request.method === "POST" && url.endsWith("/rollback")) return send(202, { id: "job-2", state: "running" });
      if (url === "/v1/system/auto-updates") return send(200, { settings: { enabled: true, reboot: "disarmed", window_start: "03:00", window_end: "05:00", ...(request.method === "POST" ? body : {}) }, package: true, applied: [], reboot_required: false });
      if (url === "/v1/staging") return send(200, { enabled: request.method === "POST" ? body.enabled === true : false, source: request.method === "POST" ? "studio" : "env", wait_s: 30 });
      if (request.method === "POST" && url.startsWith("/v1/system/")) return send(202, { id: "job-3", state: "running" });
      if (request.method === "GET" && url.startsWith("/v1/jobs/")) return send(200, { id: "job-1", state: "done", percent: 100, log: ["x"], log_total: 1 });
      if (request.method === "POST" && url === "/v1/history/clear") return send(200, { ok: true, cleared: 3 });
      if (request.method === "GET" && url === "/v1/console") return send(200, { enabled: consoleEnabled });
      if (request.method === "POST" && url === "/v1/console/run") return consoleEnabled ? send(202, { id: "c1", state: "running", output: "", offset: 0 }) : send(403, { error: "console_disabled" });
      if (request.method === "GET" && url.startsWith("/v1/console/jobs/")) return send(200, { id: "c1", state: "done", code: 0, output: "hi\n", offset: 3, cwd: "/tmp" });
      if (request.method === "POST" && url.includes("/cancel")) return send(200, { ok: true });
      if (request.method === "GET" && url === "/v1/tls/ca") return send(200, { present: true, pin: "fRsI9SH78MeN93Xk+x0jam6g1I38j9Bv3yYxAwFoKZs=", subject: "CN=ARMOR Test Local Authority", not_after: "Sep 29 19:27:30 2126 GMT" });
      if (request.method === "GET" && url === "/v1/remote") return send(200, { wireguard: { configured: false, peers: [] }, ddns: { configured: false } });
      if (request.method === "POST" && url.startsWith("/v1/remote/")) return send(url.endsWith("/peers") ? 201 : 200, url.endsWith("/peers") ? { name: body.name, config: "[Interface]\nPrivateKey = SECRETKEY", qr_svg: null } : { ok: true });
      if (request.method === "GET" && url.startsWith("/v1/remote/wireguard/peers/")) return send(200, { name: "phone", config: "[Interface]\nPrivateKey = SECRETKEY", qr_svg: null });
      return send(404, { error: "not_found" });
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  return { socket, seen, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

const call = async (running: Running, cookie: string, method: string, route: string, body?: unknown, extra: Record<string, string> = {}) => {
  const response = await fetch(`${running.base}${route}`, { method, headers: { ...json, cookie, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
};

test("without a maintenance agent the screens say so and do nothing", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/maintenance/status")).body.available, false);
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/updates")).status, 503);
    assert.equal((await fetch(`${running.base}/api/v1/admin/updates`)).status, 401);
  } finally { await running.stop(); }
});

test("an administrator checks, installs, rolls back and upgrades the system, with the token, and all of it is in the audit trail", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/maintenance/status")).body.available, true);
    const overview = await call(running, cookie, "GET", "/api/v1/admin/updates?force=1");
    assert.equal(overview.status, 200);
    assert.equal(overview.body.components[0].status, "update_available");
    assert.ok(agent.seen.some(item => item.url === "/v1/overview?force=1"));
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/updates", { components: ["server", "studio"] })).status, 202);
    assert.deepEqual(agent.seen.at(-1)?.body, { components: ["server", "studio"], force: false });
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/updates", { components: ["server", "../etc"] })).status, 422);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/updates", { components: [] })).status, 422);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/updates/studio/rollback")).status, 202);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/updates/shell/rollback")).status, 404);
    assert.equal((await call(running, cookie, "DELETE", "/api/v1/admin/updates/history")).body.cleared, 3);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/system/check")).status, 202);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/system/upgrade")).status, 202);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/system/upgrade", { mode: "full" })).status, 202);
    assert.deepEqual(agent.seen.at(-1)?.body, { mode: "full" });
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/system/upgrade", { mode: "repair" })).status, 202);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/system/upgrade", { mode: "rm -rf" })).status, 422);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/system/reboot")).status, 202);
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/maintenance/jobs/job-1?since=0")).body.state, "done");
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/maintenance/jobs/..%2Fx")).status, 404);
    assert.ok(agent.seen.every(item => item.token === TOKEN), "every request carries the token");
    const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    for (const action of ["maintenance.check", "maintenance.update", "maintenance.rollback", "maintenance.system.check", "maintenance.system.upgrade", "maintenance.system.reboot", "maintenance.history.clear"]) assert.match(audit, new RegExp(action.replace(/\./g, "\\.")));
  } finally { await running.stop(); await agent.close(); }
});

test("the authenticator code the person typed is handed on to the agent for updates, rollback, WireGuard peers and the DDNS refresh, and only when it is six digits", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    const code = { "X-Armor-Maint-Totp": "123456" };
    await call(running, cookie, "POST", "/api/v1/admin/updates", { components: ["server"], force: true }, code);
    await call(running, cookie, "POST", "/api/v1/admin/updates/server/rollback", undefined, code);
    await call(running, cookie, "POST", "/api/v1/admin/remote/wireguard/peers", { name: "phone" }, code);
    await call(running, cookie, "GET", "/api/v1/admin/remote/wireguard/peers/phone", undefined, code);
    await call(running, cookie, "DELETE", "/api/v1/admin/remote/wireguard/peers/phone", undefined, code);
    await call(running, cookie, "POST", "/api/v1/admin/remote/ddns/update", undefined, code);
    for (const url of ["/v1/updates", "/v1/updates/server/rollback", "/v1/remote/wireguard/peers", "/v1/remote/wireguard/peers/phone", "/v1/remote/wireguard/peers/phone/remove", "/v1/remote/ddns/update"]) {
      assert.equal(agent.seen.find(item => item.url === url)?.totp, "123456", url);
    }
    await call(running, cookie, "POST", "/api/v1/admin/remote/ddns/update", undefined, { "X-Armor-Maint-Totp": "12ab56" });
    assert.equal(agent.seen.filter(item => item.url === "/v1/remote/ddns/update").at(-1)?.totp, "", "a code that is not six digits is not handed on");
    await call(running, cookie, "POST", "/api/v1/admin/updates", { components: ["server"] });
    assert.equal(agent.seen.filter(item => item.url === "/v1/updates").at(-1)?.totp, "", "no code, none sent");
  } finally { await running.stop(); await agent.close(); }
});

test("every call the agent may ask a code for carries the one the person typed", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    const code = { "X-Armor-Maint-Totp": "123456" };
    await call(running, cookie, "POST", "/api/v1/admin/system/upgrade", undefined, code);
    await call(running, cookie, "POST", "/api/v1/admin/system/reboot", undefined, code);
    await call(running, cookie, "PUT", "/api/v1/admin/system/auto-updates", { enabled: true }, code);
    await call(running, cookie, "PUT", "/api/v1/admin/maintenance/staging", { enabled: true }, code);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password: SECRETS.ARMOR_STUDIO_PASSWORD })).status, 200);
    await call(running, cookie, "POST", "/api/v1/admin/console/run", { command: "uptime" }, code);
    await call(running, cookie, "POST", "/api/v1/admin/remote/wireguard/setup", { endpoint: "home.example.org" }, code);
    await call(running, cookie, "POST", "/api/v1/admin/remote/ddns/setup", { provider: "duckdns", domain: "example" }, code);
    for (const url of ["/v1/system/upgrade", "/v1/system/reboot", "/v1/system/auto-updates", "/v1/staging", "/v1/console/run", "/v1/remote/wireguard/setup", "/v1/remote/ddns/setup"]) {
      assert.equal(agent.seen.find(item => item.url === url)?.totp, "123456", url);
    }
  } finally { await running.stop(); await agent.close(); }
});

test("an operator who is not an administrator cannot reach any of it", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    assert.equal((await call(running, cookie, "POST", "/api/v1/users", { username: "guard", password: "guard-password-1", role: "operator" })).status, 201);
    const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username: "guard", password: "guard-password-1" }) });
    const guard = (login.headers.getSetCookie()[0] ?? "").split(";")[0];
    for (const [method, route] of [["GET", "/api/v1/admin/updates"], ["POST", "/api/v1/admin/updates"], ["POST", "/api/v1/admin/system/upgrade"], ["POST", "/api/v1/admin/system/reboot"], ["DELETE", "/api/v1/admin/updates/history"], ["POST", "/api/v1/admin/console/unlock"], ["POST", "/api/v1/admin/console/run"], ["GET", "/api/v1/admin/console"]]) {
      assert.equal((await call(running, guard, method, route, method === "GET" ? undefined : {})).status, 403, route);
    }
    assert.equal(agent.seen.length, 0, "the agent was never asked");
  } finally { await running.stop(); await agent.close(); }
});

test("the console is locked until the password is given again, and every command is written down", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    const before = await call(running, cookie, "GET", "/api/v1/admin/console");
    assert.deepEqual([before.body.available, before.body.enabled, before.body.unlocked_until], [true, true, 0]);
    // locked: nothing reaches the agent
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/run", { command: "id" })).status, 403);
    assert.equal(agent.seen.filter(item => item.url.startsWith("/v1/console/run")).length, 0);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password: "not the password" })).status, 403);
    const opened = await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password: SECRETS.ARMOR_STUDIO_PASSWORD });
    assert.equal(opened.status, 200);
    assert.ok(opened.body.unlocked_until > Date.now());
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/run", { command: "   " })).status, 422);
    const run = await call(running, cookie, "POST", "/api/v1/admin/console/run", { command: "systemctl restart armor-server", cwd: "/etc", timeout: 30 });
    assert.equal(run.status, 202);
    assert.deepEqual(agent.seen.find(item => item.url === "/v1/console/run")?.body, { command: "systemctl restart armor-server", cwd: "/etc", timeout: 30 });
    const polled = await call(running, cookie, "GET", "/api/v1/admin/console/jobs/c1?since=0");
    assert.equal(polled.body.output, "hi\n");
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/jobs/c1/cancel")).status, 200);
    // locking again shuts it
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/lock")).body.unlocked_until, 0);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/run", { command: "id" })).status, 403);
    const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    assert.match(audit, /console\.unlock/);
    assert.match(audit, /systemctl restart armor-server/);
    assert.match(audit, /console\.exit/);
    assert.doesNotMatch(audit, /not the password|correct-horse-battery/, "no password is written in the audit trail");
  } finally { await running.stop(); await agent.close(); }
});

test("from outside the house the console asks for the second factor besides the password", async () => {
  const agent = await fakeAgent();
  // the test client (127.0.0.1) is "outside": the account sets its second factor up first
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN, ARMOR_LOCAL_NETWORKS: "10.99.0.0/16" });
  try {
    const cookie = await studioCookie(running.base);
    const password = SECRETS.ARMOR_STUDIO_PASSWORD;
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/console")).body.second_factor, true);
    const none = await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password });
    assert.deepEqual([none.status, none.body.error], [403, "totp_setup_required"]);
    const setup = await call(running, cookie, "POST", "/api/v1/studio/totp/setup", { password });
    const secret = fromBase32(String(setup.body.secret));
    const enabled = await call(running, cookie, "POST", "/api/v1/studio/totp/enable", { code: totpCode(secret, stepOf(Date.now()) - 1) });
    assert.equal(enabled.status, 200);
    const asked = await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password });
    assert.deepEqual([asked.status, asked.body.error], [403, "totp_required"]);
    const wrong = await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password, code: "not-a-code" });
    assert.deepEqual([wrong.status, wrong.body.error], [403, "wrong_code"]);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/run", { command: "id" })).status, 403);
    const opened = await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password, code: String((enabled.body.recovery_codes as string[])[0]) });
    assert.equal(opened.status, 200);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/run", { command: "id" })).status, 202);
  } finally { await running.stop(); await agent.close(); }
});

test("with remote.console_second_factor off the password alone unlocks the console from outside", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN, ARMOR_LOCAL_NETWORKS: "10.99.0.0/16" });
  try {
    const cookie = await studioCookie(running.base);
    running.app.context.securitySettings.update({ "remote.console_second_factor": false });
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/console")).body.second_factor, false);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password: SECRETS.ARMOR_STUDIO_PASSWORD })).status, 200);
  } finally { await running.stop(); await agent.close(); }
});

test("the console is open for the session that typed the password and not for another session of the same person", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const first = await studioCookie(running.base), second = await studioCookie(running.base);
    assert.notEqual(first, second);
    assert.equal((await call(running, first, "POST", "/api/v1/admin/console/unlock", { password: SECRETS.ARMOR_STUDIO_PASSWORD })).status, 200);
    assert.equal((await call(running, first, "POST", "/api/v1/admin/console/run", { command: "id" })).status, 202);
    // the other session of the same person finds it locked, says so, and cannot run or follow a command
    assert.equal((await call(running, second, "GET", "/api/v1/admin/console")).body.unlocked_until, 0);
    assert.equal((await call(running, second, "POST", "/api/v1/admin/console/run", { command: "id" })).status, 403);
    assert.equal((await call(running, second, "GET", "/api/v1/admin/console/jobs/c1?since=0")).status, 403);
    assert.equal((await call(running, second, "POST", "/api/v1/admin/console/jobs/c1/cancel")).status, 403);
    // locking from the other session does not shut the first one either
    await call(running, second, "POST", "/api/v1/admin/console/lock");
    assert.equal((await call(running, first, "POST", "/api/v1/admin/console/run", { command: "id" })).status, 202);
  } finally { await running.stop(); await agent.close(); }
});

test("five wrong passwords close the console's door for a while, and a console the agent keeps off says so", async () => {
  const agent = await fakeAgent(false);
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    for (let attempt = 0; attempt < 5; attempt += 1) assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password: "nope" + attempt })).status, 403);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password: SECRETS.ARMOR_STUDIO_PASSWORD })).status, 429, "even the right one waits");
    const state = await call(running, cookie, "GET", "/api/v1/admin/console");
    assert.equal(state.body.enabled, false);
  } finally { await running.stop(); await agent.close(); }
});

test("from outside, updating, going back, upgrading, restarting and importing an installation ask for the password again; looking does not", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN, ARMOR_LOCAL_NETWORKS: "10.99.0.0/16" });
  try {
    const cookie = await studioCookie(running.base);
    for (const [route, body] of [["/api/v1/admin/updates", { components: ["server"] }], ["/api/v1/admin/updates/server/rollback", undefined], ["/api/v1/admin/system/upgrade", {}], ["/api/v1/admin/system/reboot", {}], ["/api/v1/admin/installation", {}]] as const) {
      const refused = await call(running, cookie, "POST", route, body);
      assert.deepEqual([refused.status, refused.body.code], [403, "elevation_required"], route);
    }
    assert.equal(agent.seen.filter(item => item.url === "/v1/updates" || item.url.endsWith("/rollback") || item.url === "/v1/system/reboot").length, 0, "nothing reached the agent");
    assert.notEqual((await call(running, cookie, "POST", "/api/v1/admin/system/check", {})).body.code, "elevation_required");
  } finally { await running.stop(); await agent.close(); }
});

test("the VPN and the dynamic DNS name are asked for through the agent, with a new proof from outside, and no key or token is written down", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN, ARMOR_LOCAL_NETWORKS: "10.99.0.0/16" });   // the test client is then "outside"
  try {
    const cookie = await studioCookie(running.base);
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/remote")).status, 200);
    // from outside the house every change asks for the password again
    const refused = await call(running, cookie, "POST", "/api/v1/admin/remote/wireguard/peers", { name: "phone" });
    assert.deepEqual([refused.status, refused.body.code], [403, "elevation_required"]);
    assert.equal((await call(running, cookie, "POST", "/api/v1/studio/elevate", { password: SECRETS.ARMOR_STUDIO_PASSWORD })).status, 200);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/remote/wireguard/peers", { name: "bad name" })).status, 422);
    const made = await call(running, cookie, "POST", "/api/v1/admin/remote/wireguard/peers", { name: "phone", full_tunnel: true });
    assert.deepEqual([made.status, made.body.name], [201, "phone"]);
    assert.match(String(made.body.config), /PrivateKey/);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/remote/wireguard/setup", { endpoint: "casa.example.org:51820", lan: "192.168.0.0/24", port: 51820, evil: "x" })).status, 200);
    assert.equal((await call(running, cookie, "GET", "/api/v1/admin/remote/wireguard/peers/phone")).status, 200);
    assert.equal((await call(running, cookie, "DELETE", "/api/v1/admin/remote/wireguard/peers/phone")).status, 200);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/remote/ddns/setup", { provider: "duckdns", domain: "casa", token: "tok-ABCDEFGH-1234" })).status, 200);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/remote/ddns/update")).status, 200);
    assert.equal((await call(running, cookie, "POST", "/api/v1/admin/remote/ddns/remove")).status, 200);
    const setup = agent.seen.find(item => item.url === "/v1/remote/wireguard/setup")!;
    assert.deepEqual(Object.keys(setup.body).sort(), ["endpoint", "lan", "port"], "only the known fields go to the agent");
    const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    for (const action of ["remote.vpn.setup", "remote.vpn.peer.add", "remote.vpn.peer.show", "remote.vpn.peer.remove", "remote.ddns.setup", "remote.ddns.update", "remote.ddns.remove"]) assert.match(audit, new RegExp(action.replace(/\./g, "\\.")), action);
    assert.doesNotMatch(audit, /SECRETKEY|tok-ABCDEFGH-1234/);
  } finally { await running.stop(); await agent.close(); }
});

test("an administrator is given the pin of the installation's authority and the text that pairs a phone with it, for the host asked and no other", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    const pin = "fRsI9SH78MeN93Xk+x0jam6g1I38j9Bv3yYxAwFoKZs=";
    const named = await call(running, cookie, "GET", "/api/v1/admin/remote/tls?host=Casa.DuckDNS.org");
    assert.deepEqual([named.status, named.body.present, named.body.pin, named.body.text], [200, true, pin, `armor-pin:casa.duckdns.org:${pin}`]);
    assert.match(String(named.body.subject), /ARMOR Test Local Authority/);
    const bare = await call(running, cookie, "GET", "/api/v1/admin/remote/tls");
    assert.equal(bare.body.text, `armor-pin:${pin}`, "without a host the text is the pin alone, which the app takes for the host it is connected to");
    const bad = await call(running, cookie, "GET", "/api/v1/admin/remote/tls?host=a%3Ab%20c");
    assert.equal(bad.body.text, `armor-pin:${pin}`, "a host that is not a host name is not put in the text");
    assert.equal((await fetch(`${running.base}/api/v1/admin/remote/tls`)).status, 401);
  } finally { await running.stop(); await agent.close(); }
});

test("an administrator switches the automatic security updates and the agent can ask whether the system is armed", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    const read = await call(running, cookie, "GET", "/api/v1/admin/system/auto-updates");
    assert.equal(read.status, 200);
    assert.equal(read.body.settings.enabled, true);
    const put = await call(running, cookie, "PUT", "/api/v1/admin/system/auto-updates", { enabled: false, reboot: "never", window_start: "22:30" });
    assert.equal(put.status, 200);
    assert.deepEqual(agent.seen.at(-1)?.body, { enabled: false, reboot: "never", window_start: "22:30" });
    for (const bad of [{}, { enabled: "yes" }, { reboot: "always" }, { window_end: "5:00" }, { window_start: "24:00" }, { other: 1 }]) assert.equal((await call(running, cookie, "PUT", "/api/v1/admin/system/auto-updates", bad)).status, 422, JSON.stringify(bad));
    const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    assert.match(audit, /maintenance\.auto_updates/);
    assert.match(audit, /enabled=false/);
    // the agent's question: only with its own token, and it says nothing but whether something is armed
    assert.equal((await fetch(`${running.base}/api/v1/maintenance/armed`)).status, 401);
    assert.equal((await fetch(`${running.base}/api/v1/maintenance/armed`, { headers: { "X-Armor-Maint-Token": "x".repeat(32) } })).status, 401);
    const asked = await fetch(`${running.base}/api/v1/maintenance/armed`, { headers: { "X-Armor-Maint-Token": TOKEN } });
    assert.equal(asked.status, 200);
    assert.deepEqual(await asked.json(), { armed: false });
  } finally { await running.stop(); await agent.close(); }
});

test("without the maintenance agent nobody can ask whether the system is armed", async () => {
  const running = await startServer();
  try {
    assert.equal((await fetch(`${running.base}/api/v1/maintenance/armed`, { headers: { "X-Armor-Maint-Token": TOKEN } })).status, 401);
  } finally { await running.stop(); }
});

test("an administrator chooses whether a new server is tried on the side first, and nothing else can be set that way", async () => {
  const agent = await fakeAgent();
  const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    assert.equal((await fetch(`${running.base}/api/v1/admin/maintenance/staging`)).status, 401);
    const read = await call(running, cookie, "GET", "/api/v1/admin/maintenance/staging");
    assert.deepEqual([read.status, read.body.enabled, read.body.source], [200, false, "env"], "off until somebody turns it on");
    const put = await call(running, cookie, "PUT", "/api/v1/admin/maintenance/staging", { enabled: true });
    assert.deepEqual([put.status, put.body.enabled, put.body.source], [200, true, "studio"]);
    assert.deepEqual(agent.seen.at(-1)?.body, { enabled: true });
    const before = agent.seen.length;
    for (const bad of [{}, { enabled: "on" }, { enabled: 1 }, { enabled: true, wait: 5 }, { wait: 5 }]) assert.equal((await call(running, cookie, "PUT", "/api/v1/admin/maintenance/staging", bad)).status, 422, JSON.stringify(bad));
    assert.equal(agent.seen.length, before, "a refusal here never reaches the agent");
    assert.match(fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8"), /maintenance\.staging[\s\S]*enabled=true/);
  } finally { await running.stop(); await agent.close(); }
});

test("without the maintenance agent the staging switch says so", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    assert.deepEqual([(await call(running, cookie, "GET", "/api/v1/admin/maintenance/staging")).status, (await call(running, cookie, "PUT", "/api/v1/admin/maintenance/staging", { enabled: true })).status], [503, 503]);
  } finally { await running.stop(); }
});

const GUARDED_ORDERS: Array<[string, string, unknown?]> = [
  ["POST", "/api/v1/admin/updates", { components: ["server"] }],
  ["POST", "/api/v1/admin/updates/server/rollback"],
  ["POST", "/api/v1/admin/system/upgrade", { mode: "full" }],
  ["POST", "/api/v1/admin/system/reboot"],
  ["PUT", "/api/v1/admin/system/auto-updates", { enabled: true }],
  ["PUT", "/api/v1/admin/maintenance/staging", { enabled: true }],
  ["POST", "/api/v1/admin/console/run", { command: "uptime" }],
  ["POST", "/api/v1/admin/remote/wireguard/setup", { endpoint: "home.example.org" }],
  ["POST", "/api/v1/admin/remote/wireguard/peers", { name: "phone" }],
  ["GET", "/api/v1/admin/remote/wireguard/peers/phone"],
  ["DELETE", "/api/v1/admin/remote/wireguard/peers/phone"],
  ["POST", "/api/v1/admin/remote/ddns/setup", { provider: "duckdns", domain: "example" }],
  ["POST", "/api/v1/admin/remote/ddns/update"],
];

for (const [method, route, payload] of GUARDED_ORDERS) {
  test(`with an agent that demands the code, ${method} ${route} is refused without it and done with it`, async () => {
    const agent = await fakeAgent(true, true);
    const running = await startServer({ ARMOR_MAINT_SOCKET: agent.socket, ARMOR_MAINT_TOKEN: TOKEN });
    try {
      const cookie = await studioCookie(running.base);
      if (route.endsWith("/console/run")) assert.equal((await call(running, cookie, "POST", "/api/v1/admin/console/unlock", { password: SECRETS.ARMOR_STUDIO_PASSWORD })).status, 200);
      const without = await call(running, cookie, method, route, payload);
      assert.deepEqual([without.status, without.body.error], [403, "totp_required"], "the refusal of the agent reaches the person");
      const withCode = await call(running, cookie, method, route, payload, { "X-Armor-Maint-Totp": "123456" });
      assert.ok(withCode.status >= 200 && withCode.status < 300, `${withCode.status} ${JSON.stringify(withCode.body)}`);
    } finally { await running.stop(); await agent.close(); }
  });
}
