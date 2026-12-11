// A firmware uploaded to the server goes to a node only with the signature of a release, for the board of that image, and the signature travels with it.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import { FirmwareError, FirmwareService, imageVersion } from "../src/firmware.js";

const keys = crypto.generateKeyPairSync("ed25519");
const keyHex = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

/** An image that says it is the radar's 0.5.4, as an ESP32 application says it (esp_app_desc_t). */
function image(): Buffer {
  const bytes = Buffer.alloc(120 * 1024, 7);
  bytes[0] = 0xe9;
  bytes.writeUInt32LE(0xabcd5432, 32);
  bytes.fill(0, 48, 112);
  bytes.write("0.5.4", 48, "latin1");
  bytes.write("armor_radar", 80, "latin1");
  return bytes;
}
const sha = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
const sign = (bytes: Buffer, board: string) => crypto.sign(null, Buffer.from(`armor-fw/1|armor_radar|${board}|0.5.4|${sha(bytes)}`), keys.privateKey).toString("hex");
const code = (expected: string) => (error: unknown) => error instanceof FirmwareError && error.code === expected;

async function fakeNode() {
  const seen: http.IncomingHttpHeaders[] = [];
  let version = "0.5.0";
  const server = http.createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const send = (payload: unknown, headers: Record<string, string> = {}) => { response.writeHead(200, { "Content-Type": "application/json", ...headers }); response.end(JSON.stringify(payload)); };
      if (request.url === "/api/v1/login") return send({ ok: true }, { "Set-Cookie": "armor_session=abc; Path=/" });
      if (request.url === "/api/v1/ota") { seen.push(request.headers); version = "0.5.4"; return send({ ok: true, version }); }
      return send({ node_id: "radar-2", kind: "radar", version, board: "s3-eth" });
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as { port: number }).port, seen, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test("the version of an image is read from its description", () => {
  assert.equal(imageVersion(image()), "0.5.4");
  assert.equal(imageVersion(Buffer.alloc(200)), undefined);
});

test("an upload without a signature, or with one that is not for that image and board, is not sent", () => {
  const service = new FirmwareService({ releaseKeyHex: keyHex });
  const bytes = image();
  const start = (id: string) => service.start({ kind: "radar", source: "upload", uploadId: id, targets: [{ address: "127.0.0.1" }], login: { user: "admin", password: "x" } });
  assert.throws(() => start(service.addUpload(bytes, "armor_radar-s3-eth.bin").id), code("upload_no_signature"));
  assert.throws(() => start(service.addUpload(bytes, "armor_radar-s3-eth.bin", "not hex").id), code("upload_no_signature"));
  assert.throws(() => start(service.addUpload(bytes, "armor_radar-s3-eth.bin", sign(bytes, "s3-wifi")).id), code("upload_bad_signature"));
  const changed = Buffer.from(bytes);
  changed[5000]! ^= 1;
  assert.throws(() => start(service.addUpload(changed, "armor_radar-s3-eth.bin", sign(bytes, "s3-eth")).id), code("upload_bad_signature"));
});

test("a signed upload is sent with its signature, and never the password again over plain HTTP", async () => {
  const node = await fakeNode();
  try {
    const service = new FirmwareService({ releaseKeyHex: keyHex, nodePort: () => node.port, settleMs: 20, pollMs: 20, restartWaitMs: 3000, betweenMs: 10, retryMs: 10 });
    const bytes = image(), signature = sign(bytes, "s3-eth");
    const upload = service.addUpload(bytes, "armor_radar-s3-eth.bin", signature);
    const job = service.start({ kind: "radar", source: "upload", uploadId: upload.id, targets: [{ address: "127.0.0.1" }], login: { user: "admin", password: "panel-pass" } });
    for (let i = 0; i < 300 && !service.job(job.id)?.finished; i += 1) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(service.job(job.id)?.targets[0]?.state, "done");
    assert.equal(node.seen[0]?.["x-armor-signature"], signature);
    assert.equal(node.seen[0]?.["x-armor-password"], undefined);
  } finally { await node.close(); }
});
