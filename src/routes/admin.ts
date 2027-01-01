/**
 * Administration from Studio: the A.R.M.O.R. services (state, start, stop, restart), their settings files, the accounts of the MQTT broker, and
 * the one-step adoption of a field node (its broker account made and written into the node). Administrators only, every action in the audit trail.
 * Nothing here is privileged: the privileged part is the admin agent (ARMOR-DEVOPS), which this file asks over a Unix socket and which can do only a closed list of things.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import express, { type Express, type Request, type Response } from "express";
import type { AppContext } from "../context.js";
import { ARMOR_PORTS } from "../armor-ports.js";
import { maskEnv, unmaskEnv, type AdminReply } from "../admin.js";
import { applyBundle, buildBundle, parseBundle, PARTS, previewBundle } from "../installation.js";

const NODE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PRIVATE_V4 = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/;
const BROKER_HOST = /^[A-Za-z0-9.-]{1,253}$/;

/** What the agent said, handed on to the console; a refusal keeps its own status and code. */
const relay = (response: Response, reply: AdminReply, shape?: (body: Record<string, unknown>) => Record<string, unknown>) =>
  response.status(reply.status === 401 ? 403 : reply.status).json(reply.status < 300 && shape ? shape(reply.body) : reply.body);

export function registerAdminRoutes(app: Express, context: AppContext): void {
  const { admin, audit, requireAdmin, studioUser, config } = context;
  const actor = (request: Request) => studioUser(request)?.username;
  /** The second secret of the admin agent, when its owner locked the broker rules and the env files with one: the person gives it at the console with each such change, and it is only handed on. */
  const sensitive = (request: Request): Record<string, string> | undefined => {
    const given = request.headers["x-armor-admin-sensitive-token"];
    const headers = { ...(typeof given === "string" && given.length > 0 && given.length <= 200 ? { "X-Armor-Admin-Sensitive-Token": given } : {}), ...approval(request) };
    return Object.keys(headers).length > 0 ? headers : undefined;
  };
  /** The one-time code of the administrator's authenticator, when the agent asks for one: it is only handed on, and never written down. */
  const approval = (request: Request): Record<string, string> => {
    const given = request.headers["x-armor-maint-totp"];
    return typeof given === "string" && /^\d{6}$/.test(given) ? { "X-Armor-Maint-Totp": given } : {};
  };
  /** With admin.require_masked_agent on, the text of an environment file that comes from an agent that does not say it hides the secrets itself (`masked: true`) is not used or relayed: the secrets would reach this server in clear. */
  const refusesUnmasked = (reply: AdminReply): boolean => context.securitySettings.get("admin.require_masked_agent") === true && reply.status < 300 && reply.body.format === "env" && reply.body.masked !== true;
  const body = (request: Request): Record<string, unknown> => (typeof request.body === "object" && request.body !== null ? request.body as Record<string, unknown> : {});

  /** Ask the agent; if it is not configured or not answering, say so in the one way the console understands. */
  async function ask(response: Response, method: string, path: string, payload?: unknown, headers?: Record<string, string>): Promise<AdminReply | undefined> {
    if (!admin) { response.status(503).json({ error: "admin_unavailable", reason: "not_configured" }); return undefined; }
    try { return await admin.request(method, path, payload, headers); }
    catch { response.status(503).json({ error: "admin_unavailable", reason: "not_answering" }); return undefined; }
  }

  // The token of one node (see http/node_token.ts): read once by an administrator to provision a board, never kept anywhere, and written in the audit trail.
  app.get("/api/v1/admin/nodes/:id/token", requireAdmin, context.requireElevated, (request, response) => {
    const id = String(request.params.id);
    if (!/^[a-z0-9][a-z0-9:._-]{0,63}$/.test(id)) return response.status(422).json({ error: "invalid_node_id" });
    audit.record({ action: "node.token.read", outcome: "allowed", actor: studioUser(request)?.username, target: id });
    // While commands.require_sig is on, the node is also given the key it checks the signature of the commands with (its own, derived from the master key, which never leaves the server).
    const commandKey = (context.securitySettings.get("commands.require_sig") || context.securitySettings.get("commands.sign_node_orders")) && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ? context.commandSigner.nodeKey(id) : undefined;
    response.set("Cache-Control", "private, no-store");
    return response.json({ node_id: id, token: context.nodeTokens.tokenFor(id), strict: context.securitySettings.get("nodes.ingest_strict"), ...(commandKey ? { command_key: commandKey } : {}) });
  });

  app.get("/api/v1/admin/status", requireAdmin, async (_request, response) => {
    if (!admin) return response.json({ available: false, reason: "not_configured", hint: "install the admin agent: ARMOR-DEVOPS scripts/install_cm5.sh --with-admin" });
    try {
      const reply = await admin.request("GET", "/v1/services");
      if (reply.status !== 200) return response.json({ available: false, reason: "refused" });
      // Whether the agent locks the broker rules and the env files (open, second_token or read_only); an older agent does not say, and then it is unknown
      const state = await admin.request("GET", "/v1/status").catch(() => undefined);
      const locked = state && state.status === 200 && typeof state.body.sensitive_writes === "object" && state.body.sensitive_writes !== null ? state.body.sensitive_writes as Record<string, unknown> : undefined;
      return response.json({ available: true, reason: "", sensitive_writes: locked && typeof locked.mode === "string" ? { mode: locked.mode, protected: locked.protected === true } : null,
        ...(state && state.status === 200 && (state.body.approval === "totp" || state.body.approval === "not_enrolled") ? { approval: state.body.approval } : {}) });
    }
    catch { return response.json({ available: false, reason: "not_answering" }); }
  });

  app.get("/api/v1/admin/services", requireAdmin, async (_request, response) => {
    const reply = await ask(response, "GET", "/v1/services");
    if (reply) relay(response, reply);
  });

  app.post("/api/v1/admin/services/:id/:action", requireAdmin, context.requireElevated, async (request, response) => {
    const id = String(request.params.id), action = String(request.params.action);
    const reply = await ask(response, "POST", `/v1/services/${encodeURIComponent(id)}/${encodeURIComponent(action)}`);
    if (!reply) return;
    audit.record({ action: "admin.service", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: id, detail: action });
    relay(response, reply);
  });

  app.get("/api/v1/admin/files", requireAdmin, async (_request, response) => {
    const reply = await ask(response, "GET", "/v1/files");
    if (reply) relay(response, reply);
  });

  app.get("/api/v1/admin/files/:id", requireAdmin, async (request, response) => {
    const reply = await ask(response, "GET", `/v1/files/${encodeURIComponent(String(request.params.id))}`);
    if (!reply) return;
    if (refusesUnmasked(reply)) return response.status(409).json({ error: "agent_not_masking" });
    relay(response, reply, data => (data.format === "env" && typeof data.content === "string" ? { ...data, content: maskEnv(data.content), masked: true } : data));
  });

  app.put("/api/v1/admin/files/:id", requireAdmin, context.requireElevated, async (request, response) => {
    const id = String(request.params.id), input = body(request);
    if (typeof input.content !== "string") return response.status(422).json({ error: "invalid_content" });
    let content = input.content;
    if (content.includes(`=********`)) {
      // A masked secret stays as it was: put the real value back before the file goes to the agent.
      const current = await ask(response, "GET", `/v1/files/${encodeURIComponent(id)}`);
      if (!current) return;
      if (refusesUnmasked(current)) return response.status(409).json({ error: "agent_not_masking" });
      // An agent that hides the secrets itself (`masked: true`) keeps the originals and puts them back on its own side, so the text goes on as it is;
      // it never has to hand them to this server. An older agent still returns them, and then this server puts them back.
      if (current.body.masked !== true) {
        const given = unmaskEnv(content, typeof current.body.content === "string" ? current.body.content : "");
        if ("missing" in given) return response.status(422).json({ error: "masked_value_without_original", key: given.missing });
        content = given.content;
      }
    }
    const reply = await ask(response, "PUT", `/v1/files/${encodeURIComponent(id)}`, { content, restart: input.restart === true, expect_mtime: typeof input.expect_mtime === "number" ? input.expect_mtime : undefined }, sensitive(request));
    if (!reply) return;
    audit.record({ action: "admin.file", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: id, detail: input.restart === true ? "restart" : "saved" });
    relay(response, reply);
  });

  /**
   * The two switches of the broker rules that no install turns on: the writing to the batteries of one solar node (`battery-write`, per node) and the signed copy of the alarm states
   * (`alarm-state-relay`). Off until an administrator turns on the setting `admin.acl_relays`; each change then needs two confirmations (`confirm: true` and the name of what is
   * changed typed again in `confirm_text`) and the one-time code of the authenticator, which the agent checks. Every attempt is in the audit trail, the code never is.
   */
  app.get("/api/v1/admin/mqtt/relays", requireAdmin, async (_request, response) => {
    const enabled = context.securitySettings.get("admin.acl_relays");
    if (!enabled) return response.json({ enabled: false });
    const reply = await ask(response, "GET", "/v1/mqtt/relays");
    if (reply) relay(response, reply, data => ({ ...data, enabled: true }));
  });

  app.post("/api/v1/admin/mqtt/relays/:kind", requireAdmin, context.requireElevated, async (request, response) => {
    const kind = String(request.params.kind), input = body(request);
    if (kind !== "battery-write" && kind !== "alarm-state-relay") return response.status(404).json({ error: "unknown_relay" });
    const node = typeof input.node === "string" ? input.node : "";
    const target = kind === "battery-write" ? node : "alarm-state-relay";
    const refuse = (status: number, error: string) => {
      audit.record({ action: "admin.acl_relay", outcome: "denied", actor: actor(request), target: target || kind, detail: `${kind} ${error}` });
      return response.status(status).json({ error });
    };
    if (!context.securitySettings.get("admin.acl_relays")) return refuse(403, "acl_relays_disabled");
    if (input.state !== "on" && input.state !== "off") return refuse(422, "invalid_state");
    if (kind === "battery-write" && !NODE_ID.test(node)) return refuse(422, "invalid_node_id");
    if (input.confirm !== true) return refuse(422, "confirmation_required");
    if (input.confirm_text !== target) return refuse(422, "confirmation_mismatch");
    const reply = await ask(response, "POST", `/v1/mqtt/relays/${kind}`, { node: kind === "battery-write" ? node : undefined, state: input.state }, sensitive(request));
    if (!reply) return;
    audit.record({ action: "admin.acl_relay", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target, detail: `${kind} ${String(input.state)}${reply.status < 300 ? "" : ` ${String(reply.body.error ?? reply.status)}`}` });
    response.setHeader("Cache-Control", "no-store");
    relay(response, reply);
  });

  // The one switch of the host firewall that Studio may ask for: may the field network also reach the server's port over HTTP (nodes that report without the broker). Off unless an administrator turns the option on.
  app.get("/api/v1/admin/firewall", requireAdmin, async (_request, response) => {
    if (!context.securitySettings.get("admin.field_http")) return response.json({ enabled: false });
    const reply = await ask(response, "GET", "/v1/firewall");
    if (reply) relay(response, reply, data => ({ ...data, enabled: true }));
  });

  app.post("/api/v1/admin/firewall/field-http", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const refuse = (status: number, error: string) => {
      audit.record({ action: "admin.firewall", outcome: "denied", actor: actor(request), target: "field-http", detail: error });
      return response.status(status).json({ error });
    };
    if (!context.securitySettings.get("admin.field_http")) return refuse(403, "field_http_disabled");
    if (input.state !== "on" && input.state !== "off") return refuse(422, "invalid_state");
    if (input.confirm !== true) return refuse(422, "confirmation_required");
    if (input.confirm_text !== "field-http") return refuse(422, "confirmation_mismatch");
    const reply = await ask(response, "POST", "/v1/firewall/field-http", { state: input.state }, sensitive(request));
    if (!reply) return;
    audit.record({ action: "admin.firewall", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: "field-http", detail: `${String(input.state)}${reply.status < 300 ? "" : ` ${String(reply.body.error ?? reply.status)}`}` });
    response.setHeader("Cache-Control", "no-store");
    relay(response, reply);
  });

  // The local authority of the LAN (ARMOR-DEVOPS scripts/armor_lan_cert.py), made, renewed or replaced through the admin agent. Off unless the option network.lan_ca is on; the agent wants the one-time
  // code of the maintenance authenticator for every order, and the key of the authority never leaves its folder.
  app.get("/api/v1/admin/lan-ca", requireAdmin, async (_request, response) => {
    if (!context.securitySettings.get("network.lan_ca")) return response.json({ enabled: false });
    const reply = await ask(response, "GET", "/v1/lan-ca");
    if (reply) relay(response, reply, data => ({ ...data, enabled: true }));
  });

  app.post("/api/v1/admin/lan-ca", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const refuse = (status: number, error: string) => {
      audit.record({ action: "admin.lan_ca", outcome: "denied", actor: actor(request), target: "lan-ca", detail: error });
      return response.status(status).json({ error });
    };
    if (!context.securitySettings.get("network.lan_ca")) return refuse(403, "lan_ca_disabled");
    if (input.action !== "setup" && input.action !== "renew" && input.action !== "rotate") return refuse(422, "invalid_action");
    if (typeof input.ip !== "string" || !/^\d{1,3}(\.\d{1,3}){3}$/.test(input.ip)) return refuse(422, "invalid_ip");
    if (input.confirm !== true) return refuse(422, "confirmation_required");
    if (input.confirm_text !== "lan-ca") return refuse(422, "confirmation_mismatch");
    const reply = await ask(response, "POST", "/v1/lan-ca", { action: input.action, ip: input.ip, names: Array.isArray(input.names) ? input.names : [] }, sensitive(request));
    if (!reply) return;
    audit.record({ action: "admin.lan_ca", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: "lan-ca", detail: `${String(input.action)}${reply.status < 300 ? "" : ` ${String(reply.body.error ?? reply.status)}`}` });
    response.setHeader("Cache-Control", "no-store");
    relay(response, reply);
  });

  app.get("/api/v1/admin/mqtt/accounts", requireAdmin, async (_request, response) => {
    const reply = await ask(response, "GET", "/v1/mqtt/accounts");
    if (reply) relay(response, reply);
  });

  app.post("/api/v1/admin/mqtt/accounts", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const reply = await ask(response, "POST", "/v1/mqtt/accounts", { role: input.role, name: input.name }, sensitive(request));
    if (!reply) return;
    audit.record({ action: "admin.mqtt.add", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: String(reply.body.user ?? `${String(input.role)}-${String(input.name)}`) });
    response.setHeader("Cache-Control", "no-store");
    relay(response, reply);
  });

  app.delete("/api/v1/admin/mqtt/accounts/:user", requireAdmin, context.requireElevated, async (request, response) => {
    const user = String(request.params.user);
    const reply = await ask(response, "DELETE", `/v1/mqtt/accounts/${encodeURIComponent(user)}`, undefined, sensitive(request));
    if (!reply) return;
    audit.record({ action: "admin.mqtt.remove", outcome: reply.status < 300 ? "allowed" : "failed", actor: actor(request), target: user });
    relay(response, reply);
  });

  /**
   * Adopt a node in one step: make (or renew) its broker account and write the broker's address and that account into the node itself, with the
   * node's own administrator login, which is used once and never kept. If the node cannot be reached or refuses, the account stays and its password
   * is returned so it can be typed into the node by hand.
   */
  app.post("/api/v1/admin/nodes/provision", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const nodeId = String(input.node_id ?? ""), address = String(input.address ?? ""), brokerHost = String(input.broker_host ?? "");
    if (!NODE_ID.test(nodeId)) return response.status(422).json({ error: "invalid_node_id" });
    // A node's panel is on the local network, on port 80. (A different port, and the loopback address, are for tests only: they need ARMOR_ADMIN_NODE_PORT.)
    const testPort = process.env.ARMOR_ADMIN_NODE_PORT ? Number(process.env.ARMOR_ADMIN_NODE_PORT) : 0;
    if (!PRIVATE_V4.test(address) && !(testPort > 0 && address === "127.0.0.1")) return response.status(422).json({ error: "invalid_address" });
    if (!BROKER_HOST.test(brokerHost)) return response.status(422).json({ error: "invalid_broker_host" });
    const user = typeof input.panel_user === "string" ? input.panel_user : "", password = typeof input.panel_password === "string" ? input.panel_password : "";
    const brokerPort = typeof input.broker_port === "number" && input.broker_port >= 1024 && input.broker_port <= 65535 ? input.broker_port : ARMOR_PORTS.mqtt;

    const accounts = await ask(response, "GET", "/v1/mqtt/accounts");
    if (!accounts) return;
    // The kind of node decides the identity: a radar node's account cannot publish where a solar, electrical, network or alarm node does (it was always the radar's, so an adopted node of any other kind stayed mute).
    const kind = typeof input.kind === "string" ? input.kind : "radar";
    const identity = ({ radar: ["node", "field-node"], solar: ["solar-node", "solar-node"], electrical: ["electrical-node", "electrical-node"], network: ["network-node", "network-node"], alarm: ["alarm-node", "alarm-node"] } as Record<string, [string, string]>)[kind];
    if (!identity) return response.status(422).json({ error: "invalid_kind" });
    const wanted = `${identity[1]}-${nodeId}`;
    const existing = Array.isArray(accounts.body.accounts) && (accounts.body.accounts as Array<{ user?: string }>).some(item => item.user === wanted);
    // An account that exists gets a new password in one step (`rotate`): the old one keeps working until the new one is written, so a failure leaves the node as it was. An agent from before
    // the rotation answers 409 (it only knows how to make an account that does not exist) and then the old way is used: remove, then make.
    let created = await ask(response, "POST", "/v1/mqtt/accounts", { role: identity[0], name: nodeId, ...(existing ? { rotate: true } : {}) }, sensitive(request));
    let removedFirst = false;
    if (existing && created && created.status === 409) {
      const removed = await ask(response, "DELETE", `/v1/mqtt/accounts/${wanted}`, undefined, sensitive(request));
      if (!removed) return;
      if (removed.status >= 300) return relay(response, removed);
      removedFirst = true;
      created = await ask(response, "POST", "/v1/mqtt/accounts", { role: identity[0], name: nodeId }, sensitive(request));
    }
    if (!created || created.status >= 300) {
      // Only the old way can leave the node without access (the account was removed and the new one could not be made); said in the trail, so that it is not found out later.
      if (removedFirst) audit.record({ action: "admin.node.provision", outcome: "failed", actor: actor(request), target: nodeId, detail: "the old account was removed and the new one could not be made: provision the node again" });
      if (!created) return;
      return relay(response, created);
    }
    const account = { user: String(created.body.user), password: String(created.body.password) };
    audit.record({ action: "admin.node.provision", outcome: "allowed", actor: actor(request), target: nodeId, detail: existing ? "account renewed" : "account made" });
    response.setHeader("Cache-Control", "no-store");

    // A broker reached with TLS is written as such in the node; its certificate is set in the node by hand.
    const brokerScheme = config.mqtt?.url.startsWith("mqtts:") ? "mqtts" : "mqtt";
    const done = (written: boolean, why = "") => response.json({ ok: true, written, why, broker: { uri: `${brokerScheme}://${brokerHost}:${brokerPort}`, username: account.user, password: account.password } });
    if (!user || !password) return done(false, "no_panel_login");
    try {
      const base = `http://${address}${testPort > 0 ? `:${testPort}` : ""}`;
      const signal = AbortSignal.timeout(8000);
      // A node refuses anything that changes it without the marker a page from another site cannot add (the same one its own panel sends).
      const login = await fetch(`${base}/api/v1/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "armor" }, body: JSON.stringify({ user, password }), signal });
      const cookie = login.headers.get("set-cookie")?.split(";")[0];
      if (!login.ok || !cookie) return done(false, login.status === 401 ? "panel_login_refused" : "panel_login_failed");
      const saved = await fetch(`${base}/api/v1/config`, {
        method: "PUT", headers: { "Content-Type": "application/json", "X-Requested-With": "armor", Cookie: cookie },
        body: JSON.stringify({ mqtt: { enabled: true, uri: `${brokerScheme}://${brokerHost}:${brokerPort}`, username: account.user, password: account.password } }), signal,
      });
      if (!saved.ok) return done(false, "panel_config_refused");
      await fetch(`${base}/api/v1/reboot`, { method: "POST", headers: { Cookie: cookie, "X-Requested-With": "armor", "Content-Type": "application/json" }, body: "{}", signal }).catch(() => undefined);
      audit.record({ action: "admin.node.configure", outcome: "allowed", actor: actor(request), target: nodeId, detail: `${address}` });
      return done(true);
    } catch {
      return done(false, "panel_not_reachable");
    }
  });

  /**
   * Read, and optionally change, the settings of a node that Studio can set from a screen (today: system.login_limit_per_minute, the wrong passwords per minute the node
   * lets through before it locks sign-in; 0 for no limit, at most 120). Like adoption it signs in to the node's own panel with the login given, which is used once and never kept,
   * and it writes through the node's own PUT /api/v1/config. Without the field the node is only read.
   */
  app.post("/api/v1/admin/nodes/settings", requireAdmin, context.requireElevated, async (request, response) => {
    const input = body(request);
    const nodeId = String(input.node_id ?? ""), address = String(input.address ?? "");
    if (!NODE_ID.test(nodeId)) return response.status(422).json({ error: "invalid_node_id" });
    const testPort = process.env.ARMOR_ADMIN_NODE_PORT ? Number(process.env.ARMOR_ADMIN_NODE_PORT) : 0;
    if (!PRIVATE_V4.test(address) && !(testPort > 0 && address === "127.0.0.1")) return response.status(422).json({ error: "invalid_address" });
    const user = typeof input.panel_user === "string" ? input.panel_user : "", password = typeof input.panel_password === "string" ? input.panel_password : "";
    if (!user || !password) return response.status(422).json({ error: "no_panel_login" });
    const wanted = input.login_limit_per_minute;
    if (wanted !== undefined && !(typeof wanted === "number" && Number.isInteger(wanted) && wanted >= 0 && wanted <= 120)) return response.status(422).json({ error: "invalid_login_limit" });
    const answer = (why: string, limit?: number, written = false) => { response.setHeader("Cache-Control", "no-store"); return response.json({ ok: why === "", written, why, ...(limit !== undefined ? { login_limit_per_minute: limit } : {}) }); };
    try {
      const base = `http://${address}${testPort > 0 ? `:${testPort}` : ""}`;
      const signal = AbortSignal.timeout(8000);
      const login = await fetch(`${base}/api/v1/login`, { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "armor" }, body: JSON.stringify({ user, password }), signal });
      const cookie = login.headers.get("set-cookie")?.split(";")[0];
      if (!login.ok || !cookie) return answer(login.status === 401 ? "panel_login_refused" : "panel_login_failed");
      const headers = { "Content-Type": "application/json", "X-Requested-With": "armor", Cookie: cookie };
      if (wanted !== undefined) {
        const saved = await fetch(`${base}/api/v1/config`, { method: "PUT", headers, body: JSON.stringify({ system: { login_limit_per_minute: wanted } }), signal });
        if (!saved.ok) return answer("panel_config_refused");
        audit.record({ action: "admin.node.configure", outcome: "allowed", actor: actor(request), target: nodeId, detail: `login_limit_per_minute=${wanted}` });
        return answer("", wanted, true);
      }
      const read = await fetch(`${base}/api/v1/config`, { headers, signal });
      if (!read.ok) return answer("panel_config_refused");
      const current = ((await read.json()) as { system?: { login_limit_per_minute?: unknown } }).system?.login_limit_per_minute;
      return typeof current === "number" ? answer("", current) : answer("setting_unknown");
    } catch {
      return answer("panel_not_reachable");
    }
  });

  // The whole installation as one file (cameras without their passwords, the designs, the rules, the automations, the devices, the solar equipment, the energy alarms, and who the
  // users are): to keep, or to move to another machine. Importing replaces the designs, the rules and the alarm levels and only adds what is missing of the rest (see installation.ts).
  const installationJson = express.json({ limit: 9 * 1024 * 1024, type: "application/json" });
  app.get("/api/v1/admin/installation", requireAdmin, (request, response) => {
    audit.record({ action: "admin.installation.export", outcome: "allowed", actor: actor(request) });
    const bundle = buildBundle(context, actor(request) ?? "an administrator");
    response.set({ "Cache-Control": "no-store", "Content-Disposition": `attachment; filename="armor-installation.json"` });
    return response.json(bundle);
  });
  app.post("/api/v1/admin/installation", requireAdmin, context.requireElevated, installationJson, (request, response) => {
    const input = body(request);
    const bundle = parseBundle(input.bundle);
    if (!bundle) {
      audit.record({ action: "admin.installation.import", outcome: "denied", actor: actor(request), detail: "not an installation file" });
      return response.status(400).json({ error: "invalid_bundle" });
    }
    const wanted = Array.isArray(input.parts) ? input.parts.filter((part): part is string => typeof part === "string" && (PARTS as readonly string[]).includes(part)) : [];
    if (Array.isArray(input.parts) && input.parts.length > 0 && wanted.length === 0) return response.status(400).json({ error: "no_known_part" });
    if (input.dry_run === true) {   // the same question, answered without changing anything
      audit.record({ action: "admin.installation.preview", outcome: "allowed", actor: actor(request), detail: wanted.join(", ") || "all parts" });
      return response.json(previewBundle(context, bundle, wanted));
    }
    const report = applyBundle(context, bundle, wanted, actor(request) ?? "an administrator");
    audit.record({ action: "admin.installation.import", outcome: Object.keys(report.failed).length > 0 ? "failed" : "allowed", actor: actor(request), detail: `${Object.keys(report.applied).join(", ") || "nothing"}` });
    return response.json(report);
  });

  void config;
}
