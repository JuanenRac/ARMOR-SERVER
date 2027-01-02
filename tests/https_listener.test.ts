// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// The second HTTPS listener (ARMOR_HTTPS=1): off by default, HTTP untouched, its own session cookies, Studio's HTTPS page admitted, WSS, and a certificate that arrives or changes later.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { createArmorApp } from "../src/app.js";
import { ConfigError, readConfig } from "../src/config.js";
import { incomingCookies, isStudioHttpsOrigin, outgoingCookie } from "../src/https_listener.js";
import { SECRETS, tempDir, noOpenssl } from "./helpers.js";

/** A throwaway certificate for 127.0.0.1, by address and by name, made with the openssl of the machine (its own configuration is not needed). */
function certificate(dir: string): { certPath: string; keyPath: string } {
  const certPath = path.join(dir, "fullchain.pem"), keyPath = path.join(dir, "leaf.key");
  const { OPENSSL_CONF: _unused, ...env } = process.env;
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost"], { env, stdio: "ignore" });
  return { certPath, keyPath };
}

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };
function ask(secure: boolean, port: number, route: string, options: { method?: string; headers?: Record<string, string>; body?: string; ca?: Buffer } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = (secure ? https : http).request({ hostname: "127.0.0.1", port, path: route, method: options.method ?? "GET", headers: options.headers, ca: options.ca, agent: false }, response => {
      let body = "";
      response.on("data", chunk => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

const settings = (dir: string, extra: Record<string, string> = {}) => ({ ...SECRETS, ARMOR_DATA_DIR: tempDir(), ARMOR_HTTPS: "1", ARMOR_HTTPS_PORT: "18443", ARMOR_HTTPS_CERT_PATH: path.join(dir, "fullchain.pem"), ARMOR_HTTPS_KEY_PATH: path.join(dir, "leaf.key"), ...extra });

test("it is off by default; on, it needs its two paths, a port of its own and a main port that is plain HTTP", { skip: noOpenssl }, () => {
  const dir = tempDir();
  assert.equal(readConfig({ ...SECRETS }).https, null);
  assert.equal(readConfig(settings(dir, { ARMOR_HTTPS: "0" })).https, null);
  assert.deepEqual(readConfig(settings(dir)).https, { port: 18443, studioPort: 18444, certPath: path.join(dir, "fullchain.pem"), keyPath: path.join(dir, "leaf.key") });
  assert.throws(() => readConfig({ ...SECRETS, ARMOR_HTTPS: "1" }), ConfigError);
  assert.throws(() => readConfig(settings(dir, { ARMOR_HTTPS_PORT: "18080" })), ConfigError);
  const { certPath, keyPath } = certificate(dir);
  assert.throws(() => readConfig(settings(dir, { TLS_CERT_PATH: certPath, TLS_KEY_PATH: keyPath })), ConfigError);
});

test("the session cookies of the HTTPS port have names of their own, and a plain one is not read there", () => {
  assert.equal(incomingCookies("armor_studio_sid=plain; __Host-armor_studio_sid=safe; other=1"), "armor_studio_sid=safe; other=1");
  assert.equal(incomingCookies("armor_studio_sid=plain; armor_operator_sid=plain"), "");
  assert.equal(incomingCookies(undefined), undefined);
  const line = outgoingCookie("armor_studio_sid=abc; Path=/; HttpOnly; SameSite=Strict");
  assert.equal(line, "__Host-armor_studio_sid=abc; Path=/; HttpOnly; SameSite=Strict; Secure");
  assert.equal(outgoingCookie(line), line);
  assert.equal(outgoingCookie("something=1; Path=/"), "something=1; Path=/");
});

test("only Studio's HTTPS page of the same name counts as Studio", () => {
  assert.equal(isStudioHttpsOrigin("https://armor.lan:18444", "armor.lan:18443", 18444), true);
  for (const origin of ["http://armor.lan:18444", "https://armor.lan:18445", "https://evil.example:18444", undefined]) assert.equal(isStudioHttpsOrigin(origin, "armor.lan:18443", 18444), false);
});

test("HTTP keeps answering as before while HTTPS waits for its certificate, then serves the API, the sign-in and the live channel", { skip: noOpenssl }, async () => {
  const dir = tempDir();
  const config = readConfig(settings(dir));
  const app = createArmorApp({ ...config, https: { ...config.https!, port: 0 } }, "test");
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const plain = (app.server.address() as { port: number }).port;
  try {
    await app.https!.start("127.0.0.1");
    assert.equal(app.https!.port, undefined);                       // no certificate yet
    assert.equal((await ask(false, plain, "/healthz")).status, 200);

    const { certPath } = certificate(dir);
    await app.https!.check();
    const secure = app.https!.port!;
    const ca = fs.readFileSync(certPath);
    const health = await ask(true, secure, "/healthz", { ca });
    assert.equal(health.status, 200);
    assert.equal(health.headers["strict-transport-security"], undefined);
    assert.equal((await ask(false, plain, "/healthz")).status, 200);   // still plain HTTP

    const origin = "https://127.0.0.1:18444";
    const login = await ask(true, secure, "/api/v1/studio/session", { method: "POST", ca, headers: { "content-type": "application/json", origin }, body: JSON.stringify({ username: SECRETS.ARMOR_STUDIO_USERNAME, password: SECRETS.ARMOR_STUDIO_PASSWORD }) });
    assert.equal(login.status, 201);
    assert.equal(login.headers["access-control-allow-origin"], origin);
    const cookies = login.headers["set-cookie"]!;
    assert.ok(cookies.some(line => line.startsWith("__Host-armor_studio_sid=") && /; Secure/.test(line)));
    assert.ok(!cookies.some(line => line.startsWith("armor_studio_sid=")));
    const jar = cookies.map(line => line.split(";")[0]).join("; ");

    const session = await ask(true, secure, "/api/v1/studio/session", { ca, headers: { cookie: jar, origin } });
    assert.equal(session.status, 200);
    assert.match(session.body, /"authenticated":true/);
    // The same value under the plain name is not a session on the HTTPS port.
    const plainName = jar.replace("__Host-", "").replace("__Secure-", "");
    assert.doesNotMatch((await ask(true, secure, "/api/v1/studio/session", { ca, headers: { cookie: plainName } })).body, /"authenticated":true/);

    // Another site is not Studio, over HTTPS either, and the HTTP port does not admit the HTTPS page.
    const foreign = await ask(true, secure, "/api/v1/studio/session", { method: "DELETE", ca, headers: { cookie: jar, origin: "https://evil.example" } });
    assert.equal(foreign.status, 403);
    assert.equal((await ask(false, plain, "/healthz", { headers: { origin } })).headers["access-control-allow-origin"], undefined);

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(`wss://127.0.0.1:${secure}/api/v1/events`, { ca, origin, headers: { cookie: jar } });
      socket.on("open", () => { socket.terminate(); resolve(); });
      socket.on("error", reject);
    });
  } finally {
    await app.close();
  }
});
