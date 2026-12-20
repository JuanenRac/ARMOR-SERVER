/**
 * The long-term energy accounting (see ../energy_history.ts), read only:
 *   GET /api/v1/energy/subjects                                          what has hours: battery stacks and modules, inverters, grid meters, and how long they are kept
 *   GET /api/v1/energy/history?kind=&subject=&step=&from=&to=&compare=   what a subject (or the total of its kind) took and gave per period, as JSON or, with format=csv, as CSV
 * A subject may also be a battery group or an inverter of the declared installation (@id) or what nobody owns (@unassigned).
 * The steps are 1h, 6h, 24h, 7d and month, in the time zone of the installation. Every period says how much of it was really covered by readings.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type { Express } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { ENERGY_KINDS, ENERGY_STEPS, EnergyQueryInvalid, energyCsv, type EnergyKind, type EnergyStep } from "../energy_history.js";

const SUBJECT = /^(total|@[a-z0-9][a-z0-9_-]{0,31}|[a-z0-9][a-z0-9_-]{0,63}(\/[a-z0-9][a-z0-9_-]{0,31}(\/([1-9]|[12][0-9]|3[0-2]))?)?)$/;
const DAY_MS = 86_400_000;
/** How far back a question goes when it does not say from when. */
const DEFAULT_SPAN_MS: Record<EnergyStep, number> = { "1h": DAY_MS, "6h": 7 * DAY_MS, "24h": 30 * DAY_MS, "7d": 84 * DAY_MS, month: 365 * DAY_MS };

/** A moment as milliseconds since 1970 or as an ISO 8601 text; undefined when it is neither. */
export function moment(value: unknown): number | undefined {
  if (typeof value !== "string" || value === "" || value.length > 40) return undefined;
  const at = /^\d{10,14}$/.test(value) ? Number(value) : /^\d{4}-\d{2}-\d{2}(T[0-9:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
}

export function registerEnergyHistoryRoutes(app: Express, context: AppContext): void {
  const { energyHistory, solarRegistry, requireOperator } = context;
  // a long range reads the files of many months: a person asking does not come near this
  const limit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false, message: { error: "too many requests", code: "too_many_requests" } });

  app.get("/api/v1/energy/subjects", requireOperator, (_request, response) => {
    const subjects = energyHistory.subjects().map(subject => {
      const [node = "", device = ""] = subject.id.split("/");
      const name = subject.kind === "grid" ? undefined : solarRegistry.get(node, device)?.name;
      return { ...subject, ...(name !== undefined ? { name } : {}) };
    });
    return response.json({ subjects, retention_years: energyHistory.years, max_gap_s: energyHistory.maxGapS, bytes: energyHistory.size() });
  });

  app.get("/api/v1/energy/history", limit, requireOperator, async (request, response) => {
    const kind = request.query.kind as EnergyKind;
    if (!ENERGY_KINDS.includes(kind)) return response.status(400).json({ error: `kind is one of ${ENERGY_KINDS.join(", ")}`, code: "invalid_query" });
    const subject = typeof request.query.subject === "string" ? request.query.subject : "total";
    if (!SUBJECT.test(subject)) return response.status(400).json({ error: "subject is total, node (a grid meter), node/device, node/device/module, @group, @inverter or @unassigned", code: "invalid_query" });
    const step = (request.query.step ?? "1h") as EnergyStep;
    if (!ENERGY_STEPS.includes(step)) return response.status(400).json({ error: `step is one of ${ENERGY_STEPS.join(", ")}`, code: "invalid_query" });
    const format = request.query.format ?? "json";
    if (format !== "json" && format !== "csv") return response.status(400).json({ error: "format is json or csv", code: "invalid_query" });
    const to = request.query.to === undefined ? energyHistory.now() : moment(request.query.to);
    const from = request.query.from === undefined ? (to ?? 0) - DEFAULT_SPAN_MS[step] : moment(request.query.from);
    if (from === undefined || to === undefined) return response.status(400).json({ error: "from and to are milliseconds since 1970 or ISO 8601 times", code: "invalid_query" });
    try {
      const answer = await energyHistory.query({ kind, subject, step, from, to, compare: request.query.compare === "1" || request.query.compare === "true" });
      response.set("Cache-Control", "private, no-store");
      if (format === "json") return response.json(answer);
      response.set("Content-Disposition", `attachment; filename="energy-${kind}-${subject.replace(/\//g, "-").replace("@", "")}-${step}.csv"`);
      return response.type("text/csv; charset=utf-8").send(energyCsv(answer));
    } catch (error) {
      if (error instanceof EnergyQueryInvalid) return response.status(error.status).json({ error: error.message, code: error.code });
      return response.status(500).json({ error: "internal error" });
    }
  });
}
