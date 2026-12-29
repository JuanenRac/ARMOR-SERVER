/**
 * A.R.M.O.R. HTTP + WebSocket application, assembled from a configuration so a
 * test can build an isolated server on an ephemeral port.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import path from "node:path";
import cors from "cors";
import express, { type Express } from "express";
import rateLimit from "express-rate-limit";
import { decidePublicRequest, publicAccessProblems } from "./public_access.js";
import fs from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";
import { HttpsListener, isStudioHttpsOrigin } from "./https_listener.js";
import { WebSocketServer } from "ws";
import { createCoalescer } from "./ws_coalesce.js";
import type { LiveNotice } from "./live_events.js";
import { isLoopbackHost, type ArmorConfig } from "./config.js";
import { createContext, type AppContext, type ContextOverrides } from "./context.js";
import { hasBearer } from "./http/auth.js";
import { attachMqtt, stampOf } from "./mqtt.js";
import { healthTopic, isNodeBirth, isNodeWill, parseNodeHealth } from "./node_health.js";
import { attachRoutes, type RouteTable } from "./mqtt_router.js";
import { registerAlarmRoutes } from "./routes/alarms.js";
import { registerCameraRoutes } from "./routes/cameras.js";
import { registerDeviceRoutes } from "./routes/devices.js";
import { registerHistoryRoutes } from "./routes/history.js";
import { registerIngestRoutes } from "./routes/ingest.js";
import { registerSolarRoutes } from "./routes/solar.js";
import { registerElectricalRoutes } from "./routes/electrical.js";
import { registerBatteryOpsRoutes } from "./routes/battery_ops.js";
import { registerBatteryHistoryRoutes } from "./routes/battery_history.js";
import { registerPanelSolarRoutes } from "./routes/panel_solar.js";
import { batteryTopic, parseBatteryResult } from "./battery_ops.js";
import { historyTopic, parseHistoryResult } from "./battery_history_reads.js";
import { registerNetworkRoutes } from "./routes/network.js";
import { registerAlarmDesignRoutes } from "./routes/alarm_design.js";
import { registerSolarDesignRoutes } from "./routes/solar_design.js";
import { registerAlarmProfileRoutes } from "./routes/alarm_profiles.js";
import { registerAlarmModeRoutes } from "./routes/alarm_modes.js";
import { registerNodeHealthRoutes } from "./routes/node_health.js";
import { registerNodeControlRoutes } from "./routes/node_control.js";
import { registerPortSettingsRoutes } from "./routes/port_settings.js";
import { registerBatteryServiceRoutes } from "./routes/battery_service.js";
import { parseServiceResult, parseServiceState, serviceTopic } from "./battery_service.js";
import { parsePortSettingsResult, portSettingsTopic } from "./port_settings.js";
import { registerDiagnosticsRoutes } from "./routes/diagnostics.js";
import { parseRadarEvent, radarEventTopic } from "./radar_events.js";
import { controlTopic, maintenanceTopic, parseControlResult, parseMaintenance, redactToken } from "./node_control.js";
import { registerMaintenanceRoutes } from "./routes/maintenance.js";
import { registerMachineUpdateRoutes } from "./routes/machine_update.js";
import { registerUpdateBundleRoutes } from "./routes/update_bundle.js";
import { registerAppUpdateRoutes } from "./routes/app_updates.js";
import { networkTopic, parseNetworkMessage } from "./network.js";
import { electricalTopic, parseElectricalMessage, parseElectricalResult } from "./electrical.js";
import { alarmTopic, parseAlarmMessage, parseAlarmResult } from "./alarm.js";
import { registerAlarmNodeRoutes } from "./routes/alarm.js";
import { registerPushRoutes } from "./routes/push.js";
import { registerNoticeRoutes } from "./routes/notices.js";
import { parseSolarMessage, parseSolarSystem, solarSystemTopic, solarTopic } from "./solar.js";
import { DiscoveryPublisher } from "./ha_discovery.js";
import { JsonFile } from "./history.js";
import type { ElectricalHistoryFile } from "./electrical.js";
import type { SolarHistoryFile } from "./solar.js";
import { registerMediaRoutes } from "./routes/media.js";
import { registerPreferencesRoutes } from "./routes/preferences.js";
import { registerSessionRoutes } from "./routes/sessions.js";
import { registerSecurityRoutes } from "./routes/security.js";
import { registerTrustedDeviceRoutes } from "./routes/trusted_devices.js";
import { registerAdminRoutes } from "./routes/admin.js";
import { registerBackupRoutes } from "./routes/backup.js";
import { registerFirmwareRoutes } from "./routes/firmware.js";
import { registerFirmwareScreenPushRoutes } from "./routes/firmware_screen_push.js";
import { registerFirmwareStoreRoutes } from "./routes/firmware_store.js";
import { registerNodePanelRoutes, type PanelOriginControl } from "./node_panel_proxy.js";
import { buildPanelSummary, createPanelFeed, PANEL_HEARTBEAT_MS } from "./panel_feed.js";
import { registerVoiceRoutes } from "./routes/voice.js";
import { registerPanicGestureRoutes } from "./routes/panic_gesture.js";
import { registerEnrolmentRoutes } from "./routes/enrolment.js";
import { registerPresenceRoutes } from "./routes/presence.js";
import { registerAlarmAudioRoutes } from "./routes/alarm_audio.js";
import { registerLoadSheddingRoutes } from "./routes/load_shedding.js";
import { registerReportRoutes } from "./routes/reports.js";
import { registerEnergyBalanceRoutes } from "./routes/energy_balance.js";
import { registerEnergyHistoryRoutes } from "./routes/energy_history.js";
import { registerEnergyTopologyRoutes } from "./routes/energy_topology.js";
import { registerVisionTimelineRoutes } from "./routes/vision_timeline.js";
import { registerAiRoutes } from "./routes/ai.js";
import { registerIgnoreProposalRoutes } from "./routes/ignore_proposals.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerSystemRoutes } from "./routes/system.js";
import { registerUserRoutes } from "./routes/users.js";
import type { SystemState } from "./store.js";
import { remoteBackstopMayRequest } from "./remote_policy.js";

export type ArmorApp = { server: Server; context: AppContext; express: Express; /** The second origin of the node panels (it listens only while panel.separate_origin is on). */ panelOrigin: PanelOriginControl; /** The second listener over HTTPS (ARMOR_HTTPS=1); absent while it is off. */ https?: HttpsListener; close(): Promise<void> };

const headerReader = (request: IncomingMessage) => ({ header: (name: string) => { const value = request.headers[name.toLowerCase()]; return Array.isArray(value) ? value[0] : value; } });

/** No Origin, this host's own, or one of the configured Studio origins. */
export const originAllowed = (origin: string | undefined, host: string | undefined, configured: readonly string[]): boolean => {
  if (!origin || configured.includes(origin)) return true;
  try { return new URL(origin).host === host; } catch { return false; }
};

export function createArmorApp(config: ArmorConfig, version: string, overrides: ContextOverrides = {}): ArmorApp {
  // The server never reads what a client sends over the socket, so it accepts almost nothing of it (the default is 100 MiB, buffered).
  const clients = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  // The live channel of the wall panel (panel_feed.ts): the same small summary the panel can ask for, sent when it changes. A different socket set from the one above, which carries the whole state.
  const panelClients = new WebSocketServer({ noServer: true, maxPayload: 128 });
  const panelFeed = createPanelFeed(hidden => buildPanelSummary(context, Date.now, hidden), () => panelClients.clients, socket => context.studioSessions.hiddenAlarms(panelAdmitted.get(socket)?.reader ?? { header: () => undefined }));
  /** A client that is too far behind (its network is slow, or it stopped reading) is dropped rather than made to wait in memory: the next state it would get is only newer than the last. */
  const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
  const sendState = (state: SystemState) => {
    const line = JSON.stringify({ type: "state", state });
    for (const client of clients.clients) {
      if (client.readyState !== client.OPEN) continue;
      if (client.bufferedAmount > MAX_BUFFERED_BYTES) { client.terminate(); continue; }
      client.send(line);
    }
    panelFeed.push();   // the same moment, at most once per window: the panel hears of a change when the consoles do
  };
  /** A burst of changes (several nodes reporting in the same moment) is one message with the newest state per window: the consoles only need the newest. */
  const WS_WINDOW_MS = 150;
  const stateFeed = createCoalescer<SystemState>(sendState, WS_WINDOW_MS);
  const broadcast = (state: SystemState) => stateFeed.push(state);
  /** The notices of the console channel (live_events.ts) go to the same sockets as the state, with the same rule for a client that is too far behind. */
  const sendNotice = (notice: LiveNotice) => {
    const line = JSON.stringify(notice);
    for (const client of clients.clients) {
      if (client.readyState !== client.OPEN) continue;
      if (client.bufferedAmount > MAX_BUFFERED_BYTES) { client.terminate(); continue; }
      client.send(line);
    }
  };
  /** Who each open socket was admitted as. A session can end while the socket stays open (the user was removed, their role or password changed, the session expired). */
  const admitted = new WeakMap<object, { reader: ReturnType<typeof headerReader>; viaToken: boolean; alive: boolean }>();
  const panelAdmitted = new WeakMap<object, { reader: ReturnType<typeof headerReader>; alive: boolean }>();
  const context = createContext(config, { ...overrides, broadcast });
  const app = express();
  context.live.attach(sendNotice);
  app.disable("x-powered-by");
  // Behind a reverse proxy the client is whoever the proxy says in X-Forwarded-For - but only a proxy that was named (ARMOR_TRUST_PROXY) is believed.
  if (config.trustProxy !== false) app.set("trust proxy", config.trustProxy);
  // Off by default (the matching stays the one of Express); with ARMOR_STRICT_ROUTES=1 a route is reached only by the path it is written with.
  if (config.strictRoutes) { app.enable("case sensitive routing"); app.enable("strict routing"); }
  app.use((_request, response, next) => {
    response.set({ "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Resource-Policy": "same-site" });
    next();
  });
  // The API answers data, never a page: nothing it says may be kept by a cache or run by a browser (the panel of a node, passed on as it comes, sets its own headers).
  app.use((request, response, next) => {
    if (request.path.startsWith("/api/") && !/^\/api\/v1\/nodes\/[^/]+\/panel(\/|$)/.test(request.path)) {
      response.set({ "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" });
    }
    if (config.tls) response.set("Strict-Transport-Security", "max-age=86400");
    next();
  });
  // The site design and the electrical design have their own, larger body limit (routes/alarms.ts); everything else is small.
  const smallJson = express.json({ limit: "64kb", type: "application/json" });
  // The panel of a node is passed on as it comes (its body goes to the node untouched), and the installation file has its own, larger limit (9 MB): neither is read here.
  app.use((request, response, next) => (/^\/api\/v1\/nodes\/[^/]+\/panel(\/|$)/.test(request.path) || (request.method === "POST" && request.path === "/api/v1/admin/installation") || ((request.path === "/api/v1/site" || request.path === "/api/v1/electrical/design" || request.path === "/api/v1/network/design" || request.path === "/api/v1/alarm/design" || request.path === "/api/v1/solar/design") && request.method === "PUT") ? next() : smallJson(request, response, next)));
  // The second origin of the node panels (panel.separate_origin) has no business with the API: a page that comes from there is refused whatever it asks, before any session is read.
  let panelOrigin: PanelOriginControl | undefined;
  app.use((request, response, next) => {
    if (!panelOrigin?.refuses(request)) return next();
    context.audit.record({ action: "node-panel.blocked", outcome: "denied", target: `${request.method} ${request.path}`, detail: "request of the panel origin to the API" });
    return response.status(403).json({ error: "the panels of the nodes have no access to the API", code: "panel_origin_forbidden" });
  });
  // Over the second HTTPS listener, Studio's own HTTPS page (same name, its HTTPS port) is a Studio as much as the configured ones; over plain HTTP nothing changes.
  const originsFor = (request: IncomingMessage): string[] => {
    const origin = request.headers.origin;
    const twin = config.https && (request.socket as { encrypted?: boolean }).encrypted && isStudioHttpsOrigin(origin, request.headers.host, config.https.studioPort);
    return twin && origin ? [...config.studioOrigins, origin] : config.studioOrigins;
  };
  app.use(cors((request, callback) => callback(null, { origin: originsFor(request as unknown as IncomingMessage), credentials: true, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"] })));
  // A change asked with a cookie comes from this host's own pages or from a configured Studio: the same rule as the live channel. A client that is not a browser sends no Origin.
  app.use((request, response, next) => {
    const origin = request.headers.origin;
    // The panel of a node, passed on, has its own rule (a header another page cannot attach).
    if (request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS" || !request.headers.cookie || /^\/api\/v1\/nodes\/[^/]+\/panel(\/|$)/.test(request.path) || originAllowed(origin, request.headers.host, originsFor(request))) return next();
    context.audit.record({ action: "origin.refused", outcome: "denied", target: `${request.method} ${request.path}`, detail: String(origin).slice(0, 120) });
    return response.status(403).json({ error: "this page may not change anything here", code: "origin_not_allowed" });
  });
  // Field-node ingest has its own, larger budget (routes/ingest.ts): a burst of node messages must never lock an operator out.
  // A signed-in operator is identified, so the console's own polling never spends the anonymous budget (which exists to slow a flood
  // from an unknown client); the sign-in route has its own, much tighter limit.
  app.use(rateLimit({
    windowMs: 60_000, limit: 240, standardHeaders: "draft-8", legacyHeaders: false,
    skip: request => (request.method === "POST" && (request.path === "/api/v1/telemetry" || request.path === "/api/v1/health" || request.path === "/api/v1/solar" || request.path === "/api/v1/electrical/readings" || request.path === "/api/v1/network/state" || request.path === "/api/v1/alarm/state" || request.path === "/api/v1/node-health" || request.path === "/api/v1/devices/state")) || context.operatorAuthorized(request),
  }));

  // A signed-in console that keeps working keeps its session: the cookie is renewed once half of its life has gone.
  app.use((request, response, next) => { context.studioSessions.renew(request, response); context.operatorSessions.renew(request, response); next(); });
  // What a session from outside the house may do (ARMOR_REMOTE_POLICY) is decided by the guards of the routes (requireOperator, requireAdmin: see remote_policy.ts); this covers only the
  // few routes that have no guard of that kind (REMOTE_BACKSTOP). Sessions made inside the house are not touched.
  app.use((request, response, next) => {
    if (config.remotePolicy === "full" || context.studioSessions.originOf(request) !== "remote") return next();
    if (remoteBackstopMayRequest(config.remotePolicy, request.method, request.path)) return next();
    return context.refuseRemote(request, response);
  });

  // The port opened to the Internet (network.public_access, off by default): a request from outside the house is taken only when the option is on, over TLS and with strong secrets, and
  // an address that fails to sign in too often is closed for a while. Requests from the house and the VPN are not touched.
  const publicFacts = { ownTls: config.tls !== null, controlTokenLength: config.controlToken.length, studioPasswordLength: config.studioPassword.length, cookieSecure: config.cookieSecure };
  app.use((request, response, next) => {
    // A server that listens on the loopback only can be reached through a local proxy and nothing else: there is no port to be opened to the Internet, so nothing is gated.
    if (isLoopbackHost(config.host)) return next();
    // Only a request that reached the port itself is in question: one that came through the reverse proxy of ARMOR_TRUST_PROXY (the documented door, which ends the TLS) carries the address
    // of the client it forwards, so its address differs from the one of the connection; those keep working as they always did.
    const peer = (request.socket.remoteAddress ?? "").replace(/^::ffff:/i, "");
    const viaProxy = config.trustProxy !== false && (request.ip ?? "").replace(/^::ffff:/i, "") !== peer;
    const remote = !viaProxy && context.originOfRequest(request) === "remote";
    const decision = decidePublicRequest({ remote, secure: request.secure, enabled: context.securitySettings.get("network.public_access"), problems: publicAccessProblems(publicFacts) });
    if (!decision.allow) {
      context.audit.record({ action: "public_access", outcome: "denied", target: `${request.method} ${request.path}`, detail: `${decision.error} ${request.ip ?? ""}` });
      return response.status(decision.status).json({ error: decision.error, ...(decision.problems ? { problems: decision.problems } : {}) });
    }
    response.locals.publicRemote = remote;
    return next();
  });

  registerIngestRoutes(app, context, Date.now(), version);
  registerSessionRoutes(app, context);
  registerSecurityRoutes(app, context);
  registerTrustedDeviceRoutes(app, context);
  registerUserRoutes(app, context);
  registerPreferencesRoutes(app, context);
  registerDeviceRoutes(app, context);
  registerSolarRoutes(app, context);
  registerElectricalRoutes(app, context);
  registerBatteryOpsRoutes(app, context);
  registerBatteryHistoryRoutes(app, context);
  registerPanelSolarRoutes(app, context);
  registerAlarmNodeRoutes(app, context);
  registerPushRoutes(app, context);
  registerNoticeRoutes(app, context);
  registerNetworkRoutes(app, context);
  registerAlarmDesignRoutes(app, context);
  registerSolarDesignRoutes(app, context);
  registerAlarmProfileRoutes(app, context);
  registerAlarmModeRoutes(app, context);
  registerNodeHealthRoutes(app, context);
  registerNodeControlRoutes(app, context);
  registerPortSettingsRoutes(app, context);
  registerBatteryServiceRoutes(app, context);
  registerDiagnosticsRoutes(app, context);
  registerMaintenanceRoutes(app, context);
  registerMachineUpdateRoutes(app, context);
  registerUpdateBundleRoutes(app, context);
  registerAppUpdateRoutes(app, context);
  registerAlarmRoutes(app, context);
  registerPanicGestureRoutes(app, context);
  registerEnrolmentRoutes(app, context);
  registerPresenceRoutes(app, context);
  registerSystemRoutes(app, context, version);
  registerAdminRoutes(app, context);
  registerBackupRoutes(app, context);
  registerVisionTimelineRoutes(app, context);
  registerFirmwareRoutes(app, context);
  const firmwareStore = registerFirmwareStoreRoutes(app, context);
  registerFirmwareScreenPushRoutes(app, context, firmwareStore);
  panelOrigin = registerNodePanelRoutes(app, context);
  registerVoiceRoutes(app, context);
  registerAlarmAudioRoutes(app, context);
  registerLoadSheddingRoutes(app, context);
  registerReportRoutes(app, context);
  registerEnergyBalanceRoutes(app, context);
  registerEnergyHistoryRoutes(app, context);
  registerEnergyTopologyRoutes(app, context);
  registerAiRoutes(app, context);
  registerIgnoreProposalRoutes(app, context);
  registerNotificationRoutes(app, context);
  registerHistoryRoutes(app, context);
  registerCameraRoutes(app, context);
  registerMediaRoutes(app, context);

  // Malformed JSON and other client errors get a plain answer, never a stack trace.
  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 500;
    response.status(status >= 400 && status < 500 ? status : 500).json({ error: status >= 400 && status < 500 ? "invalid request" : "internal error" });
  });

  // config.tls is only ever set when readConfig() already found both
  // TLS_CERT_PATH and TLS_KEY_PATH pointing at an existing file - a real,
  // specific fs error (permissions, an expired/malformed PEM) still fails
  // start-up loudly right here rather than silently falling back to plain
  // HTTP. The WebSocket 'upgrade' handling below is unchanged either way:
  // an https.Server emits the same 'upgrade' event a plain http.Server
  // does, so /api/v1/events becomes WSS the moment this does, with no
  // separate configuration.
  const server: Server = config.tls
    ? (createHttpsServer({ cert: fs.readFileSync(config.tls.certPath), key: fs.readFileSync(config.tls.keyPath) }, app) as unknown as Server)
    : createServer(app);
  const panelMayListen = (reader: ReturnType<typeof headerReader>): boolean => context.operatorAuthorized(reader) || context.studioUser(reader)?.role === "panel";
  // A browser cannot set headers on a WebSocket: an operator session cookie is enough as well as the control token.
  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const reader = headerReader(request);
    // The path is compared without its query string (a client that adds one is the same client), and a page of another site cannot open the socket with the cookie of the operator: when
    // the request carries an Origin it must be this host's own or one of the configured Studio origins (a token, which a page cannot attach, needs no such check).
    const path = (request.url ?? "").split("?")[0];
    const origin = request.headers.origin;
    const originOk = originAllowed(origin, request.headers.host, originsFor(request));
    if (path === "/api/v1/panel/events") {
      // The wall panel's own channel: the account of a panel, an operator or an administrator (never a viewer), and only while the administrator has it on (`panel.live_events`).
      if (!originOk || !context.securitySettings.get("panel.live_events") || !panelMayListen(reader)) return socket.destroy();
      return panelClients.handleUpgrade(request, socket, head, client => {
        panelAdmitted.set(client, { reader, alive: true });
        client.on("pong", () => { const entry = panelAdmitted.get(client); if (entry) entry.alive = true; });
        client.on("message", () => client.close(1003, "this socket only listens"));
        client.on("error", () => client.terminate());
        panelClients.emit("connection", client, request);
        panelFeed.hello(client);
      });
    }
    const allowed = path === "/api/v1/events" && (hasBearer(reader, config.controlToken) || (originOk && context.operatorAuthorized(reader)));
    if (!allowed) return socket.destroy();
    const viaToken = hasBearer(reader, config.controlToken);
    return clients.handleUpgrade(request, socket, head, client => {
      admitted.set(client, { reader, viaToken, alive: true });
      client.on("pong", () => { const entry = admitted.get(client); if (entry) entry.alive = true; });
      client.on("message", () => client.close(1003, "this socket only listens"));
      client.on("error", () => client.terminate());
      clients.emit("connection", client, request);
    });
  };
  server.on("upgrade", onUpgrade);
  const httpsListener = config.https
    ? new HttpsListener({ ...config.https, cookiesAlreadySecure: config.cookieSecure, app, upgrade: onUpgrade, warn: message => console.warn(message), log: message => console.log(message) })
    : undefined;
  // Every half minute: a socket that did not answer the last ping is gone, and one admitted by a session that no longer stands is closed (4401), so a user who was removed stops
  // seeing the live state with a tab that is still open.
  const watchSockets = setInterval(() => {
    for (const client of clients.clients) {
      const entry = admitted.get(client);
      if (!entry) continue;
      if (!entry.alive) { client.terminate(); continue; }
      if (!entry.viaToken && !context.operatorAuthorized(entry.reader)) { client.close(4401, "the session ended"); continue; }
      entry.alive = false;
      try { client.ping(); } catch { client.terminate(); }
    }
    for (const client of panelClients.clients) {
      const entry = panelAdmitted.get(client);
      if (!entry) continue;
      if (!entry.alive) { client.terminate(); continue; }
      if (!panelMayListen(entry.reader)) { client.close(4401, "the session ended"); continue; }
      entry.alive = false;
      try { client.ping(); } catch { client.terminate(); }
    }
  }, 30_000);
  watchSockets.unref();
  // Every five seconds: the balance of the house is looked at (nothing happens while its option is off).
  const balanceTimer = setInterval(() => { context.balanceWatcher.tick(); }, 5_000);
  balanceTimer.unref();
  // Once a second: an alarm or the energy can change without the state of the nodes changing, so the summary is looked at, and sent when it differs; every few seconds it is sent anyway, so
  // the panel can tell a quiet channel from a dead one. When the administrator turns the channel off, the panels that are on it are told (4403) and go back to asking.
  let lastBeat = 0;
  const panelTimer = setInterval(() => {
    if (panelClients.clients.size === 0) return;
    if (!context.securitySettings.get("panel.live_events")) { for (const client of panelClients.clients) client.close(4403, "the live channel is off"); return; }
    const now = Date.now(), beat = now - lastBeat >= PANEL_HEARTBEAT_MS;
    if (beat) lastBeat = now;
    try { panelFeed.push(beat); } catch { /* one failed look at the summary never stops the next */ }
  }, 1_000);
  panelTimer.unref();
  // Once a second: the load shedding looks at the grid draw (it does nothing while its option is off).
  const sheddingTimer = setInterval(() => { void context.loadShedding.tick().catch(() => undefined); }, 1_000);
  sheddingTimer.unref();

  const mqtt = config.mqtt ? attachMqtt(context.store, config.mqtt.url, config.mqtt.username, config.mqtt.password, context.ingestLog, config.mqtt.ca?.pem) : null;
  /** A message of a node that was refused: said in the log and kept (with the start of what was sent) for Studio's System menu. */
  const rejected = (topic: string, raw: Buffer, error: unknown, fallback: string): void => {
    const why = error instanceof Error ? error.message : fallback;
    // The one-time token of a control order is never kept, not even in the sample of a message that was refused.
    const text = redactToken(topic, raw);
    context.ingestLog.rejected(topic, why, text);
    console.warn("ARMOR_MQTT=REJECTED", why);
  };
  if (mqtt) {
    // The link to the broker, in the history: one line when it is lost and one when it comes back (a broker that is down and retried every two seconds is not a line every two seconds).
    let brokerUp = false;
    mqtt.on("connect", () => { if (!brokerUp) { brokerUp = true; context.recordSystem({ category: "broker", action: "connected", subject: "mqtt" }); } });
    mqtt.on("close", () => { if (brokerUp) { brokerUp = false; context.recordSystem({ category: "broker", action: "disconnected", subject: "mqtt" }); } });
  }
  if (mqtt && config.haDiscovery) {
    // Home Assistant reads the same broker: it is told, once and then again now and then, what the nodes report (read-only sensors; ha_discovery.ts).
    const discovery = new DiscoveryPublisher({
      prefix: config.haDiscovery.prefix, solar: () => context.solar.list().filter(view => view.node_id !== context.solarDongle.nodeId), electrical: () => context.electricalNodes.list(), alarm: () => context.alarmNodes.list(),
      publish: (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 1, retain: true }); }, warn: message => console.warn(message),
    });
    // Every time the broker is (re)connected the rounds run again: they were stopped when it dropped, and a restart of the broker loses what was retained in memory.
    mqtt.on("connect", () => { discovery.forget(); discovery.round(true); discovery.start(); });
    discovery.start();
    mqtt.on("close", () => discovery.stop());
  }
  if (mqtt) context.notifier.setPublisher((topic, payload) => { if (mqtt.connected) mqtt.publish(topic, payload, { qos: 1 }); });
  context.notifier.resume();   // the alarms an earlier run could not deliver
  if (mqtt) {
    // Devices speak over the same broker: subscribe to their topics (again whenever the list changes), hand their messages to the registry, and publish commands.
    context.deviceLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 1 }); };
    context.deviceLink.resubscribe = () => { const topics = context.devices.topics(); if (topics.length > 0 && mqtt.connected) mqtt.subscribe(topics, { qos: 1 }); };
    mqtt.on("connect", () => context.deviceLink.resubscribe?.());
    mqtt.on("message", (topic, raw) => { try { context.devices.ingestMqtt(topic, raw); } catch { /* one bad device message never stops the rest */ } });
    // The gateway nodes that read solar inverters and batteries: armor/solar/{node}/{device}/state. The broker lets a node write only its own topics, so a body that
    // names another node or device is refused, as for the radar nodes.
    context.switchLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 0, retain: false }); };
    context.alarmLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 0, retain: false }); };
    context.controlLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 0, retain: false }); };
    context.batteryLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 0, retain: false }); };
    // What the server listens to besides the radar nodes (mqtt.ts), in one table (mqtt_router.ts). The broker lets a node write only its own topics, so a body that names another node
    // or device is refused. A command is never retained and is sent at most once: an old one must never be delivered later.
    const routes: RouteTable = [
      // The gateway nodes that read solar inverters and batteries: armor/solar/{node}/{device}/state.
      { subscribe: ["armor/solar/+/+/state"], named: solarTopic, parse: parseSolarMessage, fallback: "invalid solar payload", mismatch: "node_id and device do not match the topic",
        matches: (message: ReturnType<typeof parseSolarMessage>, named: [string, string]) => message.node_id === named[0] && message.device === named[1], apply: message => context.solar.ingest(message) },
      // The summary every solar gateway node publishes of what it reads, with the alerts it raised on its own: armor/solar/{node}/system.
      { subscribe: ["armor/solar/+/system"], named: solarSystemTopic, parse: parseSolarSystem, fallback: "invalid solar system summary",
        matches: (message: ReturnType<typeof parseSolarSystem>, named: string) => message.node_id === named, apply: message => context.solar.ingestSystem(message) },
      // The nodes that measure the house's electrical network: armor/electrical/{node}/state, and what a node answers to a command to its switch.
      { subscribe: ["armor/electrical/+/state"], named: (topic: string) => electricalTopic(topic), parse: parseElectricalMessage, fallback: "invalid electrical payload",
        matches: (message: ReturnType<typeof parseElectricalMessage>, named: string) => message.node_id === named, apply: message => context.electricalNodes.ingest(message) },
      { subscribe: ["armor/electrical/+/result"], named: (topic: string) => electricalTopic(topic, "result"), parse: parseElectricalResult, fallback: "invalid electrical result",
        matches: (message: ReturnType<typeof parseElectricalResult>, named: string) => message.node_id === named, apply: (message, named) => context.electricalSwitching.handleResult(message, named) },
      // What a gateway node answers to an order to write to a battery: armor/solar/{node}/maintenance/result.
      { subscribe: ["armor/solar/+/maintenance/result"], named: (topic: string) => batteryTopic(topic, "result"), parse: parseBatteryResult, fallback: "invalid battery result",
        matches: (message: ReturnType<typeof parseBatteryResult>, named: string) => message.node_id === named, apply: (message, named) => context.batteryWrite.handleResult(message, named) },
      // What a gateway node answers to a request for the history a battery keeps itself, in pieces: armor/solar/{node}/history/result.
      { subscribe: ["armor/solar/+/history/result"], named: (topic: string) => historyTopic(topic, "result"), parse: parseHistoryResult, fallback: "invalid battery history",
        matches: (message: ReturnType<typeof parseHistoryResult>, named: string) => message.node_id === named, apply: (message, named) => context.batteryHistoryReads.handleResult(message, named) },
      // What a gateway node answers to an order of the battery service mode, and the state of a session: armor/solar/{node}/service/result and .../session.
      { subscribe: ["armor/solar/+/service/result"], named: (topic: string) => serviceTopic(topic, "result"), parse: parseServiceResult, fallback: "invalid service result",
        matches: (message: ReturnType<typeof parseServiceResult>, named: string) => message.node_id === named, apply: (message, named) => context.batteryService.handleResult(message, named) },
      { subscribe: ["armor/solar/+/service/session"], named: (topic: string) => serviceTopic(topic, "session"), parse: parseServiceState, fallback: "invalid service state",
        matches: (message: ReturnType<typeof parseServiceState>, named: string) => message.node_id === named, apply: (message, named) => context.batteryService.handleState(message, named) },
      // What a gateway node answers to a change of the settings of a battery port: armor/solar/{node}/settings/result.
      { subscribe: ["armor/solar/+/settings/result"], named: portSettingsTopic, parse: parsePortSettingsResult, fallback: "invalid port settings result",
        matches: (message: ReturnType<typeof parsePortSettingsResult>, named: string) => message.node_id === named, apply: (message, named) => context.portSettings.handleResult(message, named) },
      // What a node answers to an order of remote control (restart, pause, standby ...): armor/control/{node}/result. The orders themselves are published only by this server (the broker's
      // access list allows no one else), and an answer of `all` is no answer.
      { subscribe: ["armor/control/+/result"], named: (topic: string) => controlTopic(topic, "result"), parse: parseControlResult, fallback: "invalid control result",
        matches: (message: ReturnType<typeof parseControlResult>, named: string) => message.node_id === named, apply: (message, named) => context.nodeControl.handleResult(message, named) },
      // A node that is about to be quiet on purpose says so: armor/control/{node}/maintenance, retained (so it is also read when this server starts). The server believes it only for its own bound.
      { subscribe: ["armor/control/+/maintenance"], named: maintenanceTopic, parse: parseMaintenance, fallback: "invalid maintenance signal",
        matches: (message: ReturnType<typeof parseMaintenance>, named: string) => message.node_id === named, apply: (message, named) => context.nodeControl.handleMaintenance(message, named) },
      // The nodes that watch the local network: armor/network/{node}/state.
      { subscribe: ["armor/network/+/state"], named: networkTopic, parse: parseNetworkMessage, fallback: "invalid network payload",
        matches: (message: ReturnType<typeof parseNetworkMessage>, named: string) => message.node_id === named, apply: message => context.networkNodes.ingest(message) },
      // The alarm nodes: their state is armor/alarm/{node}/state and their answer to a command armor/alarm/{node}/result.
      { subscribe: ["armor/alarm/+/result"], named: (topic: string) => alarmTopic(topic, "result"), parse: parseAlarmResult, fallback: "invalid alarm result",
        matches: (message: ReturnType<typeof parseAlarmResult>, named: string) => message.node_id === named, apply: (message, named) => context.alarmCommands.handleResult(message, named) },
      { subscribe: ["armor/alarm/+/state"], named: (topic: string) => alarmTopic(topic), parse: parseAlarmMessage, fallback: "invalid alarm payload",
        // the signed copy this server published itself, heard again: the original was already taken, the copy must not overwrite a newer state
        intercept: (body: unknown) => context.alarmStateSigner.isOwn(body),
        matches: (message: ReturnType<typeof parseAlarmMessage>, named: string) => message.node_id === named, apply: message => context.alarmNodes.ingest(message) },
      // The events of the perimeter engine of a radar node (a zone taken or left, a line crossed, a covered sensor, a sensor whose own Bluetooth is open ...): armor/radar/{node}/events, QoS 1. A
      // repeat of an event (the same start and sequence number) is kept once.
      { subscribe: ["armor/radar/+/events"], named: radarEventTopic, parse: parseRadarEvent, fallback: "invalid radar event",
        matches: (message: ReturnType<typeof parseRadarEvent>, named: string) => message.node_id === named, apply: (message: ReturnType<typeof parseRadarEvent>) => { context.radarEvents.ingest(message); } },
      // The health report of every family of node: armor/health/{node}. A report older than the one before is dropped, and a node without a clock is stamped on arrival. The same
      // topic carries the broker's last will for the node (the node was lost without saying goodbye) and the birth it says each time it connects, both retained: see isNodeWill and isNodeBirth in node_health.ts.
      { subscribe: ["armor/health/+"], named: healthTopic, parse: parseNodeHealth, fallback: "invalid node health payload",
        intercept: (body: unknown, named: string) => { if (isNodeWill(body, named)) { context.nodeLife.gone(named); context.nodeControl.handleOffline(named); return true; } if (isNodeBirth(body, named)) { context.nodeLife.report(named); return true; } return false; },
        matches: (message: ReturnType<typeof parseNodeHealth>, named: string) => message.node_id === named, apply: message => context.nodeHealth.ingest({ ...message, timestamp_ms: stampOf(message.timestamp_ms, Date.now()) }) },
    ];
    attachRoutes(mqtt, routes, context.ingestLog, rejected);
  }
  // The history of the readings outlives a restart: it is read back now and written once a minute and on the way out.
  const solarHistoryFile = new JsonFile<SolarHistoryFile>(path.join(config.dataDir, "solar-history.json"));
  const electricalHistoryFile = new JsonFile<ElectricalHistoryFile>(path.join(config.dataDir, "electrical-history.json"));
  context.solar.importHistory(solarHistoryFile.read());
  context.electricalNodes.importHistory(electricalHistoryFile.read());
  const electricalEnergyFile = new JsonFile<ReturnType<typeof context.electricalEnergy.export>>(path.join(config.dataDir, "electrical-energy.json"));
  context.electricalEnergy.import(electricalEnergyFile.read());
  // The last report of each node and its log of restarts outlive a restart of the server too.
  const nodeHealthFile = new JsonFile<ReturnType<typeof context.nodeHealth.export>>(path.join(config.dataDir, "node-health.json"));
  context.nodeHealth.import(nodeHealthFile.read());
  const saveHistory = (): void => {
    context.batteryHistory.flush();   // it says itself when it cannot write
    context.energyHistory.flush();   // so does the energy accounting
    try { solarHistoryFile.write(context.solar.exportHistory()); electricalHistoryFile.write(context.electricalNodes.exportHistory()); electricalEnergyFile.write(context.electricalEnergy.export()); nodeHealthFile.write(context.nodeHealth.export()); context.dailyLog.flush(); }
    catch (error) { console.warn("ARMOR_HISTORY=NOT_SAVED", error instanceof Error ? error.message : "unknown error"); }
  };
  const historySaver = setInterval(saveHistory, 60_000);
  historySaver.unref();
  // Silence and dwell time are time-driven: they need a clock, not a message.
  // A failure of one pass must not take the process down (an uncaught exception in a timer would); it is said once, and again only after a pass that worked.
  // The "switch it back after N seconds" of an automation that were pending when the server stopped: done a few seconds after the start, once the broker had time to connect.
  const resume = setTimeout(() => context.automations.resumePending(), 5000);
  resume.unref();
  let sweepFailing = false;
  const sweeper = setInterval(() => {
    try {
      context.escalator.tick(); context.automations.tick(); context.alarmZoneFeed.tick(); context.store.sweep(); context.devices.sweep(); context.solar.sweep(); context.electricalNodes.sweep(); context.electricalSwitching.sweep(); context.batteryWrite.sweep(); context.batteryHistoryReads.sweep(); context.nodeControl.sweep(); context.diagnosticTokens.sweep(); context.alarmNodes.sweep(); context.alarmCommands.sweep(); context.armingModes.tick(); context.reportSilentNodes(); context.networkNodes.sweep();
      void context.solarDongle.sync();   // the port for an inverter's Wi-Fi dongle follows its option too
      void panelOrigin?.sync();   // the second origin of the panels follows its option: open while it is on, closed when it is off
      context.studioSessions.sweep(); context.operatorSessions.sweep(); context.connections.registry.tick(); context.nodeLife.flush();
      void context.backup.tick(context.securitySettings.get("admin.backup"));
      sweepFailing = false;
    } catch (error) {
      if (!sweepFailing) console.warn("ARMOR_SWEEP=FAILED", error instanceof Error ? error.message : "unknown error");
      sweepFailing = true;
    }
  }, 2_000);
  sweeper.unref();
  // The camera watchdog: a first pass shortly after start, then on a fixed interval.
  const watchdogs: NodeJS.Timeout[] = [];
  context.heartbeat.start();
  if (config.cameraCheckS > 0) {
    const first = setTimeout(() => void context.cameraWatcher.check(), 3_000);
    const every = setInterval(() => void context.cameraWatcher.check(), config.cameraCheckS * 1000);
    first.unref(); every.unref(); watchdogs.push(first, every);
  }
  return {
    server, context, express: app, panelOrigin: panelOrigin as PanelOriginControl, ...(httpsListener ? { https: httpsListener } : {}),
    close: async () => {
      clearInterval(sweeper);
      clearInterval(watchSockets);
      clearInterval(balanceTimer);
      clearInterval(panelTimer);
      clearInterval(sheddingTimer);
      clearInterval(historySaver);
      await context.solarDongle.close();   // nothing more is read once the server is stopping
      stateFeed.close();
      context.live.close();
      context.systemMonitor.stop();
      context.heartbeat.stop();
      saveHistory();
      context.batteryHistory.close();
      for (const timer of watchdogs) clearTimeout(timer);
      context.store.flush(); context.knownNodes.flush();
      context.studioSessions.flush(); context.connections.registry.flush(); context.nodeLife.flush();
      clearTimeout(resume); context.devices.flush(); context.nodeControl.flush(); context.diagnosticTokens.flush(); context.alarms.flush(); context.automations.close();
      await context.evidence.stopAll();   // a recording that is running is closed, not cut off
      context.noticeGate.flush();
      context.notifier.close();
      context.ptz.close();
      mqtt?.end(true);
      for (const client of clients.clients) client.terminate();
      clients.close();
      for (const client of panelClients.clients) client.terminate();
      panelClients.close();
      await panelOrigin?.close();
      await httpsListener?.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
