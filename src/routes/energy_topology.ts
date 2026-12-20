/**
 * The installation of the energy accounting (see ../energy_topology.ts), and a copy of the history:
 *   GET /api/v1/energy/topology         what is declared (battery groups, inverters and their paths), the sources heard and whose each is, and what a person should look at
 *   PUT /api/v1/energy/topology         declares it; a change takes effect from a full hour on and never rewrites what was recorded
 *   GET /api/v1/energy/topology/check   what the inverters say their battery took and gave against the sum of their groups, and the paths of one inverter that disagree
 *   GET /api/v1/energy/export           every hour that is kept, with the declared installation, as gzipped JSON lines
 * Nothing here reads, writes or switches any equipment.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { Readable, pipeline } from "node:stream";
import { createGzip } from "node:zlib";
import express, { type Express } from "express";
import rateLimit from "express-rate-limit";
import type { AppContext } from "../context.js";
import { EnergyQueryInvalid } from "../energy_history.js";
import { ownerOf, parseTopology, TopologyConflict, TopologyInvalid, topologyWarnings, type Topology, type TopologyMember } from "../energy_topology.js";
import { moment } from "./energy_history.js";

const DAY_MS = 86_400_000, HOUR_MS = 3_600_000, CHECK_DAYS = 93;
const ONE_SERIAL = /^[A-Za-z0-9_-]{1,32}$/;

export function registerEnergyTopologyRoutes(app: Express, context: AppContext): void {
  const { energyHistory, energyTopology, solarRegistry, requireOperator, studioUser, audit, config } = context;
  const refusal = { error: "too many requests", code: "too_many_requests" };
  const limit = rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: "draft-8", legacyHeaders: false, message: refusal });
  // a check and a copy read the files of many months
  const heavy = rateLimit({ windowMs: 60_000, limit: 12, standardHeaders: "draft-8", legacyHeaders: false, message: refusal });

  const view = () => {
    const latest = energyTopology.latest();
    const heard = energyHistory.sources();
    const topology: Topology = { groups: latest?.groups ?? [], inverters: latest?.inverters ?? [] };
    return {
      revision: energyTopology.revision,
      topology,
      effective_from: latest ? new Date(latest.from_hour * HOUR_MS).toISOString() : null,
      saved_by: latest?.saved_by ?? null,
      history: energyTopology.epochs().map(epoch => ({ effective_from: new Date(epoch.from_hour * HOUR_MS).toISOString(), saved_at: epoch.saved_at, saved_by: epoch.saved_by })),
      sources: heard.map(item => {
        const [node = "", device = ""] = item.source.split("/");
        const name = solarRegistry.get(node, device)?.name;
        const owner = ownerOf(latest, item.kind, item.source, item.serial)?.id;
        return { kind: item.kind, source: item.source, last_seen: new Date(item.last).toISOString(), ...(name !== undefined ? { name } : {}), ...(item.serial !== undefined ? { serial: item.serial } : {}), ...(owner !== undefined ? { owner } : {}) };
      }),
      warnings: topologyWarnings(latest, heard, energyHistory.now()),
    };
  };

  /** A member that names no serial number gets the one heard at its source now, so that it is followed if it moves. */
  const stamped = (topology: Topology): Topology => {
    const heard = energyHistory.sources();
    const stamp = (kind: "battery" | "inverter") => (member: TopologyMember): TopologyMember => {
      const serial = heard.find(item => item.kind === kind && item.source === member.source)?.serial;
      return member.serial === undefined && serial !== undefined && ONE_SERIAL.test(serial) ? { ...member, serial } : member;
    };
    return {
      groups: topology.groups.map(group => ({ ...group, members: group.members.map(stamp("battery")) })),
      inverters: topology.inverters.map(inverter => ({ ...inverter, paths: inverter.paths.map(stamp("inverter")) })),
    };
  };

  app.get("/api/v1/energy/topology", limit, requireOperator, (_request, response) => {
    response.set("Cache-Control", "private, no-store");
    return response.json(view());
  });

  app.put("/api/v1/energy/topology", limit, requireOperator, express.json({ limit: "128kb", type: "application/json" }), (request, response) => {
    const input = (typeof request.body === "object" && request.body !== null ? request.body : {}) as Record<string, unknown>;
    const actor = studioUser(request)?.username ?? "operator";
    try {
      const saved = energyTopology.save(stamped(parseTopology(input.topology)), input.revision, actor, input.from);
      audit.record({ action: "energy.topology.save", outcome: "allowed", actor, detail: `${saved.groups.length} groups, ${saved.inverters.length} inverters` });
      return response.json(view());
    } catch (error) {
      if (error instanceof TopologyConflict) return response.status(409).json({ error: error.message, code: "conflict" });
      if (error instanceof TopologyInvalid) return response.status(400).json({ error: error.message, code: "invalid_topology" });
      return response.status(500).json({ error: "internal error" });
    }
  });

  app.get("/api/v1/energy/topology/check", heavy, requireOperator, async (request, response) => {
    const to = request.query.to === undefined ? energyHistory.now() : moment(request.query.to);
    const from = request.query.from === undefined ? (to ?? 0) - 7 * DAY_MS : moment(request.query.from);
    if (from === undefined || to === undefined) return response.status(400).json({ error: "from and to are milliseconds since 1970 or ISO 8601 times", code: "invalid_query" });
    if (to - from > CHECK_DAYS * DAY_MS) return response.status(400).json({ error: `at most ${CHECK_DAYS} days are checked at once`, code: "invalid_query" });
    try {
      const answer = await energyHistory.check(from, to, { pct: config.energyCheckPct, minWh: config.energyCheckMinWh });
      response.set("Cache-Control", "private, no-store");
      return response.json(answer);
    } catch (error) {
      if (error instanceof EnergyQueryInvalid) return response.status(error.status).json({ error: error.message, code: error.code });
      return response.status(500).json({ error: "internal error" });
    }
  });

  app.get("/api/v1/energy/export", heavy, requireOperator, (_request, response) => {
    energyHistory.flush();
    response.set("Cache-Control", "private, no-store");
    response.set("Content-Disposition", `attachment; filename="energy-history-${new Date(energyHistory.now()).toISOString().slice(0, 10)}.jsonl.gz"`);
    response.type("application/gzip");
    // a browser that goes away ends the reading too; there is nothing left to answer then
    pipeline(Readable.from(energyHistory.export()), createGzip(), response, () => undefined);
  });
}
