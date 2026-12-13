// The firmware of the solar screen given to the account of its wall panel: closed until both the option and the store are on, read only, and only signed packages.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import type { RequestHandler } from "express";
import { registerFirmwareStoreRoutes } from "../src/routes/firmware_store.js";
import { lowers, SECURITY_DEFAULTS } from "../src/security_settings.js";

const keys = crypto.generateKeyPairSync("ed25519");
const keyHex = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

function image(version: string): Buffer {
  const bytes = Buffer.alloc(120 * 1024, 7);
  bytes[0] = 0xe9;
  bytes.writeUInt32LE(0xabcd5432, 32);
  bytes.fill(0, 48, 112);
  bytes.write(version, 48, "latin1");
  bytes.write("armor_solar_hmi", 80, "latin1");
  return bytes;
}

test("panel.firmware is off by default and turning it on counts as lowering a protection", () => {
  assert.equal(SECURITY_DEFAULTS["panel.firmware"], false);
  assert.equal(lowers("panel.firmware", false, true), true);
  assert.equal(lowers("panel.firmware", true, false), false);
});

test("the panel reads the newest signed image of its board only while the option and the store are on", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "armor-panelfw-"));
  const on: Record<string, boolean> = { "panel.firmware": false, "admin.firmware_store": false };
  let role = "panel";
  const app = express();
  const pass: RequestHandler = (_request, _response, next) => next();
  const store = registerFirmwareStoreRoutes(app, {
    audit: { record: () => undefined }, requireAdmin: pass, requireOperator: pass, studioUser: () => ({ role, username: "wall" }),
    config: { firmwareStore: { dir, keep: 3 } }, firmware: { attachStore: () => undefined }, securitySettings: { get: (key: string) => on[key] },
  } as never, { keyHex });
  const bytes = image("0.9.0");
  const signature = crypto.sign(null, Buffer.from(`armor-fw/1|armor_solar_hmi|rev3|0.9.0|${crypto.createHash("sha256").update(bytes).digest("hex")}`), keys.privateKey).toString("hex");
  store.add({ bytes, name: "armor_solar_hmi-rev3.bin", signature, by: "admin", source: "upload" });
  const server = app.listen(0, "127.0.0.1");
  try {
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    const address = server.address() as { port: number };
    const get = (url: string) => fetch(`http://127.0.0.1:${address.port}${url}`);
    const asked = "/api/v1/panel/firmware?board=rev3&current=0.8.0";
    assert.equal((await get(asked)).status, 403);
    on["panel.firmware"] = true;
    assert.equal((await get(asked)).status, 403, "the store is off");
    on["admin.firmware_store"] = true;
    const answer = await (await get(asked)).json() as { update_available: boolean; latest: { version: string; size: number; signature: string } };
    assert.equal(answer.update_available, true);
    assert.deepEqual([answer.latest.version, answer.latest.size, answer.latest.signature], ["0.9.0", bytes.length, signature]);
    const sent = await get("/api/v1/panel/firmware/image?board=rev3&version=0.9.0");
    assert.equal(sent.status, 200);
    assert.equal(sent.headers.get("content-length"), String(bytes.length));
    assert.equal(Buffer.from(await sent.arrayBuffer()).equals(bytes), true);
    assert.equal((await get("/api/v1/panel/firmware/image?board=rev3&version=1.0.0")).status, 404);
    assert.equal((await get("/api/v1/panel/firmware?board=../x")).status, 422);
    assert.equal(((await (await get("/api/v1/panel/firmware?board=other")).json()) as { latest?: unknown }).latest, undefined);
    role = "operator";
    assert.equal((await get(asked)).status, 403);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
