/**
 * The state of the ARMOR-NODE-ALARM nodes' panels, and the only route that sends anything towards one: POST /api/v1/alarm/command (arm, disarm or silence), for an administrator, refused
 * unless ARMOR_ALARM_COMMANDS=1 (see ../alarm_commands.ts). A disarm or a silence needs the PIN of the signed-in user, checked by this server; the node, the broker and this server must all have said yes.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type { Express } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { hasBearer } from "../http/auth.js";
import { forwardCompatible } from "../contracts.js";
import { ACTIONS, parseAlarmMessage, type AlarmAction } from "../alarm.js";
import { AlarmCommandError } from "../alarm_commands.js";
import { checkDisarm } from "./disarm_gate.js";
import { ZoneLinksInvalid } from "../alarm_zone_feed.js";

const NODE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function registerAlarmNodeRoutes(app: Express, context: AppContext): void {
  const { alarmNodes, alarmCommands, armProfiles, requireOperator, requireAdmin, requireElevated, studioUser } = context;
  const ingestLimit = rateLimit({ windowMs: 60_000, limit: 6_000, standardHeaders: "draft-8", legacyHeaders: false });
  const commandLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many alarm commands" } });

  app.post("/api/v1/alarm/state", ingestLimit, (request, response) => {
    const caller = context.ingestCaller(request, (request.body as { node_id?: unknown } | undefined)?.node_id);
    if (!caller) return response.sendStatus(401);
    try {
      const { value, ignored } = forwardCompatible(() => parseAlarmMessage(request.body));
      alarmNodes.ingest(value, caller === "node" ? "http-node" : "http-shared");
      context.ingestLog.ok(`http:alarm/${value.node_id}`, ignored, JSON.stringify(request.body ?? null));
      return response.status(202).json({ accepted: true, ...(ignored.length ? { ignored } : {}) });
    } catch (error) {
      const why = error instanceof Error ? error.message : "invalid alarm message";
      context.ingestLog.rejected("http:alarm", why, JSON.stringify(request.body ?? null));
      return response.status(400).json({ error: why });
    }
  });

  // The record kept apart of the duress alarms (see ../duress_log.ts): the one place that tells a disarm under duress from a normal one while alarm.duress_hide_trail is on. An administrator signed in
  // to Studio, with a recent proof of identity when the request comes from outside the house; an operator, a wall panel, a viewer and a token are all refused.
  app.get("/api/v1/alarm/duress-log", requireAdmin, requireElevated, (_request, response) => response.json(context.duressLog.view()));

  app.get("/api/v1/alarm/nodes", requireOperator, (_request, response) => response.json({ nodes: alarmNodes.list(), totals: alarmNodes.totals() }));

  // Which Zigbee device of the registry is which zone of which panel: the server tells the panel the state of those zones while it holds the radio (see ../alarm_zone_feed.ts).
  app.get("/api/v1/alarm/zone-links", requireOperator, (_request, response) => response.json({ links: context.alarmZoneFeed.list() }));
  app.put("/api/v1/alarm/zone-links", requireAdmin, (request, response) => {
    const body = typeof request.body === "object" && request.body !== null ? request.body as Record<string, unknown> : {};
    try {
      const links = context.alarmZoneFeed.set(body.links);
      context.audit.record({ action: "alarm.zone_links", outcome: "allowed", target: `${links.length} links`, actor: studioUser(request)?.username ?? "admin" });
      return response.json({ links });
    } catch (error) {
      if (error instanceof ZoneLinksInvalid) return response.status(400).json({ error: error.message });
      throw error;
    }
  });

  // Whether the commands are on, the ones waiting for an answer and what became of the latest ones.
  app.get("/api/v1/alarm/commands", requireOperator, (_request, response) => response.json(alarmCommands.status()));

  // A command to one node: {"node", "action": "arm" | "disarm" | "silence", "mode": "away" | "stay" (on an arm), "force": boolean (on an arm), "profile": the id of an arming profile (on an arm; its base is the mode, which may then be left out)}. Answered 202 with the command id (the node's
  // answer arrives later in /commands); a refusal is 4xx with a code. A disarm or a silence needs the PIN of the signed-in user (see disarm_gate.ts); the PIN is checked here and never sent to the node.
  app.post("/api/v1/alarm/command", requireAdmin, commandLimit, async (request, response) => {
    const body = typeof request.body === "object" && request.body !== null ? request.body as Record<string, unknown> : {};
    const node = typeof body.node === "string" ? body.node : "";
    const known = ["node", "action", "mode", "force", "pin", "profile"];
    if (!NODE.test(node) || typeof body.action !== "string" || !(ACTIONS as readonly string[]).includes(body.action) || Object.keys(body).some(key => !known.includes(key))
      || ("force" in body && typeof body.force !== "boolean") || ("mode" in body && body.mode !== "away" && body.mode !== "stay") || ("profile" in body && (typeof body.profile !== "string" || body.action !== "arm"))) {
      return response.status(400).json({ error: "node, an action (arm, disarm or silence) and, on an arm, a mode (away or stay) and optionally force and a profile are required", code: "invalid_request" });
    }
    // An arm with a profile: the profile is looked up here and goes inside the command; its base is the mode (the mode may be left out), and a mode that says otherwise is a mistake, not a choice.
    let profile: ReturnType<typeof armProfiles.find>;
    if (typeof body.profile === "string") {
      profile = armProfiles.find(body.profile);
      if (!profile) return response.status(404).json({ error: "no such arming profile", code: "unknown_profile" });
      if ("mode" in body && body.mode !== profile.base) return response.status(400).json({ error: "the base of the profile is the mode of the arm", code: "invalid_request" });
    }
    const user = studioUser(request);
    if (body.action === "disarm" || body.action === "silence") {
      // The panel itself does not ask for a PIN of a disarm (or a silence) that comes from the server (the broker, the node's own setting and this server must all have said yes): this server does.
      const verdict = await checkDisarm(context, user, body.pin, user?.username ?? "administrator", body.action);
      if (!verdict.allow) return response.status(verdict.status).json(verdict.body);
      if (verdict.duress) context.raiseDuress(request, user?.username ?? "administrator", "pin");
    }
    try {
      const sent = alarmCommands.request(node, body.action as AlarmAction, (profile?.base ?? body.mode) as "away" | "stay" | undefined, body.force === true, studioUser(request)?.username ?? "administrator", profile);
      return response.status(202).json({ accepted: true, command_id: sent.command_id });
    } catch (error) {
      if (error instanceof AlarmCommandError) return response.status(error.status).json({ error: error.message, code: error.code });
      return response.status(500).json({ error: "internal error" });
    }
  });
}
