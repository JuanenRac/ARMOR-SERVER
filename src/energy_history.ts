/**
 * The long-term energy accounting of the batteries, the inverters and the grid meter: what each one took and gave, hour by hour, kept on disk for years.
 *
 * What a figure is worth is part of it. Nothing here is a billing meter:
 *   integrated      worked out by adding up power or current between two readings that are close in time (`maxGapMs`); a longer silence is a hole that is left as one, never filled in
 *   device_counter  the difference between two readings of a counter the equipment keeps itself (an inverter's own kilowatt-hours); a counter that starts again counts from zero
 *   estimated       worked out from other figures with an assumption (the grid draw of an inverter that does not report it)
 * and every hour carries the seconds that were really covered by readings, so that a partial total is told as partial and never as a total.
 *
 * Subjects: a battery module ("b/node/device/module"), a battery stack ("b/node/device"), an inverter ("i/node/device") and the grid meter of an electrical node ("g/node"). With a
 * declared installation (see energy_topology.ts) a question may also name a battery group or an inverter ("@id") or what nobody owns ("@unassigned"): whose each hour is, is looked up
 * in what was declared for that hour, so that a change never rewrites the past.
 * Storage, for a small machine: the hours still being filled live in memory and in `open.json` (written with the rest of the history); a finished hour is appended to the file of its
 * month (`hours-YYYY-MM.jsonl`) and never rewritten. If an hour is written twice (a power cut between the two writes), the line that covers more is the one read: never both.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { dayOf, secondOfDay } from "./day.js";
import { durableRename, keepBackup } from "./durable.js";
import type { ElectricalMessage } from "./electrical.js";
import { mergePaths, ownerOf, pathsDisagree, UNASSIGNED, type TopologyEpoch, type TopologyStore } from "./energy_topology.js";
import type { SolarMessage } from "./solar.js";

export type EnergyKind = "battery" | "inverter" | "grid";
export type EnergyStep = "1h" | "6h" | "24h" | "7d" | "month";
export const ENERGY_STEPS: readonly EnergyStep[] = ["1h", "6h", "24h", "7d", "month"];
export const ENERGY_KINDS: readonly EnergyKind[] = ["battery", "inverter", "grid"];

type Op = "sum" | "min" | "max" | "first" | "last";
/** The fields of an hour, per kind, in the order they are written in a line. A new field goes at the end: an older line then reads as not saying it. The first is the covered seconds. */
const FIELDS: Record<EnergyKind, ReadonlyArray<readonly [string, Op]>> = {
  battery: [["covered_s", "sum"], ["energy_covered_s", "sum"], ["charge_wh", "sum"], ["discharge_wh", "sum"], ["charge_ah", "sum"], ["discharge_ah", "sum"], ["charge_s", "sum"], ["discharge_s", "sum"],
    ["idle_s", "sum"], ["soc_first", "first"], ["soc_last", "last"], ["voltage_min", "min"], ["voltage_max", "max"], ["current_min", "min"], ["current_max", "max"], ["temp_min", "min"], ["temp_max", "max"],
    ["delta_mv_min", "min"], ["delta_mv_max", "max"], ["capacity_ah", "last"]],
  inverter: [["covered_s", "sum"], ["pv_wh", "sum"], ["load_wh", "sum"], ["battery_charge_wh", "sum"], ["battery_discharge_wh", "sum"], ["grid_import_est_wh", "sum"], ["pv_counter_wh", "sum"],
    ["load_counter_wh", "sum"], ["pv_counter_gap_wh", "sum"], ["load_counter_gap_wh", "sum"], ["grid_present_s", "sum"]],
  grid: [["covered_s", "sum"], ["import_wh", "sum"], ["export_wh", "sum"], ["estimated_s", "sum"]],
};
/** Where each energy of an answer comes from. */
export const ENERGY_BASIS: Record<EnergyKind, Record<string, "integrated" | "device_counter" | "estimated">> = {
  battery: { charge_wh: "integrated", discharge_wh: "integrated", charge_ah: "integrated", discharge_ah: "integrated" },
  inverter: { pv_wh: "integrated", load_wh: "integrated", battery_charge_wh: "integrated", battery_discharge_wh: "integrated", grid_import_est_wh: "estimated",
    pv_counter_wh: "device_counter", load_counter_wh: "device_counter", pv_counter_gap_wh: "device_counter", load_counter_gap_wh: "device_counter" },
  grid: { import_wh: "integrated", export_wh: "integrated" },
};
/** Figures that say nothing about a sum of several different things (the state of charge of different batteries is not averaged, extremes of one current are not the total's). */
const NOT_IN_TOTAL = new Set(["soc_first", "soc_last", "current_min", "current_max", "capacity_ah"]);

export type Values = Record<string, number | null>;
type Hour = Map<string, number>;
type KeyInfo = { first: number; last: number; serial?: string; units?: string; capacity_ah?: number; /** Since which hour each serial number was heard here. */ serials?: Array<[number, string]> };
type Last = { t: number; v?: number; i?: number; pv?: number; load?: number; battery?: number; grid?: number; power?: number };
type Counter = { t: number; value: number };

export type EnergySubject = { kind: EnergyKind; id: string; first_seen: string; last_seen: string };
export type EnergyBucket = { start: string; end: string; coverage_pct: number; sources: number; sources_expected: number; partial: boolean; values: Values };
export type EnergySeries = { from: string; to: string; coverage_pct: number; partial: boolean; totals: Values; buckets: EnergyBucket[] };
export type EnergyQuery = { kind: EnergyKind; subject: string; step: EnergyStep; from: number; to: number; compare: boolean };
export type EnergyAnswer = EnergySeries & { kind: EnergyKind; subject: string; step: EnergyStep; basis: Record<string, string>; sources: string[]; extras: Values; previous?: EnergySeries };

/** A battery or inverter source that has been heard, for whoever declares the installation. */
export type EnergySource = { kind: "battery" | "inverter"; source: string; serial?: string; first: number; last: number };
export type EnergyCheck = {
  groups: string[]; inverters: string[]; hours_compared: number; group_charge_wh: number; inverter_charge_wh: number; group_discharge_wh: number; inverter_discharge_wh: number;
  verdict: "ok" | "mismatch" | "no_data";
};
export type EnergyPathCheck = { inverter: string; hours_compared: number; hours_disagree: number };
/** What a question reads: the rows of what is added up (by source or by member), what is known of each, and how many are expected in a period. */
type View = { keys: string[]; rows: Map<string, Map<number, Hour>>; info: (key: string) => KeyInfo; total: boolean; expected?: (group: Group) => number; contributed: string[] };

export class EnergyQueryInvalid extends Error {
  constructor(message: string, readonly code: "invalid_query" | "too_many_buckets" | "unknown_subject" = "invalid_query", readonly status: 400 | 404 = 400) { super(message); }
}

export type EnergyHistoryOptions = {
  dir: string;
  /** Years the hours are kept; 0: nothing is recorded. */
  years: number;
  /** A silence longer than this between two readings is a hole: nothing is added for it. */
  maxGapMs: number;
  /** A battery current under this, either way, is rest. */
  idleBelowA: number;
  /** The most bytes the files may take together; the oldest month goes first. */
  maxBytes: number;
  now?: () => number;
  warn?: (message: string) => void;
  /** Who owns what, when the installation has been declared. */
  topology?: TopologyStore;
};

const HOUR_MS = 3_600_000, DAY_MS = 86_400_000, MAX_MODULES = 32, MAX_KEYS = 1024, MAX_BUCKETS = 2000;
/** A source that has not been heard for this long is no longer counted as missing from a total. */
const EXPECTED_FOR_MS = 7 * DAY_MS;
/** No equipment here moves more than this: a counter that jumps by more than it allows is not believed. */
const COUNTER_MAX_W = 100_000;
const COMPLETE_PCT = 95;
const NAME = /^hours-(\d{4}-\d{2})\.jsonl$/;
const KEY = /^(b\/[a-z0-9_-]{1,64}\/[a-z0-9_-]{1,32}(\/\d{1,2})?|i\/[a-z0-9_-]{1,64}\/[a-z0-9_-]{1,32}|g\/[a-z0-9_-]{1,64})$/;
const monthOf = (hour: number): string => new Date(hour * HOUR_MS).toISOString().slice(0, 7);
const round = (value: number, places = 3): number => Math.round(value * 10 ** places) / 10 ** places;
const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const kindOf = (key: string): EnergyKind => (key.startsWith("b/") ? "battery" : key.startsWith("i/") ? "inverter" : "grid");
const mean = (a: number | undefined, b: number | undefined): number | undefined => (a === undefined || b === undefined ? undefined : (a + b) / 2);
/** The serial number a source had in an hour (before the first one heard, the first one). */
function serialAt(info: KeyInfo | undefined, hour: number): string | undefined {
  const trail = info?.serials;
  if (!trail || trail.length === 0) return info?.serial;
  for (let index = trail.length - 1; index >= 0; index -= 1) if (trail[index]![0] <= hour) return trail[index]![1];
  return trail[0]![1];
}
/** A stack read hour is whole when readings covered at least this many of its seconds. */
const WHOLE_HOUR_S = 3240;

function combine(target: Hour, name: string, op: Op, value: number, order: "later" | "earlier" = "later"): void {
  const held = target.get(name);
  if (held === undefined) target.set(name, value);
  else if (op === "sum") target.set(name, held + value);
  else if (op === "min") target.set(name, Math.min(held, value));
  else if (op === "max") target.set(name, Math.max(held, value));
  else if (op === "first") { if (order === "earlier") target.set(name, value); }
  else if (order === "later") target.set(name, value);
}

export class EnergyHistory {
  readonly #options: EnergyHistoryOptions;
  readonly #now: () => number;
  /** The hours still being filled, by "key|hour". */
  readonly #open = new Map<string, Hour>();
  readonly #keys = new Map<string, KeyInfo>();
  readonly #last = new Map<string, Last>();
  readonly #counters = new Map<string, Counter>();
  #failing = false;

  constructor(options: EnergyHistoryOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#load();
  }

  /** The clock the hours are counted with. */
  now(): number { return this.#now(); }
  get years(): number { return this.#options.years; }
  get maxGapS(): number { return Math.round(this.#options.maxGapMs / 1000); }

  /** Takes a real solar message (examples are never given to it). */
  recordSolar(message: SolarMessage): void {
    if (this.#options.years === 0) return;
    if (message.kind === "inverter") { this.#inverter(message); return; }
    const present = message.stack.filter(module => module.present && Number.isInteger(module.n) && module.n >= 1 && module.n <= MAX_MODULES);
    const base = `b/${message.node_id}/${message.device}`;
    for (const module of present) {
      const cells = module.cells_v ?? [];
      this.#battery(`${base}/${module.n}`, {
        voltage: num(module.voltage_v), current: num(module.current_a), soc: num(module.soc_percent), temps: [num(module.temperature_c)],
        delta: cells.length > 1 ? (Math.max(...cells) - Math.min(...cells)) * 1000 : undefined, capacity: num(module.full_capacity_ah), serial: module.serial,
      });
    }
    if (message.modules === 0) return;
    const serials = present.map(module => module.serial ?? "");
    this.#battery(base, {
      voltage: num(message.voltage_v), current: num(message.current_a), soc: num(message.soc_percent), temps: [num(message.temperature_min_c), num(message.temperature_max_c)],
      delta: message.cell_min_v !== undefined && message.cell_max_v !== undefined ? (message.cell_max_v - message.cell_min_v) * 1000 : undefined, capacity: num(message.full_capacity_ah),
      serial: serials.length > 0 && serials.every(serial => serial !== "") ? [...serials].sort().join(",") : undefined,
    });
  }

  /** Takes a message of an electrical node: its channel called `grid` is the meter of the house (positive: bought; negative: fed in). */
  recordElectrical(message: ElectricalMessage, skip: (channel: ElectricalMessage["channels"][number]) => boolean = () => false): void {
    if (this.#options.years === 0) return;
    const channel = message.channels.find(item => item.id === "grid" && item.domain === "ac");
    const power = channel && !skip(channel) ? num(channel.power_w) : undefined;
    if (!channel || power === undefined) return;
    const key = `g/${message.node_id}`;
    if (!this.#see(key)) return;
    this.#stretch(key, { t: this.#now(), power }, (before, after) => {
      const watts = (before.power! + after.power!) / 2;
      return [["covered_s", "sum", 1], ["import_wh", "sum", Math.max(0, watts) / 3600], ["export_wh", "sum", Math.max(0, -watts) / 3600], ["estimated_s", "sum", channel.power_estimated === true ? 1 : 0]];
    });
  }

  /** Writes what is finished, keeps the hours still open, and applies the retention and the size limit. Called now and then and on the way out. */
  flush(): void {
    if (this.#options.years === 0) return;
    const now = this.#now(), current = Math.floor(now / HOUR_MS);
    const lines = new Map<string, string[]>();
    const done: string[] = [];
    for (const [id, hour] of this.#open) {
      const [key, at] = split(id);
      if (at >= current) continue;
      // the next reading still adds the seconds up to the end of the hour of the one before: written now, those seconds would make a second line that replaces the whole hour
      const last = this.#last.get(key);
      if (last && now - last.t <= this.#options.maxGapMs && Math.floor(last.t / HOUR_MS) <= at) continue;
      const file = `hours-${monthOf(at)}.jsonl`;
      (lines.get(file) ?? lines.set(file, []).get(file)!).push(lineOf(key, at, hour));
      done.push(id);
    }
    try {
      fs.mkdirSync(this.#options.dir, { recursive: true });
      for (const [file, rows] of lines) append(path.join(this.#options.dir, file), rows.join("\n") + "\n");
      for (const id of done) this.#open.delete(id);
      this.#checkpoint();
      this.#prune(now);
      this.#failing = false;
    } catch (error) {
      if (!this.#failing) this.#options.warn?.(`the energy history could not be written: ${error instanceof Error ? error.message : "unknown error"}`);
      this.#failing = true;
    }
  }

  /** Everything that has hours: the batteries (stacks and modules), the inverters and the grid meters. */
  subjects(): EnergySubject[] {
    return [...this.#keys.entries()].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })).map(([key, info]) => (
      { kind: kindOf(key), id: key.slice(2), first_seen: new Date(info.first).toISOString(), last_seen: new Date(info.last).toISOString() }));
  }

  /** The bytes the files of finished hours take now. */
  size(): number { return this.#files().reduce((sum, file) => sum + file.bytes, 0); }

  async query(query: EnergyQuery): Promise<EnergyAnswer> {
    const { kind, subject, step } = query;
    const prefix = kind === "battery" ? "b/" : kind === "inverter" ? "i/" : "g/";
    const total = subject === "total";
    const selected = subject.startsWith("@") ? subject.slice(1) : undefined;
    const topology = this.#options.topology;
    if (selected !== undefined) {
      if (kind === "grid") throw new EnergyQueryInvalid("a grid meter belongs to the whole installation: ask it by its node");
      if (selected !== UNASSIGNED && !topology?.epochs().some(epoch => (kind === "battery" ? epoch.groups : epoch.inverters).some(item => item.id === selected))) {
        throw new EnergyQueryInvalid("no group or inverter of the installation has that name", "unknown_subject", 404);
      }
    }
    // an inverter heard by two paths is one machine: its total is composed too once the installation says which paths are whose
    const composed = selected !== undefined || (total && kind === "inverter" && topology !== undefined && !topology.empty);
    // the total of the batteries is the sum of the stacks: their modules are inside them already
    const keys = composed ? [...this.#keys.keys()].filter(key => key.startsWith(prefix))
      : total ? [...this.#keys.keys()].filter(key => key.startsWith(prefix) && (kind !== "battery" || key.split("/").length === 3)) : [`${prefix}${subject}`];
    if (!total && !composed && !this.#keys.has(keys[0]!)) throw new EnergyQueryInvalid("nothing has been recorded for that subject", "unknown_subject", 404);
    this.#range(query.from, query.to);

    const groups = groupsOf(query.from, query.to, step);
    const earlier = query.compare ? groupsBefore(groups[0]!.from, groups.length, step) : [];
    const rows = await this.#read(keys, (earlier[0] ?? groups[0]!).from, groups[groups.length - 1]!.to);
    const view: View = composed ? this.#compose(kind as "battery" | "inverter", selected, keys, rows)
      : { keys, rows, info: key => this.#keys.get(key) ?? { first: 0, last: 0 }, total, contributed: keys };   // a key may be pruned while the files are read
    const series = (list: Group[]): EnergySeries => this.#series(kind, view, list);
    const now = series(groups);
    const answer: EnergyAnswer = { kind, subject, step, basis: ENERGY_BASIS[kind], sources: view.contributed.map(key => key.slice(2)).sort(), ...now, extras: this.#extras(kind, view.contributed, view.total, now) };
    if (query.compare) answer.previous = series(earlier);
    return answer;
  }

  /** The battery and inverter sources that have been heard. */
  sources(): EnergySource[] {
    return [...this.#keys.entries()].filter(([key]) => !key.startsWith("g/")).sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true })).map(([key, info]) => (
      { kind: key.startsWith("b/") ? "battery" as const : "inverter" as const, source: key.slice(2), ...(info.serial !== undefined ? { serial: info.serial } : {}), first: info.first, last: info.last }));
  }

  /**
   * What the inverters say their battery took and gave, against the sum of the groups declared to work with them, over the hours in which all of them were read; and, for an inverter with
   * several paths, the hours in which they tell different figures. Groups that share an inverter are compared together.
   */
  async check(from: number, to: number, tolerance: { pct: number; minWh: number }): Promise<{ from: string; to: string; checks: EnergyCheck[]; paths: EnergyPathCheck[] }> {
    this.#range(from, to);
    const topology = this.#options.topology;
    const keys = [...this.#keys.keys()].filter(key => !key.startsWith("g/"));
    const rows = await this.#read(keys, from, to);
    const hours = new Set<number>();
    for (const map of rows.values()) for (const hour of map.keys()) hours.add(hour);
    const checks = new Map<string, EnergyCheck>(), paths = new Map<string, EnergyPathCheck>();
    for (const epoch of topology?.epochs() ?? []) {
      for (const part of linked(epoch)) {
        const id = `${part.groups.join(",")}|${part.inverters.join(",")}`;
        if (!checks.has(id)) checks.set(id, { ...part, hours_compared: 0, group_charge_wh: 0, inverter_charge_wh: 0, group_discharge_wh: 0, inverter_discharge_wh: 0, verdict: "no_data" });
      }
    }
    for (const hour of [...hours].sort((a, b) => a - b)) {
      const epoch = topology?.at(hour);
      if (!epoch) continue;
      const members = new Map<string, Hour>(), heard = new Map<string, Map<string, Hour>>();
      for (const key of keys) {
        const values = rows.get(key)!.get(hour);
        if (!values) continue;
        const kind = key.startsWith("b/") ? "battery" as const : "inverter" as const;
        const owner = ownerOf(epoch, kind, key.slice(2), serialAt(this.#keys.get(key), hour));
        if (!owner) continue;
        if (kind === "battery") keepBest(members, `${owner.id}|${owner.source}`, values);
        else keepBest(heard.get(owner.id) ?? heard.set(owner.id, new Map()).get(owner.id)!, owner.source, values);
      }
      for (const [id, byPath] of heard) {
        if (byPath.size < 2 || [...byPath.values()].filter(values => (values.get("covered_s") ?? 0) >= WHOLE_HOUR_S).length < 2) continue;
        const entry = paths.get(id) ?? paths.set(id, { inverter: id, hours_compared: 0, hours_disagree: 0 }).get(id)!;
        entry.hours_compared += 1;
        if (pathsDisagree([...byPath.values()])) entry.hours_disagree += 1;
      }
      for (const part of linked(epoch)) {
        const banks = part.groups.flatMap(group => epoch.groups.find(item => item.id === group)!.members.map(member => members.get(`${group}|${member.source}`)));
        const machines = part.inverters.map(inverter => mergePaths(epoch.inverters.find(item => item.id === inverter)!, heard.get(inverter) ?? new Map()));
        // a figure that is missing on either side makes the hour not comparable: a part of a bank is never held against the whole of an inverter
        if (banks.length === 0 || banks.some(values => (values?.get("energy_covered_s") ?? 0) < WHOLE_HOUR_S) || machines.some(values => (values.get("covered_s") ?? 0) < WHOLE_HOUR_S)) continue;
        const entry = checks.get(`${part.groups.join(",")}|${part.inverters.join(",")}`)!;
        entry.hours_compared += 1;
        for (const values of banks) { entry.group_charge_wh += values!.get("charge_wh") ?? 0; entry.group_discharge_wh += values!.get("discharge_wh") ?? 0; }
        for (const values of machines) { entry.inverter_charge_wh += values.get("battery_charge_wh") ?? 0; entry.inverter_discharge_wh += values.get("battery_discharge_wh") ?? 0; }
      }
    }
    const differ = (a: number, b: number): boolean => Math.abs(a - b) > Math.max(tolerance.minWh, (Math.max(a, b) * tolerance.pct) / 100);
    const list = [...checks.values()].map(entry => ({ ...entry,
      group_charge_wh: round(entry.group_charge_wh), inverter_charge_wh: round(entry.inverter_charge_wh), group_discharge_wh: round(entry.group_discharge_wh), inverter_discharge_wh: round(entry.inverter_discharge_wh),
      verdict: entry.hours_compared === 0 ? "no_data" as const : differ(entry.group_charge_wh, entry.inverter_charge_wh) || differ(entry.group_discharge_wh, entry.inverter_discharge_wh) ? "mismatch" as const : "ok" as const }));
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), checks: list, paths: [...paths.values()] };
  }

  /**
   * Everything that is kept, as JSON lines for a copy to be put away: first what the lines mean (the fields of each kind, the sources and the declared installation), then one line per
   * source and hour. An hour that appears twice is the one that covers more.
   */
  async *export(): AsyncGenerator<string> {
    // taken first: an hour that is written out meanwhile appears twice rather than not at all
    const open = [...this.#open].map(([id, hour]) => { const [key, at] = split(id); return `${lineOf(key, at, hour)}\n`; });
    yield `${JSON.stringify({ format: "armor-energy-history", schema: 1, made_at: new Date(this.#now()).toISOString(), fields: Object.fromEntries(ENERGY_KINDS.map(kind => [kind, FIELDS[kind].map(([name]) => name)])),
      keys: Object.fromEntries(this.#keys), topology: this.#options.topology?.export() ?? null })}\n`;
    for (const file of this.#files()) {
      let text: string;
      try { text = await fs.promises.readFile(path.join(this.#options.dir, file.name), "utf8"); } catch { continue; }
      if (text !== "") yield text.endsWith("\n") ? text : `${text}\n`;
    }
    yield* open;
  }

  /** The range of a question has to be one that can be answered. */
  #range(from: number, to: number): void {
    if (!(to > from)) throw new EnergyQueryInvalid("to must be after from");
    if (from < this.#now() - (Math.max(1, this.#options.years) + 1) * 366 * DAY_MS) throw new EnergyQueryInvalid("from is older than what is kept");
    if (to > this.#now() + DAY_MS) throw new EnergyQueryInvalid("to is in the future");
  }

  /**
   * The hours of a battery group, of an inverter, of what nobody owns, or of every inverter once, out of the hours of the sources: each hour goes by what was declared for it.
   */
  #compose(kind: "battery" | "inverter", selected: string | undefined, keys: string[], rows: Map<string, Map<number, Hour>>): View {
    const topology = this.#options.topology;
    const out = new Map<string, Map<number, Hour>>(), infos = new Map<string, KeyInfo>(), contributed = new Set<string>();
    const note = (name: string, hour: number, values: Hour, raw: string[]): void => {
      const held = out.get(name) ?? out.set(name, new Map()).get(name)!;
      const before = held.get(hour);
      if (before && (before.get("covered_s") ?? 0) >= (values.get("covered_s") ?? 0)) return;
      held.set(hour, values);
      const at = hour * HOUR_MS, info = infos.get(name);
      if (info) { info.first = Math.min(info.first, at); info.last = Math.max(info.last, at); }
      else {
        const source = raw.length === 1 && raw[0] === name ? this.#keys.get(name) : undefined;
        const units = raw.map(key => this.#keys.get(key)?.units).find(item => item !== undefined);
        infos.set(name, { first: at, last: at, ...(source?.serial !== undefined ? { serial: source.serial } : {}), ...(units !== undefined ? { units } : {}) });
      }
      for (const key of raw) contributed.add(key);
    };
    const hours = new Set<number>();
    for (const map of rows.values()) for (const hour of map.keys()) hours.add(hour);
    for (const hour of [...hours].sort((a, b) => a - b)) {
      const epoch = topology?.at(hour);
      const owner = (key: string) => ownerOf(epoch, kind, key.slice(2), serialAt(this.#keys.get(key), hour));
      const present = keys.filter(key => rows.get(key)!.has(hour));
      const valuesOfKey = (key: string): Hour => rows.get(key)!.get(hour)!;
      if (kind === "battery" && selected === UNASSIGNED) {
        for (const stack of new Set(present.map(key => key.split("/").slice(0, 3).join("/")))) {
          if (present.includes(stack) && owner(stack)) continue;
          const modules = present.filter(key => key.startsWith(`${stack}/`));
          const loose = modules.filter(key => !owner(key));
          // the whole stack when none of its modules is somebody's; otherwise only the ones left over
          if (loose.length === modules.length && present.includes(stack)) note(stack, hour, valuesOfKey(stack), [stack]);
          else for (const key of loose) note(key, hour, valuesOfKey(key), [key]);
        }
      } else if (kind === "battery") {
        for (const key of present) {
          const found = owner(key);
          if (found && found.id === selected) note(`member/${found.source}`, hour, valuesOfKey(key), [key]);
        }
      } else {
        const machines = new Map<string, { heard: Map<string, Hour>; raw: string[] }>();
        for (const key of present) {
          const found = owner(key);
          if (!found) { if (selected === undefined || selected === UNASSIGNED) note(key, hour, valuesOfKey(key), [key]); continue; }
          if (selected !== undefined && selected !== found.id) continue;
          const machine = machines.get(found.id) ?? machines.set(found.id, { heard: new Map(), raw: [] }).get(found.id)!;
          keepBest(machine.heard, found.source, valuesOfKey(key));
          machine.raw.push(key);
        }
        for (const [id, machine] of machines) note(`@${id}`, hour, mergePaths(epoch!.inverters.find(item => item.id === id)!, machine.heard), machine.raw);
      }
    }
    // how many a period should have heard: the members a group had then, one for an inverter
    const declared = (group: Group): TopologyEpoch | undefined => topology?.at(Math.floor((Math.min(group.to, this.#now()) - 1) / HOUR_MS));
    let expected: View["expected"];
    if (selected !== undefined && selected !== UNASSIGNED) {
      expected = kind === "battery" ? group => declared(group)?.groups.find(item => item.id === selected)?.members.length ?? 0
        : group => (declared(group)?.inverters.some(item => item.id === selected) ? 1 : 0);
    }
    const bank = kind === "battery" && selected !== UNASSIGNED ? [...(topology?.epochs() ?? [])].reverse().map(epoch => epoch.groups.find(item => item.id === selected)).find(item => item !== undefined) : undefined;
    const total = selected === undefined || selected === UNASSIGNED || (bank !== undefined && bank.members.length > 1);
    return { keys: [...out.keys()], rows: out, info: name => infos.get(name) ?? { first: 0, last: 0 }, total, ...(expected ? { expected } : {}), contributed: [...contributed] };
  }

  // ---- recording ------------------------------------------------------------------------------------------------------------------------

  #see(key: string, serial?: string, capacity?: number, units?: string): boolean {
    if (!KEY.test(key)) return false;
    const now = this.#now();
    let info = this.#keys.get(key);
    if (!info) {
      if (this.#keys.size >= MAX_KEYS) return false;
      info = { first: now, last: now };
      this.#keys.set(key, info);
    }
    info.last = Math.max(info.last, now);
    if (serial) {
      info.serial = serial;
      const trail = info.serials ?? (info.serials = []);
      if (trail[trail.length - 1]?.[1] !== serial) {
        trail.push([Math.floor(now / HOUR_MS), serial]);
        if (trail.length > 32) trail.shift();
      }
    }
    if (units) info.units = units;
    if (capacity !== undefined) info.capacity_ah = capacity;
    return true;
  }

  /**
   * Adds the stretch since the reading before to the hours it spans. `per` says what ONE SECOND of the stretch is worth (the average of its two ends); a stretch longer than the
   * gap allowed, or a clock that went back, adds nothing.
   */
  #stretch(key: string, after: Last, per: (before: Last, after: Last) => Array<[string, Op, number]>): void {
    const before = this.#last.get(key);
    this.#last.set(key, after);
    if (!before) return;
    const gap = after.t - before.t;
    if (!(gap > 0) || gap > this.#options.maxGapMs) return;
    const worth = per(before, after);
    for (let from = before.t; from < after.t;) {
      const hour = Math.floor(from / HOUR_MS), to = Math.min(after.t, (hour + 1) * HOUR_MS), seconds = (to - from) / 1000;
      const target = this.#hour(key, hour);
      for (const [name, op, value] of worth) combine(target, name, op, op === "sum" ? value * seconds : value);
      from = to;
    }
  }

  #hour(key: string, hour: number): Hour {
    const id = `${key}|${hour}`;
    let target = this.#open.get(id);
    if (!target) { target = new Map(); this.#open.set(id, target); }
    return target;
  }

  #battery(key: string, reading: { voltage?: number; current?: number; soc?: number; temps: Array<number | undefined>; delta?: number; capacity?: number; serial?: string }): void {
    if (!this.#see(key, reading.serial, reading.capacity)) return;
    const now = this.#now();
    const { voltage, current } = reading;
    if (current === undefined) { this.#last.delete(key); }
    else {
      this.#stretch(key, { t: now, v: voltage, i: current }, (before, after) => {
        const amps = mean(before.i, after.i);
        if (amps === undefined) return [];
        const worth: Array<[string, Op, number]> = [["covered_s", "sum", 1], ["charge_ah", "sum", Math.max(0, amps) / 3600], ["discharge_ah", "sum", Math.max(0, -amps) / 3600],
          [amps > this.#options.idleBelowA ? "charge_s" : amps < -this.#options.idleBelowA ? "discharge_s" : "idle_s", "sum", 1]];
        const volts = mean(before.v, after.v);
        if (volts !== undefined) worth.push(["energy_covered_s", "sum", 1], ["charge_wh", "sum", Math.max(0, volts * amps) / 3600], ["discharge_wh", "sum", Math.max(0, -volts * amps) / 3600]);
        return worth;
      });
    }
    // the extremes are what was read at a moment: they do not need a reading before
    const target = this.#hour(key, Math.floor(now / HOUR_MS));
    const note = (name: string, op: Op, value: number | undefined): void => { if (value !== undefined) combine(target, name, op, value); };
    note("soc_first", "first", reading.soc); note("soc_last", "last", reading.soc);
    note("voltage_min", "min", voltage); note("voltage_max", "max", voltage);
    note("current_min", "min", current); note("current_max", "max", current);
    for (const temperature of reading.temps) { note("temp_min", "min", temperature); note("temp_max", "max", temperature); }
    note("delta_mv_min", "min", reading.delta); note("delta_mv_max", "max", reading.delta);
    note("capacity_ah", "last", reading.capacity);
  }

  #inverter(message: Extract<SolarMessage, { kind: "inverter" }>): void {
    const key = `i/${message.node_id}/${message.device}`;
    const units = (message.units ?? []).map(unit => unit.serial ?? "").filter(serial => serial !== "").sort().join(",");
    if (!this.#see(key, message.serial, undefined, units || undefined)) return;
    const now = this.#now();
    const load = message.total_out_w ?? message.out_w;
    const battery = message.battery_v * message.battery_a;
    const present = message.grid_v > 100;
    // the protocol does not report the grid power: what the load and the charge took that the panels and the battery did not give, while the inverter says it is on the line
    const grid = message.mode === "line" && present ? Math.max(0, message.out_w + battery - message.pv_w) : 0;
    this.#stretch(key, { t: now, pv: message.pv_w, load, battery, grid }, (before, after) => {
      const watts = (before.battery! + after.battery!) / 2;
      return [["covered_s", "sum", 1], ["pv_wh", "sum", Math.max(0, mean(before.pv, after.pv)!) / 3600], ["load_wh", "sum", Math.max(0, mean(before.load, after.load)!) / 3600],
        ["battery_charge_wh", "sum", Math.max(0, watts) / 3600], ["battery_discharge_wh", "sum", Math.max(0, -watts) / 3600], ["grid_import_est_wh", "sum", mean(before.grid, after.grid)! / 3600],
        ["grid_present_s", "sum", present ? 1 : 0]];
    });
    this.#counter(key, "pv", num(message.pv_energy_total_wh), now);
    this.#counter(key, "load", num(message.energy?.load_total_wh), now);
  }

  /** What a counter of the equipment added since it was read before. After a long silence it is real energy but of no known hour: it is kept apart. */
  #counter(key: string, which: "pv" | "load", value: number | undefined, now: number): void {
    if (value === undefined || value < 0) return;
    const id = `${key}|${which}`;
    const before = this.#counters.get(id);
    if (!before) { this.#counters.set(id, { t: now, value }); return; }
    const gap = now - before.t;
    if (gap < 0) { this.#counters.set(id, { t: now, value }); return; }
    // an equipment counts in whole steps, some of a kilowatt-hour: that much is allowed over what the time permits
    const most = (gap / HOUR_MS) * COUNTER_MAX_W + 2000;
    let added: number;
    if (value >= before.value) added = value - before.value;
    else if (value < before.value / 2) added = value;   // it started again from zero: what it has counted since
    else return;   // a little lower than before: not believed, and the earlier reading is kept
    this.#counters.set(id, { t: now, value });
    if (added > most) return;
    const target = this.#hour(key, Math.floor(now / HOUR_MS));
    combine(target, gap <= Math.max(HOUR_MS, this.#options.maxGapMs) ? `${which}_counter_wh` : `${which}_counter_gap_wh`, "sum", added);
  }

  // ---- reading --------------------------------------------------------------------------------------------------------------------------

  /** The hours of the keys asked for, from `from` to `to`, one value per key and hour whatever was written twice. */
  async #read(keys: string[], from: number, to: number): Promise<Map<string, Map<number, Hour>>> {
    const wanted = new Set(keys), first = Math.floor(from / HOUR_MS), end = Math.ceil(to / HOUR_MS);
    const rows = new Map<string, Map<number, Hour>>(keys.map(key => [key, new Map<number, Hour>()]));
    const take = (key: string, hour: number, values: Hour): void => {
      if (hour < first || hour >= end || !wanted.has(key)) return;
      const held = rows.get(key)!.get(hour);
      if (!held || (values.get("covered_s") ?? 0) >= (held.get("covered_s") ?? 0)) rows.get(key)!.set(hour, values);
    };
    for (const file of this.#files()) {
      if (file.month < monthOf(first) || file.month > monthOf(end)) continue;
      let text: string;
      try { text = await fs.promises.readFile(path.join(this.#options.dir, file.name), "utf8"); } catch { continue; }
      for (const line of text.split("\n")) {
        const row = parseLine(line);
        if (row) take(...row);
      }
    }
    for (const [id, values] of this.#open) { const [key, hour] = split(id); take(key, hour, values); }
    return rows;
  }

  #series(kind: EnergyKind, view: View, groups: Group[]): EnergySeries {
    const { keys, total, rows } = view;
    const now = this.#now();
    const fields = FIELDS[kind].filter(([name]) => !(total && NOT_IN_TOTAL.has(name)));
    const whole: Hour = new Map();
    let covered = 0, expectedSeconds = 0;
    const buckets = groups.map(group => {
      const seconds = Math.max(0, (Math.min(group.to, now) - group.from) / 1000);
      const sum: Hour = new Map();
      const heard: string[] = [];
      let bucketCovered = 0, expected = 0;
      const serials = new Set<string>(), units = new Set<string>();
      // the same equipment seen by two paths (two nodes, a node and the Wi-Fi reader) counts once: the path that covered more
      const perKey = keys.map(key => {
        const merged: Hour = new Map();
        for (let hour = Math.floor(group.from / HOUR_MS); hour * HOUR_MS < group.to; hour += 1) {
          const values = rows.get(key)?.get(hour);
          if (values) for (const [name, op] of FIELDS[kind]) { const value = values.get(name); if (value !== undefined) combine(merged, name, op, value); }
        }
        return { key, merged, info: view.info(key) };
      }).sort((a, b) => (b.merged.get("covered_s") ?? 0) - (a.merged.get("covered_s") ?? 0));
      for (const { key, merged, info } of perKey) {
        const identity = total ? info.serial : undefined;
        if (identity !== undefined && serials.has(identity)) continue;
        if (identity !== undefined) serials.add(identity);
        const known = info.first < group.to && info.last >= group.from - EXPECTED_FOR_MS;
        const has = merged.size > 0;
        if (known && seconds > 0) expected += 1;
        if (!has) continue;
        // the ports of a parallel system each say the output of the whole system: it is added once
        if (total && kind === "inverter" && info.units !== undefined) {
          if (units.has(info.units)) { merged.delete("load_wh"); merged.delete("load_counter_wh"); merged.delete("load_counter_gap_wh"); }
          units.add(info.units);
        }
        heard.push(key);
        bucketCovered += Math.min(merged.get("covered_s") ?? 0, seconds);
        for (const [name, op] of fields) { const value = merged.get(name); if (value !== undefined) combine(sum, name, op, value); }
      }
      expected = view.expected ? Math.max(view.expected(group), heard.length) : Math.max(expected, heard.length);
      covered += bucketCovered;
      expectedSeconds += Math.max(expected, 1) * seconds;   // a period nobody was recording in is a hole of the range too
      for (const [name, op] of fields) { const value = sum.get(name); if (value !== undefined) combine(whole, name, op, value); }
      const coverage = expected > 0 && seconds > 0 ? Math.min(100, round((bucketCovered / (expected * seconds)) * 100, 1)) : 0;
      return { start: new Date(group.from).toISOString(), end: new Date(group.to).toISOString(), coverage_pct: coverage, sources: heard.length, sources_expected: expected,
        partial: coverage < COMPLETE_PCT || heard.length < expected, values: valuesOf(fields, sum) };
    });
    const coverage = expectedSeconds > 0 ? Math.min(100, round((covered / expectedSeconds) * 100, 1)) : 0;
    return { from: new Date(groups[0]!.from).toISOString(), to: new Date(groups[groups.length - 1]!.to).toISOString(), coverage_pct: coverage,
      partial: coverage < COMPLETE_PCT || buckets.some(bucket => bucket.sources < bucket.sources_expected), totals: valuesOf(fields, whole), buckets };
  }

  /** Figures worked out over the whole range; null when what they need is not there. All of them are estimates. */
  #extras(kind: EnergyKind, keys: string[], total: boolean, series: EnergySeries): Values {
    const value = (name: string): number | null => series.totals[name] ?? null;
    if (kind === "battery") {
      const out = value("discharge_wh"), into = value("charge_wh"), first = value("soc_first"), last = value("soc_last");
      // the round trip only means something when the battery ends about as charged as it began and the range was really read
      const roundTrip = !total && out !== null && into !== null && into > 100 && first !== null && last !== null && Math.abs(last - first) <= 5 && !series.partial ? round(Math.min(100, (out / into) * 100), 1) : null;
      // one full cycle is one rated capacity taken out
      // a stack and its modules both say a capacity: only one of the two is counted
      // and a battery that was moved to another port is one battery, by its serial number
      const batteries = new Map(keys.filter(key => !keys.includes(key.split("/").slice(0, 3).join("/")) || key.split("/").length === 3).map(key => [this.#keys.get(key)?.serial ?? key, key]));
      const capacities = [...batteries.values()].map(key => this.#keys.get(key)?.capacity_ah);
      const capacity = capacities.length > 0 && capacities.every(item => item !== undefined && item > 0) ? (capacities as number[]).reduce((sum, item) => sum + item, 0) : null;
      const amps = value("discharge_ah");
      return { round_trip_pct: roundTrip, equivalent_cycles: capacity !== null && amps !== null ? round(amps / capacity, 3) : null };
    }
    if (kind === "inverter") {
      const load = value("load_wh"), grid = value("grid_import_est_wh");
      return { self_sufficiency_pct: load !== null && grid !== null && load > 100 ? round(Math.min(100, Math.max(0, (1 - grid / load) * 100)), 1) : null };
    }
    return {};
  }

  // ---- files ----------------------------------------------------------------------------------------------------------------------------

  #files(): Array<{ name: string; month: string; bytes: number }> {
    let names: string[];
    try { names = fs.readdirSync(this.#options.dir); } catch { return []; }
    const files: Array<{ name: string; month: string; bytes: number }> = [];
    for (const name of names) {
      const match = NAME.exec(name);
      if (!match) continue;
      try { files.push({ name, month: match[1]!, bytes: fs.statSync(path.join(this.#options.dir, name)).size }); } catch { /* gone meanwhile */ }
    }
    return files.sort((a, b) => a.month.localeCompare(b.month));
  }

  #prune(now: number): void {
    const oldest = new Date(now);
    oldest.setUTCFullYear(oldest.getUTCFullYear() - this.#options.years);
    const limit = oldest.toISOString().slice(0, 7);
    const kept = this.#files().filter(file => {
      if (file.month >= limit) return true;
      fs.rmSync(path.join(this.#options.dir, file.name), { force: true });
      return false;
    });
    let total = kept.reduce((sum, file) => sum + file.bytes, 0);
    // the month being written is never taken away
    for (const file of kept.slice(0, -1)) {
      if (total <= this.#options.maxBytes) break;
      fs.rmSync(path.join(this.#options.dir, file.name), { force: true });
      total -= file.bytes;
    }
    for (const [key, info] of this.#keys) if (info.last < oldest.getTime()) this.#keys.delete(key);
  }

  #checkpoint(): void {
    const file = path.join(this.#options.dir, "open.json");
    const temporary = `${file}.${process.pid}.tmp`;
    keepBackup(file);
    const open = [...this.#open].map(([id, hour]) => { const [key, at] = split(id); return lineOf(key, at, hour); });
    fs.writeFileSync(temporary, JSON.stringify({ schema: 1, keys: Object.fromEntries(this.#keys), counters: Object.fromEntries(this.#counters), open }), { encoding: "utf8", mode: 0o600 });
    durableRename(temporary, file);
  }

  #load(): void {
    if (this.#options.years === 0) return;
    type Checkpoint = { schema?: unknown; keys?: unknown; counters?: unknown; open?: unknown };
    const read = (name: string): Checkpoint | undefined => {
      try { const value = JSON.parse(fs.readFileSync(path.join(this.#options.dir, name), "utf8")) as Checkpoint; return value?.schema === 1 ? value : undefined; } catch { return undefined; }
    };
    const file = read("open.json") ?? read("open.json.bak");
    if (!file) { this.#rebuild(); return; }
    for (const [key, info] of Object.entries((file.keys ?? {}) as Record<string, Partial<KeyInfo> | null>)) {
      if (!KEY.test(key) || num(info?.first) === undefined || num(info?.last) === undefined || this.#keys.size >= MAX_KEYS) continue;
      const trail = Array.isArray(info!.serials) ? info!.serials.filter(item => Array.isArray(item) && Number.isInteger(item[0]) && typeof item[1] === "string").slice(-32) : [];
      this.#keys.set(key, { first: info!.first!, last: info!.last!, ...(trail.length > 0 ? { serials: trail } : {}), ...(typeof info!.serial === "string" ? { serial: info!.serial } : {}), ...(typeof info!.units === "string" ? { units: info!.units } : {}), ...(num(info!.capacity_ah) !== undefined ? { capacity_ah: info!.capacity_ah } : {}) });
    }
    for (const [id, counter] of Object.entries((file.counters ?? {}) as Record<string, Partial<Counter> | null>)) {
      if (num(counter?.t) !== undefined && num(counter?.value) !== undefined) this.#counters.set(id, { t: counter!.t!, value: counter!.value! });
    }
    for (const line of Array.isArray(file.open) ? file.open : []) {
      const row = typeof line === "string" ? parseLine(line) : undefined;
      if (row) this.#open.set(`${row[0]}|${row[1]}`, row[2]);
    }
  }

  /** The list of what has hours, read back from the files when the checkpoint is lost: the history is not left unreachable. */
  #rebuild(): void {
    for (const file of this.#files()) {
      let text: string;
      try { text = fs.readFileSync(path.join(this.#options.dir, file.name), "utf8"); } catch { continue; }
      for (const line of text.split("\n")) {
        const row = parseLine(line);
        if (!row) continue;
        const at = row[1] * HOUR_MS, info = this.#keys.get(row[0]);
        if (info) { info.first = Math.min(info.first, at); info.last = Math.max(info.last, at); }
        else if (this.#keys.size < MAX_KEYS) this.#keys.set(row[0], { first: at, last: at });
      }
    }
  }
}

/** Keeps for a name the hour that covered more. */
function keepBest(map: Map<string, Hour>, name: string, values: Hour): void {
  const held = map.get(name);
  if (!held || (values.get("covered_s") ?? 0) > (held.get("covered_s") ?? 0)) map.set(name, values);
}

/** The groups and the inverters of an epoch that work together: groups that share an inverter go in one. A group with no inverter has nothing to be held against. */
function linked(epoch: TopologyEpoch): Array<{ groups: string[]; inverters: string[] }> {
  let parts: Array<{ groups: string[]; inverters: string[] }> = [];
  for (const group of epoch.groups) {
    if (group.inverters.length === 0) continue;
    const shared = parts.filter(part => part.inverters.some(id => group.inverters.includes(id)));
    parts = [...parts.filter(part => !shared.includes(part)), { groups: [...shared.flatMap(part => part.groups), group.id].sort(), inverters: [...new Set([...shared.flatMap(part => part.inverters), ...group.inverters])].sort() }];
  }
  return parts;
}

const split = (id: string): [string, number] => { const at = id.lastIndexOf("|"); return [id.slice(0, at), Number(id.slice(at + 1))]; };

/** One hour of one key as a line: [key, hour since 1970, the values in the order of FIELDS (null: not said)]. */
function lineOf(key: string, hour: number, values: Hour): string {
  const list = FIELDS[kindOf(key)].map(([name]) => { const value = values.get(name); return value === undefined ? null : round(value); });
  while (list.length > 0 && list[list.length - 1] === null) list.pop();
  return JSON.stringify([key, hour, list]);
}

function parseLine(line: string): [string, number, Hour] | undefined {
  if (!line) return undefined;
  try {
    const row = JSON.parse(line) as unknown;
    if (!Array.isArray(row) || row.length !== 3 || typeof row[0] !== "string" || !KEY.test(row[0]) || !Number.isInteger(row[1]) || !Array.isArray(row[2])) return undefined;
    const values: Hour = new Map();
    FIELDS[kindOf(row[0])].forEach(([name], index) => { const value = num((row[2] as unknown[])[index]); if (value !== undefined) values.set(name, value); });
    return [row[0], row[1] as number, values];
  } catch { return undefined; }
}

/** Appends whole lines; a line that a power cut left half written is closed first, so that it spoils only itself. */
function append(file: string, text: string): void {
  let torn = false;
  try {
    const descriptor = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(descriptor).size, last = Buffer.alloc(1);
      if (size > 0) { fs.readSync(descriptor, last, 0, 1, size - 1); torn = last[0] !== 10; }
    } finally { fs.closeSync(descriptor); }
  } catch { /* a new file */ }
  fs.appendFileSync(file, torn ? `\n${text}` : text, { encoding: "utf8", mode: 0o600 });
}

/** The values of a bucket: every field of the kind except the covered seconds; null when no reading said it (never a zero that nobody measured). */
function valuesOf(fields: ReadonlyArray<readonly [string, Op]>, sum: Hour): Values {
  const out: Values = {};
  const covered = (sum.get("covered_s") ?? 0) > 0;
  for (const [name, op] of fields) {
    const value = sum.get(name);
    // a sum over readings that were there and added nothing is a real zero; a counter is only there when the equipment has one
    const zero = value === undefined && op === "sum" && covered && !name.includes("counter") && !name.endsWith("_wh") && !name.endsWith("_ah");
    out[name] = value === undefined ? (zero ? 0 : null) : round(value);
  }
  return out;
}

// ---- periods -----------------------------------------------------------------------------------------------------------------------------

type Group = { from: number; to: number };

/** The name of the period an hour belongs to, in the time zone of the installation: hours by themselves, blocks of six hours and days of the calendar, weeks from Monday, months. */
function labelOf(hour: number, step: EnergyStep): string {
  if (step === "1h") return String(hour);
  const ms = hour * HOUR_MS, day = dayOf(ms);
  if (step === "6h") return `${day}/${Math.floor(secondOfDay(ms) / 21_600)}`;
  if (step === "24h") return day;
  if (step === "month") return day.slice(0, 7);
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

/** The first hour of the period an hour belongs to. */
function startOf(hour: number, step: EnergyStep): number {
  const label = labelOf(hour, step);
  let first = hour;
  while (labelOf(first - 1, step) === label) first -= 1;
  return first;
}

/** The whole periods that touch [from, to): the first and the last are not cut. */
export function groupsOf(from: number, to: number, step: EnergyStep): Group[] {
  const shortest = { "1h": 1, "6h": 5, "24h": 23, "7d": 167, month: 671 }[step];
  if ((to - from) / HOUR_MS / shortest > MAX_BUCKETS + 1) throw new EnergyQueryInvalid(`more than ${MAX_BUCKETS} periods: choose a longer step or a shorter range`, "too_many_buckets");
  const groups: Group[] = [];
  let hour = startOf(Math.floor(from / HOUR_MS), step);
  while (hour * HOUR_MS < to) {
    const label = labelOf(hour, step);
    let end = hour + 1;
    while (labelOf(end, step) === label) end += 1;
    groups.push({ from: hour * HOUR_MS, to: end * HOUR_MS });
    hour = end;
  }
  if (groups.length > MAX_BUCKETS) throw new EnergyQueryInvalid(`more than ${MAX_BUCKETS} periods: choose a longer step or a shorter range`, "too_many_buckets");
  return groups;
}

/** The `count` periods just before `from` (the start of a period). */
function groupsBefore(from: number, count: number, step: EnergyStep): Group[] {
  const groups: Group[] = [];
  let end = from;
  for (let index = 0; index < count; index += 1) {
    const start = startOf(end / HOUR_MS - 1, step) * HOUR_MS;
    groups.unshift({ from: start, to: end });
    end = start;
  }
  return groups;
}

/** An answer as CSV: one line per period; an empty cell is a figure nobody reported, which is not a zero. */
export function energyCsv(answer: EnergyAnswer): string {
  const names = Object.keys(answer.totals);
  const lines = [["start", "end", "coverage_pct", "partial", "sources", "sources_expected", ...names].join(",")];
  for (const bucket of answer.buckets) lines.push([bucket.start, bucket.end, bucket.coverage_pct, bucket.partial, bucket.sources, bucket.sources_expected, ...names.map(name => bucket.values[name] ?? "")].join(","));
  return `${lines.join("\r\n")}\r\n`;
}
