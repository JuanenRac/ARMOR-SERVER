/**
 * The Android apps this machine holds for the local network: the phone app (ARMOR-ANDROID-CONTROL) and the watch app (ARMOR-WATCH). They arrive in two ways: uploaded in
 * Studio, into the server's own data, or inside a signed update file, which the maintenance helper (ARMOR-DEVOPS) puts in a folder this server can only read. For each app the
 * one with the higher version code is offered. The files are what counts: everything told about them is read from the APK itself.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D). GPL-3.0-or-later.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readApk, type ApkInfo } from "./apk_info.js";

export const APP_KINDS = ["phone", "watch"] as const;
export type AppKind = (typeof APP_KINDS)[number];
/** The two apps share it: the messages between phone and watch are only delivered between apps of one id and one signature. */
export const APP_PACKAGE = "es.electrohobby3d.armor";

export type AppRelease = { app: AppKind; package_name: string; version_name: string; version_code: number; size: number; sha256: string; cert_sha256: string[]; source: "upload" | "bundle"; added_at: number };

export class AppRefused extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

export const isAppKind = (value: unknown): value is AppKind => (APP_KINDS as readonly unknown[]).includes(value);

function digest(file: string): string {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.alloc(1 << 20);
  const descriptor = fs.openSync(file, "r");
  try {
    for (let length = fs.readSync(descriptor, buffer); length > 0; length = fs.readSync(descriptor, buffer)) hash.update(buffer.subarray(0, length));
  } finally { fs.closeSync(descriptor); }
  return hash.digest("hex");
}

const release = (app: AppKind, info: ApkInfo, source: AppRelease["source"], size: number, sha256: string, addedAt: number): AppRelease =>
  ({ app, package_name: info.packageName, version_name: info.versionName, version_code: info.versionCode, size, sha256, cert_sha256: info.certSha256, source, added_at: Math.round(addedAt) });

export type Held = AppRelease & { file: string };

export class AppReleases {
  /** One entry for each file as it is now (path, size, time): a download does not read and hash the whole APK again. */
  private readonly seen = new Map<string, Held | null>();

  constructor(readonly uploadDir: string, private readonly bundleDir: string, private readonly allowedCerts: readonly string[] = []) {}

  private look(app: AppKind, source: AppRelease["source"]): Held | null {
    const file = path.join(source === "upload" ? this.uploadDir : this.bundleDir, `${app}.apk`);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(file); } catch { return null; }
    if (!stat.isFile()) return null;
    const key = `${file}|${stat.size}|${stat.mtimeMs}`;
    let found = this.seen.get(key);
    if (found === undefined) {
      try {
        const info = readApk(file);
        found = this.problem(app, info) ? null : { ...release(app, info, source, stat.size, digest(file), stat.mtimeMs), file };
      } catch { found = null; }                       // a damaged file is not offered
      if (this.seen.size >= 16) this.seen.clear();
      this.seen.set(key, found);
    }
    return found;
  }

  /** Why an APK cannot be the app `app` of this installation; empty when it can. */
  private problem(app: AppKind, info: ApkInfo): "" | "wrong_app" | "other_certificate" {
    if (info.packageName !== APP_PACKAGE || info.watch !== (app === "watch")) return "wrong_app";
    return this.allowedCerts.length && !info.certSha256.some(one => this.allowedCerts.includes(one)) ? "other_certificate" : "";
  }

  held(app: AppKind): Held | null {
    const found = [this.look(app, "upload"), this.look(app, "bundle")].filter((one): one is Held => one !== null);
    return found.sort((a, b) => b.version_code - a.version_code)[0] ?? null;
  }

  list(): AppRelease[] {
    return APP_KINDS.flatMap(app => {
      const found = this.held(app);
      if (!found) return [];
      const { file: _file, ...rest } = found;
      return [rest];
    });
  }

  /** Takes a received file (on the same disk as the upload folder) as the new APK of the app it turns out to be. The file is moved on success and left to the caller otherwise. */
  accept(file: string, expectedSha256?: string): AppRelease {
    const sha256 = digest(file);
    if (expectedSha256 && expectedSha256.toLowerCase() !== sha256) throw new AppRefused(422, "sha_mismatch");
    let info: ApkInfo;
    try { info = readApk(file); }
    catch (error) { throw new AppRefused(422, (error as { code?: string }).code ?? "apk_bad"); }
    const app: AppKind = info.watch ? "watch" : "phone";
    const problem = this.problem(app, info);
    if (problem) throw new AppRefused(problem === "wrong_app" ? 422 : 409, problem);
    // Phone and watch are signed with one key: a file of another one would never be installed over either.
    for (const kind of APP_KINDS) {
      const other = this.held(kind);
      if (other && !other.cert_sha256.some(one => info.certSha256.includes(one))) throw new AppRefused(409, "other_certificate");
    }
    const current = this.held(app);
    if (current && info.versionCode <= current.version_code) throw new AppRefused(409, "not_newer");
    const target = path.join(this.uploadDir, `${app}.apk`);
    fs.renameSync(file, target);
    const stat = fs.statSync(target);
    return release(app, info, "upload", stat.size, sha256, stat.mtimeMs);
  }

  /** Removes what was uploaded. What a signed update file brought is not this server's to remove. */
  remove(app: AppKind): boolean {
    const file = path.join(this.uploadDir, `${app}.apk`);
    if (!fs.existsSync(file)) return false;
    fs.rmSync(file);
    return true;
  }
}
