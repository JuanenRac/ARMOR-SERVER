/**
 * Reading the history a Pylontech battery keeps itself, from Studio: ask for it, list the reads and fetch one with its points. On demand only, and it only reads. Asking is for an
 * operator or an administrator (never a wall panel, never a viewer); looking at what was read follows the usual rules of the operator's routes. See ../battery_history_reads.ts.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type { Express, Request } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { HistoryReadError } from "../battery_history_reads.js";

const ID = /^[a-z0-9]{8,32}$/;
const NODE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function registerBatteryHistoryRoutes(app: Express, context: AppContext): void {
  const { batteryHistoryReads, requireOperator, studioUser, audit } = context;
  const actor = (request: Request): string => studioUser(request)?.username ?? "operator";
  const askLimit = rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many requests for a battery's history", code: "rate_limited" } });
  const body = (request: Request): Record<string, unknown> => (typeof request.body === "object" && request.body !== null && !Buffer.isBuffer(request.body) ? request.body as Record<string, unknown> : {});

  // Ask a node for the history of the battery on one of its ports. A viewer only looks: asking makes the node talk to the battery.
  app.post("/api/v1/solar/battery-history", requireOperator, askLimit, (request, response) => {
    if (studioUser(request)?.role === "viewer") {
      audit.record({ action: "battery.history", outcome: "denied", actor: actor(request), detail: "viewer" });
      return response.status(403).json({ error: "this account can only look", code: "forbidden" });
    }
    const input = body(request);
    try {
      return response.status(202).json(batteryHistoryReads.request(actor(request), { node: input.node, port: input.port, from_item: input.from_item, max_points: input.max_points }));
    } catch (error) {
      if (error instanceof HistoryReadError) return response.status(error.status).json({ error: error.message, code: error.code });
      return response.status(500).json({ error: "internal error" });
    }
  });

  // The reads, newest first, without their points (?node=&port= to keep one battery's).
  app.get("/api/v1/solar/battery-history", requireOperator, (request, response) => {
    const node = typeof request.query.node === "string" && NODE.test(request.query.node) ? request.query.node : undefined;
    const port = typeof request.query.port === "string" && /^(10|[1-9])$/.test(request.query.port) ? Number(request.query.port) : undefined;
    return response.json({ reads: batteryHistoryReads.list({ node, port }) });
  });

  // One read with its points (what Studio draws).
  app.get("/api/v1/solar/battery-history/:id", requireOperator, (request, response) => {
    const id = String(request.params.id);
    const found = ID.test(id) ? batteryHistoryReads.get(id) : undefined;
    return found ? response.json(found) : response.status(404).json({ error: "no such read", code: "unknown_read" });
  });
}
