// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { readApk } from "../src/apk_info.js";
import { RELEASE_APP_CERT_SHA256 } from "../src/config.js";
import { startServer, studioCookie, tempDir, type Running } from "./helpers.js";

// ---- an APK made here: a zip with a compiled manifest and an APK signing block ---------------------------------------------------------------------

const u16 = (value: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; };
const u32 = (value: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; };
const u64 = (value: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const chunk = (type: number, head: Buffer, body: Buffer) => Buffer.concat([u16(type), u16(8 + head.length), u32(8 + head.length + body.length), head, body]);
const prefixed = (value: Buffer) => Buffer.concat([u32(value.length), value]);

type Made = { packageName?: string; versionName?: string; versionCode?: number; watch?: boolean; certificate?: string; unsigned?: boolean };

function axml(made: Required<Made>): Buffer {
  // The two first strings are attribute names with a resource id, as aapt2 writes them.
  const strings = ["versionCode", "versionName", "name", "package", "manifest", "uses-feature", made.packageName, made.versionName, "android.hardware.type.watch"];
  const data: Buffer[] = [];
  const offsets: number[] = [];
  let length = 0;
  for (const text of strings) {
    offsets.push(length);
    const one = Buffer.concat([u16(text.length), Buffer.from(text, "utf16le"), u16(0)]);
    data.push(one); length += one.length;
  }
  const start = 28 + 4 * strings.length;
  const padded = Buffer.concat([...data, Buffer.alloc((4 - (length % 4)) % 4)]);
  const pool = chunk(0x0001, Buffer.concat([u32(strings.length), u32(0), u32(0), u32(start), u32(0)]), Buffer.concat([...offsets.map(u32), padded]));
  const ids = chunk(0x0180, Buffer.alloc(0), Buffer.concat([u32(0x0101021b), u32(0x0101021c), u32(0x01010003)]));
  const attribute = (name: number, type: number, value: number) => Buffer.concat([u32(0xffffffff), u32(name), u32(type === 3 ? value : 0xffffffff), u16(8), Buffer.from([0, type]), u32(value)]);
  const element = (name: number, attributes: Buffer[]) => chunk(0x0102, Buffer.concat([u32(1), u32(0xffffffff)]), Buffer.concat([u32(0xffffffff), u32(name), u16(20), u16(20), u16(attributes.length), u16(0), u16(0), u16(0), ...attributes]));
  const body = Buffer.concat([pool, ids, element(4, [attribute(0, 0x10, made.versionCode), attribute(1, 3, 7), attribute(3, 3, 6)]), ...(made.watch ? [element(5, [attribute(2, 3, 8)])] : [])]);
  return Buffer.concat([u16(0x0003), u16(8), u32(8 + body.length), body]);
}

export function makeApk(options: Made = {}): Buffer {
  const made: Required<Made> = { packageName: "es.electrohobby3d.armor", versionName: "0.8.1.6", versionCode: 816, watch: false, certificate: "the certificate of the maintainer", unsigned: false, ...options };
  const content = axml(made);
  const name = Buffer.from("AndroidManifest.xml");
  const local = Buffer.concat([u32(0x04034b50), u16(20), u16(0), u16(0), u32(0), u32(0), u32(content.length), u32(content.length), u16(name.length), u16(0), name, content]);
  const signed = Buffer.concat([prefixed(Buffer.alloc(0)), prefixed(prefixed(Buffer.from(made.certificate)))]);
  const signer = Buffer.concat([prefixed(signed), prefixed(Buffer.alloc(0)), prefixed(Buffer.alloc(0))]);
  const value = prefixed(prefixed(signer));
  const pair = Buffer.concat([u64(4 + value.length), u32(0x7109871a), value]);
  const block = made.unsigned ? Buffer.alloc(0) : Buffer.concat([u64(pair.length + 24), pair, u64(pair.length + 24), Buffer.from("APK Sig Block 42")]);
  const entry = Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u32(0), u32(0), u32(content.length), u32(content.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(0), name]);
  const end = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(1), u16(1), u32(entry.length), u32(local.length + block.length), u16(0)]);
  return Buffer.concat([local, block, entry, end]);
}

const sha = (data: Buffer | string) => crypto.createHash("sha256").update(data).digest("hex");
const CERT = sha("the certificate of the maintainer");
// The APKs made here carry their own certificate, so the one of the releases is not asked for.
const ON = () => ({ ARMOR_APP_UPDATES: "1", ARMOR_APP_RELEASES_DIR: tempDir(), ARMOR_APP_CERT_SHA256: "" });

const answer = async (response: Response) => {
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
};
const get = async (running: Running, cookie: string, route: string) => answer(await fetch(`${running.base}${route}`, { headers: { cookie } }));
const upload = async (running: Running, cookie: string, content: Buffer, headers: Record<string, string> = {}) =>
  answer(await fetch(`${running.base}/api/v1/admin/apps/upload`, { method: "POST", headers: { "Content-Type": "application/octet-stream", cookie, ...headers }, body: new Uint8Array(content) }));

async function withServer(env: Record<string, string>, work: (running: Running, cookie: string) => Promise<void>): Promise<void> {
  const running = await startServer(env);
  try { await work(running, await studioCookie(running.base)); }
  finally { await running.stop(); }
}

function fileOf(content: Buffer): string {
  const file = path.join(tempDir(), "some.apk");
  fs.writeFileSync(file, content);
  return file;
}

test("what an APK says about itself is read from it", () => {
  assert.deepEqual(readApk(fileOf(makeApk())), { packageName: "es.electrohobby3d.armor", versionName: "0.8.1.6", versionCode: 816, watch: false, certSha256: [CERT] });
  assert.equal(readApk(fileOf(makeApk({ watch: true, versionName: "0.0.6", versionCode: 6 }))).watch, true);
  assert.throws(() => readApk(fileOf(makeApk({ unsigned: true }))), /apk_unsigned/);
  assert.throws(() => readApk(fileOf(Buffer.from("not an apk at all, only some text that is long enough"))), /apk_bad/);
  assert.throws(() => readApk(fileOf(makeApk().subarray(0, 120))), /apk_bad/);
});

test("a damaged APK is refused and never crashes the reader", () => {
  const whole = makeApk();
  let seed = 7;
  for (let round = 0; round < 300; round++) {
    const damaged = Buffer.from(whole);
    for (let hit = 0; hit < 4; hit++) { seed = (seed * 48271) % 2147483647; damaged[seed % damaged.length] = seed % 251; }
    try { readApk(fileOf(damaged)); }
    catch (error) { assert.match(String((error as Error).message), /^apk_(bad|unsigned)/); }
  }
});

test("updating the apps is off unless the option is on", async () => {
  await withServer({}, async (running, cookie) => {
    const state = await get(running, cookie, "/api/v1/apps");
    assert.deepEqual([state.status, state.body.enabled, state.body.apps], [200, false, []]);
    const sent = await upload(running, cookie, makeApk());
    assert.deepEqual([sent.status, sent.body.error], [403, "app_updates_disabled"]);
    assert.equal((await get(running, cookie, "/api/v1/apps/phone/apk")).status, 403);
    const removed = await answer(await fetch(`${running.base}/api/v1/admin/apps/phone`, { method: "DELETE", headers: { cookie } }));
    assert.equal(removed.status, 403);
  });
});

test("nobody who is not signed in sees or sends an app", async () => {
  await withServer(ON(), async running => {
    assert.equal((await get(running, "", "/api/v1/apps")).status, 401);
    assert.equal((await get(running, "", "/api/v1/apps/phone/apk")).status, 401);
    assert.equal((await upload(running, "", makeApk())).status, 401);
  });
});

test("an uploaded APK is offered with what a phone checks, and the same file is downloaded", async () => {
  await withServer(ON(), async (running, cookie) => {
    const apk = makeApk();
    const sent = await upload(running, cookie, apk, { "X-Armor-Sha256": sha(apk).toUpperCase() });
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.app, sent.body.version_name, sent.body.version_code, sent.body.sha256, sent.body.cert_sha256, sent.body.source, sent.body.size], ["phone", "0.8.1.6", 816, sha(apk), [CERT], "upload", apk.length]);
    const watch = await upload(running, cookie, makeApk({ watch: true, versionName: "0.0.6", versionCode: 6 }));
    assert.equal(watch.body.app, "watch");
    const state = await get(running, cookie, "/api/v1/apps");
    assert.deepEqual(state.body.apps.map((one: any) => [one.app, one.version_code]), [["phone", 816], ["watch", 6]]);
    assert.equal(JSON.stringify(state.body).includes(running.config.dataDir), false, "no path of the machine is told");
    const file = await fetch(`${running.base}/api/v1/apps/phone/apk`, { headers: { cookie } });
    assert.equal(file.headers.get("content-type"), "application/vnd.android.package-archive");
    assert.equal(file.headers.get("x-armor-sha256"), sha(apk));
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), apk);
    assert.equal((await get(running, cookie, "/api/v1/apps/tablet/apk")).status, 404);
    const removed = await answer(await fetch(`${running.base}/api/v1/admin/apps/phone`, { method: "DELETE", headers: { cookie } }));
    assert.deepEqual([removed.status, removed.body.apps.map((one: any) => one.app)], [200, ["watch"]]);
    assert.equal((await get(running, cookie, "/api/v1/apps/phone/apk")).status, 404);
  });
});

test("an upload that must not be offered is refused and nothing is left", async () => {
  await withServer({ ...ON(), ARMOR_APP_UPDATES_MAX_MB: "1" }, async (running, cookie) => {
    assert.equal((await upload(running, cookie, makeApk())).status, 200);
    const cases: Array<[Buffer, Record<string, string>, number, string]> = [
      [makeApk({ versionCode: 817 }), { "X-Armor-Sha256": "0".repeat(64) }, 422, "sha_mismatch"],
      [makeApk({ versionCode: 817 }), { "X-Armor-Sha256": "short" }, 422, "sha_mismatch"],
      [makeApk(), {}, 409, "not_newer"],
      [makeApk({ versionCode: 815 }), {}, 409, "not_newer"],
      [makeApk({ versionCode: 817, certificate: "somebody else" }), {}, 409, "other_certificate"],
      [makeApk({ watch: true, certificate: "somebody else" }), {}, 409, "other_certificate"],
      [makeApk({ versionCode: 817, packageName: "com.example.other" }), {}, 422, "wrong_app"],
      [makeApk({ versionCode: 817, unsigned: true }), {}, 422, "apk_unsigned"],
      [Buffer.from("not an apk"), {}, 422, "apk_bad"],
      [Buffer.alloc(1024 * 1024 + 1), {}, 413, "apk_too_large"],
    ];
    for (const [content, headers, status, error] of cases) {
      const sent = await upload(running, cookie, content, headers);
      assert.deepEqual([sent.status, sent.body.error], [status, error]);
    }
    const wrongType = await answer(await fetch(`${running.base}/api/v1/admin/apps/upload`, { method: "POST", headers: { "Content-Type": "text/plain", cookie }, body: "x" }));
    assert.equal(wrongType.status, 415);
    assert.deepEqual(fs.readdirSync(path.join(running.config.dataDir, "app-releases")), ["phone.apk"]);
    assert.equal((await get(running, cookie, "/api/v1/apps")).body.apps[0].version_code, 816);
  });
});

test("only the certificates that were named are taken, when they were named", async () => {
  await withServer({ ...ON(), ARMOR_APP_CERT_SHA256: sha("another certificate") }, async (running, cookie) => {
    const sent = await upload(running, cookie, makeApk());
    assert.deepEqual([sent.status, sent.body.error], [409, "other_certificate"]);
  });
});

test("without a list of certificates, only the one of the releases is taken", async () => {
  const { ARMOR_APP_CERT_SHA256: _, ...env } = ON();
  await withServer(env, async (running, cookie) => {
    assert.deepEqual(running.config.appCertSha256, [RELEASE_APP_CERT_SHA256]);
    const sent = await upload(running, cookie, makeApk());
    assert.deepEqual([sent.status, sent.body.error], [409, "other_certificate"]);
  });
});

test("the app of a signed update file is offered too, and the newer of the two wins", async () => {
  const env = ON();
  fs.writeFileSync(path.join(env.ARMOR_APP_RELEASES_DIR, "phone.apk"), makeApk({ versionName: "0.8.1.7", versionCode: 817 }));
  fs.writeFileSync(path.join(env.ARMOR_APP_RELEASES_DIR, "watch.apk"), "damaged");
  await withServer(env, async (running, cookie) => {
    const first = await get(running, cookie, "/api/v1/apps");
    assert.deepEqual(first.body.apps.map((one: any) => [one.app, one.version_name, one.source]), [["phone", "0.8.1.7", "bundle"]]);
    assert.equal((await upload(running, cookie, makeApk())).body.error, "not_newer");
    assert.equal((await upload(running, cookie, makeApk({ versionName: "0.8.1.8", versionCode: 818 }))).status, 200);
    assert.deepEqual((await get(running, cookie, "/api/v1/apps")).body.apps.map((one: any) => [one.version_name, one.source]), [["0.8.1.8", "upload"]]);
    await fetch(`${running.base}/api/v1/admin/apps/phone`, { method: "DELETE", headers: { cookie } });
    assert.deepEqual((await get(running, cookie, "/api/v1/apps")).body.apps.map((one: any) => one.source), ["bundle"]);
    assert.equal(fs.existsSync(path.join(env.ARMOR_APP_RELEASES_DIR, "phone.apk")), true);
  });
});
