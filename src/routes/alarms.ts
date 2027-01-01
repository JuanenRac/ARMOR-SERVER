/**
 * Alarms (list, acknowledge), automations (list, create, edit, delete, run now), the system mode for a signed-in operator, and the site
 * design kept on the server.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import express, { type Express, type Response } from "express";
import type { AppContext } from "../context.js";
import { AutomationError } from "../automations.js";
import { checkDisarm } from "./disarm_gate.js";
import { ModeChangeError } from "../arming_modes.js";
import { MAX_SITE_BYTES, SiteConflict, SiteInvalid } from "../site.js";

export function registerAlarmRoutes(app: Express, context: AppContext): void {
  const { alarms, automations, audit, store, site, electrical, devices, requireOperator, studioUser } = context;
  /** With alarm.duress_hide_trail on, a disarm under duress leaves the line of any disarm in the audit trail (the difference is in the duress record, see ../duress_log.ts). */
  const hideTrail = (): boolean => context.securitySettings.get("alarm.duress_hide_trail") === true;
  const actor = (request: Parameters<typeof studioUser>[0]): string => studioUser(request)?.username ?? "operator";
  // The silent alarms (a duress disarm) are seen, acknowledged and deleted by an administrator signed in to Studio, and by nobody else: not an operator, a panel, a viewer or a token.
  // With alarm.duress_hide_trail on, the silent alarm is also on the lists of every session but the one that disarmed (context.alarmQuery); the ones that may act on it are still the administrators.
  const sees = (request: Parameters<typeof studioUser>[0]) => context.alarmQuery(request);
  const body = (request: { body?: unknown }): Record<string, unknown> => (typeof request.body === "object" && request.body !== null ? request.body as Record<string, unknown> : {});
  const fail = (response: Response, error: unknown) => {
    if (error instanceof AutomationError) return response.status(error.status).json({ error: error.message, code: error.code });
    return response.status(500).json({ error: "internal error" });
  };

  // An automation that switches a device that is not a light or a plug (a circuit of the board, a critical circuit) is made by an administrator: it runs with nobody present.
  const needsAdmin = (request: Parameters<typeof studioUser>[0], input: Record<string, unknown>): boolean => {
    if (studioUser(request)?.role === "admin") return false;
    const actions = Array.isArray(input.actions) ? input.actions : [];
    // A device nobody knows yet counts too: it may be added later as a circuit.
    return actions.some(action => typeof action === "object" && action !== null && (action as { type?: unknown }).type === "device" && ((id: unknown) => typeof id === "string" && devices.get(id)?.risk !== "low")((action as { device_id?: unknown }).device_id));
  };
  const adminOnly = (request: Parameters<typeof studioUser>[0], response: Response, input: Record<string, unknown>, what: string, id?: string): boolean => {
    // The automation as it is kept counts as much as what is sent: enabling, running or deleting it carries no actions in the request.
    const stored = id === undefined ? undefined : automations.get(id) as unknown as Record<string, unknown> | undefined;
    if (!needsAdmin(request, input) && !(stored && needsAdmin(request, stored))) return false;
    audit.record({ action: what, outcome: "denied", actor: actor(request), detail: "device that needs an administrator" });
    response.status(403).json({ error: "an automation that switches a circuit is made by an administrator", code: "admin_required" });
    return true;
  };

  // ---- the mode, from Studio ----
  // Disarming asks for the PIN of the signed-in user (always when the user has one; and, with ARMOR_DISARM_PIN=required, a user without one cannot disarm). The duress PIN disarms like
  // the right one and raises a critical alarm that tells the other places, in silence. Three wrong PINs lock the user for a minute, then five, then fifteen, then an hour.
  app.post("/api/v1/mode", requireOperator, async (request, response) => {
    const input = body(request), mode = input.mode, user = studioUser(request);
    if (mode !== "armed" && mode !== "disarmed" && mode !== "away" && mode !== "home" && mode !== "night") return response.status(400).json({ error: "the mode is armed, disarmed, away, home or night", code: "invalid_mode" });
    if ("confirm_unassigned" in input && typeof input.confirm_unassigned !== "boolean") return response.status(400).json({ error: "confirm_unassigned is true or false", code: "invalid_request" });
    const { armingModes } = context;
    // Arming "armed" is arming away; the other names are the arming modes, which exist only while an administrator has turned them on.
    if (!armingModes.enabled && (mode === "home" || mode === "night")) return response.status(400).json({ error: "the arming modes are not turned on in this server: arm away, or disarm", code: "modes_disabled" });
    const target = mode === "armed" ? "away" : mode;
    if (target === "disarmed") {
      const verdict = await checkDisarm(context, user, input.pin, actor(request));
      if (!verdict.allow) return response.status(verdict.status).json(verdict.body);
      audit.record({ action: "control.disarm", outcome: "allowed", actor: actor(request), ...(verdict.duress && !hideTrail() ? { detail: "duress" } : {}) });
      if (verdict.duress) context.raiseDuress(request, actor(request), "mode_pin");
      armingModes.apply("disarmed", { by: actor(request) });
      return response.json(store.snapshot());
    }
    if (!armingModes.enabled) {   // the way it always was
      audit.record({ action: "control.arm", outcome: "allowed", actor: actor(request) });
      return response.json(store.arm("armed"));
    }
    const plan = armingModes.plan(target);
    const what = `${plan.from} -> ${plan.to}`;
    // A mode that would defend nothing is refused, unless the caller says it knows. The system is never armed in silence while defending nothing.
    if (plan.kind !== "noop" && plan.empty && input.confirm_unassigned !== true) {
      audit.record({ action: "control.mode", outcome: "denied", actor: actor(request), detail: `${what}: no zones assigned` });
      return response.status(409).json({ error: `the mode ${plan.to} has no zones or sensors assigned, so it would defend nothing: assign some in the alarm designer, or confirm`, code: "no_zones_assigned" });
    }
    // Going to a mode that defends less takes away protection that was in force: it needs what a disarm needs (the PIN, its lockout and its duress PIN), unless the administrator turned that off.
    if (plan.lowers && context.securitySettings.get("alarm.mode_downgrade_pin") === "required") {
      const verdict = await checkDisarm(context, user, input.pin, actor(request), "mode");
      if (!verdict.allow) return response.status(verdict.status).json(verdict.body);
      if (verdict.duress) { if (!hideTrail()) audit.record({ action: "control.mode", outcome: "allowed", actor: actor(request), detail: `${what} (duress)` }); context.raiseDuress(request, actor(request), "mode_pin"); }
    }
    try { armingModes.apply(target, { confirmUnassigned: input.confirm_unassigned === true, by: actor(request) }); } catch (error) {
      if (error instanceof ModeChangeError) return response.status(error.status).json({ error: error.message, code: error.code });
      throw error;
    }
    if (plan.kind === "arm") audit.record({ action: "control.arm", outcome: "allowed", actor: actor(request), detail: `${plan.to}${plan.empty ? " (nothing assigned, confirmed)" : ""}` });
    else if (plan.kind === "switch") audit.record({ action: "control.mode", outcome: "allowed", actor: actor(request), detail: `${what}${plan.lowers ? " (defends less)" : ""}${plan.empty ? " (nothing assigned, confirmed)" : ""}` });
    return response.json(store.snapshot());
  });

  // ---- alarms ----
  app.get("/api/v1/alarms", requireOperator, (request, response) => response.json({ active: alarms.active(sees(request)).map(alarm => context.batteryNotices.view(alarm)), recent: alarms.recent(50, sees(request)).map(alarm => context.batteryNotices.view(alarm)) }));
  /**
   * The wall panel's account proves nobody is standing there (anyone can tap): what it acknowledges stays unverified and a critical alarm keeps being escalated. When the person at
   * the panel types the PIN of the panel's account (the body carries `pin`) it counts as verified: the PIN is checked under the same lockout as a disarm, a wrong one is refused
   * and nothing is acknowledged, and the duress PIN acknowledges without verifying (it must look like any other).
   */
  const verifiedAck = async (request: express.Request, response: express.Response): Promise<boolean | undefined> => {
    const user = studioUser(request);
    if (user?.role !== "panel") return true;
    const pin = (request.body as { pin?: unknown } | undefined)?.pin;
    if (pin === undefined) return false;
    const result = await context.users.verifyPinLater(user.id, pin);
    if (result === "ok") return true;
    if (result === "duress" || result === "none") return false;
    audit.record({ action: "alarm.acknowledge", outcome: "denied", actor: actor(request), detail: result === "locked" ? "pin locked" : "wrong pin" });
    if (result === "locked") response.status(429).json({ error: "too many wrong PINs; try again later", code: "pin_locked", retry_after_s: context.users.pinLockedFor(user.id) });
    else response.status(403).json({ error: "the PIN is not right", code: "wrong_pin" });
    return undefined;
  };
  app.post("/api/v1/alarms/acknowledge", requireOperator, async (request, response) => {
    const verified = await verifiedAck(request, response);
    if (verified === undefined) return undefined;
    const count = alarms.acknowledgeAll(actor(request), { verified });
    audit.record({ action: "alarm.acknowledge", outcome: "allowed", actor: actor(request), detail: `all (${count})` });
    return response.json({ acknowledged: count });
  });
  app.post("/api/v1/alarms/:id/acknowledge", requireOperator, async (request, response) => {
    const verified = await verifiedAck(request, response);
    if (verified === undefined) return undefined;
    const alarm = alarms.acknowledge(String(request.params.id), actor(request), { ...sees(request), verified });
    if (!alarm) return response.status(404).json({ error: "no such alarm", code: "not_found" });
    audit.record({ action: "alarm.acknowledge", outcome: "allowed", actor: actor(request), target: alarm.id });
    return response.json(alarm);
  });
  // A person who dealt with an alarm says it was a false alarm (or that it was not, or takes the mark back): the summary of a day counts it. Administrators and operators only; a wall panel's account and a viewer cannot.
  app.post("/api/v1/alarms/:id/false-alarm", requireOperator, (request, response) => {
    const user = studioUser(request);
    if (user && user.role !== "admin" && user.role !== "operator") {
      audit.record({ action: "alarm.false_alarm", outcome: "denied", actor: user.username, target: String(request.params.id), detail: user.role });
      return response.status(403).json({ error: "only an administrator or an operator can mark a false alarm", code: "forbidden" });
    }
    const input = body(request), wanted = input.false_alarm;
    if (wanted !== undefined && wanted !== null && typeof wanted !== "boolean") return response.status(400).json({ error: "false_alarm is true, false or null", code: "invalid_request" });
    const value = wanted === null ? undefined : (wanted ?? true);
    const alarm = alarms.markFalse(String(request.params.id), value, actor(request), sees(request));
    if (!alarm) return response.status(404).json({ error: "no such alarm", code: "not_found" });
    audit.record({ action: "alarm.false_alarm", outcome: "allowed", actor: actor(request), target: alarm.id, detail: value === undefined ? "mark taken back" : value ? "marked as a false alarm" : "marked as not a false alarm" });
    return response.json(alarm);
  });
  // Clearing the record is the operator's too: it takes away every alarm
  // somebody has acknowledged - ended or not, since what is being lived with is not news - and leaves the ones nobody has seen.
  app.delete("/api/v1/alarms", requireOperator, (request, response) => {
    const deleted = alarms.clearAcknowledged(sees(request));
    audit.record({ action: "alarm.clear_record", outcome: "allowed", actor: actor(request), detail: String(deleted) });
    return response.json({ deleted });
  });
  app.delete("/api/v1/alarms/:id", requireOperator, (request, response) => {
    // An alarm that is going on and that nobody has seen is not taken off the list (it would be silenced until its cause ended, with nothing in the history): acknowledge it first.
    const target = [...alarms.active(sees(request)), ...alarms.recent(50, sees(request))].find(alarm => alarm.id === String(request.params.id));
    if (target && !target.cleared_at && !target.acknowledged_at) {
      audit.record({ action: "alarm.delete", outcome: "denied", actor: actor(request), target: target.id, detail: `${target.code}: not acknowledged` });
      return response.status(409).json({ error: "acknowledge the alarm before taking it off the list", code: "acknowledge_first" });
    }
    const removed = alarms.remove(String(request.params.id), sees(request));
    if (!removed) return response.status(404).json({ error: "no such alarm", code: "not_found" });
    audit.record({ action: "alarm.delete", outcome: "allowed", actor: actor(request), target: removed.id, detail: removed.code });
    return response.json(removed);
  });

  // ---- automations ----
  app.get("/api/v1/automations", requireOperator, (_request, response) => response.json({ automations: automations.list() }));
  app.post("/api/v1/automations", requireOperator, (request, response) => {
    if (adminOnly(request, response, body(request), "automation.create")) return undefined;
    try {
      const created = automations.create(body(request));
      audit.record({ action: "automation.create", outcome: "allowed", actor: actor(request), target: created.id });
      return response.status(201).json(created);
    } catch (error) { return fail(response, error); }
  });
  app.patch("/api/v1/automations/:id", requireOperator, (request, response) => {
    if (adminOnly(request, response, body(request), "automation.update", String(request.params.id))) return undefined;
    try {
      const updated = automations.update(String(request.params.id), body(request));
      audit.record({ action: "automation.update", outcome: "allowed", actor: actor(request), target: updated.id });
      return response.json(updated);
    } catch (error) { return fail(response, error); }
  });
  app.delete("/api/v1/automations/:id", requireOperator, (request, response) => {
    if (adminOnly(request, response, {}, "automation.delete", String(request.params.id))) return undefined;
    try {
      automations.remove(String(request.params.id));
      audit.record({ action: "automation.delete", outcome: "allowed", actor: actor(request), target: String(request.params.id) });
      return response.sendStatus(204);
    } catch (error) { return fail(response, error); }
  });
  app.post("/api/v1/automations/:id/run", requireOperator, async (request, response) => {
    if (adminOnly(request, response, {}, "automation.run_now", String(request.params.id))) return undefined;
    try {
      audit.record({ action: "automation.run_now", outcome: "allowed", actor: actor(request), target: String(request.params.id) });
      await automations.runNow(String(request.params.id));
      return response.json({ ok: true });
    } catch (error) { return fail(response, error); }
  });

  // ---- the site design ----
  // The design can be bigger than the general 64 kB request limit, so this route reads its own body.
  const bigJson = express.json({ limit: MAX_SITE_BYTES + 4096, type: "application/json" });
  app.get("/api/v1/site", requireOperator, (_request, response) => response.json(site.get()));
  app.put("/api/v1/site", requireOperator, bigJson, (request, response) => {
    const input = body(request);
    try {
      const saved = site.save(input.site, input.revision, actor(request));
      context.live.notify("design", "site", saved.revision);
      return response.json({ revision: saved.revision, updated_at: saved.updated_at, updated_by: saved.updated_by });
    } catch (error) {
      if (error instanceof SiteConflict) return response.status(409).json({ error: "the site was changed by someone else", code: "conflict", current: error.current });
      if (error instanceof SiteInvalid) return response.status(400).json({ error: error.message, code: "invalid_site" });
      return response.status(500).json({ error: "internal error" });
    }
  });

  // The versions kept of each design (see site.ts): a list, and one whole, to be taken back by saving it as the current one.
  for (const [prefix, store, key] of [["/api/v1/site", site, "site"], ["/api/v1/electrical/design", electrical, "electrical"]] as const) {
    app.get(`${prefix}/versions`, requireOperator, (_request, response) => response.json({ versions: store.versions() }));
    app.delete(`${prefix}/versions`, requireOperator, (request, response) => {
      const removed = store.deleteVersions();
      audit.record({ action: `${key}.versions.clear`, outcome: "allowed", actor: actor(request), detail: `${removed} versions` });
      return response.json({ removed });
    });
    app.delete(`${prefix}/versions/:id`, requireOperator, (request, response) => {
      const removed = store.deleteVersion(String(request.params.id));
      audit.record({ action: `${key}.version.delete`, outcome: removed ? "allowed" : "failed", actor: actor(request), target: String(request.params.id).slice(0, 60) });
      return removed ? response.sendStatus(204) : response.status(404).json({ error: "no such version", code: "not_found" });
    });
    app.get(`${prefix}/versions/:id`, requireOperator, (request, response) => {
      const doc = store.version(String(request.params.id));
      if (!doc) return response.status(404).json({ error: "no such version", code: "not_found" });
      return response.json({ revision: doc.revision, updated_at: doc.updated_at, updated_by: doc.updated_by, [key]: doc.site });
    });
  }

  // ---- the electrical design (the house's electrical diagram, drawn in Studio's Electrical Designer) ----
  const electricalView = (doc: ReturnType<typeof electrical.get>) => ({ revision: doc.revision, updated_at: doc.updated_at, updated_by: doc.updated_by, electrical: doc.site });
  app.get("/api/v1/electrical/design", requireOperator, (_request, response) => response.json(electricalView(electrical.get())));
  app.put("/api/v1/electrical/design", requireOperator, bigJson, (request, response) => {
    const input = body(request);
    try {
      const saved = electrical.save(input.electrical, input.revision, actor(request));
      context.live.notify("design", "electrical", saved.revision);
      audit.record({ action: "electrical.save", outcome: "allowed", actor: actor(request), detail: `revision ${saved.revision}` });
      return response.json({ revision: saved.revision, updated_at: saved.updated_at, updated_by: saved.updated_by });
    } catch (error) {
      if (error instanceof SiteConflict) return response.status(409).json({ error: error.message, code: "conflict", current: electricalView(error.current) });
      if (error instanceof SiteInvalid) return response.status(400).json({ error: error.message, code: "invalid_electrical" });
      return response.status(500).json({ error: "internal error" });
    }
  });
}
