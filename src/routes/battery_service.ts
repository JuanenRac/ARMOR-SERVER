/**
 * The battery service mode (a group of batteries in maintenance while a module is taken away, replaced or added) and the book of batteries by serial number: for an administrator who
 * proved themselves again a moment ago, off unless the security option solar.service is on. See ../battery_service.ts.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type { Express, Request, RequestHandler } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { BatteryServiceError } from "../battery_service.js";

export function registerBatteryServiceRoutes(app: Express, context: AppContext): void {
  const { batteryService, requireOperator, studioSessions, audit, studioUser } = context;
  const orderLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many orders to nodes", code: "rate_limited" } });
  const requireFreshProof: RequestHandler = (request, response, next) => {
    if (studioSessions.elevated(request)) return next();
    audit.record({ action: "elevation.needed", outcome: "denied", actor: studioUser(request)?.username, target: `${request.method} ${request.path}` });
    return response.status(403).json({ error: "this needs the password or the code again", code: "elevation_required" });
  };
  const body = (request: Request): Record<string, unknown> => (typeof request.body === "object" && request.body !== null && !Buffer.isBuffer(request.body) ? request.body as Record<string, unknown> : {});

  app.get("/api/v1/solar/service", requireOperator, (_request, response) => response.json({ enabled: batteryService.enabled, settings: { max_voltage_delta_mv: batteryService.maxVoltageDeltaMv, reminder_minutes: 60, reminder_on: "screen" }, sessions: batteryService.sessions(), orders: batteryService.orders() }));

  app.post("/api/v1/solar/service", requireOperator, requireFreshProof, orderLimit, (request, response) => {
    try { return response.status(202).json(batteryService.send(studioUser(request)?.username ?? "operator", body(request), studioUser(request)?.role === "admin" ? "admin" : "operator")); }
    catch (error) {
      if (error instanceof BatteryServiceError) return response.status(error.status).json({ error: error.message, code: error.code, ...(error.busy_by === undefined ? {} : { busy_by: error.busy_by }) });
      return response.status(500).json({ error: "internal error" });
    }
  });

  app.get("/api/v1/solar/batteries", requireOperator, (request, response) => {
    const serial = typeof request.query.serial === "string" ? request.query.serial : undefined;
    return response.json({ batteries: batteryService.book().filter(entry => serial === undefined || entry.serial === serial) });
  });
}
