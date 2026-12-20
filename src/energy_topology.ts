/**
 * Whose is what in the energy accounting: which battery sources make up a group, which inverters work with it, and by which paths each inverter is heard.
 *
 *   source (a node and a port, or one module of it)  ->  battery group  ->  inverter (several of them: a parallel set)
 *
 * The node is only who reads, never who owns. A member follows the serial number of the equipment when there is one (moved to another port, it is still the same battery); without one it
 * is the node and the port. Every change takes effect from a full hour on and what was recorded before keeps the owner it had then: the past is never rewritten. A source that nobody
 * owns is "unassigned": it is recorded all the same, added to no group and told. An inverter may be heard by several paths (a node, its Wi-Fi stick): they are the same machine, so they are
 * never added together; for each magnitude the principal path is used and, when it is silent, the next one.
 *
 * This is bookkeeping only: nothing here reads, writes or switches any equipment.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { durableRename, keepBackup } from "./durable.js";

export type TopologyMember = { source: string; serial?: string };
export type TopologyGroup = { id: string; name: string; inverters: string[]; members: TopologyMember[] };
export type Magnitude = "pv" | "load" | "battery" | "grid";
export const MAGNITUDES: readonly Magnitude[] = ["pv", "load", "battery", "grid"];
export type TopologyInverter = { id: string; name: string; paths: TopologyMember[]; prefer?: Partial<Record<Magnitude, string>> };
export type Topology = { groups: TopologyGroup[]; inverters: TopologyInverter[] };
export type TopologyEpoch = Topology & { from_hour: number; saved_at: string; saved_by: string };

/** The word for what nobody owns: no group or inverter may be called this. */
export const UNASSIGNED = "unassigned";
const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MODULE_SOURCE = /^[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,31}(\/([1-9]|[12][0-9]|3[0-2]))?$/;
const PATH_SOURCE = /^[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,31}$/;
const SERIAL = /^[A-Za-z0-9_-]{1,32}$/;
const HOUR_MS = 3_600_000;
const MAX_GROUPS = 32, MAX_INVERTERS = 32, MAX_MEMBERS = 128, MAX_PATHS = 4, MAX_EPOCHS = 200;

export class TopologyInvalid extends Error {}
export class TopologyConflict extends Error {
  constructor(readonly revision: number) { super("the installation was changed by somebody else: read it again"); }
}

const plain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
function only(value: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (!plain(value)) throw new TopologyInvalid(`${what} must be an object`);
  const unknown = Object.keys(value).find(key => !keys.includes(key));
  if (unknown !== undefined) throw new TopologyInvalid(`${what} has the unknown field ${unknown.slice(0, 40)}`);
  return value;
}
function list(value: unknown, most: number, what: string): unknown[] {
  if (!Array.isArray(value) || value.length > most) throw new TopologyInvalid(`${what} must be a list of at most ${most}`);
  return value;
}
function identity(value: unknown, taken: Set<string>, what: string): string {
  if (typeof value !== "string" || !ID.test(value) || value === UNASSIGNED) throw new TopologyInvalid(`${what} needs an id of lowercase letters, digits, '-' or '_' (at most 32), not '${UNASSIGNED}'`);
  if (taken.has(value)) throw new TopologyInvalid(`${what} ${value} is there twice`);
  taken.add(value);
  return value;
}
function named(value: unknown, what: string): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (name.length < 1 || name.length > 60) throw new TopologyInvalid(`${what} needs a name of 1 to 60 characters`);
  return name;
}
function member(value: unknown, pattern: RegExp, what: string): TopologyMember {
  const input = only(value, ["source", "serial"], what);
  if (typeof input.source !== "string" || !pattern.test(input.source)) throw new TopologyInvalid(`${what} needs a source: node/device${pattern === MODULE_SOURCE ? " or node/device/module" : ""}`);
  if (input.serial !== undefined && (typeof input.serial !== "string" || !SERIAL.test(input.serial))) throw new TopologyInvalid(`${what} has a serial number that is not one`);
  return { source: input.source, ...(typeof input.serial === "string" ? { serial: input.serial } : {}) };
}

/** A topology as it may be saved: every source belongs to one place only, so that nothing is ever added twice. */
export function parseTopology(value: unknown): Topology {
  const input = only(value, ["groups", "inverters"], "the topology");
  const inverterIds = new Set<string>(), groupIds = new Set<string>(), pathSources = new Set<string>();
  // two paths of ONE machine may name the same serial number; two machines never do
  const serialOwner = new Map<string, string>();
  const inverters = list(input.inverters, MAX_INVERTERS, "inverters").map(item => {
    const raw = only(item, ["id", "name", "paths", "prefer"], "an inverter");
    const id = identity(raw.id, inverterIds, "the inverter");
    const paths = list(raw.paths, MAX_PATHS, `the paths of ${id}`).map(entry => member(entry, PATH_SOURCE, `a path of ${id}`));
    for (const route of paths) {
      if (pathSources.has(route.source)) throw new TopologyInvalid(`${route.source} is a path of two inverters or is listed twice`);
      pathSources.add(route.source);
      if (route.serial !== undefined) {
        if (serialOwner.has(route.serial) && serialOwner.get(route.serial) !== id) throw new TopologyInvalid(`the serial number ${route.serial} is in two inverters`);
        serialOwner.set(route.serial, id);
      }
    }
    const inverter: TopologyInverter = { id, name: named(raw.name, `the inverter ${id}`), paths };
    if (raw.prefer !== undefined) {
      const prefer = only(raw.prefer, MAGNITUDES, `the preferences of ${id}`);
      for (const [magnitude, source] of Object.entries(prefer)) {
        if (!paths.some(route => route.source === source)) throw new TopologyInvalid(`the preferred ${magnitude} path of ${id} is not one of its paths`);
      }
      if (Object.keys(prefer).length > 0) inverter.prefer = prefer as TopologyInverter["prefer"];
    }
    return inverter;
  });
  const sources = new Set<string>(), serials = new Set<string>();
  const groups = list(input.groups, MAX_GROUPS, "groups").map(item => {
    const raw = only(item, ["id", "name", "inverters", "members"], "a group");
    const id = identity(raw.id, groupIds, "the group");
    const members = list(raw.members, MAX_MEMBERS, `the members of ${id}`).map(entry => member(entry, MODULE_SOURCE, `a member of ${id}`));
    for (const one of members) {
      if (sources.has(one.source)) throw new TopologyInvalid(`${one.source} belongs to two groups or is listed twice`);
      sources.add(one.source);
      if (one.serial !== undefined) {
        if (serials.has(one.serial)) throw new TopologyInvalid(`the serial number ${one.serial} is listed twice`);
        serials.add(one.serial);
      }
    }
    const linked = list(raw.inverters, MAX_INVERTERS, `the inverters of ${id}`).map(entry => {
      if (typeof entry !== "string" || !inverterIds.has(entry)) throw new TopologyInvalid(`the group ${id} names an inverter that is not listed`);
      return entry;
    });
    return { id, name: named(raw.name, `the group ${id}`), inverters: [...new Set(linked)], members };
  });
  for (const source of sources) {
    const parts = source.split("/");
    if (parts.length === 3 && sources.has(`${parts[0]}/${parts[1]}`)) throw new TopologyInvalid(`${source} and the whole of ${parts[0]}/${parts[1]} are both assigned: that module would count twice`);
  }
  return { groups, inverters };
}

export type Owner = { id: string; source: string };

/**
 * The owner, in an epoch, of a source that is heard with a serial number (or none). The serial number follows the equipment; the node and port stand in when there is none. A member
 * only matches by serial a source of its own depth (a stack, or a module of one).
 */
export function ownerOf(epoch: Topology | undefined, kind: "battery" | "inverter", source: string, serial: string | undefined): Owner | undefined {
  if (!epoch) return undefined;
  const depth = source.split("/").length;
  const places: ReadonlyArray<{ id: string; members: readonly TopologyMember[] }> = kind === "battery" ? epoch.groups : epoch.inverters.map(item => ({ id: item.id, members: item.paths }));
  if (serial !== undefined) {
    // the same serial number on two paths of one inverter: this very path first
    for (const place of places) {
      const found = place.members.find(item => item.serial === serial && item.source === source) ?? place.members.find(item => item.serial === serial && item.source.split("/").length === depth);
      if (found) return { id: place.id, source: found.source };
    }
  }
  for (const place of places) {
    const found = place.members.find(item => item.source === source);
    if (found) return found.serial !== undefined && serial !== undefined && found.serial !== serial ? undefined : { id: place.id, source: found.source };
  }
  return undefined;
}

type Stored = { schema: 1; revision: number; epochs: TopologyEpoch[] };

export class TopologyStore {
  readonly #file: string;
  readonly #now: () => number;
  #revision = 0;
  #epochs: TopologyEpoch[] = [];

  constructor(file: string, now: () => number = () => Date.now(), warn: (message: string) => void = () => undefined) {
    this.#file = file;
    this.#now = now;
    const read = (name: string): Stored | undefined => {
      let text: string;
      try { text = fs.readFileSync(name, "utf8"); } catch { return undefined; }
      try {
        const value = JSON.parse(text) as Stored;
        if (value?.schema !== 1 || !Number.isInteger(value.revision) || !Array.isArray(value.epochs)) throw new Error("not a topology file");
        for (const epoch of value.epochs) {
          if (!Number.isInteger(epoch.from_hour)) throw new Error("an epoch without a start");
          parseTopology({ groups: epoch.groups, inverters: epoch.inverters });
        }
        return value;
      } catch (error) { warn(`${path.basename(name)} could not be read: ${error instanceof Error ? error.message : "unknown error"}`); return undefined; }
    };
    const stored = read(file) ?? read(`${file}.bak`);
    if (stored) { this.#revision = stored.revision; this.#epochs = [...stored.epochs].sort((a, b) => a.from_hour - b.from_hour); }
  }

  get revision(): number { return this.#revision; }
  get empty(): boolean { return this.#epochs.length === 0; }
  epochs(): readonly TopologyEpoch[] { return this.#epochs; }
  /** The last one saved: the one in force, or the one that takes effect at the next full hour. */
  latest(): TopologyEpoch | undefined { return this.#epochs[this.#epochs.length - 1]; }
  /** Who owned what during an hour (hours since 1970); undefined before anything was declared. */
  at(hour: number): TopologyEpoch | undefined {
    for (let index = this.#epochs.length - 1; index >= 0; index -= 1) if (this.#epochs[index]!.from_hour <= hour) return this.#epochs[index];
    return undefined;
  }

  /**
   * Saves a topology. `from` (milliseconds) says since when; without it, from now. The first one may name any moment of the past (nothing had an owner, so nothing is rewritten); a later
   * one never reaches back: it takes effect at the next full hour at the earliest.
   */
  save(value: unknown, revision: unknown, by: string, from?: unknown): TopologyEpoch {
    if (revision !== this.#revision) throw new TopologyConflict(this.#revision);
    const topology = parseTopology(value);
    const now = this.#now();
    if (from !== undefined && (typeof from !== "number" || !Number.isFinite(from) || from < 0 || from > now + 366 * 86_400_000)) throw new TopologyInvalid("from is a time in milliseconds, at most a year ahead");
    const wanted = typeof from === "number" ? from : now;
    let fromHour: number;
    if (this.#epochs.length === 0) fromHour = Math.floor(wanted / HOUR_MS);
    else {
      if (typeof from === "number" && from < now - 60_000) throw new TopologyInvalid("a change cannot start in the past: what was recorded keeps the owner it had");
      fromHour = Math.ceil(Math.max(wanted, now) / HOUR_MS);
    }
    const epoch: TopologyEpoch = { ...topology, from_hour: fromHour, saved_at: new Date(now).toISOString(), saved_by: by.slice(0, 60) };
    // what had not started yet is replaced; what has been in force stays
    const kept = this.#epochs.filter(item => item.from_hour < fromHour);
    const next = [...kept, epoch];
    if (next.length > MAX_EPOCHS) throw new TopologyInvalid(`the installation has been changed ${MAX_EPOCHS} times, which is the most that is kept`);
    this.#write({ schema: 1, revision: this.#revision + 1, epochs: next });
    this.#epochs = next;
    this.#revision += 1;
    return epoch;
  }

  /** Everything, for an export of the energy history. */
  export(): Stored { return { schema: 1, revision: this.#revision, epochs: this.#epochs }; }

  #write(value: Stored): void {
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    const temporary = `${this.#file}.${process.pid}.tmp`;
    keepBackup(this.#file);
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    durableRename(temporary, this.#file);
  }
}

// ---- several paths to one inverter ----------------------------------------------------------------------------------------------------------

type Hour = Map<string, number>;
const FIELDS_OF: Record<Magnitude, readonly string[]> = {
  pv: ["pv_wh"], load: ["load_wh"], battery: ["battery_charge_wh", "battery_discharge_wh"], grid: ["grid_import_est_wh", "grid_present_s"],
};
/** A path is silent for an hour when it covered less than this share of what the best one did. */
const SILENT_SHARE = 0.9;

/** The paths in the order they are asked for a magnitude: the preferred one, then the others as they are listed. */
function order(inverter: TopologyInverter, magnitude: Magnitude): string[] {
  const sources = inverter.paths.map(route => route.source);
  const first = inverter.prefer?.[magnitude];
  return first === undefined ? sources : [first, ...sources.filter(source => source !== first)];
}

/**
 * One hour of one inverter out of what each of its paths recorded (by the path's source as the topology names it). Nothing is added across paths: each magnitude comes from one of them.
 * A counter's total over a silence is only kept for an inverter with a single path: with two, the other one may already have counted that energy.
 */
export function mergePaths(inverter: TopologyInverter, heard: ReadonlyMap<string, Hour>): Hour {
  const merged: Hour = new Map();
  const best = Math.max(0, ...[...heard.values()].map(values => values.get("covered_s") ?? 0));
  if (heard.size === 0) return merged;
  merged.set("covered_s", best);
  for (const magnitude of MAGNITUDES) {
    const chosen = order(inverter, magnitude).map(source => heard.get(source)).find(values => values !== undefined && (values.get("covered_s") ?? 0) >= best * SILENT_SHARE);
    if (!chosen) continue;
    for (const name of FIELDS_OF[magnitude]) { const value = chosen.get(name); if (value !== undefined) merged.set(name, value); }
  }
  for (const magnitude of ["pv", "load"] as const) {
    const counted = order(inverter, magnitude).map(source => heard.get(source)).find(values => values?.get(`${magnitude}_counter_wh`) !== undefined);
    if (counted) merged.set(`${magnitude}_counter_wh`, counted.get(`${magnitude}_counter_wh`)!);
    if (inverter.paths.length === 1) {
      const gap = [...heard.values()][0]!.get(`${magnitude}_counter_gap_wh`);
      if (gap !== undefined) merged.set(`${magnitude}_counter_gap_wh`, gap);
    }
  }
  return merged;
}

/** Whether two paths that both read a whole hour tell clearly different energies of it. */
export function pathsDisagree(heard: ReadonlyArray<Hour>): boolean {
  const whole = heard.filter(values => (values.get("covered_s") ?? 0) >= 3600 * SILENT_SHARE);
  if (whole.length < 2) return false;
  return ["pv_wh", "load_wh"].some(name => {
    const values = whole.map(item => item.get(name)).filter((item): item is number => item !== undefined);
    if (values.length < 2) return false;
    const high = Math.max(...values), low = Math.min(...values);
    return high - low > Math.max(50, high * 0.2);
  });
}

// ---- what a person should look at ------------------------------------------------------------------------------------------------------------

export type HeardSource = { kind: "battery" | "inverter"; source: string; serial?: string; last: number };
export type TopologyWarning = { code: "unassigned" | "serial_changed" | "moved" | "silent"; kind: "battery" | "inverter"; source: string; owner?: string; was?: string };
/** A source not heard for a week is gone and not reported as unassigned; a member not heard for an hour is silent. */
const HEARD_MS = 7 * 86_400_000;
const SILENT_MS = HOUR_MS;

/** What does not match between what is declared and what is heard: sources of nobody, equipment moved or replaced, members that say nothing. Nothing declared: nothing to tell. */
export function topologyWarnings(epoch: Topology | undefined, sources: readonly HeardSource[], now: number): TopologyWarning[] {
  if (!epoch) return [];
  const warnings: TopologyWarning[] = [];
  const recent = sources.filter(item => now - item.last <= HEARD_MS);
  const owned = (item: HeardSource): Owner | undefined => ownerOf(epoch, item.kind, item.source, item.serial);
  const stackOf = (source: string): string => source.split("/").slice(0, 2).join("/");
  for (const item of recent) {
    if (owned(item)) continue;
    const modules = item.kind === "battery" ? recent.filter(other => other.kind === "battery" && other.source !== item.source && stackOf(other.source) === item.source) : [];
    if (item.source.split("/").length === 3) {
      // one module is told only when the rest of its stack is somebody's; otherwise the stack says it
      if (!recent.some(other => other.kind === "battery" && stackOf(other.source) === stackOf(item.source) && owned(other))) continue;
      if (recent.some(other => other.kind === "battery" && other.source === stackOf(item.source) && owned(other))) continue;
    } else if (modules.some(other => owned(other))) continue;
    warnings.push({ code: "unassigned", kind: item.kind, source: item.source });
  }
  const places = [
    ...epoch.groups.flatMap(group => group.members.map(one => ({ kind: "battery" as const, owner: group.id, one }))),
    ...epoch.inverters.flatMap(inverter => inverter.paths.map(one => ({ kind: "inverter" as const, owner: inverter.id, one }))),
  ];
  for (const { kind, owner, one } of places) {
    const here = sources.find(item => item.kind === kind && item.source === one.source);
    const depth = one.source.split("/").length;
    if (one.serial !== undefined) {
      if (here?.serial !== undefined && here.serial !== one.serial) warnings.push({ code: "serial_changed", kind, source: one.source, owner });
      const elsewhere = recent.filter(item => item.kind === kind && item.serial === one.serial && item.source !== one.source && item.source.split("/").length === depth && item.last > (here?.last ?? 0));
      for (const item of elsewhere) warnings.push({ code: "moved", kind, source: item.source, owner, was: one.source });
    }
    const heard = sources.some(item => item.kind === kind && now - item.last <= SILENT_MS && owned(item)?.id === owner && owned(item)?.source === one.source);
    if (!heard) warnings.push({ code: "silent", kind, source: one.source, owner });
  }
  return warnings;
}
