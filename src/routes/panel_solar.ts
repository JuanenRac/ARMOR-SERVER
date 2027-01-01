/**
 * The solar routes of a small wall screen. Reading: operators, administrators and viewers as for GET /api/v1/solar, and the account of a wall panel only while the option panel.solar is on.
 *
 * Writing: ONE operation on a battery, resetting its statistics counters, and only for the account of a wall panel while the options solar.panel_battery_ops AND solar.battery_write are on
 * (both off by default), only from the house or the VPN, and with the PIN of that account typed for every step (the same lockout as disarming; the duress PIN goes through and raises its
 * silent alarm, as everywhere). The two steps, the one-time token of the node, the serial number typed again and the read-back are those of ../battery_write.ts, and every attempt is audited.
 * Checking a battery needs no route of its own: the screen reads the device again.
 *
 * The service mode of a battery group (POST /api/v1/panel/solar/service): the orders a screen kept while it could not reach the server, handed over one by one by the account of a wall panel from the
 * house or the VPN while the option solar.service is on; the origin is the screen's, the rights are an operator's and a command this account handed over before is not sent again. An order that
 * retires, swaps or moves a battery also carries the name of an administrator (admin_user), the PIN of that administrator (admin_pin) and confirm: true.
 *
 * A spoken order (POST /api/v1/panel/solar/voice, only with panel.voice and panel.solar on): the screen sends a few seconds of audio and the closed list of phrases it understands; the
 * voice gateway writes down which of them it heard and the screen decides what it does. Nothing is carried out here, and neither the audio nor the words are kept.
 *
 * Silencing a battery notice (POST /api/v1/panel/solar/notices/silence, only with panel.silence and panel.solar on): the same act as POST /api/v1/solar/battery-notices/silence of an operator,
 * for the account of a wall panel, from the house or the VPN, with the PIN of that account typed each time (the lockout of disarming; the duress PIN goes through and raises its silent alarm).
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import path from "node:path";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { BatteryOpsError } from "../battery_ops.js";
import { BatteryServiceError } from "../battery_service.js";
import { PanelTakenOrders } from "../panel_taken.js";
import type { BatteryOperation } from "../battery_write.js";
import { INVERTER_FAMILIES } from "../solar_registry.js";
import { BATTERY_CODES, BatteryNoticesInvalid } from "../battery_notices.js";
import { isVoiceLanguage, readCapped } from "../voice.js";
import { PANEL_HISTORY_MINUTES, panelDevice, panelDevices, panelHistory, panelNotices } from "../panel_solar.js";

const NODE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEVICE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ID = /^[a-z0-9]{8,32}$/;
/** The most audio one spoken order of the solar screen may carry: ten seconds of 16 kHz 16-bit mono. */
export const PANEL_VOICE_MAX_BYTES = 320_000;
/** The closed list of phrases travels in a header as base64 of a JSON array; this is the longest one taken. */
const PANEL_GRAMMAR = /^[A-Za-z0-9+/]{4,8192}={0,2}$/;
/** The first operation a wall screen may order (the one taken when it names none). */
export const PANEL_BATTERY_OPERATION = "clear_stats";
/** The two operations a wall screen may order: resetting the statistics counters and clearing the errors of a battery (after the screen has read it again several times). Firmware and
 * battery settings stay in Studio. */
export const PANEL_BATTERY_OPERATIONS: readonly string[] = [PANEL_BATTERY_OPERATION, "fault_clear"];

/** What a screen is shown of an operation: how far it is and how it ended; never the transcript, and never the serial number of the battery (private: the person typed it). */
const shown = (operation: BatteryOperation) => ({
  id: operation.id, node: operation.node, port: operation.port, op: operation.op, stage: operation.stage, risk: operation.risk, summary: operation.summary,
  ...(operation.battery ? { battery: { model: operation.battery.model, capacity_ah: operation.battery.capacity_ah } } : {}),
  refusal: operation.refusal, outcome: operation.outcome, code: operation.code, armed_until: operation.armed_until,
});

export function registerPanelSolarRoutes(app: Express, context: AppContext): void {
  const { config, solar, solarRegistry, batteryHistory, batteryWrite, batteryService, securitySettings, studioUser, studioSessions, users, requireOperator, audit } = context;
  const body = (request: Request): Record<string, unknown> => (typeof request.body === "object" && request.body !== null ? request.body as Record<string, unknown> : {});
  const nameOf = (node: string, device: string): string | undefined => solarRegistry.get(node, device)?.name;

  /** Whether the person asking may order the operation at all (their PIN is asked on top of this). */
  /** What is missing for the person asking to order an operation (empty: they may), so that a screen can say why its button is grey. */
  const missing = (request: Request): string[] => {
    const user = studioUser(request);
    const out: string[] = [];
    if (!securitySettings.get("solar.panel_battery_ops")) out.push("panel_battery_ops_off");
    if (!batteryWrite.enabled) out.push("battery_write_off");
    if (user?.role !== "panel") out.push("panel_account_only");
    else if (!user.hasPin) out.push("pin_not_set");
    return out;
  };
  const may = (request: Request): boolean => missing(request).length === 0;

  app.get("/api/v1/panel/solar", requireOperator, (request, response) => {
    const { devices, omitted } = panelDevices(solar.list(), nameOf);
    return response.json({ devices, omitted, totals: solar.totals(), battery_ops: { enabled: securitySettings.get("solar.panel_battery_ops") && batteryWrite.enabled, may: may(request), operations: [...PANEL_BATTERY_OPERATIONS], missing: missing(request) } });
  });

  // The battery alarms whose cause has not ended, read only: what a screen lists and counts. Acknowledging or silencing stays where it was (a screen does not silence from here).
  app.get("/api/v1/panel/solar/notices", requireOperator, (request, response) =>
    response.json(panelNotices(context.alarms.active(context.alarmQuery(request)).map(alarm => context.batteryNotices.view(alarm)), code => BATTERY_CODES.has(code))));

  app.get("/api/v1/panel/solar/history", requireOperator, async (request, response) => {
    const node = typeof request.query.node === "string" ? request.query.node : "";
    const device = typeof request.query.device === "string" ? request.query.device : "";
    if (!NODE.test(node) || !DEVICE.test(device)) return response.status(400).json({ error: "node and device are required", code: "invalid_request" });
    const asked = Number(request.query.minutes ?? 180);
    const minutes = Number.isFinite(asked) ? Math.min(PANEL_HISTORY_MINUTES, Math.max(1, Math.round(asked))) : 180;
    // With `module`, one battery module and its cells, as the server recorded them on disk (the same as GET /api/v1/solar/history?module=, cut to the points a screen reads).
    if (request.query.module !== undefined) {
      const module = Number(request.query.module);
      if (!Number.isInteger(module) || module < 1 || module > 32) return response.status(400).json({ error: "module is a whole number from 1 to 32", code: "invalid_request" });
      const samples = await batteryHistory.query(node, device, module, minutes);
      if (samples.length === 0 && !solar.history(node, device, 1) && !solarRegistry.get(node, device)) return response.status(404).json({ error: "unknown solar device", code: "unknown_device" });
      return response.json({ node_id: node, device, kind: "battery", minutes, module, every_s: batteryHistory.everyS, retention_days: batteryHistory.days, ...panelHistory(samples, minutes, Date.now()) });
    }
    const history = solar.history(node, device, minutes);
    if (!history) return response.status(404).json({ error: "unknown solar device", code: "unknown_device" });
    return response.json({ node_id: node, device, kind: history.kind, minutes, ...panelHistory(history.samples, minutes, Date.now()) });
  });

  app.get("/api/v1/panel/solar/devices/:node/:device", requireOperator, (request, response) => {
    const node = String(request.params.node), device = String(request.params.device);
    const view = solar.list().find(item => item.node_id === node && item.device === device);
    if (!view) return response.status(404).json({ error: "unknown solar device", code: "unknown_device" });
    const registered = solarRegistry.get(node, device);
    const options = { ...(registered ? { registration: { ...registered, ...(registered.kind === "inverter" ? { protocol: INVERTER_FAMILIES[registered.model]?.dialect } : {}) } } : {}) };
    return response.json({ devices: [panelDevice(view, registered?.name, options)], totals: solar.totals() });
  });

  // ---- silencing one battery notice -----------------------------------------------------------------------------------------------------------

  const silenceLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many requests", code: "rate_limited" } });

  app.post("/api/v1/panel/solar/notices/silence", requireOperator, silenceLimit, async (request, response) => {
    const user = studioUser(request);
    const deny = (status: number, code: string, error: string, extra: Record<string, unknown> = {}): void => {
      audit.record({ action: "panel.solar_silence", outcome: "denied", actor: user?.username, detail: code });
      response.status(status).json({ error, code, ...extra });
    };
    if (user?.role !== "panel") return deny(403, "panel_account_only", "only the account of a wall panel silences from here; an operator uses the battery notices of Studio");
    if (studioSessions.originOf(request) === "remote") return deny(403, "panel_local_only", "a wall screen silences from the house or the VPN only");
    if (!securitySettings.get("panel.silence") || !securitySettings.get("panel.solar")) return deny(403, "panel_silence_disabled", "silencing from the solar screen is not turned on in this server");
    const input = body(request);
    if (typeof input.pin !== "string" || input.pin === "") return deny(400, "pin_required", "type the PIN");
    const result = await users.verifyPinLater(user.id, input.pin);
    if (result === "none") return deny(403, "pin_not_set", "this account has no PIN; an administrator sets it");
    if (result === "locked") return deny(429, "pin_locked", "too many wrong PINs; try again later", { retry_after_s: users.pinLockedFor(user.id) });
    if (result === "bad") return deny(403, "wrong_pin", "the PIN is not right");
    if (result === "duress") context.raiseDuress(request, user.username, "pin");
    try {
      context.batteryNotices.silence(input.id, input.silenced, user.username);
    } catch (error) {
      if (error instanceof BatteryNoticesInvalid) return deny(400, "invalid_request", error.message);
      return void response.status(500).json({ error: "internal error" });
    }
    audit.record({ action: "panel.solar_silence", outcome: "allowed", actor: user.username, target: String(input.id), detail: String(input.silenced) });
    context.live.notify("alarm", "battery-notices");
    return void response.status(200).json({ id: input.id, silenced: input.silenced });
  });

  // ---- the one operation --------------------------------------------------------------------------------------------------------------------

  const orderLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many orders to batteries", code: "rate_limited" } });

  const refuse = (request: Request, response: Response, status: number, code: string, error: string, extra: Record<string, unknown> = {}): undefined => {
    audit.record({ action: "panel.battery_ops", outcome: "denied", actor: studioUser(request)?.username, target: `${request.method} ${request.path}`, detail: code });
    response.status(status).json({ error, code, ...extra });
    return undefined;
  };

  /** The account of a wall panel, from the house, with both options on. Answers the refusal itself. */
  const panelAccount = (request: Request, response: Response) => {
    const user = studioUser(request);
    if (user?.role !== "panel") return refuse(request, response, 403, "panel_account_only", "only the account of a wall panel orders from here; an administrator uses the battery operations");
    if (studioSessions.originOf(request) === "remote") return refuse(request, response, 403, "panel_local_only", "a wall screen orders from the house or the VPN only");
    if (!securitySettings.get("solar.panel_battery_ops")) return refuse(request, response, 403, "panel_battery_ops_disabled", "battery operations from a wall screen are not turned on in this server");
    if (!batteryWrite.enabled) return refuse(request, response, 403, "battery_write_disabled", "writing to batteries is not turned on in this server");
    return user;
  };

  /** The PIN of the account, for this one step. Answers the refusal itself. */
  const pinPassed = async (request: Request, response: Response, user: { id: string; username: string }): Promise<boolean> => {
    const pin = body(request).pin;
    if (typeof pin !== "string" || pin === "") { refuse(request, response, 400, "pin_required", "type the PIN"); return false; }
    const result = await users.verifyPinLater(user.id, pin);
    if (result === "none") { refuse(request, response, 403, "pin_not_set", "this account has no PIN; an administrator sets it"); return false; }
    if (result === "locked") { refuse(request, response, 429, "pin_locked", "too many wrong PINs; try again later", { retry_after_s: users.pinLockedFor(user.id) }); return false; }
    if (result === "bad") { refuse(request, response, 403, "wrong_pin", "the PIN is not right"); return false; }
    if (result === "duress") context.raiseDuress(request, user.username, "pin");
    return true;
  };

  const fail = (response: Response, error: unknown) => {
    if (error instanceof BatteryOpsError) return response.status(error.status).json({ error: error.message, code: error.code });
    return response.status(500).json({ error: "internal error" });
  };
  /** An operation this same account armed from a screen; any other is not there for it. */
  const own = (id: string, username: string): BatteryOperation | undefined => {
    const operation = ID.test(id) ? batteryWrite.get(id) : undefined;
    return operation && operation.actor === username && PANEL_BATTERY_OPERATIONS.includes(operation.op) ? operation : undefined;
  };

  app.post("/api/v1/panel/solar/battery-ops", requireOperator, orderLimit, async (request, response) => {
    const user = panelAccount(request, response);
    if (!user) return;
    const input = body(request);
    const op = input.op === undefined ? PANEL_BATTERY_OPERATION : String(input.op);
    if (!PANEL_BATTERY_OPERATIONS.includes(op)) return void refuse(request, response, 403, "operation_not_from_panel", "a wall screen only resets the counters of a battery or clears its errors");
    if (!await pinPassed(request, response, user)) return;
    try {
      const operation = batteryWrite.arm(user.username, { node: input.node, port: input.port, op, params: {}, serial: input.serial });
      response.status(202).json(shown(operation));
    } catch (error) { fail(response, error); }
  });

  app.get("/api/v1/panel/solar/battery-ops/:id", requireOperator, (request, response) => {
    const user = panelAccount(request, response);
    if (!user) return;
    const operation = own(String(request.params.id), user.username);
    if (!operation) return void response.status(404).json({ error: "no such operation", code: "unknown_operation" });
    response.json(shown(operation));
  });

  app.post("/api/v1/panel/solar/battery-ops/:id/execute", requireOperator, orderLimit, async (request, response) => {
    const user = panelAccount(request, response);
    if (!user) return;
    const operation = own(String(request.params.id), user.username);
    if (!operation) return void response.status(404).json({ error: "no such operation", code: "unknown_operation" });
    if (!await pinPassed(request, response, user)) return;
    try { response.status(202).json(shown(batteryWrite.execute(user.username, operation.id, body(request).serial))); } catch (error) { fail(response, error); }
  });

  // ---- an order said to the screen: only written down --------------------------------------------------------------------------------------------

  const voiceLimit = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many spoken orders", code: "rate_limited" } });
  const voiceBody = express.raw({ type: () => true, limit: PANEL_VOICE_MAX_BYTES });

  const voiceGate = (request: Request, response: Response, next: NextFunction) => {
    const user = studioUser(request);
    const deny = (status: number, code: string, error: string) => {
      audit.record({ action: "panel.solar_voice", outcome: "denied", actor: user?.username, detail: code });
      response.status(status).json({ error, code });
    };
    if (user?.role !== "panel") return deny(403, "panel_account_only", "only the account of a wall panel speaks from here");
    if (studioSessions.originOf(request) === "remote") return deny(403, "panel_local_only", "a wall screen speaks from the house or the VPN only");
    if (!securitySettings.get("panel.voice") || !securitySettings.get("panel.solar")) return deny(403, "panel_voice_disabled", "spoken orders of the solar screen are not turned on in this server");
    if (!config.voice) return deny(503, "voice_unavailable", "there is no voice gateway");
    return next();
  };

  app.post("/api/v1/panel/solar/voice", requireOperator, voiceLimit, voiceGate, (request, response, next) => voiceBody(request, response, (error?: unknown) => {
    if (!error) return next();
    return response.status((error as { status?: number }).status === 413 ? 413 : 400).json({ error: "the audio is too long", code: "audio_too_large" });
  }), async (request, response) => {
    const gateway = config.voice!;   // voiceGate has answered 503 when there is none
    const audio = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    const language = String(request.headers["x-armor-language"] ?? "en");
    const grammar = String(request.headers["x-armor-grammar"] ?? "");
    if (audio.length === 0) return void response.status(411).json({ error: "bad audio length", code: "bad_audio" });
    if (!isVoiceLanguage(language)) return void response.status(422).json({ error: "invalid language", code: "invalid_language" });
    if (!PANEL_GRAMMAR.test(grammar)) return void response.status(422).json({ error: "the list of phrases is required", code: "invalid_grammar" });
    try {
      const reply = await fetch(`${gateway.url.replace(/\/$/, "")}/v1/transcribe`, {
        method: "POST", body: new Uint8Array(audio), signal: AbortSignal.timeout(20_000),
        headers: { "Content-Type": "audio/L16;rate=16000", "X-Armor-Voice-Token": gateway.token, "X-Armor-Language": language, "X-Armor-Grammar": grammar },
      });
      const text = await readCapped(reply, 4_000);
      const heard = reply.ok && text !== undefined ? (JSON.parse(text) as { heard?: unknown }).heard : undefined;
      // neither the audio nor the words are written down: only that one was taken and how it went
      audit.record({ action: "panel.solar_voice", outcome: typeof heard === "string" ? "allowed" : "denied", actor: studioUser(request)?.username, detail: String(reply.status) });
      if (typeof heard !== "string") return void response.status(502).json({ error: "the voice gateway did not write it down", code: "voice_bad_reply" });
      return void response.status(200).json({ heard: heard.slice(0, 200) });
    } catch {
      return void response.status(503).json({ error: "the voice gateway does not answer", code: "voice_not_answering" });
    }
  });

  // ---- the orders of the service mode that a screen kept ---------------------------------------------------------------------------------------

  const serviceLimit = rateLimit({ windowMs: 60_000, limit: 90, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many orders to nodes", code: "rate_limited" } });
  const COMMAND_ID = /^[0-9a-f]{16}$/;
  /** What the screen said it did and the server does not take as an order field: the server writes them itself. */
  const SCREEN_ONLY = new Set(["kind", "timestamp_ms", "command_id", "by", "origin", "admin_user", "admin_pin", "confirm"]);
  const taken = new PanelTakenOrders(path.join(context.config.dataDir, "panel-service-orders.json"));

  app.post("/api/v1/panel/solar/service", requireOperator, serviceLimit, async (request, response) => {
    const user = studioUser(request);
    const deny = (status: number, code: string, error: string, extra: Record<string, unknown> = {}) => {
      audit.record({ action: "panel.solar_service", outcome: "denied", actor: user?.username, target: `${request.method} ${request.path}`, detail: code });
      return void response.status(status).json({ error, code, ...extra });
    };
    if (user?.role !== "panel") return deny(403, "panel_account_only", "only the account of a wall panel hands over orders from here; an administrator uses the service mode of Studio");
    if (studioSessions.originOf(request) === "remote") return deny(403, "panel_local_only", "a wall screen orders from the house or the VPN only");
    const input = body(request);
    if (Array.isArray(request.body) || Object.keys(input).length === 0) return deny(400, "invalid_request", "send one order of the service mode");
    const commandId = input.command_id;
    if (commandId !== undefined && (typeof commandId !== "string" || !COMMAND_ID.test(commandId))) return deny(400, "invalid_request", "the command_id is 16 hexadecimal digits");
    const before = typeof commandId === "string" ? taken.find(user.username, commandId, input.op, input.session_id) : undefined;
    if (before) return void response.status(200).json(before);
    // The PIN of an administrator, typed on the screen and confirmed, gives that one order the rights of an administrator.
    let approver: string | undefined;
    if (input.admin_user !== undefined || input.admin_pin !== undefined) {
      if (input.confirm !== true) return deny(400, "confirm_required", "confirm the order");
      if (typeof input.admin_user !== "string" || typeof input.admin_pin !== "string" || input.admin_pin === "") return deny(400, "pin_required", "type the name and the PIN of an administrator");
      const admin = users.byName(input.admin_user);
      if (!admin || admin.role !== "admin") return deny(403, "wrong_pin", "the PIN is not right");
      const result = await users.verifyPinLater(admin.id, input.admin_pin);
      if (result === "none") return deny(403, "pin_not_set", "that administrator has no PIN");
      if (result === "locked") return deny(429, "pin_locked", "too many wrong PINs; try again later", { retry_after_s: users.pinLockedFor(admin.id) });
      if (result === "bad") return deny(403, "wrong_pin", "the PIN is not right");
      if (result === "duress") context.raiseDuress(request, admin.username, "pin");
      approver = admin.username;
    }
    const order: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input)) if (!SCREEN_ONLY.has(key)) order[key === "node_id" ? "node" : key] = value;
    if (order.op === "start") order.origin = "screen";
    try {
      const sent = batteryService.send(user.username, order, approver === undefined ? "operator" : "admin");
      audit.record({ action: "panel.solar_service", outcome: "allowed", actor: user.username, target: `${sent.node}/${sent.device}`, detail: approver === undefined ? sent.op : `${sent.op} confirmed by the administrator ${approver}` });
      if (typeof commandId === "string") taken.keep(user.username, commandId, sent);
      return void response.status(202).json(sent);
    } catch (error) {
      if (error instanceof BatteryServiceError) {
        audit.record({ action: "panel.solar_service", outcome: "denied", actor: user.username, target: `${request.method} ${request.path}`, detail: error.code });
        return void response.status(error.status).json({ error: error.message, code: error.code, ...(error.busy_by === undefined ? {} : { busy_by: error.busy_by }) });
      }
      return void response.status(500).json({ error: "internal error" });
    }
  });
}
