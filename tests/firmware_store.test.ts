// The store of firmware packages: only signed images are kept, the last three of each type and board stay, the rest is archived, the folder of the machine is read when asked, and a job can take its image from it.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { durableRename } from "../src/durable.js";
import { FirmwareError, FirmwareService, imageProject, imageVersion, isNodeAddress } from "../src/firmware.js";
import { FirmwareStore, StoreError, insideRoot, parseStoreId, projectMatchesType, typeAndBoardFromName } from "../src/firmware_store.js";
import { registerFirmwareStoreRoutes } from "../src/routes/firmware_store.js";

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
const sign = (bytes: Buffer, project: string, board: string, version: string, key = keys.privateKey) => crypto.sign(null, Buffer.from(`armor-fw/1|${project}|${board}|${version}|${sha(bytes)}`), key).toString("hex");
const folder = () => fs.mkdtempSync(path.join(os.tmpdir(), "armor-fwstore-"));
const code = (expected: string) => (error: unknown) => error instanceof StoreError && error.code === expected;
function make(dir = folder(), keep = 3) { return { dir, store: new FirmwareStore({ dir, keep, keyHex }) }; }
function put(store: FirmwareStore, project: string, type: string, board: string, version: string, fill = 7) {
  const bytes = image(project, version, fill);
  return store.add({ bytes, name: `armor_${type.replace("-", "_")}-${board}.bin`, signature: sign(bytes, project, board, version), by: "admin", source: "upload" });
}

test("file names and ids say the type and the board", () => {
  assert.deepEqual(typeAndBoardFromName("armor_radar-s3-eth.bin"), { type: "radar", board: "s3-eth" });
  assert.deepEqual(typeAndBoardFromName("armor_solar_hmi-rev3-newpanel.bin"), { type: "solar-hmi", board: "rev3-newpanel" });
  assert.equal(typeAndBoardFromName("firmware.bin"), undefined);
  assert.deepEqual(parseStoreId("hmi:lcd7box:0.2.1"), { type: "hmi", board: "lcd7box", version: "0.2.1" });
  assert.equal(parseStoreId("../x:y:z"), undefined);
  assert.equal(projectMatchesType("armor_solar_hmi", "solar"), false);
  assert.equal(projectMatchesType("armor_solar_hmi", "solar-hmi"), true);
  assert.equal(projectMatchesType("armor_hmi", "hmi"), true);
});

test("only an image signed for its project, board and version is kept", () => {
  const dir = folder();
  try {
    const { store } = make(dir);
    const bytes = image("armor_radar", "0.5.4");
    const add = (over: Partial<Parameters<FirmwareStore["add"]>[0]> = {}) => store.add({ bytes, name: "armor_radar-s3-eth.bin", signature: sign(bytes, "armor_radar", "s3-eth", "0.5.4"), by: "admin", source: "upload", ...over });
    assert.throws(() => add({ signature: "" }), code("no_signature"));
    assert.throws(() => add({ signature: sign(bytes, "armor_radar", "s3-wifi", "0.5.4") }), code("bad_signature"));
    assert.throws(() => add({ signature: sign(bytes, "armor_radar", "s3-eth", "0.5.4", crypto.generateKeyPairSync("ed25519").privateKey) }), code("bad_signature"));
    assert.throws(() => add({ name: "armor_alarm-s3-eth.bin", signature: sign(bytes, "armor_radar", "s3-eth", "0.5.4") }), code("wrong_image_type"));
    assert.throws(() => add({ name: "firmware.bin" }), code("unknown_type"));
    assert.throws(() => add({ bytes: Buffer.alloc(10) }), code("bad_size"));
    const plain = Buffer.alloc(120 * 1024, 1);
    assert.throws(() => add({ bytes: plain }), code("not_firmware"));
    assert.equal(store.list().length, 0);
    const done = add();
    assert.equal(done.added, true);
    assert.equal(done.entry.id, "radar:s3-eth:0.5.4");
    assert.equal(done.entry.signed, true);
    assert.equal(store.image(done.entry.id).bytes.equals(bytes), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the same package twice changes nothing, the same version with other bytes is refused", () => {
  const dir = folder();
  try {
    const { store } = make(dir);
    assert.equal(put(store, "armor_alarm", "alarm", "s3-eth", "1.0.0").added, true);
    assert.equal(put(store, "armor_alarm", "alarm", "s3-eth", "1.0.0").added, false);
    assert.throws(() => put(store, "armor_alarm", "alarm", "s3-eth", "1.0.0", 9), code("version_exists_different"));
    assert.equal(store.list().length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the last three versions of a type and board stay and the older ones go to the archive, never deleted", () => {
  const dir = folder();
  try {
    const { store } = make(dir);
    for (const version of ["0.1.0", "0.2.0", "0.3.0"]) put(store, "armor_radar", "radar", "s3-eth", version);
    put(store, "armor_radar", "radar", "s3-wifi", "0.1.0");
    const fourth = put(store, "armor_radar", "radar", "s3-eth", "0.10.0");
    assert.deepEqual(fourth.archived, ["radar:s3-eth:0.1.0"]);
    assert.deepEqual(store.list().filter(entry => entry.board === "s3-eth").map(entry => entry.version), ["0.10.0", "0.3.0", "0.2.0"]);
    assert.equal(store.list().some(entry => entry.board === "s3-wifi"), true);
    assert.equal(store.archived().length, 1);
    assert.equal(fs.existsSync(path.join(dir, "archive", "radar", "s3-eth", "0.1.0", "image.bin")), true);
    assert.throws(() => put(store, "armor_radar", "radar", "s3-eth", "0.0.9"), code("older_than_retained"));
    // an archived version older than all the held ones cannot come back while the places are full
    assert.throws(() => store.restore("radar:s3-eth:0.1.0"), code("older_than_retained"));
    // archiving by hand frees a place; restoring then brings it back, and the retention applies again
    store.archive("radar:s3-eth:0.10.0");
    assert.equal(store.latest("radar", "s3-eth")?.version, "0.3.0");
    assert.deepEqual(store.restore("radar:s3-eth:0.1.0").archived, []);
    const back = store.restore("radar:s3-eth:0.10.0");
    assert.deepEqual(back.archived, ["radar:s3-eth:0.1.0"]);
    assert.equal(store.get("radar:s3-eth:0.10.0")?.archived_at, undefined);
    assert.throws(() => store.archive("radar:s3-eth:9.9.9"), code("unknown_package"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the answer to a node says only whether something newer is held", () => {
  const dir = folder();
  try {
    const { store } = make(dir);
    assert.deepEqual(store.check("radar", "s3-eth", "0.1.0"), { update_available: false, current: "0.1.0" });
    put(store, "armor_radar", "radar", "s3-eth", "0.2.0");
    assert.equal(store.check("radar", "s3-eth", "0.1.0").update_available, true);
    assert.equal(store.check("radar", "s3-eth", "0.2.0").update_available, false);
    assert.equal(store.check("radar", "s3-eth", "0.3.0").update_available, false);
    assert.equal(store.check("radar", "s3-eth", undefined).update_available, false);
    assert.equal(store.check("radar", "s3-wifi", "0.1.0").latest, undefined);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a package that changed on disk is not given out", () => {
  const dir = folder();
  try {
    const { store } = make(dir);
    const { entry } = put(store, "armor_radar", "radar", "s3-eth", "0.2.0");
    fs.appendFileSync(path.join(dir, "images", "radar", "s3-eth", "0.2.0", "image.bin"), "x");
    assert.throws(() => store.image(entry.id), code("package_corrupt"));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the folder of the machine is read when asked: signed packages are kept, the rest is reported, nothing is written there", () => {
  const dir = folder(), inbox = folder();
  try {
    const store = new FirmwareStore({ dir, inbox, keyHex });
    const good = image("armor_electrical", "2.0.0");
    fs.writeFileSync(path.join(inbox, "armor_electrical-s3-eth.bin"), good);
    fs.writeFileSync(path.join(inbox, "armor_electrical-s3-eth.bin.sig2"), `${sign(good, "armor_electrical", "s3-eth", "2.0.0")}\n`);
    fs.writeFileSync(path.join(inbox, "armor_radar-s3-eth.bin"), image("armor_radar", "1.0.0"));
    const before = fs.readdirSync(inbox).sort();
    const first = store.scanInbox("admin");
    assert.deepEqual(first.map(item => [item.file, item.result, item.error]), [["armor_electrical-s3-eth.bin", "added", undefined], ["armor_radar-s3-eth.bin", "rejected", "no_signature"]]);
    assert.deepEqual(fs.readdirSync(inbox).sort(), before);
    assert.equal(store.list().length, 1);
    assert.deepEqual(store.scanInbox("admin").map(item => item.result), ["unchanged", "unchanged"]);
    assert.deepEqual(new FirmwareStore({ dir: folder(), inbox: path.join(inbox, "missing"), keyHex }).scanInbox("admin"), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(inbox, { recursive: true, force: true }); }
});

test("a job takes its image from the store, and only for the kind it belongs to", () => {
  const dir = folder();
  try {
    const { store } = make(dir);
    const service = new FirmwareService();
    const start = (id: string, kind: "radar" | "alarm" = "radar") => service.start({ kind, source: "store", storeId: id, targets: [{ address: "127.0.0.1" }], login: { user: "a", password: "b" } });
    assert.throws(() => start("radar:s3-eth:0.2.0"), (error: unknown) => error instanceof FirmwareError && error.code === "store_off");
    service.attachStore(store);
    put(store, "armor_radar", "radar", "s3-eth", "0.2.0");
    assert.throws(() => start("radar:s3-eth:0.9.0"), (error: unknown) => error instanceof FirmwareError && error.code === "unknown_package");
    assert.throws(() => start("radar:s3-eth:0.2.0", "alarm"), (error: unknown) => error instanceof FirmwareError && error.code === "wrong_image_kind");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the last try on each node is kept", () => {
  const dir = folder();
  try {
    const { store } = make(dir);
    store.recordAttempt("radar-1", { version_before: "0.1.0", to_version: "0.2.0", ok: false, error: "did_not_come_back" });
    store.recordAttempt("not a node id!", { ok: true });
    assert.deepEqual(Object.keys(store.attempts()), ["radar-1"]);
    assert.equal(store.attempts()["radar-1"]?.error, "did_not_come_back");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("the routes: off by default, administrators add and archive, a node asks and downloads with its own token", async () => {
  const dir = folder();
  const audited: string[] = [];
  const nodeToken = "node-secret-token";
  const build = (enabled: boolean) => {
    const app = express();
    const context = {
      audit: { record: (event: { action: string; outcome: string }) => audited.push(`${event.action}:${event.outcome}`) },
      requireAdmin: (request: express.Request, response: express.Response, next: express.NextFunction) => (request.header("x-test-admin") === "1" ? next() : response.sendStatus(401)),
      requireOperator: (_request: express.Request, _response: express.Response, next: express.NextFunction) => next(),
      studioUser: () => ({ username: "admin" }),
      securitySettings: { get: () => enabled },
      config: { firmwareStore: { enabled, dir, inbox: path.join(dir, "inbox"), keep: 3 } },
      firmware: new FirmwareService(),
      ingestCaller: (request: express.Request, nodeId: unknown) => (nodeId === "radar-1" && request.header("authorization") === `Bearer ${nodeToken}` ? "node" : request.header("authorization") === "Bearer shared" ? "shared" : null),
    };
    registerFirmwareStoreRoutes(app, context as never, { keyHex });
    return app;
  };
  const serve = async (app: express.Express) => { const server = http.createServer(app); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) }; };
  const off = await serve(build(false));
  try {
    assert.deepEqual(await (await fetch(`${off.base}/api/v1/admin/firmware/store`, { headers: { "x-test-admin": "1" } })).json(), { enabled: false });
    assert.equal((await fetch(`${off.base}/api/v1/admin/firmware/store/radar:s3-eth:0.5.4/download`, { headers: { "x-test-admin": "1" } })).status, 403);
    assert.equal((await fetch(`${off.base}/api/v1/admin/firmware/store/scan`, { method: "POST", headers: { "x-test-admin": "1" } })).status, 403);
    assert.equal((await fetch(`${off.base}/api/v1/firmware/store/check?node_id=radar-1&kind=radar&board=s3-eth`, { headers: { authorization: `Bearer ${nodeToken}` } })).status, 403);
  } finally { await off.close(); }
  const on = await serve(build(true));
  try {
    const bytes = image("armor_radar", "0.5.4");
    const admin = { "x-test-admin": "1", "Content-Type": "application/octet-stream", "X-Firmware-Name": "armor_radar-s3-eth.bin" };
    assert.equal((await fetch(`${on.base}/api/v1/admin/firmware/store/uploads`, { method: "POST", headers: { ...admin, "x-test-admin": "0" }, body: new Uint8Array(bytes) })).status, 401);
    assert.equal((await fetch(`${on.base}/api/v1/admin/firmware/store/uploads`, { method: "POST", headers: admin, body: new Uint8Array(bytes) })).status, 422);
    const stored = await fetch(`${on.base}/api/v1/admin/firmware/store/uploads`, { method: "POST", headers: { ...admin, "X-Firmware-Signature": sign(bytes, "armor_radar", "s3-eth", "0.5.4") }, body: new Uint8Array(bytes) });
    assert.equal(stored.status, 201);
    const listed = await (await fetch(`${on.base}/api/v1/admin/firmware/store`, { headers: { "x-test-admin": "1" } })).json() as { enabled: boolean; held: Array<{ id: string }> };
    assert.deepEqual(listed.held.map(entry => entry.id), ["radar:s3-eth:0.5.4"]);

    const node = { authorization: `Bearer ${nodeToken}` };
    const check = (query: string, headers: Record<string, string> = node) => fetch(`${on.base}/api/v1/firmware/store/check?${query}`, { headers });
    assert.equal((await check("node_id=radar-1&kind=radar&board=s3-eth", {})).status, 401);
    assert.equal((await check("node_id=radar-1&kind=radar&board=s3-eth", { authorization: "Bearer shared" })).status, 401);
    assert.equal((await check("node_id=radar-2&kind=radar&board=s3-eth")).status, 401);
    assert.equal((await check("node_id=radar-1&kind=toaster&board=s3-eth")).status, 422);
    const answer = await (await check("node_id=radar-1&kind=radar&board=s3-eth&version=0.5.0")).json() as { update_available: boolean; latest: { version: string; signed: boolean } };
    assert.equal(answer.update_available, true);
    assert.equal(answer.latest.version, "0.5.4");
    assert.equal(answer.latest.signed, true);
    assert.equal(((await (await check("node_id=radar-1&kind=radar&board=s3-eth&version=0.5.4")).json()) as { update_available: boolean }).update_available, false);

    const image1 = await fetch(`${on.base}/api/v1/firmware/store/radar:s3-eth:0.5.4/image?node_id=radar-1`, { headers: node });
    assert.equal(image1.status, 200);
    assert.equal(image1.headers.get("x-armor-sha256"), sha(bytes));
    assert.equal(Buffer.from(await image1.arrayBuffer()).equals(bytes), true);
    assert.equal((await fetch(`${on.base}/api/v1/firmware/store/radar:s3-eth:0.5.4/image?node_id=radar-1`)).status, 401);
    assert.equal((await fetch(`${on.base}/api/v1/firmware/store/radar:s3-eth:9.9.9/image?node_id=radar-1`, { headers: node })).status, 404);

    const download = (id: string, headers: Record<string, string>) => fetch(`${on.base}/api/v1/admin/firmware/store/${id}/download`, { headers });
    assert.equal((await download("radar:s3-eth:0.5.4", { "x-test-admin": "0" })).status, 401);
    assert.equal((await download("radar:s3-eth:0.5.4", node)).status, 401);
    const mine = await download("radar:s3-eth:0.5.4", { "x-test-admin": "1" });
    assert.equal(mine.status, 200);
    assert.equal(mine.headers.get("x-armor-sha256"), sha(bytes));
    assert.equal(mine.headers.get("x-armor-version"), "0.5.4");
    assert.equal(Buffer.from(await mine.arrayBuffer()).equals(bytes), true);
    assert.equal((await download("radar:s3-eth:9.9.9", { "x-test-admin": "1" })).status, 404);
    assert.ok(audited.includes("admin.firmware_store.download:allowed") && audited.includes("admin.firmware_store.download:denied"));
    fs.appendFileSync(path.join(dir, "images", "radar", "s3-eth", "0.5.4", "image.bin"), "x");
    assert.equal((await download("radar:s3-eth:0.5.4", { "x-test-admin": "1" })).status, 500);
    assert.ok(audited.includes("admin.firmware_store.download:failed"));
    fs.writeFileSync(path.join(dir, "images", "radar", "s3-eth", "0.5.4", "image.bin"), bytes);
    assert.equal((await fetch(`${on.base}/api/v1/admin/firmware/store/radar:s3-eth:0.5.4/archive`, { method: "POST", headers: { "x-test-admin": "1" } })).status, 200);
    assert.equal(((await (await check("node_id=radar-1&kind=radar&board=s3-eth&version=0.5.0")).json()) as { update_available: boolean }).update_available, false);
    assert.equal((await fetch(`${on.base}/api/v1/admin/firmware/store/radar:s3-eth:0.5.4/restore`, { method: "POST", headers: { "x-test-admin": "1" } })).status, 200);
    assert.ok(audited.includes("admin.firmware_store.upload:allowed") && audited.includes("firmware_store.download:allowed") && audited.includes("admin.firmware_store.archive:allowed"));
  } finally { await on.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a path that climbs out of the store, a parameter that is not what it should be and an address that is not a node's are refused", async () => {
  const dir = folder();
  try {
    const { store } = make(dir);
    assert.throws(() => insideRoot(dir, path.join(dir, "..", "elsewhere", "x")), code("path_outside_store"));
    assert.throws(() => insideRoot(dir, path.join(dir, "images", "a\0b")), code("path_outside_store"));
    assert.equal(insideRoot(dir, path.join(dir, "images", "radar")), path.resolve(dir, "images", "radar"));
    assert.throws(() => store.restore("radar:..:1.0.0"), code("unknown_package"));
    assert.throws(() => store.archive("radar:s3-eth:.."), code("unknown_package"));
    const bytes = image("armor_radar", "0.5.4");
    assert.throws(() => store.add({ bytes: ["not", "a", "buffer"] as unknown as Buffer, name: "armor_radar-s3-eth.bin", signature: "00", by: "x", source: "upload" }), code("not_firmware"));
    assert.equal(imageProject(["x"] as unknown as Buffer), undefined);
    assert.equal(imageVersion("x".repeat(200) as unknown as Buffer), undefined);
    const added = store.add({ bytes, name: "armor_radar-s3-eth.bin", signature: sign(bytes, "armor_radar", "s3-eth", "0.5.4"), by: ["a", "b"] as unknown as string, source: "upload" });
    assert.equal(added.entry.uploaded_by, "unknown");
    assert.throws(() => durableRename(path.join(dir, "..", "x.tmp"), path.join(dir, "y.json")), /next to its target/);
    for (const good of ["10.0.0.5", "192.168.0.180", "172.16.3.4", "172.31.255.1"]) assert.equal(isNodeAddress(good), true, good);
    for (const bad of ["8.8.8.8", "10.0.0.256", "172.32.0.1", "127.0.0.1", "169.254.169.254", "10.0.0.1/x", "10.0.0.1@evil", "010.0.0.1", ["10.0.0.1"], undefined]) assert.equal(isNodeAddress(bad), false, String(bad));
    assert.equal(isNodeAddress("127.0.0.1", true), true);
    const service = new FirmwareService({ nodePort: () => 0, requireSignature: false });
    assert.deepEqual(await service.probe("169.254.169.254"), { address: "169.254.169.254", reachable: false });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
