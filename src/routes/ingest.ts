/**
 * Status, field-node ingest and arm/disarm. Ingest and control each have their
 * own token; neither is an operator credential.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import type { Express } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { forwardCompatible, parseHealth, parseTelemetry } from "../contracts.js";
import { CONTRACT_VERSION } from "../contract_version.js";
import { stampOf } from "../mqtt.js";
import { hasBearer } from "../http/auth.js";
import { disarmPinMode } from "./disarm_gate.js";

export function registerIngestRoutes(app: Express, context: AppContext, startedAt: number, version: string): void {
  const { config, store, audit, requireOperator, operatorAuthorized } = context;
  const ingestLimit = rateLimit({ windowMs: 60_000, limit: 6_000, standardHeaders: "draft-8", legacyHeaders: false });
  const controlLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false });

  // Whether the program is in a state to work, not only whether it answers: the maintenance agent keeps or takes back a new version on this answer. A broker that is down is told to a
  // signed-in client and is not a reason to be unwell (restarting the server would not bring it back). The folder is tried at most every 10 s.
  let tried = { at: 0, writable: true };
  const dataWritable = (): boolean => {
    if (!config.healthCheckData || Date.now() - tried.at < 10_000) return tried.writable;
    const probe = path.join(config.dataDir, ".healthz");
    try { fs.mkdirSync(config.dataDir, { recursive: true }); fs.writeFileSync(probe, "ok"); fs.unlinkSync(probe); tried = { at: Date.now(), writable: true }; }
    catch { tried = { at: Date.now(), writable: false }; }
    return tried.writable;
  };
  app.get("/healthz", (request, response) => {
    const ok = dataWritable();
    const detail = operatorAuthorized(request) || context.studioUser(request) ? { data_writable: ok, ...(config.mqtt ? { broker_connected: context.brokerConnected() } : {}) } : {};
    return response.status(ok ? 200 : 503).json({ ok, service: "armor-server", ...(ok ? {} : { status: "degraded", error: "the data folder cannot be written" }), ...detail });
  });
  // The perimeter state (armed or not, where the targets are) is for operators only: a stranger on the
  // network must not learn whether the system is armed.
  app.get("/api/v1/status", requireOperator, (_request, response) => response.json(store.snapshot()));
  // The exact version and how long the server has been up tell a stranger which known flaws to try and when it last restarted (after a power cut): they are for a signed-in client.
  app.get("/api/v1/info", (request, response) => response.json({
    service: "armor-server",
    ...(operatorAuthorized(request) || context.studioUser(request) ? { version, uptime_s: Math.round((Date.now() - startedAt) / 1000), contract: CONTRACT_VERSION } : {}),
    ...(operatorAuthorized(request) ? { mode: store.snapshot().mode, live_video: Boolean(config.ffmpegPath), mqtt: Boolean(config.mqtt) } : {}),
  }));

  // A node without a clock (it has not reached an NTP server, or it restarted) counts its time from zero: over MQTT the server already gives such a message the time it arrived, and over HTTP
  // it did not, so a node that restarted had its messages taken for old ones and ignored until its counter passed the old one.
  const stamped = <T extends { timestamp_ms: number }>(message: T): T => ({ ...message, timestamp_ms: stampOf(message.timestamp_ms, Date.now()) });

  // A refused message is copied too (with why) when it at least names its node, so the same refusal can be played again.
  const copyRefused = (body: unknown, kind: "telemetry" | "health", error: unknown, fallback: string): void => {
    const node = (body as { node_id?: unknown } | null)?.node_id;
    if (typeof node === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(node)) context.ingestLog.copy(`armor/node/${node}/${kind}`, body, false, error instanceof Error ? error.message : fallback);
  };

  app.post("/api/v1/telemetry", ingestLimit, (request, response) => {
    if (!context.ingestCaller(request, (request.body as { node_id?: unknown } | undefined)?.node_id)) return response.sendStatus(401);
    // The answer is deliberately minimal: a field node's token must not reveal the rest of the perimeter.
    try {
      // As over MQTT, a field this server does not know yet is ignored and said, not a reason to lose the message (a newer node, an older server).
      const { value, ignored } = forwardCompatible(() => parseTelemetry(request.body));
      const revision = store.telemetry(stamped(value)).revision;
      context.ingestLog.copy(`armor/node/${value.node_id}/telemetry`, request.body, true);
      return response.status(202).json({ accepted: true, revision, ...(ignored.length ? { ignored } : {}) });
    } catch (error) { copyRefused(request.body, "telemetry", error, "invalid telemetry"); return response.status(400).json({ error: error instanceof Error ? error.message : "invalid telemetry" }); }
  });

  app.post("/api/v1/health", ingestLimit, (request, response) => {
    if (!context.ingestCaller(request, (request.body as { node_id?: unknown } | undefined)?.node_id)) return response.sendStatus(401);
    try {
      const { value, ignored } = forwardCompatible(() => parseHealth(request.body));
      const revision = store.health(stamped(value)).revision;
      context.ingestLog.copy(`armor/node/${value.node_id}/health`, request.body, true);
      return response.status(202).json({ accepted: true, revision, ...(ignored.length ? { ignored } : {}) });
    } catch (error) { copyRefused(request.body, "health", error, "invalid health"); return response.status(400).json({ error: error instanceof Error ? error.message : "invalid health" }); }
  });

  app.post("/api/v1/control/:mode", controlLimit, (request, response) => {
    if (!hasBearer(request, config.controlToken)) { audit.record({ action: "control.mode", outcome: "denied" }); return response.sendStatus(401); }
    const mode = request.params.mode;
    if (mode !== "arm" && mode !== "disarm") return response.sendStatus(404);
    // This route knows no person and takes no PIN: with the PIN required for disarming it is closed to disarm unless the installation asked for it (ARMOR_CONTROL_DISARM=1).
    if (mode === "disarm" && disarmPinMode(context) === "always" && !config.controlDisarm) {
      audit.record({ action: "control.disarm", outcome: "denied", detail: "the PIN is required" });
      return response.status(403).json({ error: "disarming with the control token is off while the PIN is required; disarm from Studio, the phone or the wall panel", code: "pin_required" });
    }
    audit.record({ action: `control.${mode}`, outcome: "allowed" });
    // Arming is arming away (with the arming modes on: the same panel sync as choosing it); disarming asks no panel.
    return response.json(mode === "arm" ? context.armAway("control") : context.disarmAll("control"));
  });
}
