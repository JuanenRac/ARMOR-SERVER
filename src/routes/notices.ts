/**
 * The notice settings (see ../notices.ts): everyone signed in reads them, an administrator changes the minimum, the grouping and the level of each kind, and each person raises or lowers the
 * minimum of their own phones (a viewer too: it is the family's phone that is buzzing). Every change is in the audit trail.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type { Express, Request } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { NOTICE_DEFAULT_LEVELS, NoticesInvalid } from "../notices.js";

export function registerNoticeRoutes(app: Express, context: AppContext): void {
  const { notices, requireOperator, requireAdmin, audit, studioUser } = context;
  const limit = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false });
  const mine = (request: Request) => {
    const user = studioUser(request)?.username, server = notices.settings().min_level;
    return { min_level: (user === undefined ? undefined : notices.userMin(user)) ?? null, server_min_level: server, effective_min_level: user === undefined ? server : notices.effectiveMin(user) };
  };
  const answer = (request: Request) => ({ ...notices.settings(), defaults: NOTICE_DEFAULT_LEVELS, mine: mine(request) });

  app.get("/api/v1/notices", requireOperator, (request, response) => response.json(answer(request)));

  app.put("/api/v1/notices", requireAdmin, limit, (request, response) => {
    const actor = studioUser(request)?.username;
    try {
      const settings = notices.update(request.body);
      audit.record({ action: "notices.settings", outcome: "allowed", actor, detail: `minimum ${settings.min_level}, grouping ${settings.group_window_s} s up to ${settings.group_max_level}, ${Object.keys(settings.levels).length} level(s) changed` });
      return response.json(answer(request));
    } catch (error) {
      if (!(error instanceof NoticesInvalid)) throw error;
      audit.record({ action: "notices.settings", outcome: "failed", actor, detail: error.message.slice(0, 120) });
      return response.status(400).json({ error: error.message, code: "invalid_notices" });
    }
  });

  app.get("/api/v1/notices/me", requireOperator, (request, response) => {
    if (!studioUser(request)) return response.status(403).json({ error: "a service token has no person", code: "forbidden" });
    return response.json(mine(request));
  });

  app.put("/api/v1/notices/me", requireOperator, limit, (request, response) => {
    const user = studioUser(request);
    if (!user) return response.sendStatus(401);
    const body = (typeof request.body === "object" && request.body !== null ? request.body : {}) as Record<string, unknown>;
    try {
      notices.setUserMin(user.username, body.min_level);
    } catch (error) {
      if (!(error instanceof NoticesInvalid)) throw error;
      return response.status(400).json({ error: error.message, code: "invalid_notices" });
    }
    audit.record({ action: "notices.mine", outcome: "allowed", actor: user.username, detail: body.min_level === null ? "follows the server" : `minimum ${String(body.min_level)}` });
    return response.json(mine(request));
  });
}
