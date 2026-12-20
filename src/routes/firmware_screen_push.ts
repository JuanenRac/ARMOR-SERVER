/**
 * The order to send a firmware package of the store to the solar screen (see ../firmware_screen_push.ts). Off unless the option admin.firmware_screen_push is on
 * (ARMOR_FIRMWARE_SCREEN_PUSH=1 is where it starts) and the store is on too. Administrators only, and from outside the house only after a new proof of identity.
 *
 *   GET  /api/v1/admin/firmware/screen-push        whether it is on, the screens it can reach (registered panels over https whose certificate is trusted) and the last job
 *   POST /api/v1/admin/firmware/screen-push        {panel_id, store_id, panel_user, panel_password}: starts the job (202 {id}); the login of the screen is used for the job only
 *   GET  /api/v1/admin/firmware/screen-push/:id    how the job is going
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import path from "node:path";
import type { Express, Request } from "express";
import type { AppContext } from "../context.js";
import type { FirmwareStore } from "../firmware_store.js";
import { ScreenPushError, ScreenPushService, type ScreenPushJob } from "../firmware_screen_push.js";
import { PanelRegistry, pinnedPanelById } from "../node_panel_proxy.js";

const PANEL_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function registerFirmwareScreenPushRoutes(app: Express, context: AppContext, store: FirmwareStore, options: { settleMs?: number; pollMs?: number } = {}): ScreenPushService {
  const { audit, requireAdmin, requireElevated, studioUser, config, securitySettings } = context;
  const loopback = () => Boolean(process.env.ARMOR_ADMIN_NODE_PORT);   // the loopback address is for tests only
  const switchedOn = () => securitySettings.get("admin.firmware_screen_push") === true;
  const storeOn = () => securitySettings.get("admin.firmware_store") === true;
  const actor = (request: Request) => studioUser(request)?.username;
  const who = new Map<string, string | undefined>();
  const service = new ScreenPushService({
    pinned: id => (PANEL_ID.test(id) ? pinnedPanelById(config.dataDir, id, loopback()) : undefined),
    store: () => (storeOn() ? store : undefined),
    restartWaitMs: () => config.firmwareScreenPush.waitS * 1000,
    ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {}),
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    onFinished: job => {
      audit.record({ action: "admin.firmware.screen_push.finish", outcome: job.state === "done" ? "allowed" : "failed", actor: who.get(job.id), target: job.panel_id,
        detail: `${job.store_id}: ${job.version_before ?? "?"} -> ${job.version_after ?? "?"}${job.rolled_back ? ", the screen went back to the previous version" : ""}${job.error ? ` (${job.error})` : ""}` });
      who.delete(job.id);
    },
  });
  const view = (job: ScreenPushJob) => ({ ...job });
  const one = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");

  app.get("/api/v1/admin/firmware/screen-push", requireAdmin, (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (!switchedOn()) return response.json({ enabled: false });
    const screens = new PanelRegistry(path.join(config.dataDir, "node_panels.json"), loopback()).list()
      .filter(entry => entry.scheme === "https" && entry.fingerprint !== undefined)
      .map(entry => ({ id: entry.id, address: entry.address, ...(entry.label ? { label: entry.label } : {}) }));
    const latest = service.latest();
    return response.json({ enabled: true, store_enabled: storeOn(), busy: service.busy, screens, ...(latest ? { latest: view(latest) } : {}) });
  });

  app.post("/api/v1/admin/firmware/screen-push", requireAdmin, requireElevated, (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const input = typeof request.body === "object" && request.body !== null && !Buffer.isBuffer(request.body) ? request.body as Record<string, unknown> : {};
    const panelId = one(input.panel_id, 64), storeId = one(input.store_id, 120);
    const refuse = (status: number, code: string) => {
      audit.record({ action: "admin.firmware.screen_push.start", outcome: "denied", actor: actor(request), target: panelId.replace(/[^\w-]/g, "_"), detail: code });
      return response.status(status).json({ error: code });
    };
    if (!switchedOn()) return refuse(403, "firmware_screen_push_disabled");
    if (!storeOn()) return refuse(403, "firmware_store_disabled");
    if (!PANEL_ID.test(panelId)) return refuse(422, "unknown_panel");
    try {
      const job = service.start({ panelId, storeId, login: { user: one(input.panel_user, 65), password: one(input.panel_password, 129) } });
      who.set(job.id, actor(request));
      audit.record({ action: "admin.firmware.screen_push.start", outcome: "allowed", actor: actor(request), target: panelId, detail: `${storeId}, ${job.total} bytes` });
      return response.status(202).json({ id: job.id });
    } catch (error) {
      if (error instanceof ScreenPushError) return refuse(error.status, error.code);
      return refuse(500, "failed");
    }
  });

  app.get("/api/v1/admin/firmware/screen-push/:id", requireAdmin, (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const job = service.job(String(request.params.id));
    if (!job) return response.status(404).json({ error: "unknown_job" });
    return response.json(view(job));
  });

  return service;
}
