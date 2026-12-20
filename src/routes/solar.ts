/**
 * Solar inverters and batteries: the messages the gateway nodes send over HTTP (over MQTT they arrive in app.ts), and what Studio and the phone read.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type { Express, Response } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { hasBearer } from "../http/auth.js";
import { forwardCompatible } from "../contracts.js";
import { stampOf } from "../mqtt.js";
import { ENERGY_ALARM_DEFAULTS, EnergySettingsInvalid } from "../energy_alarms.js";
import { parseSolarMessage } from "../solar.js";
import { BATTERY_NOTICE_DEFAULTS, BatteryNoticesInvalid } from "../battery_notices.js";
import { BATTERY_FAMILIES, ANT_CELL_COUNTS, ANT_CURRENTS, BATTERY_MODELS, CONNECTIONS, INVERTER_FAMILIES, INVERTER_MODELS, SolarRegistryError, exampleReading, modelLabel } from "../solar_registry.js";
import { SOLAR_PROTOCOLS } from "../solar_protocols.js";
import { averageSteps, type Sample } from "../history.js";

const NODE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DEVICE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function registerSolarRoutes(app: Express, context: AppContext): void {
  const { solar, solarRegistry, batteryHistory, requireOperator, audit, studioUser } = context;
  const actor = (request: Parameters<typeof studioUser>[0]): string => studioUser(request)?.username ?? "operator";
  const ingestLimit = rateLimit({ windowMs: 60_000, limit: 6_000, standardHeaders: "draft-8", legacyHeaders: false });

  app.post("/api/v1/solar", ingestLimit, (request, response) => {
    if (!context.ingestCaller(request, (request.body as { node_id?: unknown } | undefined)?.node_id)) return response.sendStatus(401);
    try {
      const { value, ignored } = forwardCompatible(() => parseSolarMessage(request.body));
      solar.ingest({ ...value, timestamp_ms: stampOf(value.timestamp_ms, Date.now()) });   // a node without a clock counts from zero: the arrival time is used, as over MQTT
      context.ingestLog.ok(`http:solar/${value.node_id}/${value.device}`, ignored, JSON.stringify(request.body ?? null));
      return response.status(202).json({ accepted: true, ...(ignored.length ? { ignored } : {}) });
    } catch (error) {
      const why = error instanceof Error ? error.message : "invalid solar message";
      context.ingestLog.rejected("http:solar", why, JSON.stringify(request.body ?? null));
      return response.status(400).json({ error: why });
    }
  });

  app.get("/api/v1/solar", requireOperator, (_request, response) => {
    const registered = new Map(solarRegistry.list().map(item => [`${item.node_id}/${item.device}`, item]));
    const devices = solar.list().map(view => ({ ...view, registered: registered.get(`${view.node_id}/${view.device}`) }));
    const reporting = new Set(devices.map(view => `${view.node_id}/${view.device}`));
    const waiting = solarRegistry.list().filter(item => !reporting.has(`${item.node_id}/${item.device}`));
    return response.json({ devices, waiting, systems: solar.systems(), totals: solar.totals(), catalog: {
      inverter_models: INVERTER_MODELS, battery_models: BATTERY_MODELS, connections: CONNECTIONS,
      battery_profiles: Object.fromEntries(Object.entries(BATTERY_FAMILIES).filter(([, family]) => family.profile).map(([model, family]) => [model, family.profile])),
      labels: Object.fromEntries([...INVERTER_MODELS, ...BATTERY_MODELS].filter(model => model !== "other").map(model => [model, modelLabel(model)])),   // "other" is worded by each client, in its language
      inverter_dialects: Object.fromEntries(Object.entries(INVERTER_FAMILIES).map(([model, family]) => [model, family.dialect])),
      ant_bms: { cell_counts: ANT_CELL_COUNTS, currents_a: ANT_CURRENTS },
      protocols: SOLAR_PROTOCOLS.protocols,
    } });
  });

  const fail = (response: Response, error: unknown) => {
    if (error instanceof SolarRegistryError) return response.status(error.status).json({ error: error.message });
    return response.status(500).json({ error: "internal error" });
  };

  // An operator declares the equipment (name, model, connection, gateway node); it shows as waiting until the node reports.
  app.post("/api/v1/solar/devices", requireOperator, (request, response) => {
    try {
      const { registration, created } = solarRegistry.save(typeof request.body === "object" && request.body !== null ? request.body as Record<string, unknown> : {});
      audit.record({ action: created ? "solar.create" : "solar.update", outcome: "allowed", actor: actor(request), target: `${registration.node_id}/${registration.device}`, detail: registration.kind });
      return response.status(created ? 201 : 200).json(registration);
    } catch (error) { audit.record({ action: "solar.create", outcome: "failed", actor: actor(request) }); return fail(response, error); }
  });

  app.delete("/api/v1/solar/devices/:node/:device", requireOperator, (request, response) => {
    const node = String(request.params.node), device = String(request.params.device);
    if (!NODE.test(node) || !DEVICE.test(device)) return response.status(400).json({ error: "node and device are required" });
    const removed = solarRegistry.remove(node, device);
    solar.remove(node, device);
    batteryHistory.forget(node, device);
    if (!removed) return response.status(404).json({ error: "unknown solar device" });
    audit.record({ action: "solar.delete", outcome: "allowed", actor: actor(request), target: `${node}/${device}` });
    return response.sendStatus(204);
  });

  // One made-up reading of a declared device, so the menus can be tried before a gateway node reports; it is marked as an example.
  app.post("/api/v1/solar/devices/:node/:device/example", requireOperator, (request, response) => {
    const registration = solarRegistry.get(String(request.params.node), String(request.params.device));
    if (!registration) return response.status(404).json({ error: "declare the device first" });
    // A device that is really reporting keeps its reading, its history and its silence watch: an example would replace the first, wipe the second and stop the third.
    if (solar.list().some(item => item.node_id === registration.node_id && item.device === registration.device && !item.example)) return response.status(409).json({ error: "the device is reporting for real; an example would replace its reading", code: "real_data" });
    try {
      solar.ingest(exampleReading(registration, Date.now()), { example: true });
      audit.record({ action: "solar.example", outcome: "allowed", actor: actor(request), target: `${registration.node_id}/${registration.device}` });
      return response.status(202).json({ accepted: true, example: true });
    } catch (error) { return response.status(400).json({ error: error instanceof Error ? error.message : "could not make the example" }); }
  });

  // The example readings go away when the person wants the real ones: one device's, or every one of them. A device that reports for real is never touched.
  app.delete("/api/v1/solar/devices/:node/:device/example", requireOperator, (request, response) => {
    const node = String(request.params.node), device = String(request.params.device);
    if (solar.removeExamples(node, device) === 0) return response.status(404).json({ error: "there is no example reading of this device" });
    audit.record({ action: "solar.example_remove", outcome: "allowed", actor: actor(request), target: `${node}/${device}` });
    return response.sendStatus(204);
  });
  app.delete("/api/v1/solar/examples", requireOperator, (request, response) => {
    const removed = solar.removeExamples();
    audit.record({ action: "solar.example_remove", outcome: "allowed", actor: actor(request), detail: `${removed} removed` });
    return response.json({ removed });
  });

  // What the panels made, the load used and the battery took and gave, day by day (the last `days`, at most a year), in kilowatt-hours.
  app.get("/api/v1/solar/energy", requireOperator, (request, response) => {
    const asked = Number(request.query.days ?? 30);
    const days = Number.isFinite(asked) ? Math.min(400, Math.max(1, Math.round(asked))) : 30;
    return response.json({ days: solar.energy(days) });
  });

  // The cell gap of every battery stack at each of its last full charges.
  // Why nothing arrives from an inverter's Wi-Fi dongle: the reader is off, has no file, is listening and waiting, or has a dongle connected.
  app.get("/api/v1/solar/dongle", requireOperator, (_request, response) => response.json(context.solarDongle.status()));
  app.get("/api/v1/solar/full-charges", requireOperator, (_request, response) => response.json({ batteries: context.fullCharges.list() }));

  // The levels at which batteries and inverters raise alarms: read, and changed (a field that is left out goes back to its default).
  app.get("/api/v1/solar/alarms", requireOperator, (_request, response) => response.json({ settings: context.energyAlarms.get(), defaults: ENERGY_ALARM_DEFAULTS }));
  app.put("/api/v1/solar/alarms", requireOperator, (request, response) => {
    try {
      const saved = context.energyAlarms.set(request.body);
      audit.record({ action: "solar.alarms", outcome: "allowed", actor: actor(request), detail: JSON.stringify(saved) });
      return response.json({ settings: saved, defaults: ENERGY_ALARM_DEFAULTS });
    } catch (error) {
      if (error instanceof EnergySettingsInvalid) { audit.record({ action: "solar.alarms", outcome: "failed", actor: actor(request) }); return response.status(400).json({ error: error.message }); }
      return response.status(500).json({ error: "internal error" });
    }
  });

  // How battery alarms call for attention, and the batteries that are silenced. Nothing here changes which alarms are raised.
  const notices = () => ({ settings: context.batteryNotices.settings(), defaults: BATTERY_NOTICE_DEFAULTS, silenced: context.batteryNotices.silenced() });
  const refused = (response: Response, error: unknown) => (error instanceof BatteryNoticesInvalid ? response.status(400).json({ error: error.message }) : response.status(500).json({ error: "internal error" }));
  app.get("/api/v1/solar/battery-notices", requireOperator, (_request, response) => response.json(notices()));
  app.put("/api/v1/solar/battery-notices", requireOperator, (request, response) => {
    try {
      const saved = context.batteryNotices.set(request.body);
      audit.record({ action: "solar.battery_notices", outcome: "allowed", actor: actor(request), detail: JSON.stringify(saved) });
      context.live.notify("alarm", "battery-notices");
      return response.json(notices());
    } catch (error) { return refused(response, error); }
  });
  app.post("/api/v1/solar/battery-notices/silence", requireOperator, (request, response) => {
    try {
      const body = (request.body ?? {}) as { id?: unknown; silenced?: unknown };
      context.batteryNotices.silence(body.id, body.silenced, actor(request));
      audit.record({ action: "solar.battery_silence", outcome: "allowed", actor: actor(request), target: String(body.id), detail: String(body.silenced) });
      context.live.notify("alarm", "battery-notices");
      return response.json(notices());
    } catch (error) { return refused(response, error); }
  });
  app.post("/api/v1/solar/devices/:node/:device/day-cells/reset", requireOperator, (request, response) => {
    const node = String(request.params.node), device = String(request.params.device);
    if (!solar.resetDayCells(node, device)) return response.status(404).json({ error: "no cells of that battery were seen today" });
    audit.record({ action: "solar.day_cells_reset", outcome: "allowed", actor: actor(request), target: `${node}/${device}` });
    return response.json({ reset: true });
  });

  app.get("/api/v1/solar/history", requireOperator, async (request, response) => {
    const node = typeof request.query.node === "string" ? request.query.node : "";
    const device = typeof request.query.device === "string" ? request.query.device : "";
    if (!NODE.test(node) || !DEVICE.test(device)) return response.status(400).json({ error: "node and device are required" });
    const asked = Number(request.query.minutes ?? 60);
    const minutes = Number.isFinite(asked) ? Math.min(43_200, Math.max(1, Math.round(asked))) : 60;
    // With `points`, at most that many samples, each the mean of an equal step of the window (a phone does not need 8640 points of a month).
    const pointsAsked = request.query.points === undefined ? undefined : Number(request.query.points);
    if (pointsAsked !== undefined && (!Number.isInteger(pointsAsked) || pointsAsked < 10 || pointsAsked > 2000)) return response.status(400).json({ error: "points is a whole number from 10 to 2000" });
    const reduce = (samples: Sample[]): { samples: Sample[]; step_s?: number } => (pointsAsked === undefined ? { samples } : averageSteps(samples, minutes, pointsAsked, Date.now()));
    // With `module`, that battery module and its cells, as the server recorded them on disk (a device that has not reported since a restart still has its history).
    if (request.query.module !== undefined) {
      const module = Number(request.query.module);
      if (!Number.isInteger(module) || module < 1 || module > 32) return response.status(400).json({ error: "module is a whole number from 1 to 32" });
      const samples = await batteryHistory.query(node, device, module, minutes);
      if (samples.length === 0 && !solar.history(node, device, 1) && !solarRegistry.get(node, device)) return response.status(404).json({ error: "unknown solar device" });
      return response.json({ node_id: node, device, kind: "battery", minutes, module, every_s: batteryHistory.everyS, retention_days: batteryHistory.days, ...reduce(samples) });
    }
    const history = solar.history(node, device, minutes);
    if (!history) return response.status(404).json({ error: "unknown solar device" });
    return response.json({ node_id: node, device, kind: history.kind, minutes, ...reduce(history.samples) });
  });
}
