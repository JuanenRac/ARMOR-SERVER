// The order to send a firmware package of the store to the solar screen: the server does it over HTTPS pinned to the certificate trusted for the screen, with a simulated screen at the other end.
// Only a signed package of the store goes, the login of the screen is used for the job and never kept, every refusal of the screen is told as it was, and a screen that does not come back is told so.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import crypto, { X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { FirmwareStore } from "../src/firmware_store.js";
import { ScreenPushError, ScreenPushService, SCREEN_IMAGE_MAX_BYTES, SCREEN_IMAGE_MIN_BYTES, type ScreenPushJob } from "../src/firmware_screen_push.js";
import { normaliseFingerprint, PanelRegistry } from "../src/node_panel_proxy.js";
import { registerFirmwareScreenPushRoutes } from "../src/routes/firmware_screen_push.js";
import { startServer, studioCookie } from "./helpers.js";

const keys = crypto.generateKeyPairSync("ed25519");
const keyHex = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const sha = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
function image(project: string, version: string, fill = 7): Buffer {
  const bytes = Buffer.alloc(120 * 1024, fill);
  bytes[0] = 0xe9;
  bytes.writeUInt32LE(0xabcd5432, 32);
  bytes.fill(0, 48, 112);
  bytes.write(version, 48, "latin1");
  bytes.write(project, 80, "latin1");
  return bytes;
}
const sign = (bytes: Buffer, project: string, board: string, version: string) => crypto.sign(null, Buffer.from(`armor-fw/1|${project}|${board}|${version}|${sha(bytes)}`), keys.privateKey).toString("hex");
const temporary = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const PASSWORD = "screen-secret-9";
type Seen = { line: string; headers: http.IncomingHttpHeaders; body: Buffer };
type Behaviour = {
  version: string; kind: string; pushStatus: number; pushError?: string; loginStatus: number;
  /** What happens to the version after a push the screen accepted: it takes the new one (default), keeps the old one after a restart, or never answers again. */
  afterPush: "new" | "back" | "gone"; downFor: number;
};

/** A simulated screen: its own certificate, its account, its switch and the way it answers a push. */
async function fakeScreen(secure: { key: string; cert: string }, behaviour: Partial<Behaviour> = {}) {
  const state: Behaviour = { version: "0.2.2", kind: "solar-hmi", pushStatus: 200, loginStatus: 200, afterPush: "new", downFor: 1, ...behaviour };
  const seen: Seen[] = [];
  let pushed: string | undefined, down = 0;
  const handler: http.RequestListener = (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      seen.push({ line: `${request.method} ${request.url}`, headers: request.headers, body: Buffer.concat(chunks) });
      const send = (status: number, body: unknown, extra: Record<string, string> = {}) => { response.writeHead(status, { "Content-Type": "application/json", ...extra }); response.end(JSON.stringify(body)); };
      if (request.url === "/api/v1/session") {
        if (pushed !== undefined) {
          if (state.afterPush === "gone") return request.socket.destroy();
          if (down < state.downFor) { down += 1; return request.socket.destroy(); }
        }
        return send(200, { kind: state.kind, version: pushed !== undefined && state.afterPush === "new" ? pushed : state.version });
      }
      if (request.url === "/api/v1/login") return state.loginStatus === 200 ? send(200, { ok: true }, { "Set-Cookie": "armor_session=screen-token; Path=/; HttpOnly" }) : send(state.loginStatus, { error: "wrong_credentials" });
      if (request.url === "/api/v1/logout") return send(200, { ok: true });
      if (request.url === "/api/v1/update/push") {
        if (state.pushStatus !== 200) return send(state.pushStatus, { error: state.pushError ?? "image_invalid" });
        pushed = "0.2.3";
        return send(200, { ok: true });
      }
      return send(404, { error: "not_found" });
    });
  };
  const server = https.createServer(secure, handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, seen, state, close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }) };
}

function certificate(t: test.TestContext): { key: string; cert: string; fingerprint: string } | undefined {
  const dir = temporary("armor-screen-cert-");
  const { OPENSSL_CONF: _unused, ...env } = process.env;
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", path.join(dir, "k.pem"), "-out", path.join(dir, "c.pem"), "-days", "1", "-subj", "/CN=screen"], { env: { ...env, MSYS_NO_PATHCONV: "1" }, stdio: "ignore" });
    const key = fs.readFileSync(path.join(dir, "k.pem"), "utf8"), cert = fs.readFileSync(path.join(dir, "c.pem"), "utf8");
    return { key, cert, fingerprint: normaliseFingerprint(new X509Certificate(cert).fingerprint256)! };
  } catch { t.skip("openssl is not available"); return undefined; }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** A store holding a package of the screen (and one of a node), signed with a key of this test. */
function holdingStore(dir: string, versions: string[] = ["0.2.3"]) {
  const store = new FirmwareStore({ dir, keep: 3, keyHex });
  const ids: string[] = [];
  for (const version of versions) {
    const bytes = image("armor_solar_hmi", version);
    ids.push(store.add({ bytes, name: "armor_solar_hmi-rev3.bin", signature: sign(bytes, "armor_solar_hmi", "rev3", version), by: "admin", source: "upload" }).entry.id);
  }
  const radar = image("armor_radar", "1.0.0");
  const radarId = store.add({ bytes: radar, name: "armor_radar-s3-eth.bin", signature: sign(radar, "armor_radar", "s3-eth", "1.0.0"), by: "admin", source: "upload" }).entry.id;
  return { store, ids, radarId };
}

type Audit = { action: string; outcome: string; actor?: string; target?: string; detail?: string };
/** The routes mounted on a small app: an administrator is the request that says x-role: admin; the switches are the ones the test sets. */
async function mount(options: { fingerprint?: string; port: number; scheme?: "https" | "http"; switches?: Record<string, boolean>; waitS?: number; versions?: string[] }) {
  const dataDir = temporary("armor-screen-data-");
  process.env.ARMOR_ADMIN_NODE_PORT = String(options.port);
  const registry = new PanelRegistry(path.join(dataDir, "node_panels.json"), true);
  registry.set({ id: "screen-1", address: "127.0.0.1", scheme: options.scheme ?? "https", port: options.port, ...(options.fingerprint ? { fingerprint: options.fingerprint } : {}), label: "Kitchen" });
  const switches: Record<string, boolean> = { "admin.firmware_store": true, "admin.firmware_screen_push": true, ...(options.switches ?? {}) };
  const trail: Audit[] = [];
  const held = holdingStore(path.join(dataDir, "store"), options.versions);
  const context = {
    audit: { record: (entry: Audit) => { trail.push(entry); } },
    requireAdmin: (request: express.Request, response: express.Response, next: express.NextFunction) => (request.header("x-role") === "admin" ? next() : response.status(request.header("x-role") ? 403 : 401).json({ error: "an administrator is required" })),
    requireElevated: (_request: express.Request, _response: express.Response, next: express.NextFunction) => next(),
    studioUser: () => ({ username: "boss" }),
    config: { dataDir, firmwareScreenPush: { enabled: true, waitS: options.waitS ?? 30 } },
    securitySettings: { get: (key: string) => switches[key] === true },
  };
  const app = express();
  app.use(express.json());
  const service = registerFirmwareScreenPushRoutes(app, context as never, held.store, { settleMs: 5, pollMs: 10 });
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (method: string, url: string, body?: unknown, role: string | null = "admin") => fetch(`${base}${url}`, { method, headers: { "Content-Type": "application/json", ...(role ? { "x-role": role } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const order = (extra: Record<string, unknown> = {}) => ({ panel_id: "screen-1", store_id: held.ids[0], panel_user: "owner", panel_password: PASSWORD, ...extra });
  const finished = async (id: string): Promise<ScreenPushJob> => {
    for (let n = 0; n < 400; n += 1) {
      const job = await (await call("GET", `/api/v1/admin/firmware/screen-push/${id}`)).json() as ScreenPushJob;
      if (job.finished !== undefined) return job;
      await wait(10);
    }
    throw new Error("the job did not finish");
  };
  return { call, order, finished, trail, held, dataDir, service, stop: async () => { delete process.env.ARMOR_ADMIN_NODE_PORT; await new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

test("a signed package goes to the screen over the pinned connection: sign in, push with its signature, sign out, wait for the new version", async t => {
  const cert = certificate(t); if (!cert) return;
  const screen = await fakeScreen(cert);
  const run = await mount({ port: screen.port, fingerprint: cert.fingerprint });
  try {
    const started = await run.call("POST", "/api/v1/admin/firmware/screen-push", run.order());
    assert.equal(started.status, 202);
    const job = await run.finished(((await started.json()) as { id: string }).id);
    assert.deepEqual([job.state, job.version_before, job.version_after, job.progress], ["done", "0.2.2", "0.2.3", 100]);
    assert.deepEqual(screen.seen.map(item => item.line).filter(line => line !== "GET /api/v1/session" && !line.endsWith("session")),
      ["POST /api/v1/login", "POST /api/v1/update/push", "POST /api/v1/logout"]);
    const login = screen.seen.find(item => item.line === "POST /api/v1/login")!;
    assert.deepEqual(JSON.parse(login.body.toString()), { user: "owner", password: PASSWORD });
    const push = screen.seen.find(item => item.line === "POST /api/v1/update/push")!;
    const entry = run.held.store.get(run.held.ids[0])!;
    assert.equal(push.headers["x-armor-signature"], entry.signature);
    assert.equal(push.headers["x-armor-password"], PASSWORD);
    assert.equal(push.headers["x-requested-with"], "armor");
    assert.equal(push.headers.cookie, "armor_session=screen-token");
    assert.equal(push.headers["content-type"], "application/octet-stream");
    assert.equal(sha(push.body), entry.sha256, "the screen got exactly the signed bytes");
    // how the screen got on is noted in the store, and the login is nowhere
    assert.equal(run.held.store.attempts()["screen-screen-1"]?.ok, true);
    const everything = JSON.stringify(run.trail) + JSON.stringify(job) + JSON.stringify(run.held.store.attempts());
    assert.equal(everything.includes(PASSWORD), false);
    assert.deepEqual(run.trail.map(item => `${item.action}:${item.outcome}`), ["admin.firmware.screen_push.start:allowed", "admin.firmware.screen_push.finish:allowed"]);
    assert.equal(run.trail[1].actor, "boss");
    assert.equal(run.trail[1].target, "screen-1");
  } finally { await run.stop(); await screen.close(); }
});

test("the list of screens names only the panels over https whose certificate was trusted, and nothing is said while the option is off", async t => {
  const cert = certificate(t); if (!cert) return;
  const screen = await fakeScreen(cert);
  const on = await mount({ port: screen.port, fingerprint: cert.fingerprint });
  const off = await mount({ port: screen.port, fingerprint: cert.fingerprint, switches: { "admin.firmware_screen_push": false } });
  try {
    const list = await (await on.call("GET", "/api/v1/admin/firmware/screen-push")).json() as { enabled: boolean; screens: Array<{ id: string; label?: string }> };
    assert.deepEqual([list.enabled, list.screens.map(item => item.id), list.screens[0].label], [true, ["screen-1"], "Kitchen"]);
    assert.deepEqual(await (await off.call("GET", "/api/v1/admin/firmware/screen-push")).json(), { enabled: false });
  } finally { await on.stop(); await off.stop(); await screen.close(); }
});

test("off by default and for anyone but an administrator: nothing reaches the screen", async t => {
  const cert = certificate(t); if (!cert) return;
  const screen = await fakeScreen(cert);
  const off = await mount({ port: screen.port, fingerprint: cert.fingerprint, switches: { "admin.firmware_screen_push": false } });
  const noStore = await mount({ port: screen.port, fingerprint: cert.fingerprint, switches: { "admin.firmware_store": false } });
  const on = await mount({ port: screen.port, fingerprint: cert.fingerprint });
  try {
    const refused = await off.call("POST", "/api/v1/admin/firmware/screen-push", off.order());
    assert.deepEqual([refused.status, ((await refused.json()) as { error: string }).error], [403, "firmware_screen_push_disabled"]);
    const noPackages = await noStore.call("POST", "/api/v1/admin/firmware/screen-push", noStore.order());
    assert.deepEqual([noPackages.status, ((await noPackages.json()) as { error: string }).error], [403, "firmware_store_disabled"]);
    for (const role of ["operator", "viewer", "panel"]) assert.equal((await on.call("POST", "/api/v1/admin/firmware/screen-push", on.order(), role)).status, 403, role);
    assert.equal((await on.call("POST", "/api/v1/admin/firmware/screen-push", on.order(), null)).status, 401);
    assert.equal((await on.call("GET", "/api/v1/admin/firmware/screen-push", undefined, "operator")).status, 403);
    assert.equal(screen.seen.length, 0, "the screen was never asked");
    assert.deepEqual(off.trail.map(item => `${item.outcome}:${item.detail}`), ["denied:firmware_screen_push_disabled"]);
    assert.equal(on.trail.length, 0);
  } finally { await off.stop(); await noStore.stop(); await on.stop(); await screen.close(); }
});

test("a panel that is not pinned, or another certificate than the trusted one, is refused before anything is written", async t => {
  const cert = certificate(t); if (!cert) return;
  const screen = await fakeScreen(cert);
  const notTrusted = await mount({ port: screen.port });
  const plain = await mount({ port: screen.port, scheme: "http", fingerprint: undefined });
  const wrongPin = await mount({ port: screen.port, fingerprint: "00".repeat(32) });
  try {
    for (const run of [notTrusted, plain]) {
      const refused = await run.call("POST", "/api/v1/admin/firmware/screen-push", run.order());
      assert.deepEqual([refused.status, ((await refused.json()) as { error: string }).error], [409, "panel_not_pinned"]);
    }
    const unknown = await notTrusted.call("POST", "/api/v1/admin/firmware/screen-push", notTrusted.order({ panel_id: "../etc" }));
    assert.equal(unknown.status, 422);
    const started = await wrongPin.call("POST", "/api/v1/admin/firmware/screen-push", wrongPin.order());
    assert.equal(started.status, 202);
    const job = await wrongPin.finished(((await started.json()) as { id: string }).id);
    assert.deepEqual([job.state, job.error], ["failed", "screen_certificate_changed"]);
    assert.equal(screen.seen.length, 0, "no request went to a screen that showed another certificate");
    assert.equal(wrongPin.trail.at(-1)?.outcome, "failed");
  } finally { await notTrusted.stop(); await plain.stop(); await wrongPin.stop(); await screen.close(); }
});

test("what the screen refuses is told as the screen said it, and the session is closed", async t => {
  const cert = certificate(t); if (!cert) return;
  for (const [pushStatus, error] of [[403, "push_off"], [422, "signature_invalid"], [422, "image_invalid"], [413, "too_big"], [403, "wrong_credentials"]] as const) {
    const screen = await fakeScreen(cert, { pushStatus, pushError: error });
    const run = await mount({ port: screen.port, fingerprint: cert.fingerprint });
    try {
      const started = await run.call("POST", "/api/v1/admin/firmware/screen-push", run.order());
      const job = await run.finished(((await started.json()) as { id: string }).id);
      assert.deepEqual([job.state, job.error], ["failed", error]);
      assert.equal(screen.seen.at(-1)?.line, "POST /api/v1/logout", "it signed out of the screen");
      assert.equal(run.held.store.attempts()["screen-screen-1"]?.ok, false);
      assert.equal(JSON.stringify(run.trail).includes(PASSWORD), false);
    } finally { await run.stop(); await screen.close(); }
  }
});

test("a wrong account stops at the sign-in: the image is never handed over", async t => {
  const cert = certificate(t); if (!cert) return;
  const screen = await fakeScreen(cert, { loginStatus: 401 });
  const run = await mount({ port: screen.port, fingerprint: cert.fingerprint });
  try {
    const started = await run.call("POST", "/api/v1/admin/firmware/screen-push", run.order());
    const job = await run.finished(((await started.json()) as { id: string }).id);
    assert.deepEqual([job.state, job.error], ["failed", "wrong_credentials"]);
    assert.equal(screen.seen.some(item => item.line.includes("update/push")), false);
  } finally { await run.stop(); await screen.close(); }
});

test("a version that is not newer, or something that is not the screen, is not sent", async t => {
  const cert = certificate(t); if (!cert) return;
  const same = await fakeScreen(cert, { version: "0.2.3" });
  const radar = await fakeScreen(cert, { kind: "radar" });
  const a = await mount({ port: same.port, fingerprint: cert.fingerprint });
  const b = await mount({ port: radar.port, fingerprint: cert.fingerprint });
  try {
    const first = await a.finished(((await (await a.call("POST", "/api/v1/admin/firmware/screen-push", a.order())).json()) as { id: string }).id);
    assert.deepEqual([first.state, first.error], ["failed", "not_newer"]);
    const second = await b.finished(((await (await b.call("POST", "/api/v1/admin/firmware/screen-push", b.order())).json()) as { id: string }).id);
    assert.deepEqual([second.state, second.error], ["failed", "not_a_screen"]);
    for (const screen of [same, radar]) assert.equal(screen.seen.some(item => item.line.startsWith("POST")), false, "nothing was posted");
  } finally { await a.stop(); await b.stop(); await same.close(); await radar.close(); }
});

test("only a package of the screen's program is sent: another kind, an unknown id and a missing login are refused up front", async t => {
  const cert = certificate(t); if (!cert) return;
  const screen = await fakeScreen(cert);
  const run = await mount({ port: screen.port, fingerprint: cert.fingerprint });
  try {
    const code = async (extra: Record<string, unknown>) => { const reply = await run.call("POST", "/api/v1/admin/firmware/screen-push", run.order(extra)); return [reply.status, ((await reply.json()) as { error: string }).error]; };
    assert.deepEqual(await code({ store_id: run.held.radarId }), [422, "wrong_image_kind"]);
    assert.deepEqual(await code({ store_id: "solar-hmi:rev3:9.9.9" }), [404, "unknown_package"]);
    assert.deepEqual(await code({ panel_password: "" }), [422, "no_panel_login"]);
    assert.deepEqual(await code({ panel_user: "" }), [422, "no_panel_login"]);
    assert.deepEqual(await code({ panel_password: "p".repeat(129) }), [422, "no_panel_login"]);
    assert.deepEqual(await code({ panel_password: "contraseña" }), [422, "password_not_sendable"]);
    assert.equal(screen.seen.length, 0);
    assert.equal(run.trail.every(item => item.outcome === "denied"), true);
  } finally { await run.stop(); await screen.close(); }
});

test("a screen that comes back with the old version went back by itself; one that does not come back is told so", async t => {
  const cert = certificate(t); if (!cert) return;
  const back = await fakeScreen(cert, { afterPush: "back", downFor: 2 });
  const gone = await fakeScreen(cert, { afterPush: "gone" });
  const a = await mount({ port: back.port, fingerprint: cert.fingerprint });
  const b = await mount({ port: gone.port, fingerprint: cert.fingerprint, waitS: 30 });
  try {
    const first = await a.finished(((await (await a.call("POST", "/api/v1/admin/firmware/screen-push", a.order())).json()) as { id: string }).id);
    assert.deepEqual([first.state, first.error, first.rolled_back, first.version_after], ["failed", "screen_went_back", true, undefined]);
    assert.match(a.trail.at(-1)?.detail ?? "", /went back to the previous version/);
    // the second one is given a short wait through the service itself (the setting's least is thirty seconds)
    const service = new ScreenPushService({ pinned: () => ({ host: "127.0.0.1", port: gone.port, fingerprint: cert.fingerprint }), store: () => b.held.store, restartWaitMs: () => 120, settleMs: 5, pollMs: 10 });
    const job = service.start({ panelId: "screen-1", storeId: b.held.ids[0], login: { user: "owner", password: PASSWORD } });
    while (job.finished === undefined) await wait(10);
    assert.deepEqual([job.state, job.error], ["failed", "screen_not_back"]);
  } finally { await a.stop(); await b.stop(); await back.close(); await gone.close(); }
});

test("one job at a time, and the sizes the screen's slot takes are checked here too", async t => {
  const cert = certificate(t); if (!cert) return;
  const screen = await fakeScreen(cert);
  const run = await mount({ port: screen.port, fingerprint: cert.fingerprint });
  try {
    const first = await run.call("POST", "/api/v1/admin/firmware/screen-push", run.order());
    assert.equal(first.status, 202);
    const second = await run.call("POST", "/api/v1/admin/firmware/screen-push", run.order());
    assert.deepEqual([second.status, ((await second.json()) as { error: string }).error], [409, "job_running"]);
    await run.finished(((await first.json()) as { id: string }).id);
    // the limits of the slot
    const pin = { host: "127.0.0.1", port: screen.port, fingerprint: cert.fingerprint };
    const sized = (size: number) => new ScreenPushService({ pinned: () => pin, store: () => ({ image: () => ({ entry: { type: "solar-hmi", board: "rev3", version: "0.2.3", sha256: "", signature: "" }, bytes: Buffer.alloc(size) }), recordAttempt: () => undefined }) });
    for (const size of [SCREEN_IMAGE_MIN_BYTES - 1, SCREEN_IMAGE_MAX_BYTES + 1]) assert.throws(() => sized(size).start({ panelId: "screen-1", storeId: "x", login: { user: "o", password: "p" } }), (error: unknown) => error instanceof ScreenPushError && error.code === "bad_size");
    assert.equal(SCREEN_IMAGE_MAX_BYTES, 6 * 1024 * 1024);
  } finally { await run.stop(); await screen.close(); }
});

test("a store package damaged on the disk is not sent", async t => {
  const cert = certificate(t); if (!cert) return;
  const screen = await fakeScreen(cert);
  const run = await mount({ port: screen.port, fingerprint: cert.fingerprint });
  try {
    const found: string[] = [];
    const walk = (folder: string): void => { for (const item of fs.readdirSync(folder, { withFileTypes: true })) { const full = path.join(folder, item.name); if (item.isDirectory()) walk(full); else if (full.includes("solar-hmi") && item.name === "image.bin") found.push(full); } };
    walk(path.join(run.dataDir, "store"));
    assert.equal(found.length, 1);
    const file = found[0];
    const bytes = fs.readFileSync(file);
    bytes[200] ^= 0xff;
    fs.writeFileSync(file, bytes);
    const reply = await run.call("POST", "/api/v1/admin/firmware/screen-push", run.order());
    assert.deepEqual([reply.status, ((await reply.json()) as { error: string }).error], [500, "package_corrupt"]);
    assert.equal(screen.seen.length, 0);
  } finally { await run.stop(); await screen.close(); }
});

test("the real server keeps it off by default, wants an administrator and takes the option from Security", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    assert.equal((await fetch(`${running.base}/api/v1/admin/firmware/screen-push`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 401);
    const off = await fetch(`${running.base}/api/v1/admin/firmware/screen-push`, { method: "POST", headers, body: JSON.stringify({ panel_id: "screen-1", store_id: "x", panel_user: "o", panel_password: "p" }) });
    assert.deepEqual([off.status, ((await off.json()) as { error: string }).error], [403, "firmware_screen_push_disabled"]);
    assert.deepEqual(await (await fetch(`${running.base}/api/v1/admin/firmware/screen-push`, { headers })).json(), { enabled: false });
    const settings = await (await fetch(`${running.base}/api/v1/security/settings`, { headers })).json() as { settings?: Record<string, unknown> } & Record<string, unknown>;
    assert.equal((settings.settings ?? settings)["admin.firmware_screen_push"], false);
    const put = await fetch(`${running.base}/api/v1/security/settings`, { method: "PUT", headers, body: JSON.stringify({ "admin.firmware_screen_push": true }) });
    assert.equal(put.status, 200);
    // on, but the store is off: the order is still refused
    const stillOff = await fetch(`${running.base}/api/v1/admin/firmware/screen-push`, { method: "POST", headers, body: JSON.stringify({ panel_id: "screen-1", store_id: "x", panel_user: "o", panel_password: "p" }) });
    assert.deepEqual([stillOff.status, ((await stillOff.json()) as { error: string }).error], [403, "firmware_store_disabled"]);
    const list = await (await fetch(`${running.base}/api/v1/admin/firmware/screen-push`, { headers })).json() as { enabled: boolean; store_enabled: boolean; screens: unknown[] };
    assert.deepEqual([list.enabled, list.store_enabled, list.screens], [true, false, []]);
  } finally { await running.stop(); }
});

test("it starts from ARMOR_FIRMWARE_SCREEN_PUSH and its wait is kept inside the limits", async () => {
  await assert.rejects(startServer({ ARMOR_FIRMWARE_SCREEN_PUSH_WAIT_S: "5" }), /between 30 and 900/);
  const running = await startServer({ ARMOR_FIRMWARE_SCREEN_PUSH: "1", ARMOR_FIRMWARE_SCREEN_PUSH_WAIT_S: "45" });
  try {
    assert.deepEqual(running.config.firmwareScreenPush, { enabled: true, waitS: 45 });
    const cookie = await studioCookie(running.base);
    const list = await (await fetch(`${running.base}/api/v1/admin/firmware/screen-push`, { headers: { Cookie: cookie } })).json() as { enabled: boolean };
    assert.equal(list.enabled, true);
  } finally { await running.stop(); }
});
