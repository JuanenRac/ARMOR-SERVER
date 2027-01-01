/**
 * Solar inverters and batteries as gateway nodes report them (armor/solar/{node_id}/{device}/state): the strict parsers of the two
 * messages, and the store that keeps the latest reading of every device, a short history of a few numbers, and the sums Studio shows.
 * The parsers implement ARMOR-COMMON's solar_inverter and solar_battery schemas exactly (tests/conformance.test.ts runs the shared vectors).
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import type * as Generated from "./armor-contracts.js";
import { CellExtremes, type CellsFile, type DayCells } from "./solar_cells.js";
import { SolarEventLog, type EventsFile, type LoggedEvent } from "./solar_events.js";
import { checkAgainstContract, finite, integer, onlyKnown, record } from "./contracts.js";
import { CoarseTier, type Sample } from "./history.js";
import { dayOf } from "./day.js";
import { refresh, sweepStale } from "./staleness.js";
import { countable, inverterLoad, stackCapacity, weightedSoc } from "./solar_totals.js";

/** The shapes of the solar messages are the ones ARMOR-COMMON generates from its schemas. */
export type SolarInverter = Generated.SolarInverter;
export type SolarRatings = Generated.SolarInverterRatings;
export type SolarUnit = Generated.SolarInverterUnits;
export type SolarModule = Generated.SolarModule;
export type SolarEvent = Generated.SolarModuleLastEvent;
export type SolarBattery = Generated.SolarBattery;
export type SolarMode = SolarUnit["mode"];
export const SOLAR_MODES: readonly SolarMode[] = ["power_on", "standby", "line", "battery", "fault", "power_saving", "shutdown", "unknown"];
const EVENT_TEXTS = ["base_state", "voltage_state", "current_state", "temperature_state", "coulomb_state", "power_events", "battery_events", "system_fault"] as const;
export function parseSolarEvent(value: unknown, where: string): SolarEvent {
  const event = record(value, where);
  onlyKnown(event, ["index", "time", "voltage_v", "current_a", "temperature_c", "percent", ...EVENT_TEXTS], where);
  if (!integer(event.index) || event.index < 0 || event.index > 1_000_000) throw new Error(`invalid ${where}.index`);
  const text = (item: unknown): item is string => typeof item === "string" && Array.from(item).length >= 1 && Array.from(item).length <= 40;
  if (!text(event.time)) throw new Error(`invalid ${where}.time`);
  if ("voltage_v" in event && !inRange(event.voltage_v, 0, 1000)) throw new Error(`invalid ${where}.voltage_v`);
  if ("current_a" in event && !inRange(event.current_a, -1000, 1000)) throw new Error(`invalid ${where}.current_a`);
  if ("temperature_c" in event && !inRange(event.temperature_c, -50, 200)) throw new Error(`invalid ${where}.temperature_c`);
  if ("percent" in event && (!integer(event.percent) || event.percent < 0 || event.percent > 100)) throw new Error(`invalid ${where}.percent`);
  for (const key of EVENT_TEXTS) if (key in event && !text(event[key])) throw new Error(`invalid ${where}.${key}`);
  return event as unknown as SolarEvent;
}

/** The counters of protections and errors: when one goes up it is told (the others are only shown). The names are the ones the solar node sends. */
export const SEVERE_COUNTERS: ReadonlySet<string> = new Set([
  "lifealarm_times", "bat_ov_times", "bat_hv_times", "bat_uv_times", "input_ov_times", "pwr_ov_times", "pwr_hv_times", "pwr_uv_times", "coc_times", "coc2_times", "doc_times", "doc2_times",
  "sc_times", "cot_times", "dot_times", "bmicerr_times", "system_error_times",
]);
export type SolarMessage = SolarInverter | SolarBattery;

const deviceName = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const INVERTER_KEYS = ["kind", "node_id", "device", "timestamp_ms", "mode", "grid_v", "grid_hz", "out_v", "out_hz", "out_va", "out_w", "load_percent", "battery_v", "battery_a", "battery_percent",
  "pv_v", "pv_a", "pv_w", "heatsink_c", "ac_charging", "pv_charging", "load_on", "warnings"] as const;
const INVERTER_OPTIONAL_KEYS = ["phases", "warnings_known", "bus_v", "pv2_v", "pv2_a", "pv2_w", "total_out_w", "total_out_va", "total_load_percent", "total_charging_a", "units", "serial", "firmware", "pv_energy_total_wh", "ratings", "clamped", "manufacturer", "manufacturer_source", "energy", "options_on", "options_off", "defaults", "charge_current_options_a", "ac_charge_current_options_a", "bms", "reported_mode", "out_a", "grid_a", "grid_w", "grid_direction", "battery_w", "pv_a_source", "pv3_v", "pv3_a", "pv3_w", "not_reported"] as const;
const ENERGY_KEYS = ["day", "pv_today_wh", "pv_month_wh", "pv_year_wh", "load_today_wh", "load_month_wh", "load_year_wh", "load_total_wh"] as const;
const INVERTER_BMS_KEYS = ["connected", "soc_percent", "force_charge", "stop_discharge", "stop_charge", "bulk_v", "float_v", "cutoff_v", "max_charge_a", "max_discharge_a"] as const;
const BMS_SYSTEM_KEYS = ["modules_total", "modules_present", "modules_sleep", "soc_percent", "health_percent", "remaining_ah", "full_capacity_ah", "charge_voltage_v", "discharge_voltage_v", "charge_current_a", "discharge_current_a", "charge_allowed", "discharge_allowed", "force_charge"] as const;
const RATINGS_RANGES: Record<string, readonly [number, number]> = {
  grid_rating_v: [0, 600], out_rating_v: [0, 600], out_rating_hz: [0, 100], out_rating_va: [0, 1_000_000], out_rating_w: [0, 1_000_000], battery_rating_v: [0, 600], battery_recharge_v: [0, 600],
  battery_under_v: [0, 600], battery_bulk_v: [0, 600], battery_float_v: [0, 600], max_charge_a: [0, 2000], max_ac_charge_a: [0, 2000],
};
const RATINGS_CHOICES: Record<string, readonly string[]> = {
  battery_type: ["agm", "flooded", "user"], input_range: ["appliance", "ups"], output_priority: ["utility_first", "solar_first", "sbu"], charger_priority: ["utility_first", "solar_first", "solar_and_utility", "solar_only"],
};
const UNIT_KEYS = ["unit", "serial", "mode", "fault_code", "grid_v", "out_v", "out_va", "out_w", "load_percent", "battery_v", "battery_percent", "pv_v", "charging_a"] as const;
const inRange = (value: unknown, low: number, high: number): value is number => finite(value) && value >= low && value <= high;

/** The objects inside a message never carry a field the contract does not define, even when the server reads a node's message forgivingly: they are refused before the generated reader looks at the rest. */
function onlyKnownIn(value: unknown, allowed: readonly string[], what: string): void {
  if (value && typeof value === "object" && !Array.isArray(value)) onlyKnown(value as Record<string, unknown>, allowed, what);
}

export function parseSolarInverter(value: unknown): SolarInverter {
  const body = record(value, "inverter");
  onlyKnown(body, [...INVERTER_KEYS, ...INVERTER_OPTIONAL_KEYS], "inverter");
  onlyKnownIn(body.ratings, [...Object.keys(RATINGS_RANGES), ...Object.keys(RATINGS_CHOICES)], "ratings");
  onlyKnownIn(body.defaults, [...Object.keys(RATINGS_RANGES), ...Object.keys(RATINGS_CHOICES)], "defaults");
  onlyKnownIn(body.energy, ENERGY_KEYS, "energy");
  onlyKnownIn(body.bms, INVERTER_BMS_KEYS, "bms");
  if (Array.isArray(body.phases)) body.phases.forEach((phase, index) => onlyKnownIn(phase, ["n", "voltage_v", "current_a", "va"], `phase ${index}`));
  if (Array.isArray(body.units)) body.units.forEach((unit, index) => onlyKnownIn(unit, UNIT_KEYS, `unit ${index}`));
  checkAgainstContract("solar_inverter", body);
  return body as unknown as SolarInverter;
}

const MODULE_KEYS = ["n", "console_port", "present", "voltage_v", "current_a", "temperature_c", "soc_percent", "state", "cells_v", "temperatures_c", "capacity_ah", "full_capacity_ah", "cycles", "health_percent", "counters", "model", "board_version", "main_soft_version", "soft_version", "cell_count", "max_charge_a", "max_discharge_a", "console_baud", "soh_counts", "soh_abnormal", "last_event", "serial", "board", "chip", "specification", "boot_version", "comm_version", "release_date",
  "manufacturer", "manufacturer_source", "flags", "cells_unread", "cells_balancing", "left_out", "absent", "temperature_low_c", "temperature_high_c", "temperature_sensors", "cells_coulomb_percent", "hardware", "manufacture_date", "battery_time", "cells_capacity_mah"];
const SENSOR_KEYS = ["kind", "label", "c", "state"] as const;
const HARDWARE_KEYS = ["source", "year", "plant", "revision", "board", "cells_series", "family", "part"] as const;

export function parseSolarBattery(value: unknown): SolarBattery {
  const body = record(value, "battery");
  onlyKnown(body, ["chemistry", "nominal_v", "cell_limits", "kind", "node_id", "device", "timestamp_ms", "modules", "stack", "state", "voltage_v", "current_a", "temperature_min_c", "temperature_max_c", "cell_min_v", "cell_max_v", "soc_percent", "alarm", "model", "capacity_ah", "full_capacity_ah", "energy_kwh", "cycles", "health_percent", "power_w", "balancing", "protecting", "modules_absent", "charge_mos", "discharge_mos", "manufacturer", "manufacturer_source", "bms_system", "mix_notes"], "battery");
  onlyKnownIn(body.bms_system, BMS_SYSTEM_KEYS, "bms_system");
  onlyKnownIn(body.cell_limits, ["low_alarm_v", "low_warn_v", "high_warn_v", "high_alarm_v"], "cell_limits");
  if (Array.isArray(body.stack)) body.stack.forEach((module, index) => {
    onlyKnownIn(module, MODULE_KEYS, `module ${index}`);
    const flags = (module as Record<string, unknown> | null)?.flags;
    if (Array.isArray(flags)) flags.forEach(flag => onlyKnownIn(flag, ["column", "word", "cell"], `module ${index} state`));
    const sensors = (module as Record<string, unknown> | null)?.temperature_sensors;
    if (Array.isArray(sensors)) sensors.forEach((sensor, at) => onlyKnownIn(sensor, SENSOR_KEYS, `module ${index} sensor ${at}`));
    onlyKnownIn((module as Record<string, unknown> | null)?.hardware, HARDWARE_KEYS, `module ${index} hardware`);
    if (module && typeof module === "object" && "last_event" in module) parseSolarEvent((module as Record<string, unknown>).last_event, `module ${index}.last_event`);
  });
  checkAgainstContract("solar_battery", body);
  return body as unknown as SolarBattery;
}

export type SolarSystemSummary = Generated.SolarSystem;
const SYSTEM_KEYS = ["kind", "node_id", "timestamp_ms", "inverters", "batteries", "pv_w", "load_w", "soc_percent", "balance_w", "alerts"] as const;
/** The summary a solar gateway node publishes to armor/solar/{node_id}/system: its totals and the alerts it raised on its own (solar_system.schema.json). */
export function parseSolarSystem(value: unknown): SolarSystemSummary {
  const body = record(value, "solar system");
  onlyKnown(body, SYSTEM_KEYS, "solar system");
  if (Array.isArray(body.alerts)) body.alerts.forEach((alert, index) => onlyKnownIn(alert, ["code", "device"], `alert ${index}`));
  checkAgainstContract("solar_system", body);
  return body as unknown as SolarSystemSummary;
}

/** armor/solar/{node_id}/system as the node id, or undefined when the topic is not one. */
export function solarSystemTopic(topic: string): string | undefined {
  const parts = topic.split("/");
  if (parts.length !== 4 || parts[0] !== "armor" || parts[1] !== "solar" || parts[3] !== "system") return undefined;
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(parts[2]) ? parts[2] : undefined;
}

/** A solar message of either kind; the payload's own `kind` picks the parser. */
export function parseSolarMessage(value: unknown): SolarMessage {
  const body = record(value, "solar message");
  if (body.kind === "inverter") return parseSolarInverter(body);
  if (body.kind === "battery") return parseSolarBattery(body);
  throw new Error("kind must be inverter or battery");
}

/** armor/solar/{node_id}/{device}/state as [node_id, device], or undefined when the topic is not one. */
export function solarTopic(topic: string): [string, string] | undefined {
  const parts = topic.split("/");
  if (parts.length !== 5 || parts[0] !== "armor" || parts[1] !== "solar" || parts[4] !== "state") return undefined;
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(parts[2]) && deviceName.test(parts[3]) ? [parts[2], parts[3]] : undefined;
}

// ---- the store --------------------------------------------------------------------------------------------------------------------------

export type SolarSystemView = { node_id: string; summary: SolarSystemSummary; received_at: string; stale: boolean };
export type SolarDeviceView = { node_id: string; device: string; kind: "inverter" | "battery"; reading: SolarMessage; received_at: string; stale: boolean; example: boolean; /** Battery only: the extremes of the cells today, per module. */ day_cells?: DayCells; /** Battery only: the newest entries of the modules' event logs the node has read, newest first. */ events?: LoggedEvent[] };
export type SolarTotals = {
  inverters: number; batteries: number; stale: number;
  /** Power from the panels and drawn by the load, in watts, summed over the inverters that are not stale. */
  pv_w: number; load_w: number;
  /** The grid power the inverters report themselves (positive while taking from the grid), summed; null when none reports it. Never an estimate. */
  grid_w: number | null;
  /** Battery power in watts: positive while charging (the stacks' own figures when there are any, else the inverters'); null when nothing reports it. */
  battery_w: number | null;
  /** State of charge in percent, each stack weighted by what it holds; null when nothing reports it. */
  soc_percent: number | null;
  /** What the battery stacks hold: remaining and full capacity in ampere-hours and the energy left in kilowatt-hours (null when no stack says). */
  capacity_ah: number | null; full_capacity_ah: number | null; energy_kwh: number | null;
  /** Whether any inverter sees the grid. */
  grid_present: boolean;
  /** The mode of the first inverter that is not stale, or null. */
  mode: SolarMode | null;
};
export type SolarSample = { t: number } & Record<string, number | string>;
/** What one local day added up to, in watt-hours: the panels, the load, and the battery taking charge or giving it (read from the battery stacks, and from the inverters as a second opinion). */
export type EnergyDay = { pv: number; load: number; bin: number; bout: number; ibin: number; ibout: number };
export type SolarEnergyDay = { date: string; pv_kwh: number; load_kwh: number; battery_in_kwh: number; battery_out_kwh: number };
/** What is kept of the history of the devices and of the energy between runs. */
export type SolarHistoryFile = { devices: Record<string, { samples: SolarSample[]; coarse: SolarSample[] }>; energy: Record<string, EnergyDay>; cells?: CellsFile; events?: EventsFile };
const KEEP_ENERGY_DAYS = 400, MAX_ENERGY_GAP_MS = 120_000;
const dateOf = (ms: number): string => dayOf(ms);

export type SolarStoreOptions = {
  /** The plausible range of a cell and the gap that wants two readings (see solar_cells.ts). */
  cellRules?: () => import("./solar_cells.js").CellRules;
  now?: () => number;
  /** A device that has not reported for this long is stale. */
  staleAfterMs?: number;
  /** At most one sample of history per device in this time. */
  sampleEveryMs?: number;
  /** How many samples of history a device keeps (2880 at 30 s is a day). */
  keepSamples?: number;
  maxDevices?: number;
  /** Told when a message is accepted, and when a device goes stale or comes back. */
  onMessage?: (message: SolarMessage) => void;
  onStale?: (node: string, device: string, stale: boolean) => void;
};

type Entry = { reading: SolarMessage; receivedAtMs: number; stale: boolean; samples: SolarSample[]; coarse: CoarseTier; lastSampleMs: number; example: boolean };

const round = (value: number, places = 1): number => Math.round(value * 10 ** places) / 10 ** places;

export class SolarStore {
  readonly #entries = new Map<string, Entry>();
  /** History read from the file before the device has reported again: it is given to the device when it does. */
  readonly #pending = new Map<string, { samples: SolarSample[]; coarse: SolarSample[] }>();
  readonly #energy = new Map<string, EnergyDay>();
  readonly #cells: CellExtremes;
  readonly #events = new SolarEventLog();
  /** The newest summary of every solar node (armor/solar/{node}/system), with when it came. */
  readonly #systems = new Map<string, { summary: SolarSystemSummary; receivedAtMs: number }>();
  readonly #options: Required<Pick<SolarStoreOptions, "now" | "staleAfterMs" | "sampleEveryMs" | "keepSamples" | "maxDevices">> & SolarStoreOptions;

  constructor(options: SolarStoreOptions = {}) {
    this.#cells = new CellExtremes(options.cellRules ? { rules: options.cellRules } : {});
    // an option given as undefined (a test that leaves the clock alone) means the default
    this.#options = {
      ...options, now: options.now ?? (() => Date.now()), staleAfterMs: options.staleAfterMs ?? 120_000, sampleEveryMs: options.sampleEveryMs ?? 30_000,
      keepSamples: options.keepSamples ?? 2880, maxDevices: options.maxDevices ?? 64,
    };
  }

  /**
   * Keep a message. Refuses (throws) a new device when the store is full, so a broker full of noise cannot grow it without limit.
   * An `example` reading (made by the server to try the menus) is marked as such, raises no alarm and gives way to the first real one.
   */
  ingest(message: SolarMessage, options: { example?: boolean } = {}): void {
    const key = `${message.node_id}/${message.device}`;
    const now = this.#options.now();
    let entry = this.#entries.get(key);
    if (!entry) {
      if (this.#entries.size >= this.#options.maxDevices) throw new Error("too many solar devices");
      entry = { reading: message, receivedAtMs: now, stale: false, samples: [], coarse: new CoarseTier(), lastSampleMs: 0, example: options.example === true };
      const kept = this.#pending.get(key);
      if (kept && options.example !== true) { entry.samples = kept.samples; entry.coarse.load(kept.coarse); this.#pending.delete(key); }
      this.#entries.set(key, entry);
    }
    const wasStale = entry.stale;
    if (options.example !== true && !entry.example && !wasStale) this.#addEnergy(message, now - entry.receivedAtMs, now);
    const modeChanged = entry.reading.kind === "inverter" && message.kind === "inverter" && entry.reading.mode !== message.mode;
    if (entry.example && options.example !== true) { entry.samples = []; entry.coarse = new CoarseTier(); entry.lastSampleMs = 0; }   // the first real reading replaces the example, history included
    entry.example = options.example === true;
    entry.reading = message;
    refresh(entry, now);
    if (modeChanged || now - entry.lastSampleMs >= this.#options.sampleEveryMs) {
      const sample = sampleOf(message, now);
      entry.samples.push(sample);
      if (options.example !== true) entry.coarse.add(sample);
      entry.lastSampleMs = now;
      if (entry.samples.length > this.#options.keepSamples) entry.samples.splice(0, entry.samples.length - this.#options.keepSamples);
    }
    if (options.example === true) return;
    this.#cells.observe(key, message, now);
    this.#events.observe(key, message, now);
    if (wasStale) this.#options.onStale?.(message.node_id, message.device, false);
    this.#options.onMessage?.(message);
  }

  /** Keep the summary a solar node published (its totals and its own alerts). At most `maxDevices` nodes. */
  ingestSystem(summary: SolarSystemSummary): void {
    if (!this.#systems.has(summary.node_id) && this.#systems.size >= this.#options.maxDevices) throw new Error("too many solar nodes");
    this.#systems.set(summary.node_id, { summary, receivedAtMs: this.#options.now() });
  }

  /** The newest summary of every solar node, by node id; stale when it is older than the staleness of a device. */
  systems(): SolarSystemView[] {
    const now = this.#options.now();
    return [...this.#systems.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([node, kept]) => ({
      node_id: node, summary: kept.summary, received_at: new Date(kept.receivedAtMs).toISOString(), stale: now - kept.receivedAtMs > this.#options.staleAfterMs,
    }));
  }

  /**
   * Take away the example readings (the made-up ones that try the menus), of one device or of all of them, so that the device waits for its first real reading. A device that reports for real is never touched.
   * Returns how many went.
   */
  removeExamples(node?: string, device?: string): number {
    let removed = 0;
    for (const entry of [...this.#entries.values()]) {
      if (!entry.example) continue;
      if (node !== undefined && (entry.reading.node_id !== node || entry.reading.device !== device)) continue;
      if (this.remove(entry.reading.node_id, entry.reading.device)) removed += 1;
    }
    return removed;
  }

  /** Starts today's extremes of the cells of a battery again. */
  resetDayCells(node: string, device: string): boolean { return this.#cells.reset(`${node}/${device}`, this.#options.now()); }

  /** Forget a device (its reading and its history). */
  remove(node: string, device: string): boolean { this.#pending.delete(`${node}/${device}`); this.#cells.forget(`${node}/${device}`); this.#events.forget(`${node}/${device}`); return this.#entries.delete(`${node}/${device}`); }

  /** Forget every device of a gateway, also the history that waits for one that never came back. */
  removeNode(node: string): boolean {
    const keys = [...new Set([...this.#entries.keys(), ...this.#pending.keys()])].filter(key => key.startsWith(`${node}/`));
    for (const key of keys) this.remove(node, key.slice(node.length + 1));
    return keys.length > 0;
  }

  /** Mark the devices that went quiet (and tell), or came back. Called now and then. */
  sweep(): void {
    sweepStale(this.#entries.values(), this.#options.now(), this.#options.staleAfterMs, entry => this.#options.onStale?.(entry.reading.node_id, entry.reading.device, true), entry => entry.example);
  }

  list(): SolarDeviceView[] {
    this.sweep();
    return [...this.#entries.values()].map(entry => ({
      node_id: entry.reading.node_id, device: entry.reading.device, kind: entry.reading.kind, reading: entry.reading,
      received_at: new Date(entry.receivedAtMs).toISOString(), stale: entry.stale, example: entry.example,
      ...(entry.reading.kind === "battery" && !entry.example ? (() => { const day = this.#cells.get(`${entry.reading.node_id}/${entry.reading.device}`, this.#options.now()); return day ? { day_cells: day } : {}; })() : {}),
      ...(entry.reading.kind === "battery" && !entry.example ? (() => { const events = this.#events.list(`${entry.reading.node_id}/${entry.reading.device}`); return events.length > 0 ? { events } : {}; })() : {}),
    })).sort((a, b) => (a.kind === b.kind ? `${a.node_id}/${a.device}`.localeCompare(`${b.node_id}/${b.device}`) : a.kind === "inverter" ? -1 : 1));
  }

  totals(): SolarTotals {
    this.sweep();
    let pv = 0, load = 0, inverters = 0, batteries = 0, stale = 0, gridPower = 0, gridCount = 0;
    let stackPower = 0, stackCount = 0, inverterPower = 0, inverterCount = 0;
    let capacity: number | null = null, full: number | null = null, energy: number | null = null;
    const socStacks: Array<{ soc: number; full_capacity_ah: number | null; modules: number }> = [], socInverters: number[] = [];
    const parallelUnits = new Set<string>();
    let grid = false;
    let mode: SolarMode | null = null;
    for (const entry of countable([...this.#entries.values()])) {
      if (entry.stale) { stale += 1; }
      const reading = entry.reading;
      if (reading.kind === "inverter") {
        inverters += 1;
        if (entry.stale) continue;
        const missing = new Set<string>(reading.not_reported ?? []);
        if (!missing.has("pv_w")) pv += reading.pv_w;
        if (!missing.has("out_w")) load += inverterLoad(reading, parallelUnits);
        if (reading.grid_w !== undefined) { gridPower += reading.grid_w; gridCount += 1; }
        if (reading.battery_w !== undefined) { inverterPower += reading.battery_w; inverterCount += 1; }
        else if (!missing.has("battery_v") && !missing.has("battery_a")) { inverterPower += reading.battery_v * reading.battery_a; inverterCount += 1; }
        if (!missing.has("battery_percent")) socInverters.push(reading.battery_percent);
        if (reading.grid_v > 100) grid = true;
        if (mode === null) mode = reading.mode;
      } else {
        batteries += 1;
        if (entry.stale || reading.modules === 0) continue;
        if (reading.voltage_v !== undefined && reading.current_a !== undefined) { stackPower += reading.voltage_v * reading.current_a; stackCount += 1; }
        const held = stackCapacity(reading);
        if (reading.soc_percent !== undefined) socStacks.push({ soc: reading.soc_percent, full_capacity_ah: held.full_capacity_ah, modules: reading.stack.filter(module => module.present).length });
        if (held.capacity_ah !== null) capacity = (capacity ?? 0) + held.capacity_ah;
        if (held.full_capacity_ah !== null) full = (full ?? 0) + held.full_capacity_ah;
        if (held.energy_kwh !== null) energy = (energy ?? 0) + held.energy_kwh;
      }
    }
    const soc = socStacks.length ? weightedSoc(socStacks) : socInverters.length ? Math.round(socInverters.reduce((sum, value) => sum + value, 0) / socInverters.length) : null;
    return {
      inverters, batteries, stale, pv_w: round(pv, 0), load_w: round(load, 0), grid_w: gridCount > 0 ? round(gridPower, 0) : null,
      battery_w: stackCount > 0 ? round(stackPower, 0) : inverterCount > 0 ? round(inverterPower, 0) : null,
      soc_percent: soc,
      capacity_ah: capacity === null ? null : round(capacity, 1), full_capacity_ah: full === null ? null : round(full, 1), energy_kwh: energy === null ? null : round(energy, 2),
      grid_present: grid, mode,
    };
  }

  /** The recent samples of one device, oldest first; `minutes` bounds how far back. Past a day the five-minute averages answer. */
  history(node: string, device: string, minutes: number): { kind: "inverter" | "battery"; samples: SolarSample[] } | undefined {
    const entry = this.#entries.get(`${node}/${device}`);
    if (!entry) return undefined;
    const since = this.#options.now() - minutes * 60_000;
    return { kind: entry.reading.kind, samples: (minutes > 1440 ? entry.coarse.all() : entry.samples).filter(sample => sample.t >= since) };
  }

  /** Adds what the last stretch of time was worth (the reading times the time since the one before, when that was not long ago) to the day it belongs to. */
  #addEnergy(message: SolarMessage, gapMs: number, now: number): void {
    if (!(gapMs > 0) || gapMs > MAX_ENERGY_GAP_MS) return;
    const date = dateOf(now);
    let day = this.#energy.get(date);
    if (!day) {
      day = { pv: 0, load: 0, bin: 0, bout: 0, ibin: 0, ibout: 0 };
      this.#energy.set(date, day);
      const keep = [...this.#energy.keys()].sort();
      for (const old of keep.slice(0, Math.max(0, keep.length - KEEP_ENERGY_DAYS))) this.#energy.delete(old);
    }
    const hours = gapMs / 3_600_000;
    if (message.kind === "inverter") {
      const missing = new Set<string>(message.not_reported ?? []);
      if (!missing.has("pv_w")) day.pv += Math.max(0, message.pv_w) * hours;
      // The same figure the totals use: the port of a parallel system says the output of all of it, and it is added once however many ports report it.
      if ((message.total_out_w !== undefined || !missing.has("out_w")) && this.#countsLoad(message, now)) day.load += Math.max(0, message.total_out_w ?? message.out_w) * hours;
      const battery = message.battery_w ?? (missing.has("battery_v") || missing.has("battery_a") ? 0 : message.battery_v * message.battery_a);
      if (battery > 0) day.ibin += battery * hours; else day.ibout += -battery * hours;
    } else if (message.voltage_v !== undefined && message.current_a !== undefined) {
      const power = message.voltage_v * message.current_a;
      if (power > 0) day.bin += power * hours; else day.bout += -power * hours;
    }
  }

  /** Whether this port is the one that adds the load of its system: of the ports that report the same units (by serial number) and are alive, the first by name. */
  #countsLoad(reading: SolarInverter, now: number): boolean {
    const serialsOf = (item: SolarInverter): string[] => (item.units ?? []).map(unit => unit.serial).filter((serial): serial is string => typeof serial === "string" && serial !== "");
    const mine = new Set(serialsOf(reading)), key = `${reading.node_id}/${reading.device}`;
    return ![...this.#entries].some(([other, entry]) => other < key && !entry.example && entry.reading.kind === "inverter" && now - entry.receivedAtMs <= this.#options.staleAfterMs && serialsOf(entry.reading).some(serial => mine.has(serial)));
  }

  /** The energy of each of the last `days` days (today included), oldest first; the battery's figures come from the stacks when there are any and from the inverters otherwise. */
  energy(days: number): SolarEnergyDay[] {
    const kwh = (wh: number): number => Math.round(wh) / 1000;
    return [...this.#energy.entries()].sort(([a], [b]) => a.localeCompare(b)).slice(-Math.max(1, days)).map(([date, day]) => {
      const stacks = day.bin + day.bout > 0;
      return { date, pv_kwh: kwh(day.pv), load_kwh: kwh(day.load), battery_in_kwh: kwh(stacks ? day.bin : day.ibin), battery_out_kwh: kwh(stacks ? day.bout : day.ibout) };
    });
  }

  /** What has to be kept between runs: the history of every device (real ones only) and the energy of the days. */
  exportHistory(): SolarHistoryFile {
    const devices: SolarHistoryFile["devices"] = {};
    for (const [key, entry] of this.#entries) if (!entry.example) devices[key] = { samples: entry.samples, coarse: entry.coarse.all() };
    for (const [key, kept] of this.#pending) if (!(key in devices)) devices[key] = kept;
    return { devices, energy: Object.fromEntries(this.#energy), cells: this.#cells.export(), events: this.#events.export() };
  }

  /** Takes back what `exportHistory` made. It only gives the history to devices as they report again. */
  importHistory(file: SolarHistoryFile | undefined): void {
    if (!file || typeof file !== "object") return;
    this.#cells.import(file.cells);
    this.#events.import(file.events);
    const good = (list: unknown): SolarSample[] => (Array.isArray(list) ? list.filter((s): s is SolarSample => typeof s === "object" && s !== null && finite((s as { t?: unknown }).t)) : []);
    for (const [key, value] of Object.entries(file.devices ?? {})) {
      if (!/^[a-z0-9_-]+\/[a-z0-9_-]+$/.test(key) || this.#pending.size >= this.#options.maxDevices) continue;
      this.#pending.set(key, { samples: good(value?.samples).slice(-this.#options.keepSamples), coarse: good(value?.coarse) });
    }
    for (const [date, day] of Object.entries(file.energy ?? {})) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || typeof day !== "object" || day === null) continue;
      const read = (value: unknown): number => (finite(value) && value >= 0 ? value : 0);
      this.#energy.set(date, { pv: read(day.pv), load: read(day.load), bin: read(day.bin), bout: read(day.bout), ibin: read(day.ibin), ibout: read(day.ibout) });
    }
  }
}

/** The numbers of an inverter that are worth a curve: the panels, the load, the battery and both AC sides. */
export const INVERTER_CURVES = ["pv_w", "pv_v", "pv_a", "pv2_w", "pv3_w", "out_w", "out_v", "out_hz", "out_a", "load_percent", "battery_v", "battery_a", "battery_w", "battery_percent", "grid_v", "grid_hz", "grid_a", "grid_w", "heatsink_c"] as const;

/** The few numbers of a message that are worth a curve. */
function sampleOf(message: SolarMessage, t: number): Sample {
  if (message.kind === "inverter") {
    // what the equipment did not report is left out of the curve, never drawn as 0
    const missing = new Set<string>(message.not_reported ?? []);
    const sample: SolarSample = { t, mode: message.mode };
    for (const key of INVERTER_CURVES) {
      const value = message[key];
      if (typeof value === "number" && !missing.has(key)) sample[key] = value;
    }
    return sample;
  }
  const sample: SolarSample = { t, modules: message.modules };
  for (const key of ["soc_percent", "voltage_v", "current_a", "temperature_min_c", "temperature_max_c", "cell_min_v", "cell_max_v", "energy_kwh", "power_w"] as const) if (message[key] !== undefined) sample[key] = message[key] as number;
  return sample;
}

// A list that misses a value of the generated type, or holds one it does not have, stops the build here.
type Exactly<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const listsMatchContract: [Exactly<SolarMode, (typeof SOLAR_MODES)[number]>] = [true];
void listsMatchContract;
