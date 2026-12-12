// A firmware file uploaded without the signature of a release goes to the nodes only while the bench switch is on, and that switch is a security option that starts off.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { FirmwareError, FirmwareService } from "../src/firmware.js";
import { lowers, SECURITY_DEFAULTS, SecuritySettings } from "../src/security_settings.js";
import { tempDir } from "./helpers.js";

const keys = crypto.generateKeyPairSync("ed25519");
const keyHex = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

function image(): Buffer {
  const bytes = Buffer.alloc(120 * 1024, 7);
  bytes[0] = 0xe9;
  bytes.writeUInt32LE(0xabcd5432, 32);
  bytes.fill(0, 48, 112);
  bytes.write("0.5.4", 48, "latin1");
  bytes.write("armor_radar", 80, "latin1");
  return bytes;
}

test("the bench switch is a security option, off by default, and turning it on is told as a loss", () => {
  assert.equal(SECURITY_DEFAULTS["admin.firmware_unsigned_bench"], false);
  assert.equal(lowers("admin.firmware_unsigned_bench", false, true), true);
  assert.equal(lowers("admin.firmware_unsigned_bench", true, false), false);
});

test("the environment only says where the bench switch starts, and Studio decides afterwards", () => {
  const file = path.join(tempDir(), "security-settings.json");
  assert.equal(new SecuritySettings(file).get("admin.firmware_unsigned_bench"), false);
  const started = new SecuritySettings(file, { initial: { "admin.firmware_unsigned_bench": true } });
  assert.equal(started.get("admin.firmware_unsigned_bench"), true);
  started.update({ "admin.firmware_unsigned_bench": false });
  assert.equal(new SecuritySettings(file, { initial: { "admin.firmware_unsigned_bench": true } }).get("admin.firmware_unsigned_bench"), false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).settings["admin.firmware_unsigned_bench"], false);
});

test("an unsigned upload is refused until the switch is turned on", () => {
  let bench = false;
  const service = new FirmwareService({ releaseKeyHex: keyHex, allowUnsignedUploads: () => bench, nodePort: () => 1, settleMs: 5, pollMs: 5, restartWaitMs: 50, betweenMs: 1, retryMs: 1 });
  const bytes = image();
  const start = () => service.start({ kind: "radar", source: "upload", uploadId: service.addUpload(bytes, "armor_radar-s3-eth.bin").id, targets: [{ address: "127.0.0.1" }], login: { user: "admin", password: "x" } });
  assert.throws(start, (error: unknown) => error instanceof FirmwareError && error.code === "upload_no_signature");
  bench = true;
  assert.doesNotThrow(() => { const job = start(); assert.ok(job.id); });
});
