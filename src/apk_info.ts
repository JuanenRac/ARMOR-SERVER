/**
 * What an APK says about itself, read without running or unpacking it: the application id and the version of its manifest, whether it is an app for a watch, and the SHA-256 of
 * the certificates in its signing block (APK Signature Scheme v2 or v3). The signature itself is not verified here: the system installer of the phone and of the watch does
 * that, and the apps compare the certificate with their own before they offer the file to it.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";

export type ApkInfo = { packageName: string; versionName: string; versionCode: number; watch: boolean; certSha256: string[] };

export class ApkError extends Error {
  constructor(readonly code: "apk_bad" | "apk_unsigned", detail: string) { super(`${code}: ${detail}`); }
}

const bad = (detail: string) => new ApkError("apk_bad", detail);
const MAX_MANIFEST = 1024 * 1024;
const MAX_DIRECTORY = 8 * 1024 * 1024;
const MAX_SIGNING_BLOCK = 4 * 1024 * 1024;
const SIGNING_MAGIC = "APK Sig Block 42";
/** v3.1, v3 and v2: the newest scheme the file carries is the one read. */
const SCHEMES = [0x1b93ad61, 0xf05368c0, 0x7109871a];
const ATTRIBUTE = { name: 0x01010003, versionCode: 0x0101021b, versionName: 0x0101021c };

function read(descriptor: number, offset: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  if (offset < 0 || fs.readSync(descriptor, buffer, 0, length, offset) !== length) throw bad("the file is cut short");
  return buffer;
}

/** Where the list of files of the zip starts and ends, from its end record. */
function directory(descriptor: number, size: number): { offset: number; length: number; count: number } {
  const tailLength = Math.min(size, 65_557);
  const tail = read(descriptor, size - tailLength, tailLength);
  for (let at = tail.length - 22; at >= 0; at--) {
    if (tail.readUInt32LE(at) !== 0x06054b50 || at + 22 + tail.readUInt16LE(at + 20) !== tail.length) continue;
    const count = tail.readUInt16LE(at + 10), length = tail.readUInt32LE(at + 12), offset = tail.readUInt32LE(at + 16);
    if (length > MAX_DIRECTORY || offset + length > size) throw bad("the list of files of the zip is not where it says");
    return { offset, length, count };
  }
  throw bad("it is not a zip file");
}

/** The content of AndroidManifest.xml. A zip that names it twice is refused: two readers could take different ones. */
function manifest(descriptor: number, found: { offset: number; length: number; count: number }): Buffer {
  const list = read(descriptor, found.offset, found.length);
  let entry: { method: number; packed: number; plain: number; local: number } | null = null;
  for (let at = 0, index = 0; index < found.count; index++) {
    if (at + 46 > list.length || list.readUInt32LE(at) !== 0x02014b50) throw bad("the list of files of the zip is damaged");
    const nameLength = list.readUInt16LE(at + 28), extraLength = list.readUInt16LE(at + 30), commentLength = list.readUInt16LE(at + 32);
    if (list.toString("utf8", at + 46, at + 46 + nameLength) === "AndroidManifest.xml") {
      if (entry) throw bad("it has two manifests");
      entry = { method: list.readUInt16LE(at + 10), packed: list.readUInt32LE(at + 20), plain: list.readUInt32LE(at + 24), local: list.readUInt32LE(at + 42) };
    }
    at += 46 + nameLength + extraLength + commentLength;
  }
  if (!entry) throw bad("it has no AndroidManifest.xml");
  if (entry.packed > MAX_MANIFEST || entry.plain > MAX_MANIFEST) throw bad("its manifest is too large");
  const header = read(descriptor, entry.local, 30);
  if (header.readUInt32LE(0) !== 0x04034b50) throw bad("its manifest is not where the zip says");
  const data = read(descriptor, entry.local + 30 + header.readUInt16LE(26) + header.readUInt16LE(28), entry.packed);
  if (entry.method === 0) return data;
  if (entry.method !== 8) throw bad("its manifest is packed in an unknown way");
  return zlib.inflateRawSync(data, { maxOutputLength: MAX_MANIFEST });
}

function strings(chunk: Buffer): string[] {
  const count = chunk.readUInt32LE(8), utf8 = (chunk.readUInt32LE(16) & 0x100) !== 0, start = chunk.readUInt32LE(20);
  const head = chunk.readUInt16LE(2);
  if (count > 100_000) throw bad("its manifest has too many strings");
  return Array.from({ length: count }, (_, index) => {
    let at = start + chunk.readUInt32LE(head + 4 * index);
    if (utf8) {
      at += chunk.readUInt8(at) & 0x80 ? 2 : 1;                 // the length in characters, not needed
      let length = chunk.readUInt8(at++);
      if (length & 0x80) length = ((length & 0x7f) << 8) | chunk.readUInt8(at++);
      return chunk.toString("utf8", at, at + length);
    }
    let length = chunk.readUInt16LE(at); at += 2;
    if (length & 0x8000) { length = ((length & 0x7fff) << 16) | chunk.readUInt16LE(at); at += 2; }
    return chunk.toString("utf16le", at, at + 2 * length);
  });
}

/** The compiled XML of a manifest: only the root element and the `uses-feature` elements are looked at. */
export function parseManifest(content: Buffer): Omit<ApkInfo, "certSha256"> {
  if (content.length < 8 || content.readUInt16LE(0) !== 0x0003) throw bad("its manifest is not compiled XML");
  let pool: string[] = [];
  let ids: number[] = [];
  let packageName = "", versionName = "", versionCode = 0, watch = false;
  for (let at = content.readUInt16LE(2); at + 8 <= content.length;) {
    const type = content.readUInt16LE(at), head = content.readUInt16LE(at + 2), size = content.readUInt32LE(at + 4);
    if (size < 8 || at + size > content.length) throw bad("its manifest is damaged");
    const chunk = content.subarray(at, at + size);
    if (type === 0x0001) pool = strings(chunk);
    else if (type === 0x0180) ids = Array.from({ length: (size - head) / 4 }, (_, index) => chunk.readUInt32LE(head + 4 * index));
    else if (type === 0x0102) {
      const element = pool[chunk.readUInt32LE(head + 4)] ?? "";
      if (element === "manifest" || element === "uses-feature") {
        const first = head + chunk.readUInt16LE(head + 8), each = chunk.readUInt16LE(head + 10), count = chunk.readUInt16LE(head + 12);
        for (let index = 0; index < count; index++) {
          const one = first + index * each;
          const nameIndex = chunk.readUInt32LE(one + 4), raw = chunk.readUInt32LE(one + 8), kind = chunk.readUInt8(one + 15), data = chunk.readUInt32LE(one + 16);
          const id = ids[nameIndex] ?? 0, name = pool[nameIndex] ?? "";
          const text = kind === 0x03 ? pool[data] ?? "" : raw !== 0xffffffff ? pool[raw] ?? "" : String(data);
          if (element === "manifest") {
            if (id === 0 && name === "package") packageName = text;
            else if (id === ATTRIBUTE.versionCode) versionCode = data;
            else if (id === ATTRIBUTE.versionName) versionName = text;
          } else if (id === ATTRIBUTE.name && text === "android.hardware.type.watch") watch = true;
        }
      }
    }
    at += size;
  }
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(packageName) || !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,40}$/.test(versionName) || versionCode < 1) throw bad("its manifest gives no application id or version");
  return { packageName, versionName, versionCode, watch };
}

/** A sequence of values that each start with their length in four bytes. */
function parts(content: Buffer): Buffer[] {
  const found: Buffer[] = [];
  for (let at = 0; at < content.length;) {
    if (at + 4 > content.length) throw bad("its signing block is damaged");
    const length = content.readUInt32LE(at);
    if (at + 4 + length > content.length) throw bad("its signing block is damaged");
    found.push(content.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return found;
}

/** The first certificate of every signer of the APK signing block, which sits just before the list of files of the zip. */
function certificates(descriptor: number, directoryOffset: number): string[] {
  const unsigned = new ApkError("apk_unsigned", "it has no APK signing block (v2 or v3)");
  if (directoryOffset < 32) throw unsigned;
  const footer = read(descriptor, directoryOffset - 24, 24);
  if (footer.toString("latin1", 8) !== SIGNING_MAGIC) throw unsigned;
  const size = Number(footer.readBigUInt64LE(0));
  if (size < 24 || size > MAX_SIGNING_BLOCK || size + 8 > directoryOffset) throw bad("its signing block is damaged");
  const pairs = read(descriptor, directoryOffset - size, size - 24);
  const blocks = new Map<number, Buffer>();
  for (let at = 0; at + 12 <= pairs.length;) {
    const length = Number(pairs.readBigUInt64LE(at));
    if (length < 4 || at + 8 + length > pairs.length) throw bad("its signing block is damaged");
    blocks.set(pairs.readUInt32LE(at + 8), pairs.subarray(at + 12, at + 8 + length));
    at += 8 + length;
  }
  const scheme = SCHEMES.find(id => blocks.has(id));
  if (scheme === undefined) throw unsigned;
  const signers = parts(parts(blocks.get(scheme)!)[0] ?? Buffer.alloc(0));
  const found = signers.map(signer => {
    const signed = parts(signer.subarray(0, 4 + (signer.length >= 4 ? signer.readUInt32LE(0) : 0)))[0];
    // signed data: the digests, then the certificates, then what depends on the scheme.
    if (!signed || signed.length < 8) throw bad("its signing block has no signed data");
    const afterDigests = signed.subarray(4 + signed.readUInt32LE(0));
    if (afterDigests.length < 4) throw bad("its signing block has no certificate");
    const certificate = parts(parts(afterDigests.subarray(0, 4 + afterDigests.readUInt32LE(0)))[0] ?? Buffer.alloc(0))[0];
    if (!certificate?.length) throw bad("its signing block has no certificate");
    return crypto.createHash("sha256").update(certificate).digest("hex");
  });
  if (!found.length) throw unsigned;
  return [...new Set(found)];
}

/** Everything this server needs of an APK. Throws ApkError for anything that is not a signed APK. */
export function readApk(file: string): ApkInfo {
  const descriptor = fs.openSync(file, "r");
  try {
    const found = directory(descriptor, fs.fstatSync(descriptor).size);
    const described = parseManifest(manifest(descriptor, found));
    return { ...described, certSha256: certificates(descriptor, found.offset) };
  } catch (error) {
    if (error instanceof ApkError) throw error;
    // A length that points outside its buffer, or a manifest that does not inflate: a damaged file, not a failure of this server.
    throw bad("it cannot be read");
  } finally { fs.closeSync(descriptor); }
}
