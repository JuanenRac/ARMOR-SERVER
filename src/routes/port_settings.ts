/**
 * Changing the settings of a battery port of a solar node (chemistry, nominal voltage, cell limits): for an administrator who proved themselves again a moment ago, off unless the
 * security option solar.port_settings is on. See ../port_settings.ts.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type { Express, Request, RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { PortSettingsError } from "../port_settings.js";

export function registerPortSettingsRoutes(app: Express, context: AppContext): void {
  const { portSettings, requireAdmin, studioSessions, audit, studioUser } = context;
  const orderLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many orders to nodes", code: "rate_limited" } });
  const requireFreshProof: RequestHandler = (request, response, next) => {
    if (studioSessions.elevated(request)) return next();
    audit.record({ action: "elevation.needed", outcome: "denied", actor: studioUser(request)?.username, target: `${request.method} ${request.path}` });
    return response.status(403).json({ error: "this needs the password or the code again", code: "elevation_required" });
  };
  const body = (request: Request): Record<string, unknown> => (typeof request.body === "object" && request.body !== null && !Buffer.isBuffer(request.body) ? request.body as Record<string, unknown> : {});

  app.get("/api/v1/solar/port-settings", requireAdmin, (_request, response) => response.json({ enabled: portSettings.enabled, orders: portSettings.list() }));

  app.post("/api/v1/solar/port-settings", requireAdmin, requireFreshProof, orderLimit, (request, response) => {
    try { return response.status(202).json(portSettings.send(studioUser(request)?.username ?? "administrator", body(request))); }
    catch (error) {
      if (error instanceof PortSettingsError) return response.status(error.status).json({ error: error.message, code: error.code });
      return response.status(500).json({ error: "internal error" });
    }
  });
}
