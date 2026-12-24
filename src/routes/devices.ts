/**
 * Devices: the registry (an operator lists, adds, edits and removes devices), their state (pushed by a device with the ingest token, or
 * set by hand for a test), and commands to actuators.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { RISK_LEVELS } from "../devices/catalog.js";
import type { Express, Response } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { KIND_LIST, PROTOCOLS, kindInfo, cleanState } from "../devices/catalog.js";
import { defaultRisk } from "../devices/catalog.js";
import { isCommand, namesThisMachine } from "../devices/commands.js";
import { DeviceError, type Device } from "../devices/registry.js";

/** A device for a client: everything but nothing secret (a command URL may carry a key, so only whether one is set is shown). */
export function deviceView(device: Device) {
  const { commands, ...rest } = device;
  return {
    ...rest,
    category: kindInfo(device.kind).category,
    commands: {
      ...(commands.mqtt ? { mqtt: { topic: commands.mqtt.topic, on: commands.mqtt.on, off: commands.mqtt.off, toggle: commands.mqtt.toggle, assume_state: commands.mqtt.assume_state } } : {}),
      ...(commands.http ? { http: { on: Boolean(commands.http.on), off: Boolean(commands.http.off), toggle: Boolean(commands.http.toggle) } } : {}),
    },
    can_command: Boolean(commands.mqtt || commands.http),
  };
}

export function registerDeviceRoutes(app: Express, context: AppContext): void {
  const { config, devices, audit, requireOperator, studioUser } = context;
  const ingestLimit = rateLimit({ windowMs: 60_000, limit: 3_000, standardHeaders: "draft-8", legacyHeaders: false });
  const commandLimit = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many device commands" } });
  const body = (request: { body?: unknown }): Record<string, unknown> => (typeof request.body === "object" && request.body !== null ? request.body as Record<string, unknown> : {});
  const actor = (request: Parameters<typeof studioUser>[0]): string => studioUser(request)?.username ?? "operator";
  const fail = (response: Response, error: unknown) => {
    if (error instanceof DeviceError) return response.status(error.status).json({ error: error.message, code: error.code });
    return response.status(500).json({ error: "internal error" });
  };

  app.get("/api/v1/devices", requireOperator, (_request, response) => response.json({
    devices: devices.list().map(deviceView),
    kinds: KIND_LIST.map(kind => ({ kind, category: kindInfo(kind).category, alarm: kindInfo(kind).alarm, severity: kindInfo(kind).severity, commands: kindInfo(kind).commands, default_risk: defaultRisk(kind) })),
    protocols: PROTOCOLS,
  }));

  // A command channel (the topic or the addresses that switch something) is the administrator's: making a device on one, removing it or making it again would walk round how much it matters to switch.
  const onChannel = (commands: unknown): boolean => Boolean((commands as Device["commands"] | undefined)?.mqtt || (commands as Device["commands"] | undefined)?.http);
  // The same channel sent again (a form that sends everything back) is not a change: compared whatever the order of the keys and without the empty ones.
  const canonical = (value: unknown): string => (value && typeof value === "object" ? `{${Object.entries(value).filter(([, item]) => item !== undefined && item !== "" && item !== false).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${key}:${canonical(item)}`).join(",")}}` : JSON.stringify(value));
  const refuseNonAdmin = (request: Parameters<typeof studioUser>[0], response: Response, action: string, target: string): boolean => {
    if (studioUser(request)?.role === "admin") return false;
    audit.record({ action, outcome: "denied", actor: actor(request), target, detail: "command channel" });
    response.status(403).json({ error: "only an administrator makes, changes or removes a device that has a command channel", code: "admin_required" });
    return true;
  };

  // The registry refuses an address written as the server itself; a NAME that resolves to it is looked up here, before the device is made or changed (never for a URL already saved).
  const namesServer = async (commands: unknown, before?: Device): Promise<boolean> => {
    if (context.securitySettings.get("devices.allow_loopback")) return false;
    const http = (commands as Device["commands"] | undefined)?.http;
    for (const key of ["on", "off", "toggle"] as const) {
      const url: unknown = http?.[key];
      if (typeof url === "string" && url !== before?.commands.http?.[key] && URL.canParse(url) && await namesThisMachine(url)) return true;
    }
    return false;
  };
  const ownAddress = (): DeviceError => new DeviceError("local_command_url", "a command URL of a device cannot point at the machine of the server itself");

  app.post("/api/v1/devices", requireOperator, async (request, response) => {
    const input = body(request);
    if (onChannel(input.commands) && refuseNonAdmin(request, response, "device.create", String(input.id ?? "").slice(0, 64))) return;
    try {
      if (await namesServer(input.commands)) throw ownAddress();
      const device = devices.create({ id: typeof input.id === "string" && input.id ? input.id : undefined, name: input.name as string, kind: input.kind as Device["kind"], protocol: input.protocol as Device["protocol"], location: input.location as string, source: input.source as Device["source"], commands: input.commands as Device["commands"], expected_interval_s: input.expected_interval_s as number, risk: input.risk as Device["risk"] | undefined });
      audit.record({ action: "device.create", outcome: "allowed", actor: actor(request), target: device.id, detail: device.kind });
      return response.status(201).json(deviceView(device));
    } catch (error) { audit.record({ action: "device.create", outcome: "failed", actor: actor(request), detail: error instanceof DeviceError ? error.code : "error" }); return fail(response, error); }
  });

  app.patch("/api/v1/devices/:id", requireOperator, async (request, response) => {
    const input = body(request), id = String(request.params.id);
    const ownName = await namesServer(input.commands, devices.get(id));
    // How much a device matters to switch is set by an administrator: an operator who could lower it to "low" would walk round the rule that a critical circuit is switched by an administrator.
    const current = devices.get(id);
    if (current && input.risk !== undefined && input.risk !== current.risk && studioUser(request)?.role !== "admin" && RISK_LEVELS.indexOf(input.risk as never) < RISK_LEVELS.indexOf(current.risk)) {
      audit.record({ action: "device.update", outcome: "denied", actor: actor(request), target: id, detail: "risk lowered" });
      return response.status(403).json({ error: "only an administrator lowers how much a device matters to switch", code: "admin_required" });
    }
    const channelChanges = current !== undefined && ((input.commands !== undefined && (onChannel(current.commands) || onChannel(input.commands)) && canonical(input.commands) !== canonical(current.commands)) || (input.kind !== undefined && input.kind !== current.kind && onChannel(current.commands)));
    if (channelChanges && refuseNonAdmin(request, response, "device.update", id)) return;
    try {
      if (ownName) throw ownAddress();
      const device = devices.update(id, { name: input.name as string | undefined, kind: input.kind as Device["kind"] | undefined, protocol: input.protocol as Device["protocol"] | undefined, location: input.location as string | undefined, source: input.source as Device["source"] | undefined, commands: input.commands as Device["commands"] | undefined, expected_interval_s: input.expected_interval_s as number | undefined, risk: input.risk as Device["risk"] | undefined });
      audit.record({ action: "device.update", outcome: "allowed", actor: actor(request), target: id });
      return response.json(deviceView(device));
    } catch (error) { return fail(response, error); }
  });

  app.delete("/api/v1/devices/:id", requireOperator, (request, response) => {
    const id = String(request.params.id);
    if (onChannel(devices.get(id)?.commands) && refuseNonAdmin(request, response, "device.delete", id)) return;
    try {
      devices.remove(id);
      context.alarmRules.forgetDevice(id);
      audit.record({ action: "device.delete", outcome: "allowed", actor: actor(request), target: id });
      return response.sendStatus(204);
    } catch (error) { return fail(response, error); }
  });

  app.post("/api/v1/devices/:id/command", requireOperator, commandLimit, async (request, response) => {
    const id = String(request.params.id), command = body(request).command;
    if (!isCommand(command)) return response.status(400).json({ error: "the command is on, off or toggle", code: "invalid_command" });
    // What matters when it goes off: a circuit of the board needs a confirmation in the request, and a critical one an administrator as well.
    const target = devices.get(id);
    if (target && target.risk !== "low") {
      if (body(request).confirm !== true) return response.status(409).json({ error: "this device needs a confirmation to be switched", code: "confirmation_required", risk: target.risk });
      if (target.risk === "critical" && studioUser(request)?.role !== "admin") { audit.record({ action: "device.command", outcome: "denied", actor: actor(request), target: `${id}=${command}`, detail: "critical" }); return response.status(403).json({ error: "a critical circuit is switched by an administrator", code: "admin_required", risk: target.risk }); }
    }
    try {
      const done = await context.sendDeviceCommand(id, command);
      audit.record({ action: "device.command", outcome: "allowed", actor: actor(request), target: `${id}=${done.command}`, detail: done.via });
      return response.json({ ok: true, via: done.via, command: done.command, device: deviceView(devices.get(id)!) });
    } catch (error) {
      audit.record({ action: "device.command", outcome: "failed", actor: actor(request), target: `${id}=${command}`, detail: error instanceof DeviceError ? error.code : "error" });
      return error instanceof DeviceError ? fail(response, error) : response.status(502).json({ error: "the command could not be sent", code: "command_failed" });
    }
  });

  // A device reports its state as a node does (a script, a bridge, an ESP32): the ingest token, or the token of its own id, the only one taken while nodes.ingest_strict is on.
  app.post("/api/v1/devices/state", ingestLimit, (request, response) => {
    const input = body(request), id = input.device_id;
    if (!context.ingestCaller(request, id)) return response.sendStatus(401);
    if (typeof id !== "string" || !devices.get(id)) return response.status(404).json({ error: "unknown device" });
    const state = cleanState(input.state);
    if (Object.keys(state).length === 0) return response.status(400).json({ error: "the report has no valid field" });
    devices.applyState(id, state);
    return response.status(202).json({ accepted: true });
  });

  // An operator sets a state by hand: to try an alarm or an automation without touching the real sensor. Audited.
  app.post("/api/v1/devices/:id/state", requireOperator, (request, response) => {
    const id = String(request.params.id), state = cleanState(body(request).state);
    if (!devices.get(id)) return response.status(404).json({ error: "no such device", code: "not_found" });
    if (Object.keys(state).length === 0) return response.status(400).json({ error: "the state has no valid field", code: "invalid_state" });
    devices.applyState(id, state);
    audit.record({ action: "device.state.manual", outcome: "allowed", actor: actor(request), target: id, detail: Object.keys(state).join(",") });
    return response.json(deviceView(devices.get(id)!));
  });
}
