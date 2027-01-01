// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { FirmwareService, imageNames, NODE_KINDS, parseChecksum, projectMatchesKind, RELEASE_PUBLIC_KEY_HEX, RELEASE_SOURCES, versionOlder } from "../src/firmware.js";
import { startServer, studioCookie, type Running } from "./helpers.js";

const json = { "Content-Type": "application/json" };
const image = (fill: number, size = 120 * 1024) => { const bytes = Buffer.alloc(size, fill); bytes[0] = 0xe9; return bytes; };
const sha = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");

type Seen = { url: string; cookie: string; requestedWith: string; bytes: number; sha256: string };

/** A stand-in for a node's panel: its session, its login and its update route; after an update it comes back with the new version. */
async function fakeNode(options: { password?: string; version?: string; newVersion?: string; lieAboutHash?: boolean } = {}) {
  const state = { version: options.version ?? "0.5.0", reboot: 0 }, seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => { response.writeHead(status, { ...json, ...headers }); response.end(JSON.stringify(payload)); };
      const url = `${request.method} ${request.url}`;
      if (url === "GET /api/v1/session") {
        if (state.reboot > 0 && Date.now() < state.reboot) { response.destroy(); return; }
        return send(200, { node_id: "nodo-radar-2", kind: "radar", version: state.version, board: "s3-eth" });
      }
      if (url === "POST /api/v1/login") {
        const input = JSON.parse(raw.toString("utf8")) as { password?: string };
        return input.password === (options.password ?? "node-pass") ? send(200, { ok: true }, { "Set-Cookie": "armor_session=abc123; Path=/; HttpOnly" }) : send(401, { error: "wrong_credentials" });
      }
      if (url === "POST /api/v1/ota") {
        const cookie = String(request.headers.cookie ?? "");
        if (cookie !== "armor_session=abc123") return send(401, { error: "unauthorized" });
        seen.push({ url, cookie, requestedWith: String(request.headers["x-requested-with"] ?? ""), bytes: raw.length, sha256: sha(raw) });
        state.version = options.newVersion ?? "0.5.4";
        state.reboot = Date.now() + 120;
        return send(200, { ok: true, restart_required: true, version: state.version, bytes: raw.length, sha256: options.lieAboutHash ? "0".repeat(64) : sha(raw) });
      }
      return send(404, { error: "not_found" });
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, state, seen, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

/** A stand-in for GitHub's API: the latest release of every repository, with its image, its hash file or neither. */
async function fakeGithub(release: { tag: string; image: Buffer; checksum?: string | null; omitChecksumAsset?: boolean }) {
  const server = http.createServer((request, response) => {
    const url = request.url ?? "";
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    if (/^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(url)) {
      const assets = [{ name: "armor_radar.bin", browser_download_url: `${base}/dl/armor_radar.bin` }, ...(release.omitChecksumAsset ? [] : [{ name: "armor_radar.bin.sha256", browser_download_url: `${base}/dl/armor_radar.bin.sha256` }])];
      response.writeHead(200, json); response.end(JSON.stringify({ tag_name: `v${release.tag}`, assets })); return;
    }
    if (url === "/dl/armor_radar.bin") { response.writeHead(302, { Location: "/storage/armor_radar.bin" }); response.end(); return; }   // GitHub redirects a download
    if (url === "/storage/armor_radar.bin") { response.writeHead(200, { "Content-Type": "application/octet-stream" }); response.end(release.image); return; }
    if (url === "/dl/armor_radar.bin.sha256") { response.writeHead(200); response.end(`${release.checksum ?? sha(release.image)}  armor_radar.bin\n`); return; }
    response.writeHead(404); response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { api: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

async function withServer(node: { port: number }, github: { api: string } | null, run: (running: Running, cookie: string) => Promise<void>): Promise<void> {
  process.env.ARMOR_ADMIN_NODE_PORT = String(node.port);
  let refuseDowngrade = (): boolean => true;   // the setting of the server that starts below, once it exists
  const firmware = new FirmwareService({ nodePort: () => node.port, releaseApi: () => github?.api ?? "http://127.0.0.1:9", requireSignature: false, allowUnsignedUploads: true, settleMs: 20, pollMs: 20, restartWaitMs: 3000, betweenMs: 10, retryMs: 10, refuseDowngrade: () => refuseDowngrade() });
  const running = await startServer({}, { firmware });
  refuseDowngrade = () => running.app.context.securitySettings.get("admin.firmware_refuse_downgrade");
  try { await run(running, await studioCookie(running.base)); } finally { delete process.env.ARMOR_ADMIN_NODE_PORT; await running.stop(); }
}

const call = async (running: Running, cookie: string, method: string, url: string, body?: unknown, headers: Record<string, string> = json) => {
  const reply = await fetch(`${running.base}${url}`, { method, headers: { ...headers, Cookie: cookie }, body: body === undefined ? undefined : body instanceof Buffer ? new Uint8Array(body) : JSON.stringify(body) });
  return { status: reply.status, body: await reply.json().catch(() => ({})) as Record<string, any> };   // eslint-disable-line @typescript-eslint/no-explicit-any
};

const finished = async (running: Running, cookie: string, id: string) => {
  for (let i = 0; i < 200; i++) {
    const job = (await call(running, cookie, "GET", `/api/v1/admin/firmware/jobs/${id}`)).body;
    if (job.state === "done" || job.state === "failed") return job;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error("the job did not finish");
};

test("the hash file of a release is read the way sha256sum writes it", () => {
  const hash = "ab".repeat(32);
  assert.equal(parseChecksum(`${hash}  armor_radar.bin\n`), hash);
  assert.equal(parseChecksum(`${hash.toUpperCase()} *armor_radar.bin`), hash);
  assert.equal(parseChecksum(hash), hash);
  assert.equal(parseChecksum("not a hash"), undefined);
  assert.equal(parseChecksum(`${hash}ff`), undefined, "longer than a SHA-256");
});

test("an uploaded image updates a node: it signs in, sends the image, and waits for the node to come back with the new version", async () => {
  const node = await fakeNode();
  try {
    await withServer(node, null, async (running, cookie) => {
      const bytes = image(7);
      const uploaded = await call(running, cookie, "POST", "/api/v1/admin/firmware/uploads", bytes, { "Content-Type": "application/octet-stream", "X-Firmware-Name": "armor radar 0.5.4.bin" });
      assert.equal(uploaded.status, 201);
      assert.deepEqual([uploaded.body.bytes, uploaded.body.sha256, uploaded.body.name], [bytes.length, sha(bytes), "armor_radar_0.5.4.bin"]);

      const probe = await call(running, cookie, "POST", "/api/v1/admin/firmware/probe", { addresses: ["127.0.0.1"] });
      assert.deepEqual([probe.body.nodes[0].reachable, probe.body.nodes[0].version, probe.body.nodes[0].node_id, probe.body.nodes[0].kind], [true, "0.5.0", "nodo-radar-2", "radar"]);

      const started = await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind: "radar", source: "upload", upload_id: uploaded.body.id, targets: [{ address: "127.0.0.1", node_id: "nodo-radar-2" }], panel_user: "admin", panel_password: "node-pass" });
      assert.equal(started.status, 202);
      const job = await finished(running, cookie, started.body.id);
      assert.equal(job.state, "done");
      assert.deepEqual([job.targets[0].state, job.targets[0].version_before, job.targets[0].version_after], ["done", "0.5.0", "0.5.4"]);
      assert.deepEqual([job.targets[0].progress, job.targets[0].sent, job.targets[0].total], [100, bytes.length, bytes.length], "the console is told how far the picture got");
      assert.deepEqual(node.seen.map(item => [item.cookie, item.requestedWith, item.bytes, item.sha256]), [["armor_session=abc123", "armor", bytes.length, sha(bytes)]]);

      // the login of the node is not in what the job says about itself, nor in the audit trail
      assert.doesNotMatch(JSON.stringify(job), /node-pass/);
      const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
      assert.match(audit, /admin\.firmware\.node/);
      assert.doesNotMatch(audit, /node-pass/);
    });
  } finally { await node.close(); }
});

test("the newest release of GitHub is downloaded (through its redirect), checked against its hash and sent to the node", async () => {
  const node = await fakeNode(), bytes = image(3), github = await fakeGithub({ tag: "0.5.4", image: bytes });
  try {
    await withServer(node, github, async (running, cookie) => {
      const info = await call(running, cookie, "GET", "/api/v1/admin/firmware/releases/radar");
      assert.deepEqual([info.status, info.body.version, info.body.bytes, info.body.checksum], [200, "0.5.4", bytes.length, true]);
      const started = await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind: "radar", source: "github", targets: [{ address: "127.0.0.1" }], panel_user: "admin", panel_password: "node-pass" });
      const job = await finished(running, cookie, started.body.id);
      assert.equal(job.state, "done");
      assert.equal(job.version, "0.5.4");
      assert.equal(node.seen[0].sha256, sha(bytes));
    });
  } finally { await node.close(); await github.close(); }
});

test("a release whose image does not match its hash, or that has none, is never sent", async () => {
  for (const [release, expected] of [
    [{ tag: "0.5.4", image: image(3), checksum: "f".repeat(64) }, "checksum_mismatch"],
    [{ tag: "0.5.4", image: image(3), omitChecksumAsset: true }, "no_checksum"],
  ] as const) {
    const node = await fakeNode(), github = await fakeGithub(release);
    try {
      await withServer(node, github, async (running, cookie) => {
        const started = await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind: "radar", source: "github", targets: [{ address: "127.0.0.1" }], panel_user: "admin", panel_password: "node-pass" });
        const job = await finished(running, cookie, started.body.id);
        assert.deepEqual([job.state, job.error, job.targets[0].error], ["failed", expected, expected]);
        assert.equal(node.seen.length, 0, "nothing was sent to the node");
      });
    } finally { await node.close(); await github.close(); }
  }
});

test("a wrong login of the node's panel fails that node and says why; a node that reports another hash than the one sent is reported", async () => {
  const bad = await fakeNode({ password: "something-else" });
  try {
    await withServer(bad, null, async (running, cookie) => {
      const uploaded = await call(running, cookie, "POST", "/api/v1/admin/firmware/uploads", image(9), { "Content-Type": "application/octet-stream" });
      const started = await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind: "radar", source: "upload", upload_id: uploaded.body.id, targets: [{ address: "127.0.0.1" }], panel_user: "admin", panel_password: "node-pass" });
      const job = await finished(running, cookie, started.body.id);
      assert.deepEqual([job.state, job.targets[0].state, job.targets[0].error], ["failed", "failed", "panel_login_refused"]);
      assert.equal(bad.seen.length, 0);
    });
  } finally { await bad.close(); }
  const liar = await fakeNode({ lieAboutHash: true });
  try {
    await withServer(liar, null, async (running, cookie) => {
      const uploaded = await call(running, cookie, "POST", "/api/v1/admin/firmware/uploads", image(9), { "Content-Type": "application/octet-stream" });
      const started = await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind: "radar", source: "upload", upload_id: uploaded.body.id, targets: [{ address: "127.0.0.1" }], panel_user: "admin", panel_password: "node-pass" });
      assert.equal((await finished(running, cookie, started.body.id)).targets[0].error, "hash_mismatch");
    });
  } finally { await liar.close(); }
});

test("every kind of node can be updated; the checks of the routes refuse what is not allowed", async () => {
  const node = await fakeNode();
  try {
    await withServer(node, null, async (running, cookie) => {
      assert.equal((await call(running, "", "POST", "/api/v1/admin/firmware/probe", { addresses: [] })).status, 401);
      const text = await call(running, cookie, "POST", "/api/v1/admin/firmware/uploads", Buffer.from("not an image"), { "Content-Type": "application/octet-stream" });
      assert.deepEqual([text.status, text.body.error], [422, "bad_size"]);
      const notFirmware = Buffer.alloc(130 * 1024, 1);
      assert.equal((await call(running, cookie, "POST", "/api/v1/admin/firmware/uploads", notFirmware, { "Content-Type": "application/octet-stream" })).body.error, "not_firmware");
      const base = { source: "github", panel_user: "admin", panel_password: "x" };
      assert.equal((await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { ...base, kind: "toaster", targets: [{ address: "127.0.0.1" }] })).body.error, "unknown_kind");
      assert.equal((await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { ...base, kind: "hmi", targets: [{ address: "8.8.8.8" }] })).body.error, "invalid_address");
      assert.equal((await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { ...base, kind: "solar", targets: [] })).body.error, "invalid_address");
      assert.equal((await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind: "solar", source: "github", targets: [{ address: "127.0.0.1" }] })).body.error, "no_panel_login");
      assert.equal((await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind: "electrical", source: "upload", upload_id: "nope", targets: [{ address: "127.0.0.1" }], panel_user: "a", panel_password: "b" })).body.error, "unknown_upload");
      assert.equal((await call(running, cookie, "GET", "/api/v1/admin/firmware/jobs/none")).status, 404);
    });
  } finally { await node.close(); }
});

test("each board gets the image built for it, and the plain name only serves the default board", async () => {
  const eth = image(0x11), wifi = image(0x22), plain = image(0x33);
  const serve = async (names: Record<string, Buffer>) => {
    const server = http.createServer((request, response) => {
      const url = request.url ?? "", base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      if (/^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(url)) {
        const assets = Object.keys(names).flatMap(name => [{ name, browser_download_url: `${base}/dl/${name}` }, { name: `${name}.sha256`, browser_download_url: `${base}/dl/${name}.sha256` }]);
        response.writeHead(200, json); response.end(JSON.stringify({ tag_name: "v1.2.3", assets })); return;
      }
      const name = decodeURIComponent(url.replace(/^\/dl\//, "").replace(/\.sha256$/, ""));
      if (names[name] && url.endsWith(".sha256")) { response.writeHead(200); response.end(`${sha(names[name])}  ${name}\n`); return; }
      if (names[name]) { response.writeHead(200); response.end(names[name]); return; }
      response.writeHead(404); response.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { api: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
  };
  const both = await serve({ "armor_electrical-s3-eth.bin": eth, "armor_electrical-s3-wifi.bin": wifi, "armor_electrical.bin": plain });
  const old = await serve({ "armor_electrical.bin": plain });
  try {
    const service = (github: { api: string }) => new FirmwareService({ releaseApi: () => github.api, requireSignature: false });
    assert.equal((await service(both).fetchRelease("electrical", "s3-wifi")).sha256, sha(wifi));    // its own, never the plain one
    assert.equal((await service(both).fetchRelease("electrical", "s3-eth")).sha256, sha(eth));      // the one built for it before the plain name
    assert.equal((await service(both).fetchRelease("electrical")).sha256, sha(plain));              // a board not known: the plain name, as before
    assert.equal((await service(old).fetchRelease("electrical", "s3-eth")).sha256, sha(plain));     // a release from before the naming still serves the default board
    await assert.rejects(service(old).fetchRelease("electrical", "s3-wifi"), (error: unknown) => (error as { code?: string }).code === "no_image_for_board");   // and never another board
    await assert.rejects(service(both).fetchRelease("hmi", "lcd7box"), (error: unknown) => (error as { code?: string }).code === "no_image_in_release");
  } finally { await both.close(); await old.close(); }
});

test("a release is installed only when its manifest is signed with the key of the releases", async () => {
  const pair = crypto.generateKeyPairSync("ed25519");
  const keyHex = pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  const other = crypto.generateKeyPairSync("ed25519");
  const signed = (key: crypto.KeyObject, project: string, board: string, version: string, bytes: Buffer) => crypto.sign(null, Buffer.from(`armor-fw/1|${project}|${board}|${version}|${sha(bytes)}`, "utf8"), key).toString("hex");
  const withProject = (fill: number, project: string) => { const bytes = image(fill); bytes.writeUInt32LE(0xabcd5432, 32); bytes.fill(0, 80, 112); bytes.write(project, 80, "latin1"); return bytes; };
  const good = withProject(0x44, "armor_alarm");
  const serve = async (assets: Record<string, string | Buffer>) => {
    const server = http.createServer((request, response) => {
      const url = request.url ?? "", base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      if (/^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(url)) { response.writeHead(200, json); response.end(JSON.stringify({ tag_name: "v1.2.3", assets: Object.keys(assets).map(name => ({ name, browser_download_url: `${base}/dl/${name}` })) })); return; }
      const name = decodeURIComponent(url.replace(/^\/dl\//, ""));
      if (name in assets) { response.writeHead(200); response.end(assets[name]); return; }
      response.writeHead(404); response.end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { api: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
  };
  const release = (bytes: Buffer, signature?: string) => ({ "armor_alarm-s3-eth.bin": bytes, "armor_alarm-s3-eth.bin.sha256": `${sha(bytes)}  armor_alarm-s3-eth.bin
`, ...(signature ? { "armor_alarm-s3-eth.bin.sig2": `${signature}
` } : {}) });
  const fetchWith = async (assets: Record<string, string | Buffer>) => {
    const github = await serve(assets);
    try { return await new FirmwareService({ releaseApi: () => github.api, releaseKeyHex: keyHex }).fetchRelease("alarm", "s3-eth"); } finally { await github.close(); }
  };
  const codeOf = (error: unknown) => (error as { code?: string }).code;
  assert.equal((await fetchWith(release(good, signed(pair.privateKey, "armor_alarm", "s3-eth", "1.2.3", good)))).sha256, sha(good));
  await assert.rejects(fetchWith(release(good)), (error: unknown) => codeOf(error) === "no_signature");                                                                    // a hash alone is not enough
  await assert.rejects(fetchWith(release(good, signed(other.privateKey, "armor_alarm", "s3-eth", "1.2.3", good))), (error: unknown) => codeOf(error) === "bad_signature");   // another key
  await assert.rejects(fetchWith(release(good, signed(pair.privateKey, "armor_alarm", "s3-eth", "1.2.2", good))), (error: unknown) => codeOf(error) === "bad_signature");   // an old signed manifest
  await assert.rejects(fetchWith(release(good, signed(pair.privateKey, "armor_alarm", "s3-wifi", "1.2.3", good))), (error: unknown) => codeOf(error) === "bad_signature");  // another board's
  await assert.rejects(fetchWith(release(good, signed(pair.privateKey, "armor_radar", "s3-eth", "1.2.3", good))), (error: unknown) => codeOf(error) === "bad_signature");   // another project's
  const radarImage = withProject(0x66, "armor_radar");
  await assert.rejects(fetchWith(release(radarImage, signed(pair.privateKey, "armor_radar", "s3-eth", "1.2.3", radarImage))), (error: unknown) => codeOf(error) === "wrong_image_kind");   // a validly signed image of another project in the release of this kind
  const unnamed = image(0x55);
  await assert.rejects(fetchWith(release(unnamed, signed(pair.privateKey, "armor_alarm", "s3-eth", "1.2.3", unnamed))), (error: unknown) => codeOf(error) === "bad_signature"); // an image that does not say what it is
});

test("the key the server trusts for releases is the one the nodes carry", t => {
  const header = path.resolve("..", "ARMOR-COMMON", "firmware_base", "core", "fw_trust.hpp");
  if (!fs.existsSync(header)) { assert.ok(!process.env.ARMOR_REQUIRE_SIBLINGS, `${header} is missing`); t.skip("ARMOR-COMMON is not checked out next to this repository"); return; }
  const bytes = /kPublicKey\[32\] = \{([^}]+)\}/.exec(fs.readFileSync(header, "utf8"))?.[1].split(",").map(item => Number.parseInt(item.trim(), 16)) ?? [];
  assert.equal(Buffer.from(bytes).toString("hex"), RELEASE_PUBLIC_KEY_HEX);
});

test("the kinds of node and the names of their images", () => {
  assert.deepEqual(imageNames("radar", "s3-wifi").image, ["armor_radar-s3-wifi.bin"]);
  assert.deepEqual(imageNames("radar", "s3-eth").image, ["armor_radar-s3-eth.bin", "armor_radar.bin"]);
  assert.deepEqual(imageNames("hmi", "lcd7box").image, ["armor_hmi-lcd7box.bin", "armor_hmi.bin"]);
  assert.deepEqual(imageNames("alarm").image, ["armor_alarm.bin"]);
  assert.ok((NODE_KINDS as readonly string[]).includes("alarm") && RELEASE_SOURCES.alarm.repo === "JuanenRac/ARMOR-NODE-ALARM");
});

test("an image that says it is built for another kind, or a node of another kind, is refused before anything is sent", async () => {
  const { imageProject, maxImageBytes } = await import("../src/firmware.js");
  const named = (project: string, size = 120 * 1024) => { const bytes = image(7, size); bytes.writeUInt32LE(0xabcd5432, 32); bytes.fill(0, 80, 112); bytes.write(project, 80, "latin1"); return bytes; };
  assert.equal(imageProject(named("armor_alarm")), "armor_alarm");
  assert.equal(imageProject(image(7)), undefined, "an image with no description says nothing");
  assert.equal(maxImageBytes("hmi"), 6 * 1024 * 1024);
  assert.equal(maxImageBytes("radar"), 4 * 1024 * 1024);
  const node = await fakeNode();
  try {
    await withServer(node, null, async (running, cookie) => {
      const upload = async (bytes: Buffer) => (await call(running, cookie, "POST", "/api/v1/admin/firmware/uploads", bytes, { "Content-Type": "application/octet-stream", "X-Firmware-Name": "x.bin" })).body.id as string;
      const start = (kind: string, id: string) => call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind, source: "upload", upload_id: id, targets: [{ address: "127.0.0.1" }], panel_user: "admin", panel_password: "node-pass" });
      const alarmImage = await upload(named("armor_alarm"));
      const wrongKind = await start("radar", alarmImage);
      assert.equal(wrongKind.status >= 400, true, "an alarm panel's image is not sent as a radar's");
      assert.equal(node.seen.length, 0);
      // the right kind of image to a node that says it is another kind (the fake node is a radar)
      const started = await start("alarm", alarmImage);
      assert.equal(started.status, 202, JSON.stringify(started.body));
      const job = await finished(running, cookie, started.body.id);
      assert.equal(job.targets[0].error, "wrong_node_kind");
      assert.equal(node.seen.length, 0, "and nothing reached the node");
      // an image of 5 MB is too big for a radar and fine for the panel
      const big = await upload(named("armor_radar", 5 * 1024 * 1024));
      assert.equal((await start("radar", big)).status >= 400, true);
    });
  } finally { await node.close(); }
});

test("an uploaded image whose name says a board goes only to a node of that board", async () => {
  const { boardFromName } = await import("../src/firmware.js");
  assert.equal(boardFromName("armor_electrical-s3-wifi.bin"), "s3-wifi");
  assert.equal(boardFromName("armor_hmi-lcd7box.bin"), "lcd7box");
  assert.equal(boardFromName("armor_electrical.bin"), undefined);
  assert.equal(boardFromName("firmware.bin"), undefined);
  const node = await fakeNode();   // a radar on the s3-eth board
  try {
    await withServer(node, null, async (running, cookie) => {
      const bytes = image(7, 120 * 1024);
      const upload = async (name: string) => (await call(running, cookie, "POST", "/api/v1/admin/firmware/uploads", bytes, { "Content-Type": "application/octet-stream", "X-Firmware-Name": name })).body.id as string;
      const start = (id: string) => call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { kind: "radar", source: "upload", upload_id: id, targets: [{ address: "127.0.0.1" }], panel_user: "admin", panel_password: "node-pass" });
      const wrong = await start(await upload("armor_radar-s3-wifi.bin"));
      assert.equal(wrong.status, 202, JSON.stringify(wrong.body));
      const job = await finished(running, cookie, wrong.body.id);
      assert.equal(job.targets[0].error, "wrong_board");
      assert.equal(node.seen.length, 0, "nothing was sent to the node");
    });
  } finally { await node.close(); }
});

test("versions are compared number by number, and the project of an image is matched to the kind of node", () => {
  for (const [older, newer] of [["0.5.4", "0.5.5"], ["0.8.2.3", "0.8.2.10"], ["0.9", "0.10.0"], ["1.2", "1.2.0.1"], ["v0.5.0", "0.5.1"]]) {
    assert.equal(versionOlder(older!, newer!), true, `${older} < ${newer}`);
    assert.equal(versionOlder(newer!, older!), false, `${newer} is not older than ${older}`);
  }
  assert.equal(versionOlder("0.5.0", "0.5.0"), false);
  assert.equal(versionOlder("1.2", "1.2.0"), false, "a missing number is zero");
  assert.equal(versionOlder("0.8.2.4-rc1", "0.8.2.4"), false, "what follows the numbers is ignored");
  assert.equal(versionOlder("not a version", "0.1.0"), true, "nothing readable counts as the oldest, so it is never a step forward");
  assert.equal(projectMatchesKind("armor_alarm", "alarm"), true);
  assert.equal(projectMatchesKind("armor-alarm", "alarm"), true);
  assert.equal(projectMatchesKind("armor_radar", "alarm"), false);
});

test("a release older than the version a node runs is refused unless the job says it may, and the option can be turned off", async () => {
  const node = await fakeNode({ version: "0.9.0" }), bytes = image(5), github = await fakeGithub({ tag: "0.5.4", image: bytes });
  try {
    await withServer(node, github, async (running, cookie) => {
      const job = { kind: "radar", source: "github", targets: [{ address: "127.0.0.1" }], panel_user: "admin", panel_password: "node-pass" };
      const refused = await finished(running, cookie, (await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", job)).body.id);
      assert.deepEqual([refused.state, refused.targets[0].error], ["failed", "downgrade_refused"]);
      assert.equal(node.seen.length, 0, "nothing was sent to the node");
      const allowed = await finished(running, cookie, (await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", { ...job, allow_downgrade: true })).body.id);
      assert.equal(allowed.state, "done", JSON.stringify(allowed.targets));
      assert.equal(node.seen.length, 1);
      assert.match(fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8"), /older versions allowed/);
    });
  } finally { await node.close(); await github.close(); }
  const again = await fakeNode({ version: "0.9.0" }), more = await fakeGithub({ tag: "0.5.4", image: bytes });
  try {
    await withServer(again, more, async (running, cookie) => {
      assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "admin.firmware_refuse_downgrade": false })).status, 200);
      const job = { kind: "radar", source: "github", targets: [{ address: "127.0.0.1" }], panel_user: "admin", panel_password: "node-pass" };
      assert.equal((await finished(running, cookie, (await call(running, cookie, "POST", "/api/v1/admin/firmware/jobs", job)).body.id)).state, "done");
    });
  } finally { await again.close(); await more.close(); }
});
