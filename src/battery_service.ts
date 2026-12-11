/**
 * The battery service mode: a group of batteries (a battery port of a solar node) is put in service while a module is taken away for a while, for good, replaced or added. Nothing is
 * sent to a battery: the mode only says, to the node, the screen, this server and the apps, what is being done, so that a group that does not report is not taken for broken.
 * Off unless the security option solar.service is on; the node and the broker have to allow it too. The node keeps the live state (it says it on armor/solar/{node}/service/session);
 * this server gives the orders, follows the answers and keeps the BOOK OF BATTERIES by serial number: the history of each module (put in, taken out, retired, replaced). The book
 * changes only when a session is closed or the owner answers; a serial is never registered by itself. A module that is taken out is retired, never deleted.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D). GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { SolarServiceCommand, SolarServiceResult, SolarServiceState } from "./armor-contracts.js";
import { checkMessage } from "./armor-parsers.js";
import type { AuditLog } from "./audit.js";
import { durableRename, keepBackup, readKept } from "./durable.js";

export class BatteryServiceError extends Error {
  busy_by?: string;
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

/** The order of the phases: the same table as ARMOR-COMMON's service_phases.json (a test compares them when the repository is next to this one). */
export const SERVICE_TRANSITIONS: Readonly<Record<SolarServiceState["phase"], readonly SolarServiceState["phase"][]>> = {
  preparing: ["group_off", "cancelled"],
  group_off: ["removed", "cancelled"],
  removed: ["rewired", "group_on", "cancelled"],
  rewired: ["removed", "group_on", "cancelled"],
  group_on: ["verifying", "cancelled"],
  verifying: ["closed", "awaiting_answer", "group_off", "cancelled"],
  awaiting_answer: ["verifying", "closed", "group_off", "cancelled"],
  closed: [],
  cancelled: [],
};

type Op = SolarServiceCommand["op"];

export interface ServiceOrder {
  id: string; node: string; device: string; op: Op; session_id: string;
  state: "waiting" | "accepted" | "refused" | "no_answer";
  refusal?: string; busy_by?: string; at_ms: number; by: string;
}

export interface ServiceSession {
  node: string; device: string; session_id: string; case: SolarServiceState["case"]; phase: SolarServiceState["phase"];
  group_data: SolarServiceState["group_data"]; blind_from?: number; elapsed_s: number; expected_s?: number; overdue: boolean; question: SolarServiceState["question"];
  outcome?: SolarServiceState["outcome"]; by?: string; at_ms: number;
  /** Where it was opened (the screen of the node when nobody here asked for it). */
  origin?: SolarServiceState["origin"];
  /** The difference of voltage the node measured between the module and the group, and whether it is over the threshold (service.max_voltage_delta_mv): it only warns. */
  voltage_delta_mv?: number; voltage_over?: boolean;
  /** Seconds past the time the owner gave. The reminder every hour is for the screens: this server raises no alarm and sends no notification for it. */
  overdue_s?: number;
  /** The session was opened and perhaps ended on the node without this server (a screen with no network): what the node said when it was heard again is in the book. */
  reconciled?: boolean;
  /** The serial of the module the session is about and where its history is: the link to the book of batteries (`GET /api/v1/solar/batteries?serial=`). */
  battery?: string; book?: string;
}

/** Who gives the order: an operator may open and close the sessions that take nothing away for good; to retire a battery (the cases long and swap) an administrator is needed. */
export type ServiceRole = "admin" | "operator";

export interface BookEvent {
  kind: "installed" | "service_start" | "service_end" | "replaced_by" | "replaces" | "retired" | "reinstated" | "moved" | "note";
  at_ms: number; by?: string; node?: string; device?: string; position?: number; reason?: string; other_serial?: string;
}

export interface BookEntry {
  serial: string; brand?: string; model?: string; status: "installed" | "in_service" | "retired";
  node?: string; device?: string; position?: number; cycles?: number; health_percent?: number; events: BookEvent[];
}

export interface BookStore { load(): BookEntry[]; save(entries: BookEntry[]): void }

/** The book in a file of the data folder, written so that a power cut cannot leave it empty (see durable.ts). */
export function fileBookStore(file: string): BookStore {
  return {
    load: () => {
      const kept = readKept(file);
      return Array.isArray(kept?.batteries) ? (kept?.batteries as BookEntry[]) : [];
    },
    save: entries => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ batteries: entries }, null, 1));
      keepBackup(file);
      durableRename(temporary, file);
    },
  };
}

export interface BatteryServiceOptions {
  enabled: () => boolean;
  /** Whether a battery group of that name of that node is reporting. */
  known: (node: string, device: string) => boolean;
  publish: (topic: string, payload: string) => void;
  sign?: (command: Record<string, unknown>) => string;
  audit: AuditLog;
  now?: () => number;
  store?: BookStore;
  /** service.max_voltage_delta_mv: above this difference of voltage the session is marked (500 by default); it only warns. */
  maxVoltageDeltaMv?: number;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const WAIT_MS = 30_000;
const KEPT_ORDERS = 50;
const KEPT_ENDED = 20;
const KEPT_EVENTS = 500;

export const serviceTopic = (topic: string, leaf: "result" | "session"): string | undefined => {
  const parts = topic.split("/");
  if (parts.length !== 5 || parts[0] !== "armor" || parts[1] !== "solar" || parts[3] !== "service" || parts[4] !== leaf) return undefined;
  return NAME.test(parts[2]) ? parts[2] : undefined;
};

export function parseServiceResult(value: unknown): SolarServiceResult {
  const error = checkMessage("solar_service_result", value);
  if (error) throw new Error(`invalid service result: ${error.message}`);
  const body = value as SolarServiceResult;
  if (body.accepted !== (body.refusal === "none")) throw new Error("the refusal is none exactly when the order was accepted");
  if (body.busy_by !== undefined && body.refusal !== "busy") throw new Error("busy_by goes only with the refusal busy");
  return body;
}

export function parseServiceState(value: unknown): SolarServiceState {
  const error = checkMessage("solar_service_state", value);
  if (error) throw new Error(`invalid service state: ${error.message}`);
  const body = value as SolarServiceState;
  const final = body.phase === "closed" || body.phase === "cancelled";
  if (body.phase === "awaiting_answer" && body.question === "none") throw new Error("a session that waits for an answer says what it asks");
  if (final && body.question !== "none") throw new Error("a session that has ended asks nothing");
  if (body.question === "overdue" && !body.overdue) throw new Error("the question overdue goes with overdue true");
  if ((body.phase === "closed") !== (body.outcome !== undefined)) throw new Error("the outcome is there exactly when the session is closed");
  if ((body.group_data === "partial") !== (body.blind_from !== undefined)) throw new Error("blind_from is there exactly when the group is partly read");
  if (body.phase === "group_off" && body.group_data === "reading") throw new Error("a group that is switched off does not report");
  return body;
}

/** What each op carries beyond the common fields. */
const OP_FIELDS: Record<Op, { need: string[]; may: string[] }> = {
  start: { need: ["case", "expected_minutes"], may: ["origin", "battery", "position", "bridge"] },
  step: { need: ["to"], may: [] },
  answer: { need: ["answer"], may: ["serial", "serial_source"] },
  extend: { need: ["add_minutes"], may: [] },
  close: { need: [], may: ["reason"] },
  cancel: { need: [], may: ["reason"] },
};
const OPS = Object.keys(OP_FIELDS);

export class BatteryService {
  #orders: ServiceOrder[] = [];
  #sessions = new Map<string, ServiceSession>();       // by node/device: the latest state of a session, open or ended
  #expected = new Map<string, { battery?: string; position?: number; case: SolarServiceState["case"]; confirmed?: string }>();   // by session id: what the owner said
  #stamp = new Map<string, number>();                  // the time the node put on the latest state it said, by node/device: a state that comes late is not taken
  #book: BookEntry[];
  constructor(private readonly options: BatteryServiceOptions) { this.#book = options.store ? options.store.load() : []; }

  get enabled(): boolean { return this.options.enabled(); }
  #now(): number { return (this.options.now ?? Date.now)(); }
  static #key(node: string, device: string): string { return `${node}/${device}`; }

  #expire(): void {
    for (const order of this.#orders) if (order.state === "waiting" && this.#now() - order.at_ms >= WAIT_MS) order.state = "no_answer";
  }

  /** The open sessions first, then the latest ended ones. */
  sessions(): ServiceSession[] {
    const all = [...this.#sessions.values()].map(item => ({ ...item }));
    const open = all.filter(item => item.phase !== "closed" && item.phase !== "cancelled");
    const ended = all.filter(item => item.phase === "closed" || item.phase === "cancelled").sort((a, b) => b.at_ms - a.at_ms).slice(0, KEPT_ENDED);
    return [...open, ...ended];
  }
  orders(): ServiceOrder[] { this.#expire(); return this.#orders.map(order => ({ ...order })); }
  book(): BookEntry[] { return this.#book.map(entry => ({ ...entry, events: entry.events.map(event => ({ ...event })) })).sort((a, b) => (b.events.at(-1)?.at_ms ?? 0) - (a.events.at(-1)?.at_ms ?? 0)); }
  #open(node: string, device: string): ServiceSession | undefined {
    const session = this.#sessions.get(BatteryService.#key(node, device));
    return session && session.phase !== "closed" && session.phase !== "cancelled" ? session : undefined;
  }

  /** The open session of a group, if there is one. While it is, nothing is written to the batteries of the group and the faults it seems to have are not raised. */
  openSession(node: string, device: string): ServiceSession | undefined { const open = this.#open(node, device); return open ? { ...open } : undefined; }
  /** The groups of a node that have an open session (only while the mode is on). */
  openDevices(node: string): string[] {
    if (!this.enabled) return [];
    return [...this.#sessions.values()].filter(item => item.node === node && item.phase !== "closed" && item.phase !== "cancelled").map(item => item.device);
  }
  get maxVoltageDeltaMv(): number { return this.options.maxVoltageDeltaMv ?? 500; }

  send(actor: string, input: Record<string, unknown>, role: ServiceRole = "admin"): ServiceOrder {
    const { node, device, op } = input;
    const denied = (code: string, message: string, status: number, extra?: { busy_by?: string }): BatteryServiceError => {
      this.options.audit.record({ action: "battery_service.request", outcome: "denied", actor, target: `${String(node).slice(0, 64)}/${String(device).slice(0, 64)}`, detail: `${String(op).slice(0, 16)} ${code}` });
      return Object.assign(new BatteryServiceError(code, message, status), extra ?? {});
    };
    if (!this.enabled) throw denied("service_disabled", "the battery service mode is not turned on", 403);
    if (typeof node !== "string" || !NAME.test(node) || typeof device !== "string" || !NAME.test(device)) throw denied("invalid_request", "that is not the name of a node and a battery group", 400);
    if (typeof op !== "string" || !OPS.includes(op)) throw denied("invalid_request", "that is not an order of the service mode", 400);
    const rules = OP_FIELDS[op as Op];
    const common = new Set(["node", "device", "op", "session_id", "by"]);
    for (const field of rules.need) if (input[field] === undefined) throw denied("invalid_request", `the order ${op} needs ${field}`, 400);
    for (const field of Object.keys(input)) if (!common.has(field) && !rules.need.includes(field) && !rules.may.includes(field)) throw denied("invalid_request", `the order ${op} does not carry ${field}`, 400);
    if (op === "start" && input.case === "add" && input.battery !== undefined) throw denied("invalid_request", "adding a battery takes none: the start carries no battery", 400);
    if (op === "start" && input.case !== "add" && input.battery === undefined) throw denied("invalid_request", `the case ${String(input.case)} needs the battery that is taken`, 400);
    if (op === "answer" && (input.answer === "new_battery") !== (input.serial !== undefined)) throw denied("invalid_request", "the serial goes with the answer new_battery and with no other", 400);
    if (op === "answer" && input.answer === "new_battery" && input.serial_source !== "qr") throw denied("qr_required", "the new battery is registered only from its code read with a camera", 422);
    if (op === "answer" && input.answer !== "new_battery" && input.serial_source !== undefined) throw denied("invalid_request", "the source of the serial goes only with the answer new_battery", 400);
    let sessionId = input.session_id;
    if (op === "start") sessionId = sessionId ?? randomBytes(8).toString("hex");
    if (typeof sessionId !== "string" || !HEX16.test(sessionId)) throw denied("invalid_request", "the session is 16 hexadecimal digits", 400);
    if (!this.options.known(node, device)) throw denied("unknown_device", "no battery group of that name is reporting", 404);
    this.#expire();
    const open = this.#open(node, device);
    // Taking a battery out for good is the administrator's: an operator opens and closes the stops that bring the same battery back, and the addition of one.
    const retires = (value: unknown): boolean => value === "long" || value === "swap";
    if (role !== "admin") {
      if (op === "start" && retires(input.case)) throw denied("administrator_needed", "retiring a battery is for an administrator", 403);
      if (op !== "start" && open && retires(open.case)) throw denied("administrator_needed", "a session that retires a battery is for an administrator", 403);
      if (op === "answer" && input.answer === "leave_retired") throw denied("administrator_needed", "retiring a battery is for an administrator", 403);
    }
    if (op === "start") {
      if (open) throw denied("busy", "that group already has an open session", 409, { busy_by: open.by ?? "" });
    } else {
      if (!open || open.session_id !== sessionId) throw denied("no_session", "that group has no such open session", 404);
      if (op === "step" && !SERVICE_TRANSITIONS[open.phase].includes(input.to as SolarServiceState["phase"])) throw denied("wrong_phase", `a session in ${open.phase} cannot go to ${String(input.to)}`, 409);
    }
    if (this.#orders.some(order => order.state === "waiting" && order.node === node && order.device === device)) throw denied("busy", "an order for that group is still waiting for its answer", 409);
    const id = randomBytes(8).toString("hex");
    const command = { kind: "solar_service_command", node_id: node, timestamp_ms: this.#now(), command_id: id, session_id: sessionId, device, op, by: actor,
      ...Object.fromEntries([...rules.need, ...rules.may].filter(field => input[field] !== undefined).map(field => [field, input[field]])) } as SolarServiceCommand;
    const wrong = checkMessage("solar_service_command", command);
    if (wrong) throw denied("invalid_request", wrong.message, 400);
    const plain = command as unknown as Record<string, unknown>;
    try { this.options.publish(`armor/solar/${node}/service/command`, this.options.sign ? this.options.sign(plain) : JSON.stringify(plain)); }
    catch { throw denied("mqtt_unavailable", "the order could not be sent", 503); }
    if (op === "start") this.#expected.set(sessionId, { battery: command.battery?.serial, position: command.position, case: command.case as SolarServiceState["case"] });
    if (op === "answer" && command.answer === "new_battery") { const wanted = this.#expected.get(sessionId); if (wanted) wanted.confirmed = command.serial; }
    const order: ServiceOrder = { id, node, device, op: op as Op, session_id: sessionId, state: "waiting", at_ms: command.timestamp_ms, by: actor };
    this.#orders = [order, ...this.#orders].slice(0, KEPT_ORDERS);
    this.options.audit.record({ action: "battery_service.sent", outcome: "allowed", actor, target: `${node}/${device}`, detail: `${op}${command.case ? ` ${command.case}` : ""}${command.to ? ` ${command.to}` : ""}${command.answer ? ` ${command.answer}` : ""}` });
    return { ...order };
  }

  handleResult(result: SolarServiceResult, node: string): void {
    this.#expire();
    const order = this.#orders.find(item => item.id === result.command_id && item.node === node && item.device === result.device);
    if (!order || order.state === "accepted" || order.state === "refused") return;
    order.state = result.accepted ? "accepted" : "refused";
    if (!result.accepted) {
      order.refusal = result.refusal;
      if (result.busy_by !== undefined) order.busy_by = result.busy_by;
      // the node did not take it: what the owner said about this session is not true
      const wanted = this.#expected.get(result.session_id);
      if (wanted && result.op === "start") this.#expected.delete(result.session_id);
      if (wanted && result.op === "answer") wanted.confirmed = undefined;
    }
    this.options.audit.record({ action: "battery_service.answer", outcome: result.accepted ? "allowed" : "denied", target: `${node}/${order.device}`, detail: `${result.op} ${result.refusal}` });
  }

  /** The state a node published. Starts and ends are what the book hears; a state of a session nobody here ordered (it was opened on the screen of the node) is taken as it is. */
  handleState(state: SolarServiceState, node: string): void {
    const key = BatteryService.#key(node, state.device);
    const before = this.#sessions.get(key);
    if (before && before.session_id === state.session_id && (this.#stamp.get(key) ?? 0) > state.timestamp_ms) return;   // an old state that came late
    this.#stamp.set(key, state.timestamp_ms);
    const now = this.#now();
    const session: ServiceSession = {
      node, device: state.device, session_id: state.session_id, case: state.case, phase: state.phase, group_data: state.group_data, elapsed_s: state.elapsed_s, overdue: state.overdue, question: state.question, at_ms: now,
      ...(state.origin === undefined ? {} : { origin: state.origin }),
      ...(state.voltage_delta_mv === undefined ? {} : { voltage_delta_mv: state.voltage_delta_mv, voltage_over: Math.abs(state.voltage_delta_mv) > this.maxVoltageDeltaMv }),
      ...(state.overdue && state.expected_s !== undefined && state.elapsed_s > state.expected_s ? { overdue_s: state.elapsed_s - state.expected_s } : {}),
      ...(!before && !this.#expected.has(state.session_id) ? { reconciled: true } : {}),
      ...(state.blind_from === undefined ? {} : { blind_from: state.blind_from }), ...(state.expected_s === undefined ? {} : { expected_s: state.expected_s }),
      ...(state.outcome === undefined ? {} : { outcome: state.outcome }), ...(state.by === undefined ? {} : { by: state.by }),
    };
    this.#sessions.set(key, session);
    const wanted = this.#expected.get(state.session_id) ?? { battery: state.battery?.serial, position: state.position, case: state.case };
    if (wanted.battery) { session.battery = wanted.battery; session.book = `/api/v1/solar/batteries?serial=${encodeURIComponent(wanted.battery)}`; }
    // A session that was ended on the node without this server (the screen has its own switch, service.local): the module that came in is the only serial seen that was not expected.
    if (!wanted.confirmed && (state.outcome === "replaced" || state.outcome === "added") && state.modules_seen) {
      const known = new Set(state.modules_expected ?? []);
      const fresh = state.modules_seen.map(item => item.serial).filter(serial => !known.has(serial) && serial !== wanted.battery);
      if (fresh.length === 1) wanted.confirmed = fresh[0];
    }
    if (state.battery?.serial && wanted.battery === undefined) wanted.battery = state.battery.serial;
    this.#expected.set(state.session_id, wanted);
    const isNew = !before || before.session_id !== state.session_id;
    if (isNew && wanted.battery) this.#event(wanted.battery, { kind: "service_start", at_ms: now, node, device: state.device, ...(state.by ? { by: state.by } : {}), ...(state.position ? { position: state.position } : {}) }, "in_service", { node, device: state.device }, state.battery?.brand);
    if (state.phase === "closed" || state.phase === "cancelled") {
      if (!before || (before.phase !== "closed" && before.phase !== "cancelled") || before.session_id !== state.session_id) this.#end(state, wanted, node, now);
      this.#expected.delete(state.session_id);
    }
  }

  #entry(serial: string, brand?: string): BookEntry {
    let entry = this.#book.find(item => item.serial === serial);
    if (!entry) { entry = { serial, status: "installed", events: [] }; this.#book.push(entry); }
    if (brand && !entry.brand) entry.brand = brand;
    return entry;
  }

  #event(serial: string, event: BookEvent, status: BookEntry["status"] | undefined, where: { node?: string; device?: string; position?: number } | undefined, brand?: string): void {
    const entry = this.#entry(serial, brand);
    entry.events = [...entry.events, event].slice(-KEPT_EVENTS);
    if (status) entry.status = status;
    if (where) { if (where.node !== undefined) entry.node = where.node; if (where.device !== undefined) entry.device = where.device; if (where.position !== undefined) entry.position = where.position; }
    this.#save();
  }

  #end(state: SolarServiceState, wanted: { battery?: string; position?: number; confirmed?: string }, node: string, now: number): void {
    const base = { at_ms: now, node, device: state.device, ...(state.by ? { by: state.by } : {}) };
    const old = wanted.battery;
    if (state.phase === "cancelled") {
      if (old) this.#event(old, { kind: "service_end", ...base, reason: "cancelled" }, "installed", undefined);
      return;
    }
    const reason = state.reason;
    if (state.outcome === "reinstated" && old) this.#event(old, { kind: "reinstated", ...base, ...(wanted.position ? { position: wanted.position } : {}) }, "installed", { node, device: state.device });
    else if (state.outcome === "retired" && old) this.#event(old, { kind: "retired", ...base, ...(reason ? { reason } : {}) }, "retired", undefined);
    else if (state.outcome === "replaced") {
      if (old) this.#event(old, { kind: "retired", ...base, ...(reason ? { reason } : {}), ...(wanted.confirmed ? { other_serial: wanted.confirmed } : {}) }, "retired", undefined);
      if (old) this.#event(old, { kind: "replaced_by", ...base, ...(wanted.confirmed ? { other_serial: wanted.confirmed } : {}) }, undefined, undefined);
      if (wanted.confirmed) this.#event(wanted.confirmed, { kind: "installed", ...base, ...(wanted.position ? { position: wanted.position } : {}), ...(old ? { other_serial: old } : {}) }, "installed", { node, device: state.device, position: wanted.position });
    } else if (state.outcome === "added" && wanted.confirmed) this.#event(wanted.confirmed, { kind: "installed", ...base, ...(wanted.position ? { position: wanted.position } : {}) }, "installed", { node, device: state.device, position: wanted.position });
    if (old) this.#event(old, { kind: "service_end", ...base, reason: state.outcome ?? "closed" }, undefined, undefined);
    this.options.audit.record({ action: "battery_service.closed", outcome: "allowed", target: `${node}/${state.device}`, detail: String(state.outcome) });
  }

  #save(): void {
    try { this.options.store?.save(this.#book); }
    catch (error) { console.warn(`the book of batteries could not be saved: ${(error as Error).message}`); }
  }
}
