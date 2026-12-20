/**
 * Updating the Android apps from this machine, on the local network and without GitHub. The phone app asks what is held, compares it with itself and, when the person asks,
 * downloads it and hands it to the system installer (and passes the watch app on to the watch). Off unless the option admin.app_updates is on (ARMOR_APP_UPDATES=1 is where it
 * starts). Any signed-in account may ask and download; only an administrator uploads or removes, and every change goes into the audit trail. Nothing here installs anything.
 *
 *   GET    /api/v1/apps                       whether it is on and the apps held, with version code, SHA-256 and signing certificate
 *   GET    /api/v1/apps/:app/apk              the file (app: phone or watch)
 *   POST   /api/v1/admin/apps/upload          an APK (application/octet-stream), optionally with its published SHA-256 in X-Armor-Sha256
 *   DELETE /api/v1/admin/apps/:app            removes the one that was uploaded
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import type { AppContext } from "../context.js";
import { AppRefused, AppReleases, isAppKind } from "../app_releases.js";

export const APP_UPLOAD_FOLDER = "app-releases";
const PART = "incoming.part";
/** What the disk keeps free after the file is written. */
const SPARE_BYTES = 100 * 1024 * 1024;
const SHA256 = /^[0-9a-fA-F]{64}$/;

/** Writes the body of the request to `file` (which must not exist), never more than `limit` bytes. */
async function receive(request: Request, file: string, limit: number): Promise<number> {
  const handle = await fs.promises.open(file, "wx", 0o600);
  let size = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const data = chunk as Buffer;
      size += data.length;
      if (size > limit) throw new AppRefused(413, "apk_too_large");
      await handle.write(data);
    }
  } finally { await handle.close(); }
  if (!request.complete) throw new AppRefused(400, "upload_cut");
  return size;
}

export function registerAppUpdateRoutes(app: Express, context: AppContext): void {
  const { audit, requireAdmin, requireOperator, requireElevated, studioUser, config, securitySettings } = context;
  const actor = (request: Request) => studioUser(request)?.username;
  const folder = path.join(config.dataDir, APP_UPLOAD_FOLDER);
  const releases = new AppReleases(folder, config.appBundleDir, config.appCertSha256);
  const limit = config.appUpdateMaxMb * 1024 * 1024;
  let receiving = false;

  const switchedOn = () => securitySettings.get("admin.app_updates");
  const refuse = (response: Response, status: number, error: string) => { response.setHeader("Cache-Control", "no-store"); return response.status(status).json({ error }); };
  const state = () => ({ enabled: switchedOn(), max_bytes: limit, apps: switchedOn() ? releases.list() : [] });

  app.get("/api/v1/apps", requireOperator, (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    return response.json(state());
  });

  app.get("/api/v1/apps/:app/apk", requireOperator, (request, response) => {
    if (!switchedOn()) return refuse(response, 403, "app_updates_disabled");
    const kind = request.params.app;
    const found = isAppKind(kind) ? releases.held(kind) : null;
    if (!found) return refuse(response, 404, "no_app_release");
    audit.record({ action: "app_updates.download", outcome: "allowed", actor: actor(request), target: found.app, detail: found.version_name });
    response.writeHead(200, {
      "Content-Type": "application/vnd.android.package-archive",
      "Content-Length": String(found.size),
      "Content-Disposition": `attachment; filename="armor-${found.app}-${found.version_name}.apk"`,
      "X-Armor-Sha256": found.sha256,
      "Cache-Control": "no-store",
    });
    const stream = fs.createReadStream(found.file);
    stream.on("error", () => response.destroy());
    response.on("close", () => stream.destroy());
    return stream.pipe(response);
  });

  app.post("/api/v1/admin/apps/upload", requireAdmin, requireElevated, async (request, response) => {
    const denied = (status: number, code: string) => {
      audit.record({ action: "app_updates.upload", outcome: status >= 500 ? "failed" : "denied", actor: actor(request), detail: code });
      request.resume();                                  // what is left of the body is read away, so that the answer reaches a client that is still sending
      return refuse(response, status, code);
    };
    if (!switchedOn()) return denied(403, "app_updates_disabled");
    if (!String(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/octet-stream")) return denied(415, "apk_bad");
    const given = request.headers["x-armor-sha256"];
    if (given !== undefined && (typeof given !== "string" || !SHA256.test(given))) return denied(422, "sha_mismatch");
    if (receiving) return denied(409, "busy");
    receiving = true;
    const file = path.join(folder, PART);
    try {
      const announced = Number(request.headers["content-length"]);
      if (Number.isFinite(announced) && announced > limit) return denied(413, "apk_too_large");
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.rmSync(file, { force: true });
      const disk = fs.statfsSync(folder);
      if (disk.bavail * disk.bsize < (Number.isFinite(announced) ? announced : limit) + SPARE_BYTES) return denied(507, "apk_low_disk");
      await receive(request, file, limit);
      const held = releases.accept(file, given);
      audit.record({ action: "app_updates.upload", outcome: "allowed", actor: actor(request), target: held.app, detail: `${held.version_name} (${held.version_code}) ${held.sha256}`.slice(0, 200) });
      response.setHeader("Cache-Control", "no-store");
      return response.json(held);
    } catch (error) {
      if (error instanceof AppRefused) return denied(error.status, error.code);
      return denied(500, "upload_failed");
    } finally {
      receiving = false;
      try { fs.rmSync(file, { force: true }); } catch { /* it was moved into place, or never written */ }
    }
  });

  app.delete("/api/v1/admin/apps/:app", requireAdmin, requireElevated, (request, response) => {
    if (!switchedOn()) return refuse(response, 403, "app_updates_disabled");
    const kind = request.params.app;
    if (!isAppKind(kind) || !releases.remove(kind)) return refuse(response, 404, "no_app_release");
    audit.record({ action: "app_updates.remove", outcome: "allowed", actor: actor(request), target: kind });
    response.setHeader("Cache-Control", "no-store");
    return response.json(state());
  });
}
