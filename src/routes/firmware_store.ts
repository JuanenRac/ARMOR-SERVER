/**
 * The store of firmware packages (see ../firmware_store.ts). Off unless ARMOR_FIRMWARE_STORE=1.
 *
 *   GET  /api/v1/admin/firmware/store                the state: the versions held, the archive, how each node got on the last time (administrators)
 *   POST /api/v1/admin/firmware/store/uploads        a package (application/octet-stream) with X-Firmware-Name and X-Firmware-Signature (administrators)
 *   POST /api/v1/admin/firmware/store/scan           reads the folder of this machine once (administrators)
 *   POST /api/v1/admin/firmware/store/:id/archive    moves a version to the archive; /restore brings it back (administrators)
 *   GET  /api/v1/admin/firmware/store/:id/download  the bytes of a version held, with its SHA-256 and signature in the headers, checked again before they are given (administrators)
 *   GET  /api/v1/panel/firmware                      the newest version held of the solar screen for a board, for the account of its wall panel (option panel.firmware; read only)
 *   GET  /api/v1/panel/firmware/image                its image, checked again, with its SHA-256 and signature in the headers
 *   GET  /api/v1/firmware/store/check                "is there a version newer than mine?": a node or the screen asks with its own token, only when it is told to
 *   GET  /api/v1/firmware/store/available            the versions held for a type and board, with the SHA-256 and the signature
 *   GET  /api/v1/firmware/store/:id/image            the image, with its SHA-256 and its signature in the headers
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import express, { type Express, type Request, type Response } from "express";
import type { AppContext } from "../context.js";
import { FirmwareStore, isStoreType, StoreError, storeMaxBytes } from "../firmware_store.js";

const NODE_ID = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
const BOARD = /^[a-z0-9][a-z0-9-]{0,30}$/;
const VERSION = /^[\w.+-]{1,31}$/;

export function registerFirmwareStoreRoutes(app: Express, context: AppContext, options: { keyHex?: string } = {}): FirmwareStore {
  const { audit, requireAdmin, requireOperator, studioUser, config, firmware, securitySettings } = context;
  const settings = config.firmwareStore;
  const store = new FirmwareStore({ dir: settings.dir, inbox: settings.inbox, keep: settings.keep, keyHex: options.keyHex });
  // Two things have to agree: the option admin.firmware_store (the box in Studio, Security; ARMOR_FIRMWARE_STORE=1 is where it starts) and, for a job, the store being there.
  const switchedOn = () => securitySettings.get("admin.firmware_store") === true;
  firmware.attachStore({
    image: id => { if (!switchedOn()) throw new Error("store_off"); return store.image(id); },
    recordAttempt: (nodeId, attempt) => { if (switchedOn()) store.recordAttempt(nodeId, attempt); },
  });
  const actor = (request: Request) => studioUser(request)?.username;
  const refuse = (response: Response, status: number, error: string) => { response.setHeader("Cache-Control", "no-store"); return response.status(status).json({ error }); };
  const failure = (response: Response, error: unknown) => (error instanceof StoreError ? refuse(response, error.status, error.code) : refuse(response, 500, "failed"));
  const off = (response: Response) => refuse(response, 403, "firmware_store_disabled");
  const one = (value: unknown): string => (typeof value === "string" ? value : "");

  // ---- administrators ---------------------------------------------------------------------------------------------------------------

  app.get("/api/v1/admin/firmware/store", requireAdmin, (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    if (!switchedOn()) return response.json({ enabled: false });
    return response.json({ enabled: true, keep: store.keep, held: store.list(), archived: store.archived(), attempts: store.attempts() });
  });

  app.post("/api/v1/admin/firmware/store/uploads", requireAdmin, express.raw({ type: "application/octet-stream", limit: storeMaxBytes("hmi") + 1024 }), (request, response) => {
    if (!switchedOn()) return off(response);
    const name = one(request.header("x-firmware-name")).slice(0, 100);
    const done = (outcome: "allowed" | "denied" | "failed", detail: string) => audit.record({ action: "admin.firmware_store.upload", outcome, actor: actor(request), target: name.replace(/[^\w.-]/g, "_"), detail });
    if (!Buffer.isBuffer(request.body)) { done("denied", "not_octet_stream"); return refuse(response, 415, "send_the_bin_as_octet_stream"); }
    try {
      const result = store.add({ bytes: request.body, name, signature: one(request.header("x-firmware-signature")).slice(0, 200), by: actor(request) ?? "admin", source: "upload" });
      done("allowed", `${result.entry.id}${result.added ? "" : " (already held)"}${result.archived.length ? `, archived ${result.archived.join(", ")}` : ""}`);
      response.setHeader("Cache-Control", "no-store");
      return response.status(result.added ? 201 : 200).json(result);
    } catch (error) { done(error instanceof StoreError ? "denied" : "failed", error instanceof StoreError ? error.code : "failed"); return failure(response, error); }
  });

  app.post("/api/v1/admin/firmware/store/scan", requireAdmin, (request, response) => {
    if (!switchedOn()) return off(response);
    try {
      const results = store.scanInbox(actor(request) ?? "admin");
      const added = results.filter(item => item.result === "added").length, rejected = results.filter(item => item.result === "rejected").length;
      audit.record({ action: "admin.firmware_store.scan", outcome: "allowed", actor: actor(request), detail: `${results.length} file(s), ${added} added, ${rejected} rejected` });
      response.setHeader("Cache-Control", "no-store");
      return response.json({ results });
    } catch (error) { audit.record({ action: "admin.firmware_store.scan", outcome: "failed", actor: actor(request) }); return failure(response, error); }
  });

  for (const action of ["archive", "restore"] as const) {
    app.post(`/api/v1/admin/firmware/store/:id/${action}`, requireAdmin, (request, response) => {
      if (!switchedOn()) return off(response);
      const id = one(request.params.id);
      try {
        const result = action === "archive" ? { entry: store.archive(id), archived: [] as string[] } : store.restore(id);
        audit.record({ action: `admin.firmware_store.${action}`, outcome: "allowed", actor: actor(request), target: id, detail: result.archived.length ? `archived ${result.archived.join(", ")}` : undefined });
        response.setHeader("Cache-Control", "no-store");
        return response.json(result);
      } catch (error) { audit.record({ action: `admin.firmware_store.${action}`, outcome: error instanceof StoreError ? "denied" : "failed", actor: actor(request), target: id.slice(0, 80), detail: error instanceof StoreError ? error.code : undefined }); return failure(response, error); }
    });
  }

  // The bytes of a version held, for the administrator who sends them on (to a node, or to the solar screen). The package is read again and its SHA-256 and signature are checked again.
  app.get("/api/v1/admin/firmware/store/:id/download", requireAdmin, (request, response) => {
    if (!switchedOn()) return off(response);
    const id = one(request.params.id).slice(0, 120);
    try {
      const { entry, bytes } = store.image(id);
      audit.record({ action: "admin.firmware_store.download", outcome: "allowed", actor: actor(request), target: entry.id, detail: `${entry.size} bytes` });
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.length), "X-Armor-Sha256": entry.sha256, "X-Armor-Signature": entry.signature, "X-Armor-Version": entry.version, "Cache-Control": "no-store" });
      return response.end(bytes);
    } catch (error) { audit.record({ action: "admin.firmware_store.download", outcome: error instanceof StoreError && error.status === 404 ? "denied" : "failed", actor: actor(request), target: id.slice(0, 80), detail: error instanceof StoreError ? error.code : undefined }); return failure(response, error); }
  });

  // ---- a screen (?type=solar-hmi, the default, or hmi), with the account of its wall panel: read only, off unless the option panel.firmware and the store are both on ------------------------------------

  /** The board asked for, only for the account of a wall panel or an administrator while both switches are on; answers the refusal itself. */
  const asPanel = (request: Request, response: Response): { type: "solar-hmi" | "hmi"; board: string } | undefined => {
    if (securitySettings.get("panel.firmware") !== true) { refuse(response, 403, "panel_firmware_disabled"); return undefined; }
    if (!switchedOn()) { off(response); return undefined; }
    const role = studioUser(request)?.role;
    if (role !== "panel" && role !== "admin") { refuse(response, 403, "panel_account_only"); return undefined; }
    const type = one(request.query.type) || "solar-hmi", board = one(request.query.board).toLowerCase();
    if ((type !== "solar-hmi" && type !== "hmi") || !BOARD.test(board)) { refuse(response, 422, "unknown_kind_or_board"); return undefined; }
    return { type, board };
  };

  app.get("/api/v1/panel/firmware", requireOperator, (request, response) => {
    const asked = asPanel(request, response);
    if (!asked) return;
    const { type, board } = asked;
    const current = one(request.query.current);
    const held = store.latest(type, board);
    response.setHeader("Cache-Control", "no-store");
    return response.json({
      enabled: true, update_available: store.check(type, board, VERSION.test(current) ? current : undefined).update_available,
      ...(held ? { latest: { version: held.version, size: held.size, sha256: held.sha256, signature: held.signature } } : {}),
    });
  });

  app.get("/api/v1/panel/firmware/image", requireOperator, (request, response) => {
    const asked = asPanel(request, response);
    if (!asked) return;
    const version = one(request.query.version);
    if (!VERSION.test(version)) return refuse(response, 422, "unknown_version");
    const id = `${asked.type}:${asked.board}:${version}`;
    try {
      const { entry, bytes } = store.image(id);
      audit.record({ action: "firmware_store.panel_image", outcome: "allowed", actor: actor(request), target: entry.id, detail: `${entry.size} bytes` });
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.length), "X-Armor-Sha256": entry.sha256, "X-Armor-Signature": entry.signature, "X-Armor-Version": entry.version, "Cache-Control": "no-store" });
      return response.end(bytes);
    } catch (error) { audit.record({ action: "firmware_store.panel_image", outcome: error instanceof StoreError && error.status === 404 ? "denied" : "failed", actor: actor(request), target: id, detail: error instanceof StoreError ? error.code : undefined }); return failure(response, error); }
  });

  // ---- nodes and the screen (their own token; never a shared one) -------------------------------------------------------------------

  /** The node asking, from its own token: `node_id` in the query is the id the token was made for. */
  const asNode = (request: Request, response: Response): string | undefined => {
    if (!switchedOn()) { off(response); return undefined; }
    const nodeId = one(request.query.node_id);
    if (!NODE_ID.test(nodeId) || context.ingestCaller(request, nodeId) !== "node") { response.setHeader("Cache-Control", "no-store"); response.sendStatus(401); return undefined; }
    return nodeId;
  };
  const wanted = (request: Request, response: Response) => {
    const type = one(request.query.kind), board = one(request.query.board).toLowerCase();
    if (!isStoreType(type) || !BOARD.test(board)) { refuse(response, 422, "unknown_kind_or_board"); return undefined; }
    return { type, board };
  };

  app.get("/api/v1/firmware/store/check", (request, response) => {
    const nodeId = asNode(request, response);
    if (!nodeId) return;
    const target = wanted(request, response);
    if (!target) return;
    const current = one(request.query.version);
    const result = store.check(target.type, target.board, VERSION.test(current) ? current : undefined);
    audit.record({ action: "firmware_store.check", outcome: "allowed", actor: nodeId, target: `${target.type}:${target.board}`, detail: result.update_available ? `${current} -> ${result.latest?.version}` : "nothing newer" });
    response.setHeader("Cache-Control", "no-store");
    return response.json({ enabled: true, ...result });
  });

  app.get("/api/v1/firmware/store/available", (request, response) => {
    const nodeId = asNode(request, response);
    if (!nodeId) return;
    const target = wanted(request, response);
    if (!target) return;
    response.setHeader("Cache-Control", "no-store");
    return response.json({ enabled: true, versions: store.list().filter(entry => entry.type === target.type && entry.board === target.board).map(entry => ({ id: entry.id, version: entry.version, sha256: entry.sha256, size: entry.size, signature: entry.signature, signed: entry.signed, uploaded_at: entry.uploaded_at })) });
  });

  app.get("/api/v1/firmware/store/:id/image", (request, response) => {
    const nodeId = asNode(request, response);
    if (!nodeId) return;
    try {
      const { entry, bytes } = store.image(one(request.params.id));
      audit.record({ action: "firmware_store.download", outcome: "allowed", actor: nodeId, target: entry.id, detail: `${entry.size} bytes` });
      response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.length), "X-Armor-Sha256": entry.sha256, "X-Armor-Signature": entry.signature, "X-Armor-Version": entry.version, "Cache-Control": "no-store" });
      return response.end(bytes);
    } catch (error) { return failure(response, error); }
  });

  return store;
}
