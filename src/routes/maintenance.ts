/**
 * Maintenance from Studio: the A.R.M.O.R. programs of this machine against the newest release of each one on GitHub (install them one by one or all, or put the previous one back),
 * the operating system's own updates and its reboot, and a root console for the day nothing else works. Administrators only, every action in the audit trail.
 * Nothing here is privileged: the privileged part is the maintenance agent (ARMOR-DEVOPS), asked over its own Unix socket. The console is a door that is shut twice: the agent
 * has it off unless it was turned on in its environment, and here an administrator must give the password again before the first command and every ten minutes of use
 * (and, from outside the house, a code of the second factor: remote.console_second_factor).
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { timingSafeEqual } from "node:crypto";
import type { Express, Request, Response } from "express";
import type { AppContext } from "../context.js";
import type { AdminReply } from "../admin.js";

export const COMPONENTS = ["server", "studio", "network", "ai", "voice", "devops"] as const;
const UNLOCK_MS = 10 * 60_000, FAILURES_ALLOWED = 5, FAILURE_WINDOW_MS = 5 * 60_000;
const JOB_ID = /^[A-Za-z0-9-]{1,40}$/;

const relay = (response: Response, reply: AdminReply) => response.status(reply.status).json(reply.body);

export function registerMaintenanceRoutes(app: Express, context: AppContext): void {
  const { maintenance, audit, requireAdmin, studioUser, studioSessions, users, config, store, alarmNodes, totp, originOfRequest, securitySettings } = context;
  const actor = (request: Request) => studioUser(request)?.username;
  /** The one-time code of the administrator's authenticator, when the agent asks for one on the calls it guards: it is only handed on, and never written down. */
  const approval = (request: Request): Record<string, string> => {
    const given = request.headers["x-armor-maint-totp"];
    return typeof given === "string" && /^\d{6}$/.test(given) ? { "X-Armor-Maint-Totp": given } : {};
  };
  const body = (request: Request): Record<string, unknown> => (typeof request.body === "object" && request.body !== null ? request.body as Record<string, unknown> : {});
  /** Who has the console open: the SESSION that typed the password (not the person: another session of the same person, a stolen cookie or one from outside, does not inherit it). */
  const unlocked = new Map<string, { until: number; code: boolean }>();
  const sessionOf = (request: Request): string => studioSessions.handleOf(request) ?? "";
  const dropExpired = (): void => { const now = Date.now(); for (const [key, open] of unlocked) if (open.until <= now) unlocked.delete(key); };
  /** From outside the house a code of the second factor is asked besides the password (remote.console_second_factor, on): a session opened outside, or a request that comes from outside. */
  const needsCode = (request: Request): boolean => securitySettings.get("remote.console_second_factor") && (studioSessions.originOf(request) === "remote" || originOfRequest(request) === "remote");
  /** Until when the console is open for this request (0: locked). An unlock made without a code does not serve outside the house. */
  const openUntil = (request: Request): number => {
    const open = unlocked.get(sessionOf(request));
    return sessionOf(request) !== "" && open && open.until > Date.now() && (open.code || !needsCode(request)) ? open.until : 0;
  };
  const failures = new Map<string, number[]>();
  const ended = new Set<string>();

  async function ask(response: Response, method: string, path: string, payload?: unknown, headers?: Record<string, string>): Promise<AdminReply | undefined> {
    if (!maintenance) { response.status(503).json({ error: "maintenance_unavailable", reason: "not_configured" }); return undefined; }
    try { return await maintenance.request(method, path, payload, headers); }
    catch { response.status(503).json({ error: "maintenance_unavailable", reason: "not_answering" }); return undefined; }
  }

  app.get("/api/v1/admin/maintenance/status", requireAdmin, async (_request, response) => {
    if (!maintenance) return response.json({ available: false, reason: "not_configured", hint: "install the maintenance agent: ARMOR-DEVOPS scripts/install_cm5.sh --with-maintenance" });
    try { const reply = await maintenance.request("GET", "/v1/console"); return response.json({ available: reply.status === 200, console: reply.body.enabled === true, reason: reply.status === 200 ? "" : "refused" }); }
    catch { return response.json({ available: false, reason: "not_answering" }); }
  });

  // ---- what is installed, against GitHub ----
  app.get("/api/v1/admin/updates", requireAdmin, async (request, response) => {
    const force = request.query.force === "1";
    const reply = await ask(response, "GET", `/v1/overview${force ? "?force=1" : ""}`);
    if (!reply) return;
    if (force) audit.record({ action: "maintenance.check", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request) });
    relay(response, reply);
  });

  app.post("/api/v1/admin/updates", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const wanted = Array.isArray(input.components) ? input.components.filter((item): item is string => typeof item === "string") : [];
    if (wanted.length === 0 || wanted.length > COMPONENTS.length || wanted.some(item => !(COMPONENTS as readonly string[]).includes(item))) return response.status(422).json({ error: "unknown_component" });
    const reply = await ask(response, "POST", "/v1/updates", { components: [...new Set(wanted)], force: input.force === true }, approval(request));
    if (!reply) return;
    audit.record({ action: "maintenance.update", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: wanted.join(","), detail: input.force === true ? "forced" : undefined });
    relay(response, reply);
  });

  app.post("/api/v1/admin/updates/:id/rollback", requireAdmin, context.requireElevated, async (request, response) => {
    const id = String(request.params.id);
    if (!(COMPONENTS as readonly string[]).includes(id)) return response.status(404).json({ error: "unknown_component" });
    const reply = await ask(response, "POST", `/v1/updates/${id}/rollback`, undefined, approval(request));
    if (!reply) return;
    audit.record({ action: "maintenance.rollback", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: id });
    relay(response, reply);
  });

  app.delete("/api/v1/admin/updates/history", requireAdmin, async (request, response) => {
    const reply = await ask(response, "POST", "/v1/history/clear", {});
    if (!reply) return;
    audit.record({ action: "maintenance.history.clear", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), detail: reply.status < 300 ? `${String(reply.body.cleared ?? 0)} entries` : undefined });
    relay(response, reply);
  });

  // ---- the operating system ----
  const looking = (_request: Request, _response: Response, next: () => void): void => next();
  // Looking for updates changes nothing; installing them and restarting ask a session from outside for the password or the code again.
  for (const action of ["check", "upgrade", "reboot"] as const) {
    app.post(`/api/v1/admin/system/${action}`, requireAdmin, action === "check" ? looking : context.requireElevated, async (request: Request, response: Response) => {
      const mode = action === "upgrade" && typeof body(request).mode === "string" ? String(body(request).mode) : undefined;
      if (mode !== undefined && !["upgrade", "full", "repair"].includes(mode)) return response.status(422).json({ error: "bad_mode" });
      const reply = await ask(response, "POST", `/v1/system/${action}`, mode === undefined ? undefined : { mode }, action === "check" ? undefined : approval(request));
      if (!reply) return;
      audit.record({ action: `maintenance.system.${action}`, outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), ...(mode ? { detail: mode } : {}) });
      relay(response, reply);
    });
  }

  // ---- automatic security updates of the system (the agent keeps the settings and does the work; this is the switch of Studio) ----
  const AUTO_KEYS = ["enabled", "reboot", "window_start", "window_end"] as const;
  app.get("/api/v1/admin/system/auto-updates", requireAdmin, async (_request, response) => {
    const reply = await ask(response, "GET", "/v1/system/auto-updates");
    if (reply) relay(response, reply);
  });
  app.put("/api/v1/admin/system/auto-updates", requireAdmin, async (request, response) => {
    const input = body(request);
    const change: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      if (!(AUTO_KEYS as readonly string[]).includes(key)) return response.status(422).json({ error: "unknown_setting" });
      change[key] = input[key];
    }
    if (Object.keys(change).length === 0) return response.status(422).json({ error: "nothing_to_change" });
    if ("enabled" in change && typeof change.enabled !== "boolean") return response.status(422).json({ error: "bad_enabled" });
    if ("reboot" in change && change.reboot !== "never" && change.reboot !== "disarmed") return response.status(422).json({ error: "bad_reboot" });
    const timeOfDay = (value: unknown) => typeof value === "string" && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
    if (("window_start" in change && !timeOfDay(change.window_start)) || ("window_end" in change && !timeOfDay(change.window_end))) return response.status(422).json({ error: "bad_window" });
    const reply = await ask(response, "POST", "/v1/system/auto-updates", change, approval(request));
    if (!reply) return;
    audit.record({ action: "maintenance.auto_updates", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), detail: Object.entries(change).map(([key, value]) => `${key}=${String(value)}`).join(" ") });
    relay(response, reply);
  });

  // Trying the new server on the side before it replaces the running one (ARMOR_MAINT_STAGING of the agent). Off by default; the agent keeps the choice.
  app.get("/api/v1/admin/maintenance/staging", requireAdmin, async (_request, response) => {
    const reply = await ask(response, "GET", "/v1/staging");
    if (reply) relay(response, reply);
  });
  app.put("/api/v1/admin/maintenance/staging", requireAdmin, async (request, response) => {
    const input = body(request);
    if (Object.keys(input).some(key => key !== "enabled")) return response.status(422).json({ error: "unknown_setting" });
    if (typeof input.enabled !== "boolean") return response.status(422).json({ error: "bad_enabled" });
    const reply = await ask(response, "POST", "/v1/staging", { enabled: input.enabled }, approval(request));
    if (!reply) return;
    audit.record({ action: "maintenance.staging", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), detail: `enabled=${String(input.enabled)}` });
    relay(response, reply);
  });

  // The agent asks, before it reboots the machine after a security update, whether anything is armed: with its own token (the one this server uses to ask it), not a session.
  // Armed is the system mode or any panel that is not disarmed; the answer carries nothing else.
  app.get("/api/v1/maintenance/armed", (request, response) => {
    const wanted = config.maintenance?.token ?? "";
    const given = String(request.headers["x-armor-maint-token"] ?? "");
    const a = Buffer.from(wanted), b = Buffer.from(given);
    if (wanted === "" || a.length !== b.length || !timingSafeEqual(a, b)) return response.status(401).json({ error: "unauthorized" });
    response.json({ armed: store.armed || alarmNodes.list().some(node => node.state.phase !== "disarmed") });
  });

  app.get("/api/v1/admin/maintenance/jobs/:id", requireAdmin, async (request, response) => {
    const id = String(request.params.id);
    if (!JOB_ID.test(id)) return response.status(404).json({ error: "no_such_job" });
    const since = Math.max(0, Math.floor(Number(request.query.since ?? 0)) || 0);
    const reply = await ask(response, "GET", `/v1/jobs/${id}?since=${since}`);
    if (reply) relay(response, reply);
  });

  // ---- the console ----
  app.get("/api/v1/admin/console", requireAdmin, async (request, response) => {
    const second_factor = needsCode(request);
    if (!maintenance) return response.json({ available: false, enabled: false, unlocked_until: 0, second_factor });
    try { const reply = await maintenance.request("GET", "/v1/console"); return response.json({ available: reply.status === 200, enabled: reply.body.enabled === true, unlocked_until: openUntil(request), second_factor }); }
    catch { return response.json({ available: false, enabled: false, unlocked_until: 0, second_factor }); }
  });

  app.post("/api/v1/admin/console/unlock", requireAdmin, async (request, response) => {
    const name = actor(request) ?? "";
    const recent = (failures.get(name) ?? []).filter(at => Date.now() - at < FAILURE_WINDOW_MS);
    if (recent.length >= FAILURES_ALLOWED) {
      audit.record({ action: "console.unlock", outcome: "denied", actor: name, detail: "too many wrong passwords" });
      return response.status(429).json({ error: "too_many_attempts" });
    }
    const password = typeof body(request).password === "string" ? body(request).password as string : "";
    if (!await users.authenticateLater(name, password)) {
      failures.set(name, [...recent, Date.now()]);
      audit.record({ action: "console.unlock", outcome: "denied", actor: name, detail: "wrong password" });
      return response.status(403).json({ error: "wrong_password" });
    }
    failures.delete(name);
    const demanded = needsCode(request);
    if (demanded) {
      // The same second factor as the sign-in: its replay protection and its growing wait after wrong codes apply here too.
      const userId = studioUser(request)!.id, code = typeof body(request).code === "string" ? (body(request).code as string).trim() : "";
      const refuse = (status: number, error: string, detail: string) => { audit.record({ action: "console.unlock", outcome: "denied", actor: name, detail }); return response.status(status).json({ error }); };
      if (!totp.enabled(userId)) return refuse(403, "totp_setup_required", "from outside the house without a second factor");
      if (!code) return refuse(403, "totp_required", "from outside the house without a code");
      if (totp.waitFor(userId) > 0) return refuse(429, "totp_locked", "too many wrong codes");
      if (!totp.verify(userId, code)) return refuse(403, "wrong_code", "wrong code");
    }
    const until = Date.now() + UNLOCK_MS;
    dropExpired();
    if (sessionOf(request)) unlocked.set(sessionOf(request), { until, code: demanded });
    audit.record({ action: "console.unlock", outcome: "allowed", actor: name, ...(demanded ? { detail: "with the second factor" } : {}) });
    return response.json({ unlocked_until: until });
  });

  app.post("/api/v1/admin/console/lock", requireAdmin, (request, response) => {
    unlocked.delete(sessionOf(request));
    audit.record({ action: "console.lock", outcome: "allowed", actor: actor(request) });
    response.json({ unlocked_until: 0 });
  });

  const isUnlocked = (request: Request) => openUntil(request) > 0;

  app.post("/api/v1/admin/console/run", requireAdmin, async (request, response) => {
    if (!isUnlocked(request)) return response.status(403).json({ error: "console_locked" });
    const input = body(request);
    const command = typeof input.command === "string" ? input.command : "";
    if (!command.trim() || command.length > 4000) return response.status(422).json({ error: "invalid_command" });
    const cwd = typeof input.cwd === "string" && input.cwd.startsWith("/") ? input.cwd.slice(0, 400) : "/root";
    const timeout = Math.min(3600, Math.max(1, Number(input.timeout) || 120));
    // Every command is written down before anything else, with who asked and where; what it printed is not (it may hold a secret). It is written before it is sent: an agent that
    // does not answer (a timeout, a broken socket) may have run it as root all the same.
    audit.record({ action: "console.run", outcome: "allowed", actor: actor(request), target: cwd, detail: `requested: ${command.slice(0, 290)}` });
    const reply = await ask(response, "POST", "/v1/console/run", { command, cwd, timeout }, approval(request));
    if (!reply) { audit.record({ action: "console.run", outcome: "failed", actor: actor(request), target: cwd, detail: "the agent did not answer: the command may have run" }); return; }
    audit.record({ action: "console.run", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: cwd, detail: `answered ${reply.status}` });
    const open = unlocked.get(sessionOf(request));
    if (reply.status < 300 && open) open.until = Date.now() + UNLOCK_MS;   // using it keeps it open
    relay(response, reply);
  });

  app.get("/api/v1/admin/console/jobs/:id", requireAdmin, async (request, response) => {
    if (!isUnlocked(request)) return response.status(403).json({ error: "console_locked" });
    const id = String(request.params.id);
    if (!JOB_ID.test(id)) return response.status(404).json({ error: "no_such_job" });
    const since = Math.max(0, Math.floor(Number(request.query.since ?? 0)) || 0);
    const reply = await ask(response, "GET", `/v1/console/jobs/${id}?since=${since}`);
    if (!reply) return;
    if (reply.status === 200 && reply.body.state !== "running" && !ended.has(id)) {
      ended.add(id);
      if (ended.size > 500) ended.delete(ended.values().next().value as string);
      audit.record({ action: "console.exit", outcome: reply.body.code === 0 ? "allowed" : "failed", actor: actor(request), target: id, detail: `${String(reply.body.state)} code ${String(reply.body.code)}` });
    }
    relay(response, reply);
  });

  app.post("/api/v1/admin/console/jobs/:id/cancel", requireAdmin, async (request, response) => {
    if (!isUnlocked(request)) return response.status(403).json({ error: "console_locked" });
    const id = String(request.params.id);
    if (!JOB_ID.test(id)) return response.status(404).json({ error: "no_such_job" });
    const reply = await ask(response, "POST", `/v1/console/jobs/${id}/cancel`);
    if (!reply) return;
    audit.record({ action: "console.cancel", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: id });
    relay(response, reply);
  });

  // ---- the way in from outside the house: the VPN (WireGuard) and the dynamic DNS name -----------------------------------------------------------------------------
  // The work is done by the maintenance agent (as root, with two helper scripts); here an administrator asks for it, a new proof of identity is wanted from outside the house, and
  // the audit trail says what was done without a key, a token or a configuration in it. What carries a private key (the configuration of a device) is never cached.
  const PEER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
  const text = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= max && !/[\r\n\0]/.test(value) ? value : undefined);
  const pick = (input: Record<string, unknown>, keys: Array<[string, number]>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, max] of keys) { const value = text(input[key], max); if (value !== undefined) out[key] = value; }
    return out;
  };

  app.get("/api/v1/admin/remote", requireAdmin, async (_request, response) => {
    const reply = await ask(response, "GET", "/v1/remote");
    if (!reply) return;
    response.setHeader("Cache-Control", "no-store");
    relay(response, reply);
  });

  /**
   * The key of the installation's own authority (the one that signs its HTTPS) as a phone pins it, and the text that pairs a phone with it: `armor-pin:<host>:<pin>` (Studio shows it and the app
   * takes it pasted). It is public information - a hash of the public key - but it is the thing a phone will trust, so only an administrator is given it, and the host is the one asked for.
   */
  app.get("/api/v1/admin/remote/tls", requireAdmin, async (request, response) => {
    const reply = await ask(response, "GET", "/v1/tls/ca");
    if (!reply) return;
    response.setHeader("Cache-Control", "no-store");
    if (reply.status !== 200) return relay(response, reply);
    const found = reply.body as { present?: unknown; pin?: unknown; subject?: unknown; not_after?: unknown; error?: unknown };
    const pin = typeof found.pin === "string" && /^[A-Za-z0-9+/]{43}=$/.test(found.pin) ? found.pin : undefined;
    const asked = typeof request.query.host === "string" ? request.query.host.trim().toLowerCase() : "";
    const host = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(asked) ? asked : undefined;
    return response.json({
      present: found.present === true, ...(pin ? { pin, text: host ? `armor-pin:${host}:${pin}` : `armor-pin:${pin}` } : {}),
      ...(typeof found.subject === "string" ? { subject: found.subject.slice(0, 200) } : {}), ...(typeof found.not_after === "string" ? { not_after: found.not_after.slice(0, 40) } : {}),
      ...(typeof found.error === "string" ? { error: found.error.slice(0, 60) } : {}),
    });
  });

  app.post("/api/v1/admin/remote/wireguard/setup", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const payload: Record<string, unknown> = pick(input, [["endpoint", 260], ["lan", 20], ["subnet", 20], ["route_lan", 15]]);
    if (typeof input.port === "number" && Number.isInteger(input.port)) payload.port = input.port;
    const reply = await ask(response, "POST", "/v1/remote/wireguard/setup", payload, approval(request));
    if (!reply) return;
    audit.record({ action: "remote.vpn.setup", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: String(payload.endpoint ?? "") });
    relay(response, reply);
  });

  app.post("/api/v1/admin/remote/wireguard/peers", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const name = typeof input.name === "string" ? input.name : "";
    if (!PEER.test(name)) return response.status(422).json({ error: "bad_name" });
    const reply = await ask(response, "POST", "/v1/remote/wireguard/peers", { name, full_tunnel: input.full_tunnel === true }, approval(request));
    if (!reply) return;
    audit.record({ action: "remote.vpn.peer.add", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: name });
    response.setHeader("Cache-Control", "no-store");
    relay(response, reply);
  });

  app.get("/api/v1/admin/remote/wireguard/peers/:name", requireAdmin, context.requireElevated, async (request, response) => {
    const name = String(request.params.name ?? "");
    if (!PEER.test(name)) return response.status(422).json({ error: "bad_name" });
    const reply = await ask(response, "GET", `/v1/remote/wireguard/peers/${name}`, undefined, approval(request));
    if (!reply) return;
    audit.record({ action: "remote.vpn.peer.show", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: name });
    response.setHeader("Cache-Control", "no-store");
    relay(response, reply);
  });

  app.delete("/api/v1/admin/remote/wireguard/peers/:name", requireAdmin, context.requireElevated, async (request, response) => {
    const name = String(request.params.name ?? "");
    if (!PEER.test(name)) return response.status(422).json({ error: "bad_name" });
    const reply = await ask(response, "POST", `/v1/remote/wireguard/peers/${name}/remove`, {}, approval(request));
    if (!reply) return;
    audit.record({ action: "remote.vpn.peer.remove", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: name });
    relay(response, reply);
  });

  app.post("/api/v1/admin/remote/ddns/setup", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const payload = pick(input, [["provider", 12], ["domain", 63], ["token", 200], ["zone", 32], ["record_name", 253], ["url", 1000]]);
    const reply = await ask(response, "POST", "/v1/remote/ddns/setup", payload, approval(request));
    if (!reply) return;
    audit.record({ action: "remote.ddns.setup", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: String(payload.provider ?? "") });
    relay(response, reply);
  });

  for (const action of ["update", "remove"] as const) {
    app.post(`/api/v1/admin/remote/ddns/${action}`, requireAdmin, context.requireElevated, async (request, response) => {
      const reply = await ask(response, "POST", `/v1/remote/ddns/${action}`, {}, approval(request));
      if (!reply) return;
      audit.record({ action: `remote.ddns.${action}`, outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request) });
      relay(response, reply);
    });
  }
}
