/**
 * Updating the machine from one signed file uploaded in Studio, with no GitHub. This server only receives the file, with a size limit, into a folder of its own data, and asks the
 * maintenance agent (ARMOR-DEVOPS) to look at it: the agent, not this server, checks the signature and every hash, says what would change, installs it when the administrator
 * asks and puts everything back if a service is not well afterwards. Off unless the option admin.update_bundle is on (ARMOR_UPDATE_BUNDLE=1 is where it starts) and the agent has
 * its own switch (ARMOR_MAINT_BUNDLE=1). Administrators only, every call in the audit trail; going back to an older version asks for the password once more. Nothing here
 * unpacks or runs anything.
 *
 *   GET  /api/v1/admin/update-bundle           the switch, the file that was looked at and waits for an answer, and what happened the last time
 *   POST /api/v1/admin/update-bundle/upload    the file (application/octet-stream): it is checked and what it would change is answered; nothing is installed
 *   POST /api/v1/admin/update-bundle/install   installs what was looked at: its identifier, a recent proof of identity and, in the header X-Armor-Maint-Totp, the administrator's one-time code
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import type { AppContext } from "../context.js";
import type { AdminReply } from "../admin.js";

export const UPLOAD_FOLDER = "update-bundle";
export const UPLOAD_FILE = "upload.armorbundle";
/** What the disk keeps free after the file (and the copy the agent makes of it) is written. */
const SPARE_BYTES = 100 * 1024 * 1024;
const PASSWORD_FAILURES = 5, PASSWORD_WINDOW_MS = 5 * 60_000;
const PLAN = /^[0-9a-f]{24}$/;
const CODE = /^[0-9]{6}$/;

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

/** Writes the body of the request to `file` (which must not exist), never more than `limit` bytes. What comes after the limit is read and thrown away, so that the answer reaches the sender. */
async function receive(request: Request, file: string, limit: number): Promise<number> {
  const handle = await fs.promises.open(file, "wx", 0o600);
  let size = 0;
  try {
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      const data = chunk as Buffer;
      size += data.length;
      if (size > limit) throw new Refusal(413, "bundle_too_large");
      await handle.write(data);
    }
  } finally { await handle.close(); }
  if (!request.complete) throw new Refusal(400, "upload_cut");
  return size;
}

export function registerUpdateBundleRoutes(app: Express, context: AppContext): void {
  const { maintenance, audit, requireAdmin, studioUser, users, config, securitySettings } = context;
  const actor = (request: Request) => studioUser(request)?.username;
  const body = (request: Request): Record<string, unknown> => (typeof request.body === "object" && request.body !== null && !Buffer.isBuffer(request.body) ? request.body as Record<string, unknown> : {});
  const folder = path.join(config.dataDir, UPLOAD_FOLDER);
  const wrongPasswords = new Map<string, number[]>();
  let receiving = false;

  const switchedOn = () => securitySettings.get("admin.update_bundle");
  const refuse = (response: Response, status: number, error: string) => { response.setHeader("Cache-Control", "no-store"); return response.status(status).json({ error }); };

  /** Asks the agent. A helper without this way of updating (an older one) says so. */
  async function ask(method: string, route: string, payload?: unknown, headers?: Record<string, string>): Promise<AdminReply> {
    if (!maintenance) throw new Refusal(503, "maintenance_unavailable");
    let reply: AdminReply;
    try { reply = await maintenance.request(method, route, payload, headers); }
    catch { throw new Refusal(503, "maintenance_unavailable"); }
    if (reply.status === 404 && reply.body.error === "not_found") throw new Refusal(503, "agent_too_old");
    return reply;
  }
  async function state(): Promise<Record<string, unknown>> {
    const reply = await ask("GET", "/v1/bundle");
    if (reply.status !== 200) throw new Refusal(503, typeof reply.body.error === "string" ? reply.body.error : "maintenance_unavailable");
    return reply.body;
  }
  const maxBytes = (agent: Record<string, unknown>) => Math.min(config.updateBundleMaxMb, typeof agent.max_mb === "number" ? agent.max_mb : config.updateBundleMaxMb) * 1024 * 1024;

  app.get("/api/v1/admin/update-bundle", requireAdmin, async (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const off = (reason: string) => response.json({ enabled: false, reason, max_bytes: config.updateBundleMaxMb * 1024 * 1024, busy: false, plan: null, report: null, job: null });
    if (!switchedOn()) return off("switched_off");
    if (!maintenance) return off("not_configured");
    try {
      const agent = await state();
      return response.json({ enabled: agent.enabled === true, reason: agent.enabled === true ? "" : "agent_switched_off", max_bytes: maxBytes(agent), busy: receiving || agent.busy === true,
        plan: agent.plan ?? null, report: agent.report ?? null, job: agent.job ?? null });
    } catch (error) {
      const code = error instanceof Refusal ? error.code : "maintenance_unavailable";
      return off(code === "agent_too_old" || code === "bundle_unavailable" ? "agent_too_old" : "not_answering");
    }
  });

  // Step one: the file. Nothing is installed: the answer says what it would change.
  app.post("/api/v1/admin/update-bundle/upload", requireAdmin, context.requireElevated, async (request, response) => {
    const denied = (status: number, code: string) => {
      audit.record({ action: "update_bundle.upload", outcome: status >= 500 ? "failed" : "denied", actor: actor(request), detail: code });
      request.resume();                                  // what is left of the body is read away, so that the answer reaches a client that is still sending
      return refuse(response, status, code);
    };
    if (!switchedOn()) return denied(403, "update_bundle_disabled");
    if (!String(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/octet-stream")) return denied(415, "bundle_bad_format");
    if (receiving) return denied(409, "busy");
    receiving = true;
    const file = path.join(folder, UPLOAD_FILE);
    try {
      const agent = await state();
      if (agent.enabled !== true) return denied(403, "agent_switched_off");
      if (agent.busy === true) return denied(409, "busy");
      const limit = maxBytes(agent);
      const announced = Number(request.headers["content-length"]);
      if (Number.isFinite(announced) && announced > limit) return denied(413, "bundle_too_large");
      fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
      fs.rmSync(file, { force: true });
      const disk = fs.statfsSync(folder);
      if (disk.bavail * disk.bsize < 2 * (Number.isFinite(announced) ? announced : limit) + SPARE_BYTES) return denied(507, "bundle_low_disk");
      const size = await receive(request, file, limit);
      const reply = await ask("POST", "/v1/bundle/plan");
      if (reply.status >= 300) return denied(reply.status, typeof reply.body.error === "string" ? reply.body.error : "helper_failed");
      const rows = Array.isArray(reply.body.components) ? reply.body.components as Array<Record<string, unknown>> : [];
      audit.record({ action: "update_bundle.upload", outcome: "allowed", actor: actor(request), target: String(reply.body.name),
        detail: `${size} bytes: ${rows.map(row => `${String(row.component)} ${String(row.installed)} -> ${String(row.version)}`).join(", ")}`.slice(0, 200) });
      response.setHeader("Cache-Control", "no-store");
      return response.json(reply.body);
    } catch (error) {
      if (error instanceof Refusal) return denied(error.status, error.code);
      return denied(500, "upload_failed");
    } finally {
      receiving = false;
      try { fs.rmSync(file, { force: true }); } catch { /* the agent took it, or it was never written */ }
    }
  });

  // Step two: installing what was looked at. The identifier is the one on the screen of the person: another upload in the meantime changes it.
  app.post("/api/v1/admin/update-bundle/install", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const planId = input.plan_id;
    const code = request.headers["x-armor-maint-totp"];   // the one-time code of the administrator's authenticator, when the agent asks for it: only handed on, never written down
    if (!switchedOn()) return refuse(response, 403, "update_bundle_disabled");
    if (typeof planId !== "string" || !PLAN.test(planId)) return refuse(response, 422, "bad_plan");
    if (input.confirm !== true) return refuse(response, 422, "confirmation_missing");
    if (code !== undefined && (typeof code !== "string" || !CODE.test(code))) return refuse(response, 422, "bad_code");
    if (receiving) return refuse(response, 409, "busy");
    const denied = (status: number, reason: string, target?: string) => {
      audit.record({ action: "update_bundle.install", outcome: status >= 500 ? "failed" : "denied", actor: actor(request), target, detail: reason });
      return refuse(response, status, reason);
    };
    try {
      const plan = (await state()).plan as Record<string, unknown> | null | undefined;
      if (!plan || plan.plan_id !== planId) return denied(409, "plan_changed");
      const name = String(plan.name);
      const downgrade = plan.downgrade === true;
      if (downgrade) {
        // An older version asks for the password of the administrator once more, whatever the switches of the sign-in say.
        const user = studioUser(request)!;
        const recent = (wrongPasswords.get(user.id) ?? []).filter(at => Date.now() - at < PASSWORD_WINDOW_MS);
        if (recent.length >= PASSWORD_FAILURES) return denied(429, "too_many_attempts", name);
        const password = input.password;
        if (typeof password !== "string" || !password) return denied(403, "password_required", name);
        if (!(await users.authenticateLater(user.username, password))) {
          wrongPasswords.set(user.id, [...recent, Date.now()]);
          return denied(403, "password_wrong", name);
        }
        wrongPasswords.delete(user.id);
      }
      // Written down before it is sent: an agent that does not answer may have started it all the same.
      audit.record({ action: "update_bundle.install", outcome: "allowed", actor: actor(request), target: name, detail: downgrade ? "requested, back to an older version" : "requested" });
      const reply = await ask("POST", "/v1/bundle/install", { plan_id: planId, downgrade_confirmed: downgrade }, typeof code === "string" ? { "X-Armor-Maint-Totp": code } : undefined);
      if (reply.status >= 300) return denied(reply.status, typeof reply.body.error === "string" ? reply.body.error : "helper_failed", name);
      response.setHeader("Cache-Control", "no-store");
      return response.status(202).json(reply.body);
    } catch (error) {
      if (error instanceof Refusal) return denied(error.status, error.code);
      throw error;
    }
  });
}
