/**
 * What a small wall screen reads of the solar equipment (GET /api/v1/panel/solar and below): the same field names as GET /api/v1/solar, kept well under what the reader of a node takes
 * (64 KB, 4096 values): a list of devices with their main figures, then one device at a time with everything it tells (serial numbers only while panel.solar_serials is on), and a history
 * of a few points.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D). GPL-3.0-or-later.
 */
import type { SolarDeviceView, SolarSample } from "./solar.js";
import { averageSteps } from "./history.js";

/** The most devices a list names; the screen is told how many it does not see. */
export const PANEL_MAX_DEVICES = 32;
/** The most points of a history of up to a day. */
export const PANEL_HISTORY_POINTS = 96;
/** The most points of a longer history (seven days of hours are 168, thirty days of four hours 180). */
export const PANEL_HISTORY_LONG_POINTS = 192;
/** The most minutes of history a screen may ask for (thirty days, what the server keeps of five-minute averages). */
export const PANEL_HISTORY_MINUTES = 43_200;

const BATTERY_SUMMARY = ["kind", "model", "state", "alarm", "protecting", "modules", "soc_percent", "voltage_v", "current_a", "power_w", "capacity_ah", "full_capacity_ah", "energy_kwh",
  "temperature_min_c", "temperature_max_c", "cell_min_v", "cell_max_v", "balancing", "modules_absent", "manufacturer", "manufacturer_source", "bms_system", "mix_notes", "chemistry", "nominal_v", "cell_limits"] as const;
// The list carries what the view of the system draws (load, panels by input, grid and battery, each with W, V, A and Hz when the inverter tells them), so it never waits for the detail.
const INVERTER_SUMMARY = ["kind", "mode", "reported_mode", "grid_v", "grid_hz", "grid_a", "grid_w", "grid_direction", "out_w", "out_v", "out_hz", "out_a", "load_percent", "battery_v", "battery_a", "battery_w", "battery_percent",
  "pv_w", "pv_v", "pv_a", "pv_a_source", "pv2_v", "pv2_a", "pv2_w", "pv3_v", "pv3_a", "pv3_w", "heatsink_c", "warnings", "manufacturer", "manufacturer_source", "energy", "pv_energy_total_wh", "not_reported"] as const;
// What one device adds to its figures of the list when it is asked on its own.
const BATTERY_DETAIL = [...BATTERY_SUMMARY, "cycles", "health_percent", "charge_mos", "discharge_mos"] as const;
const INVERTER_DETAIL = [...INVERTER_SUMMARY, "out_va", "bus_v", "total_out_w", "total_out_va", "total_load_percent",
  "total_charging_a", "ac_charging", "pv_charging", "load_on", "warnings_known", "firmware", "ratings", "defaults", "options_on", "options_off", "charge_current_options_a",
  "ac_charge_current_options_a", "bms", "clamped", "phases"] as const;
// A list of what is given, not of what is left out: a field added to the reading never reaches a wall screen by itself. The serial number is private and is added only on purpose.
const MODULE_FIELDS = ["n", "console_port", "present", "model", "state", "voltage_v", "current_a", "temperature_c", "soc_percent", "cells_v", "temperatures_c", "capacity_ah", "full_capacity_ah", "cycles",
  "health_percent", "counters", "manufacturer", "manufacturer_source", "flags", "cells_unread", "cells_balancing", "left_out", "absent", "board_version", "main_soft_version", "soft_version",
  "board", "chip", "specification", "boot_version", "comm_version", "release_date", "cell_count", "max_charge_a", "max_discharge_a", "console_baud", "soh_counts", "soh_abnormal",
  "last_event", "temperature_low_c", "temperature_high_c", "temperature_sensors", "cells_coulomb_percent", "hardware", "manufacture_date", "battery_time", "cells_capacity_mah"] as const;
/** The most entries of the event logs a wall screen is given. */
const PANEL_MAX_EVENTS = 12;
/** What an answer of one device must stay under, with room for the totals around it. */
const PANEL_MAX_BYTES = 56_000, PANEL_MAX_VALUES = 3_800;
const values = (value: unknown): number => 1 + (typeof value === "object" && value !== null ? Object.values(value).reduce((sum: number, item) => sum + values(item), 0) : 0);
/** The most states of one module a wall screen is given (an answer must stay under its limit of values). */
const PANEL_MAX_FLAGS = 8;

const pick = (source: object, fields: readonly string[]): Record<string, unknown> => {
  const from = source as Record<string, unknown>;
  return Object.fromEntries(fields.filter(field => from[field] !== undefined).map(field => [field, from[field]]));
};

export type PanelSolarDevice = { node_id: string; device: string; kind: "inverter" | "battery"; stale: boolean; example: boolean; received_at: string; name?: string;
  registration?: { model: string; connection: string; protocol?: string }; reading: Record<string, unknown>; day_cells?: unknown; events?: unknown[] };

function entry(view: SolarDeviceView, reading: Record<string, unknown>, name: string | undefined): PanelSolarDevice {
  return { node_id: view.node_id, device: view.device, kind: view.kind, stale: view.stale, example: view.example, received_at: view.received_at, ...(name ? { name } : {}), reading };
}

/** The list: every device with its own figures and none of the modules. */
export function panelDevices(views: readonly SolarDeviceView[], nameOf: (node: string, device: string) => string | undefined): { devices: PanelSolarDevice[]; omitted: number } {
  const devices = views.slice(0, PANEL_MAX_DEVICES).map(view => entry(view, pick(view.reading, view.kind === "battery" ? BATTERY_SUMMARY : INVERTER_SUMMARY), nameOf(view.node_id, view.device)));
  return { devices, omitted: Math.max(0, views.length - PANEL_MAX_DEVICES) };
}

export type PanelDeviceOptions = { serials?: boolean; moduleSerials?: boolean; registration?: { model: string; connection: string; protocol?: string } };

/** One device with everything it tells: a battery with its modules, cells and versions, an inverter with all its figures. Serial numbers only when asked for (panel.solar_serials). */
export function panelDevice(view: SolarDeviceView, name: string | undefined, options: PanelDeviceOptions = {}): PanelSolarDevice {
  const serialOf = (source: object, out: Record<string, unknown>): Record<string, unknown> => {
    const serial = (source as Record<string, unknown>).serial;
    if (options.serials && serial !== undefined) out.serial = serial;
    return out;
  };
  const registration = options.registration ? { registration: { model: options.registration.model, connection: options.registration.connection, ...(options.registration.protocol ? { protocol: options.registration.protocol } : {}) } } : {};
  if (view.reading.kind !== "battery") {
    const reading = serialOf(view.reading, pick(view.reading, INVERTER_DETAIL));
    const units = view.reading.units;
    if (units) reading.units = units.map(unit => serialOf(unit, pick(unit, ["unit", "mode", "fault_code", "grid_v", "out_v", "out_va", "out_w", "load_percent", "battery_v", "battery_percent", "pv_v", "charging_a"])));
    return { ...entry(view, reading, name), ...registration };
  }
  const stack = view.reading.stack.slice(0, 16).map(module => {
    // a screen that may order a battery is given the serial number of each module, so that it does not have to be typed (moduleSerials)
    const out = options.moduleSerials && !options.serials ? (() => { const kept = pick(module, MODULE_FIELDS); const serial = (module as Record<string, unknown>).serial; if (serial !== undefined) kept.serial = serial; return kept; })() : serialOf(module, pick(module, MODULE_FIELDS));
    if (module.flags) out.flags = module.flags.slice(0, PANEL_MAX_FLAGS);
    return out;
  });
  const device: PanelSolarDevice = { ...entry(view, { ...pick(view.reading, BATTERY_DETAIL), stack }, name), ...registration,
    ...(view.day_cells ? { day_cells: view.day_cells } : {}), ...(view.events ? { events: view.events.slice(0, PANEL_MAX_EVENTS) } : {}) };
  // a very full stack: what can be read elsewhere goes first, so that the figures and the cells always arrive
  const tooBig = (): boolean => JSON.stringify(device).length > PANEL_MAX_BYTES || values(device) > PANEL_MAX_VALUES;
  if (tooBig()) delete device.events;
  if (tooBig()) delete device.day_cells;
  if (tooBig()) for (const module of stack) delete module.last_event;
  if (tooBig()) for (const module of stack) delete module.counters;
  return device;
}

/**
 * The history a screen is given: up to a day, at most 96 points; longer, at most 192. Past those, every point is the mean of an equal step of the window (step_s), so peaks and dips are not lost
 * by chance; and when the answer would pass what the reader of a screen takes, the steps are made longer.
 */
export function panelHistory(samples: readonly SolarSample[], minutes: number, now: number): { samples: SolarSample[]; step_s?: number } {
  let most = minutes <= 1440 ? PANEL_HISTORY_POINTS : PANEL_HISTORY_LONG_POINTS;
  for (;;) {
    const result = averageSteps(samples, minutes, most, now) as { samples: SolarSample[]; step_s?: number };
    if (most <= 24 || (JSON.stringify(result.samples).length <= PANEL_MAX_BYTES && values(result.samples) <= PANEL_MAX_VALUES)) return result;
    most = Math.floor(most / 2);
  }
}

/** At most `most` samples, evenly spread, the newest always among them. */
export function thinHistory(samples: readonly SolarSample[], most: number = PANEL_HISTORY_POINTS): SolarSample[] {
  if (samples.length <= most) return [...samples];
  const step = samples.length / most;
  return Array.from({ length: most }, (_, index) => samples[Math.min(samples.length - 1, Math.floor((index + 1) * step) - 1)]);
}

/** The most battery notices a wall screen is given; it is told how many it does not see. */
export const PANEL_MAX_NOTICES = 32;
const SEVERITY_ORDER: Readonly<Record<string, number>> = { critical: 0, high: 1, warning: 2 };

export type PanelSolarNotice = { id: string; code: string; severity: string; level?: number; source: { type: string; id: string }; module?: number; raised_at: string; acknowledged: boolean; quiet: "new" | "known" | "silenced" };

/**
 * The open battery alarms for a wall screen (GET /api/v1/panel/solar/notices): only what a screen draws, read only. `views` are the alarms as a client reads them (see BatteryNotices.view), so
 * `quiet` is the one the notice settings decided; an alarm without it (the mode "classic") is announced as any alarm and is given as "new". An alarm whose cause has ended is not an open notice.
 * The most serious first, then the newest.
 */
export function panelNotices(views: ReadonlyArray<{ id: string; code: string; severity: string; level?: number; source: { type: string; id: string }; raised_at: string; acknowledged_at?: string; cleared_at?: string; detail?: Record<string, string | number | boolean>; quiet?: "new" | "known" | "silenced" }>, isBattery: (code: string) => boolean): { notices: PanelSolarNotice[]; count: number; omitted: number } {
  const open = views.filter(view => isBattery(view.code) && view.source.type === "solar" && view.cleared_at === undefined)
    .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3) || (a.raised_at < b.raised_at ? 1 : a.raised_at > b.raised_at ? -1 : 0));
  const notices = open.slice(0, PANEL_MAX_NOTICES).map((view): PanelSolarNotice => {
    const module = view.detail?.module;
    return { id: view.id, code: view.code, severity: view.severity, ...(view.level === undefined ? {} : { level: view.level }), source: { type: view.source.type, id: view.source.id },
      ...(typeof module === "number" && Number.isInteger(module) && module >= 1 && module <= 32 ? { module } : {}), raised_at: view.raised_at, acknowledged: view.acknowledged_at !== undefined, quiet: view.quiet ?? "new" };
  });
  return { notices, count: open.length, omitted: open.length - notices.length };
}
