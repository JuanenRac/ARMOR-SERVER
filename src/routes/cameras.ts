/**
 * Camera routes: configuration, discovery, PTZ, live video and evidence
 * capture. Every route that configures, moves, captures or records needs an
 * operator; live video also accepts a short-lived camera-bound ticket.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { CaptureSettingsInvalid } from "../capture_on_detect.js";
import { IgnoreZonesInvalid } from "../ignore_zones.js";
import { CountLinesInvalid } from "../count_lines.js";
import { DetectionZonesInvalid } from "../detection_zones.js";
import type { Express, Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { isIP } from "node:net";
import type { AppContext } from "../context.js";
import { discoveryPrefixes, scanNetworks } from "../cameras/discovery.js";
import { clientMessage } from "../cameras/errors.js";
import { cameraHostAllowed, cameraHostIsServer, isHouseAddress } from "../cameras/host_policy.js";
import { isLoopbackUrl } from "../devices/registry.js";
import { needsPasswordAgain, parseCameraInput, type CameraConnection } from "../cameras/model.js";
import { fetchCameraPicture } from "../cameras/preview.js";
import { discoverRtspPaths } from "../cameras/rtsp.js";
import { isLiveQuality, type LiveQuality } from "../media/relay.js";

/** The paths that cameras of the common families give to their lighter second stream (Hi3510 12, Hikvision 102, Dahua subtype 1). */
const SUB_STREAM = /^\/(12|13|stream2|ch0_1\.264|ch1_1\.264|onvif2|av0_1)$|Channels\/(2|102|202)$|subtype=1|stream=1\.sdp|ch00_1$|h264minor|sub\/av_stream/;

/** The least time between two stills of the same camera, and the most a still may weigh: a wall panel decodes it in a small memory. */
const STILL_MIN_GAP_MS = 2_000;
const STILL_MAX_BYTES = 1024 * 1024;

const param = (request: Request, name: string): string => {
  const value = request.params[name];
  return typeof value === "string" ? value : "";
};

export function registerCameraRoutes(app: Express, context: AppContext): void {
  const { config, vault, evidence, relays, tickets, discovery, audit, requireOperator, operatorAuthorized, studioSessions, originOfRequest } = context;
  /** Who did it, for the audit trail: the Studio user of the session (a token has no name of its own). */
  const who = (request: Request): string | undefined => context.studioUser(request)?.username;
  // A held PTZ button repeats its command every second, so movement has a budget of its own.
  const ptzLimit = rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: "draft-8", legacyHeaders: false });
  const lastPtzAudit = new Map<string, number>();
  const sensitiveLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false });
  // A tile that shows a still picture asks for it every few seconds.
  const previewLimit = rateLimit({ windowMs: 60_000, limit: 240, standardHeaders: "draft-8", legacyHeaders: false });

  // The parts of the picture that the observation service must not look at (a tree, a road, a screen): rectangles in fractions of the picture, set by an administrator.
  app.get("/api/v1/cameras/:id/ignore-zones", requireOperator, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    return response.json({ camera_id: camera.id, zones: context.ignoreZones.get(camera.id) });
  });
  app.put("/api/v1/cameras/:id/ignore-zones", context.requireAdmin, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    try {
      const zones = context.ignoreZones.set(camera.id, (request.body as { zones?: unknown } | undefined)?.zones);
      audit.record({ actor: who(request), action: "camera.ignore_zones", outcome: "allowed", target: camera.id, detail: `${zones.length} zone(s)` });
      return response.json({ camera_id: camera.id, zones });
    } catch (error) {
      if (error instanceof IgnoreZonesInvalid) return response.status(400).json({ error: error.message });
      throw error;
    }
  });

  // The lines the observation service counts a crossing of (a gate, a door): two ends as fractions of the picture, set by an administrator.
  app.get("/api/v1/cameras/:id/count-lines", requireOperator, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    return response.json({ camera_id: camera.id, lines: context.countLines.get(camera.id) });
  });
  app.put("/api/v1/cameras/:id/count-lines", context.requireAdmin, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    try {
      const lines = context.countLines.set(camera.id, (request.body as { lines?: unknown } | undefined)?.lines);
      audit.record({ actor: who(request), action: "camera.count_lines", outcome: "allowed", target: camera.id, detail: `${lines.length} line(s)` });
      return response.json({ camera_id: camera.id, lines });
    } catch (error) {
      if (error instanceof CountLinesInvalid) return response.status(400).json({ error: error.message });
      throw error;
    }
  });

  // The zones of detection of a camera (polygons with the labels they count) and what is watched in each arming mode, set by an administrator.
  app.get("/api/v1/cameras/:id/detection-zones", requireOperator, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    return response.json({ camera_id: camera.id, ...context.detectionZones.get(camera.id) });
  });
  app.put("/api/v1/cameras/:id/detection-zones", context.requireAdmin, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    try {
      const detection = context.detectionZones.set(camera.id, request.body);
      audit.record({ actor: who(request), action: "camera.detection_zones", outcome: "allowed", target: camera.id, detail: `${detection.zones.length} zone(s), ${Object.keys(detection.profiles).length} profile(s)` });
      return response.json({ camera_id: camera.id, ...detection });
    } catch (error) {
      if (error instanceof DetectionZonesInvalid) return response.status(400).json({ error: error.message });
      throw error;
    }
  });

  // What the server keeps by itself when a camera sees something while the perimeter is armed (see ../capture_on_detect.ts): anybody who may look reads it, an administrator sets it.
  app.get("/api/v1/capture-settings", requireOperator, (_request, response) => response.json({ settings: context.captureOnDetect.get(), recent: context.captureOnDetect.recent() }));
  app.put("/api/v1/capture-settings", context.requireAdmin, (request, response) => {
    try {
      const settings = context.captureOnDetect.set(request.body);
      audit.record({ actor: who(request), action: "evidence.auto_capture.settings", outcome: "allowed", target: settings.enabled ? "on" : "off" });
      return response.json({ settings });
    } catch (error) {
      if (error instanceof CaptureSettingsInvalid) return response.status(400).json({ error: error.message });
      throw error;
    }
  });
  const withCamera = (request: Request, response: Response): CameraConnection | null => {
    const camera = vault.get(param(request, "id"));
    if (!camera) { response.sendStatus(404); return null; }
    return camera;
  };

  // Making, changing and removing a camera is the administrator's: it holds a login and an address of the house. Needs an operator to read: the inventory of the cameras (address, ports, paths and, on many cheap cameras, a snapshot URL that carries the login) is not for whoever is on the LAN.
  // An account that only looks is given the name and whether the camera can be watched, and nothing of where it is.
  app.get("/api/v1/camera-views", requireOperator, (request, response) => response.json({ cameras: context.studioUser(request)?.role === "viewer" ? vault.list().map(camera => context.glanceCamera(camera)) : vault.list().map(camera => context.viewCamera(camera)) }));
  app.get("/api/v1/cameras", requireOperator, (_request, response) => response.json({ cameras: vault.list().map(context.publicCamera) }));

  app.post("/api/v1/cameras/configure", context.requireAdmin, async (request, response) => {
    const existing = typeof request.body?.id === "string" ? vault.get(request.body.id.trim()) : undefined;
    const camera = parseCameraInput(request.body, existing);
    if (!camera) return response.status(400).json({ error: "invalid camera configuration" });
    if (needsPasswordAgain(request.body, camera, existing)) return response.status(422).json({ error: "type the password of the camera again to change its address", code: "password_required" });
    // With devices.allow_loopback off a camera is not made or moved onto the server itself; one saved that way before stays.
    if (!context.securitySettings.get("devices.allow_loopback")) {
      const moved = camera.host !== existing?.host, newSnapshot = camera.snapshotUrl !== existing?.snapshotUrl;
      if ((moved && await cameraHostIsServer(camera.host)) || (newSnapshot && isLoopbackUrl(camera.snapshotUrl))) return response.status(422).json({ error: "the address of a camera cannot be the server itself", code: "camera_host_loopback" });
    }
    // With cameras.allow_public_hosts off a camera is an address of the house; on, one outside it is allowed as it always was and the audit trail says so.
    if (!await cameraHostAllowed(camera.host)) return response.status(422).json({ error: "the address of a camera must be an address of the house", code: "camera_host_not_private" });
    vault.save(camera);
    relays.stop(camera.id); // a changed address or credential must not keep an old stream alive
    audit.record({ actor: who(request), action: "camera.configure", outcome: "allowed", target: camera.id, ...(isIP(camera.host) !== 0 && !isHouseAddress(camera.host) ? { detail: "address outside the house" } : {}) });
    return response.json(context.publicCamera(camera));
  });

  app.delete("/api/v1/cameras/:id", context.requireAdmin, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    if (evidence.isRecording(camera.id)) return response.status(409).json({ error: "stop the active recording before removing this camera" });
    relays.stop(camera.id);
    vault.remove(camera.id);
    context.ignoreZones.forget(camera.id);
    context.ignoreProposals.forget(camera.id);
    context.countLines.forget(camera.id);
    context.detectionZones.forget(camera.id);
    audit.record({ actor: who(request), action: "camera.remove", outcome: "allowed", target: camera.id });
    // Evidence is kept: removing a connection must never erase footage without a separate, explicit action.
    return response.sendStatus(204);
  });

  app.post("/api/v1/cameras/discover", requireOperator, sensitiveLimit, async (request, response) => {
    const controller = new AbortController();
    response.once("close", () => { if (!response.writableEnded) controller.abort(); });
    try {
      const prefixes = discoveryPrefixes(config.discoveryCidr);
      audit.record({ actor: who(request), action: "camera.discover", outcome: "allowed", detail: prefixes.map(prefix => `${prefix}.0/24`).join(",") });
      const result = await discovery.run(() => scanNetworks({ prefixes, signal: controller.signal }));
      if (result === "busy") return response.status(429).json({ error: "a camera discovery is already running" });
      return response.json({ cameras: result, scanned: prefixes.map(prefix => `${prefix}.0/24`) });
    } catch (error) {
      return response.status(400).json({ error: clientMessage(error, "camera discovery unavailable") });
    }
  });

  app.post("/api/v1/cameras/:id/ptz", requireOperator, ptzLimit, async (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return;
    try {
      await context.ptz.move(camera, request.body?.command);
      // Audit a movement when it starts, not every repeat of a held button.
      const now = Date.now();
      if (now - (lastPtzAudit.get(camera.id) ?? 0) > 5_000 || request.body?.command === "stop") {
        lastPtzAudit.set(camera.id, now);
        audit.record({ actor: who(request), action: "camera.ptz", outcome: "allowed", target: camera.id, detail: String(request.body?.command) });
      }
      response.json({ camera: context.publicCamera(camera), command: request.body?.command });
    } catch (error) {
      audit.record({ actor: who(request), action: "camera.ptz", outcome: "failed", target: camera.id });
      response.status(502).json({ error: clientMessage(error, "PTZ operation failed") });
    }
  });

  app.post("/api/v1/cameras/:id/discover-rtsp", requireOperator, sensitiveLimit, async (request, response) => {
    let camera = withCamera(request, response);
    if (!camera) return;
    if (!camera.secrets?.username || !camera.secrets.password) return response.status(409).json({ error: "complete camera credentials are required" });
    const reached = (item: NonNullable<typeof camera>): string => JSON.stringify([item.host, item.rtspPort, item.secrets]);
    const asked = reached(camera);
    const paths = await discoverRtspPaths(camera);
    // Looking takes a while: the camera may have been edited or removed meanwhile, and what was read before must not be written back over it.
    const current = vault.get(camera.id);
    if (!current || reached(current) !== asked) return response.status(409).json({ error: "the camera changed while its paths were being looked for: try again", code: "camera_changed" });
    if (paths[0]) {
      camera = current;
      camera.rtspPath = paths[0].replace(/^\/+/, "");
      // The same camera usually offers a lighter second stream; the live picture of the console uses it and the recordings keep the main one.
      const light = paths.find(path => path !== paths[0] && SUB_STREAM.test(path));
      if (light) camera.previewPath = light.replace(/^\/+/, "");
      vault.save(camera);
    }
    audit.record({ actor: who(request), action: "camera.discover-rtsp", outcome: "allowed", target: camera.id, detail: `${paths.length} path(s)` });
    return response.json({ paths, camera: context.publicCamera(camera) });
  });

  // A ticket lets an <img> tag load a stream without any header. Only an operator can obtain one.
  // The body may say `quality`: `normal`, `low` (fewer and narrower pictures, for a slow link) or `auto` (the default: low for a person who came from outside the house, normal otherwise).
  app.post("/api/v1/cameras/:id/stream-ticket", requireOperator, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return;
    const asked = (request.body as { quality?: unknown } | undefined)?.quality;
    if (asked !== undefined && asked !== "auto" && !isLiveQuality(asked)) return response.status(422).json({ error: "invalid_quality" });
    const quality: LiveQuality = isLiveQuality(asked) ? asked : (studioSessions.originOf(request) ?? originOfRequest(request)) === "remote" ? "low" : "normal";
    relays.warm(camera, quality);
    const grant = tickets.issue(camera.id, quality);
    return response.status(201).json({ path: `/api/v1/cameras/${encodeURIComponent(camera.id)}/mjpeg?ticket=${encodeURIComponent(grant.ticket)}`, expiresAt: grant.expiresAt, quality });
  });

  app.get("/api/v1/cameras/:id/mjpeg", (request, response) => {
    const camera = vault.get(param(request, "id"));
    if (!camera) return response.sendStatus(404);
    if (!operatorAuthorized(request) && !tickets.valid(request.query.ticket, camera.id)) {
      audit.record({ actor: who(request), action: "camera.stream", outcome: "denied", target: camera.id });
      return response.status(401).json({ error: "operator authorization or a stream ticket is required" });
    }
    try {
      response.status(200).set({ "Cache-Control": "no-store", Connection: "keep-alive", "Content-Type": "multipart/x-mixed-replace; boundary=armorframe" });
      const quality = tickets.qualityOf(request.query.ticket, camera.id) ?? (request.query.quality === "low" ? "low" : "normal");   // an operator who skips the ticket asks for the lighter picture with ?quality=low
      const detach = relays.attach(camera, response, quality);
      request.once("close", detach);
      return undefined;
    } catch (error) { response.set("Content-Type", "application/json; charset=utf-8");
      return response.status(503).json({ error: clientMessage(error, "live-video relay unavailable") });
    }
  });

  // The still picture of a camera that has a snapshot address, fetched by this server with the camera's own login. The console cannot do it itself (the address carries no login and a
  // page cannot send one), so it asks for a short-lived ticket, as for a stream, and puts the picture address in an <img>.
  app.post("/api/v1/cameras/:id/preview-ticket", requireOperator, (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    if (!camera.snapshotUrl) return response.status(422).json({ error: "this camera has no snapshot address" });
    const grant = tickets.issue(camera.id, "normal");
    return response.status(201).json({ path: `/api/v1/cameras/${encodeURIComponent(camera.id)}/preview?ticket=${encodeURIComponent(grant.ticket)}`, expiresAt: grant.expiresAt });
  });

  app.get("/api/v1/cameras/:id/preview", previewLimit, async (request, response) => {
    const camera = vault.get(param(request, "id"));
    if (!camera) return response.sendStatus(404);
    if (!operatorAuthorized(request) && !tickets.valid(request.query.ticket, camera.id)) {
      audit.record({ actor: who(request), action: "camera.preview", outcome: "denied", target: camera.id });
      return response.status(401).json({ error: "operator authorization or a ticket is required" });
    }
    try {
      const picture = await fetchCameraPicture(camera);
      response.status(200).set({ "Cache-Control": "no-store", "Content-Type": picture.contentType, "X-Content-Type-Options": "nosniff" }).send(picture.body);
      return undefined;
    } catch (error) {
      return response.status(502).json({ error: clientMessage(error, "the camera picture is unavailable") });
    }
  });

  // The still picture right now, saved nowhere (the POST below makes an evidence item): for a wall panel that shows a camera on demand. An account of the panel role reaches it only while the option
  // panel.camera_view is on (see context.ts). One picture every two seconds for each camera: the camera is asked at most that often however many screens look.
  const lastStill = new Map<string, number>();
  app.get("/api/v1/cameras/:id/snapshot", requireOperator, async (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return undefined;
    if (!camera.snapshotUrl) return response.status(422).json({ error: "this camera has no snapshot address" });
    const now = Date.now(), last = lastStill.get(camera.id) ?? 0;
    if (now - last < STILL_MIN_GAP_MS) return response.status(429).set("Retry-After", String(Math.ceil((STILL_MIN_GAP_MS - (now - last)) / 1000))).json({ error: "too soon after the last picture of this camera" });
    lastStill.set(camera.id, now);
    try {
      const picture = await fetchCameraPicture(camera);
      if (picture.body.length > STILL_MAX_BYTES) return response.status(502).json({ error: "the camera picture is too big" });
      response.status(200).set({ "Cache-Control": "no-store", "Content-Type": picture.contentType, "X-Content-Type-Options": "nosniff" }).send(picture.body);
      return undefined;
    } catch (error) {
      return response.status(502).json({ error: clientMessage(error, "the camera picture is unavailable") });
    }
  });

  app.post("/api/v1/cameras/:id/snapshot", requireOperator, sensitiveLimit, async (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return;
    try {
      const item = await evidence.snapshot(camera);
      audit.record({ actor: who(request), action: "evidence.snapshot", outcome: "allowed", target: item.id });
      response.status(201).json({ item });
    } catch (error) {
      audit.record({ actor: who(request), action: "evidence.snapshot", outcome: "failed", target: camera.id });
      response.status(502).json({ error: clientMessage(error, "snapshot failed") });
    }
  });

  app.post("/api/v1/cameras/:id/recordings/start", requireOperator, sensitiveLimit, async (request, response) => {
    const camera = withCamera(request, response);
    if (!camera) return;
    try {
      const started = await evidence.startRecording(camera);
      audit.record({ actor: who(request), action: "evidence.record.start", outcome: "allowed", target: camera.id });
      response.status(202).json({ cameraId: started.cameraId, recording: true, startedAt: started.startedAt });
    } catch (error) {
      audit.record({ actor: who(request), action: "evidence.record.start", outcome: "failed", target: camera.id });
      response.status(502).json({ error: clientMessage(error, "recording could not start") });
    }
  });

  app.post("/api/v1/cameras/:id/recordings/stop", requireOperator, async (request, response) => {
    const cameraId = param(request, "id");
    if (!evidence.isRecording(cameraId)) return response.status(409).json({ error: "camera is not recording" });
    try {
      const item = await evidence.stopRecording(cameraId);
      audit.record({ actor: who(request), action: "evidence.record.stop", outcome: "allowed", target: item.id });
      return response.json({ item });
    } catch (error) {
      audit.record({ actor: who(request), action: "evidence.record.stop", outcome: "failed", target: cameraId });
      return response.status(502).json({ error: clientMessage(error, "recording could not be finalized") });
    }
  });
}
