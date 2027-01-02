/**
 * The battery service mode: a group of batteries (a battery port of a solar node) is put in service while a module is taken away for a while, for good, replaced or added. Nothing is
 * sent to a battery: the mode only says, to the node, the screen, this server and the apps, what is being done, so that a group that does not report is not taken for broken.
 * Off unless the security option solar.service is on; the node and the broker have to allow it too. The node keeps the live state (it says it on armor/solar/{node}/service/session);
 * this server gives the orders, follows the answers and keeps the BOOK OF BATTERIES by serial number: the history of each module (put in, taken out, retired, replaced). The book
 * changes only when a session is closed or the owner answers; a serial is never registered by itself. A module that is taken out is retired, never deleted.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { SolarServiceCommand, SolarServiceResult, SolarServiceState } from "./armor-contracts.js";
import { checkMessage } from "./armor-parsers.js";
import type { AuditLog } from "./audit.js";
import { durableRename, keepBackup, readKept } from "./durable.js";
import { CLOCK_AHEAD_MS } from "./mqtt.js";

/** The reserved prefix of the keys the owner makes up for a battery that prints no readable serial number (ANT, CAN, Turbo Energy); no real serial may start with it, in any case. The same rule as ARMOR-COMMON. */
export const SYNTHETIC_SERIAL_PREFIX = "SYN-";
export const isReservedSerial = (serial: string): boolean => serial.slice(0, SYNTHETIC_SERIAL_PREFIX.length).toUpperCase() === SYNTHETIC_SERIAL_PREFIX;
export const isSyntheticSerial = (serial: string): boolean => serial.startsWith(SYNTHETIC_SERIAL_PREFIX) && serial.length > SYNTHETIC_SERIAL_PREFIX.length;
const SERIAL = /^[A-Za-z0-9_-]{1,24}$/;

/** A serial that starts with the reserved prefix has to be a well formed key and, where the place has the flag, say synthetic true; one that does not cannot say it. */
export function checkSerialKey(serial: string, item?: { synthetic?: boolean }): void {
  const reserved = isReservedSerial(serial);
  if (reserved && !isSyntheticSerial(serial)) throw new Error(`a serial that starts with ${SYNTHETIC_SERIAL_PREFIX} is a key made up by the owner: the prefix in capitals and something after it`);
  if (!item) return;
  if (item.synthetic !== undefined && (item.synthetic !== true || !reserved)) throw new Error(`synthetic is true and goes only with a key that starts with ${SYNTHETIC_SERIAL_PREFIX}`);
  if (reserved && item.synthetic === undefined) throw new Error("a key that starts with the reserved prefix says synthetic true");
}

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
  /** The module is a key the owner made up (it starts with SYN-); its maker. */
  synthetic?: boolean; brand?: string;
  /** The address of the module on the bus of its port when the session started (the "Dir." of the slot sticker; the port is `device`), what the group answers with now and what must answer, as the node said it. */
  position?: number; master_involved?: boolean; bridge?: boolean;
  modules_expected?: string[]; modules_seen?: { n: number; serial: string; synthetic?: boolean }[];
  warnings?: NonNullable<SolarServiceState["warnings"]>; reason?: string;
  /** Serials seen twice or taken somewhere else: none of them is registered while this is there. */
  serial_conflict?: string[];
  /** The other half of a move of one battery between groups or nodes, and what is wrong with the pair (computed when the list is read). */
  link_session_id?: string; link_warning?: "no_partner" | "partner_open" | "partner_cancelled";
}

/** Who gives the order: an operator may open and close the sessions that take nothing away for good; to retire a battery (the cases long and swap) an administrator is needed. */
export type ServiceRole = "admin" | "operator";

export interface BookEvent {
  kind: "installed" | "service_start" | "service_end" | "replaced_by" | "replaces" | "retired" | "reinstated" | "moved" | "note";
  at_ms: number; by?: string; node?: string; device?: string; position?: number; reason?: string; other_serial?: string;
  /** moved: where the battery came from. The session the event belongs to, its case and the other half of a move: what lets a restarted server know the two halves of a move again. */
  from_node?: string; from_device?: string; session_id?: string; case?: SolarServiceState["case"]; link_session_id?: string;
}

export interface BookEntry {
  serial: string; brand?: string; model?: string; synthetic?: boolean; status: "installed" | "in_service" | "in_transit" | "retired";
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

/** The serials a group answers with more than once. */
export const duplicateSerials = (seen: readonly { serial: string }[] | undefined): string[] => {
  const counts = new Map<string, number>();
  for (const item of seen ?? []) counts.set(item.serial, (counts.get(item.serial) ?? 0) + 1);
  return [...counts].filter(([, count]) => count > 1).map(([serial]) => serial);
};

/** A move of one battery between groups is two sessions linked by the id of the other: the link goes only with move_out and move_in, a move_in always names its move_out, and nobody is linked to itself. */
function checkMoveLink(body: { case?: string; link_session_id?: string; session_id: string }): void {
  const moving = body.case === "move_out" || body.case === "move_in";
  if (body.link_session_id !== undefined && !moving) throw new Error("link_session_id goes only with the cases move_out and move_in");
  if (body.case === "move_in" && body.link_session_id === undefined) throw new Error("the case move_in names the move_out it belongs to");
  if (body.link_session_id !== undefined && body.link_session_id === body.session_id) throw new Error("a session is not linked to itself");
}

export function parseServiceState(value: unknown): SolarServiceState {
  const error = checkMessage("solar_service_state", value);
  if (error) throw new Error(`invalid service state: ${error.message}`);
  const body = value as SolarServiceState;
  const final = body.phase === "closed" || body.phase === "cancelled";
  if (body.battery) checkSerialKey(body.battery.serial, body.battery);
  for (const item of body.modules_seen ?? []) checkSerialKey(item.serial, item);
  for (const serial of body.modules_expected ?? []) checkSerialKey(serial);
  if (duplicateSerials(body.modules_seen).length > 0 && body.phase !== "cancelled" && body.question !== "serial_conflict") throw new Error("two modules answer with the same serial: the question is serial_conflict (and the session is not closed)");
  checkMoveLink(body);
  if (body.outcome === "moved_out" && body.case !== "move_out") throw new Error("only the case move_out ends moved_out");
  if (body.outcome === "moved_in" && body.case !== "move_in") throw new Error("only the case move_in ends moved_in");
  if (body.outcome === "added" && body.case !== "add") throw new Error("only the case add ends added");
  if (body.outcome === "replaced" && body.case !== "swap") throw new Error("only the case swap ends replaced");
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
  start: { need: ["case", "expected_minutes"], may: ["origin", "battery", "position", "bridge", "link_session_id"] },
  step: { need: ["to"], may: [] },
  answer: { need: ["answer"], may: ["serial", "serial_source"] },
  extend: { need: ["add_minutes"], may: [] },
  close: { need: [], may: ["reason"] },
  cancel: { need: [], may: ["reason"] },
};
const OPS = Object.keys(OP_FIELDS);

/** One half of the move of a battery between groups or nodes: the session that takes it out (move_out) or the one that puts it in (move_in), found by its id. */
interface MoveHalf {
  session_id: string; case: "move_out" | "move_in"; serial: string; node: string; device: string; position?: number;
  state: "open" | "moved" | "arrived" | "returned" | "cancelled"; partner?: string;
}

export class BatteryService {
  #halves = new Map<string, MoveHalf>();
  #orders: ServiceOrder[] = [];
  #sessions = new Map<string, ServiceSession>();       // by node/device: the latest state of a session, open or ended
  #expected = new Map<string, { battery?: string; position?: number; case: SolarServiceState["case"]; confirmed?: string; link?: string; conflict?: string[] }>();   // by session id: what the owner said
  #stamp = new Map<string, number>();                  // the time the node put on the latest state it said, by node/device: a state that comes late is not taken
  #book: BookEntry[];
  constructor(private readonly options: BatteryServiceOptions) { this.#book = options.store ? options.store.load() : []; this.#rebuildHalves(); }

  /** After a restart the two halves of a move are known again from the events the book kept (the session, its case, the other half and how it ended). */
  #rebuildHalves(): void {
    for (const entry of this.#book) {
      for (const event of entry.events) {
        if (!event.session_id || (event.case !== "move_out" && event.case !== "move_in")) continue;
        const half = this.#halves.get(event.session_id) ?? { session_id: event.session_id, case: event.case, serial: entry.serial, node: event.node ?? "", device: event.device ?? "", state: "open" as MoveHalf["state"] };
        if (event.kind === "service_start") { if (event.link_session_id) half.partner = event.link_session_id; if (event.position) half.position = event.position; }
        if (event.kind === "service_end") half.state = event.reason === "moved_out" ? "moved" : event.reason === "moved_in" ? "arrived" : event.reason === "cancelled" ? "cancelled" : "returned";
        this.#halves.set(event.session_id, half);
      }
    }
    for (const half of this.#halves.values()) if (half.partner && !this.#halves.get(half.partner)?.partner) { const other = this.#halves.get(half.partner); if (other) other.partner = half.session_id; }
  }

  get enabled(): boolean { return this.options.enabled(); }
  #now(): number { return (this.options.now ?? Date.now)(); }
  static #key(node: string, device: string): string { return `${node}/${device}`; }

  #expire(): void {
    for (const order of this.#orders) if (order.state === "waiting" && this.#now() - order.at_ms >= WAIT_MS) order.state = "no_answer";
  }

  /** The open sessions first, then the latest ended ones. */
  sessions(): ServiceSession[] {
    const all = [...this.#sessions.values()].map(item => ({ ...item, ...this.#linkOf(item.session_id) }));
    const open = all.filter(item => item.phase !== "closed" && item.phase !== "cancelled");
    const ended = all.filter(item => item.phase === "closed" || item.phase === "cancelled").sort((a, b) => b.at_ms - a.at_ms).slice(0, KEPT_ENDED);
    return [...open, ...ended];
  }
  /** The other half of a move and what is wrong with the pair: a battery that left and no session took it in, a half that was cancelled, a half that is still open. */
  #linkOf(sessionId: string): Pick<ServiceSession, "link_session_id" | "link_warning"> {
    const half = this.#halves.get(sessionId);
    if (!half) return {};
    const partner = half.partner ? this.#halves.get(half.partner) : undefined;
    const link = half.partner ? { link_session_id: half.partner } : {};
    if (half.case === "move_out") {
      if (half.state === "moved" && !partner) return { ...link, link_warning: "no_partner" };
      if (half.state === "moved" && (partner?.state === "cancelled" || partner?.state === "returned")) return { ...link, link_warning: "partner_cancelled" };
      if (half.state === "open" || half.state === "moved") return partner?.state === "open" ? { ...link, link_warning: "partner_open" } : link;
      return link;
    }
    if (partner?.state === "open") return { ...link, link_warning: "partner_open" };
    if (partner?.state === "cancelled" || partner?.state === "returned") return { ...link, link_warning: "partner_cancelled" };
    return link;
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

  /** Whether a serial is already somewhere: in another open session, or in the book (`here` is where it is being put). A serial of a retired battery is free; the one that is in transit is taken
   * except for the move that brings it in. */
  #taken(serial: string, where: { node: string; device: string; session: string; except?: string; anywhere?: boolean; arriving?: boolean }): boolean {
    for (const open of this.#sessions.values()) {
      if (open.phase === "closed" || open.phase === "cancelled" || open.session_id === where.session || open.session_id === where.except) continue;
      const wanted = this.#expected.get(open.session_id);
      if (wanted?.battery === serial || wanted?.confirmed === serial) return true;
    }
    const entry = this.#book.find(item => item.serial === serial);
    if (!entry || entry.status === "retired") return false;
    if (where.anywhere) return true;
    if (where.arriving) return false;
    if (entry.status === "in_transit") return true;
    return entry.node !== undefined && entry.device !== undefined && (entry.node !== where.node || entry.device !== where.device);
  }

  #forgetHalf(sessionId: string): void {
    const half = this.#halves.get(sessionId);
    if (!half) return;
    this.#halves.delete(sessionId);
    const other = half.partner ? this.#halves.get(half.partner) : undefined;
    if (other && other.partner === sessionId) delete other.partner;
  }

  send(actor: string, input: Record<string, unknown>, role: ServiceRole = "admin"): ServiceOrder {
    const { node, device, op } = input;
    const data: Record<string, unknown> = { ...input };
    const denied = (code: string, message: string, status: number, extra?: { busy_by?: string }): BatteryServiceError => {
      this.options.audit.record({ action: "battery_service.request", outcome: "denied", actor, target: `${String(node).slice(0, 64)}/${String(device).slice(0, 64)}`, detail: `${String(op).slice(0, 16)} ${code}` });
      return Object.assign(new BatteryServiceError(code, message, status), extra ?? {});
    };
    if (!this.enabled) throw denied("service_disabled", "the battery service mode is not turned on", 403);
    if (typeof node !== "string" || !NAME.test(node) || typeof device !== "string" || !NAME.test(device)) throw denied("invalid_request", "that is not the name of a node and a battery group", 400);
    if (typeof op !== "string" || !OPS.includes(op)) throw denied("invalid_request", "that is not an order of the service mode", 400);
    const rules = OP_FIELDS[op as Op];
    const common = new Set(["node", "device", "op", "session_id", "by"]);
    for (const field of rules.need) if (data[field] === undefined) throw denied("invalid_request", `the order ${op} needs ${field}`, 400);
    for (const field of Object.keys(data)) if (!common.has(field) && !rules.need.includes(field) && !rules.may.includes(field)) throw denied("invalid_request", `the order ${op} does not carry ${field}`, 400);
    if (op === "start" && data.case === "add" && data.battery !== undefined) throw denied("invalid_request", "adding a battery takes none: the start carries no battery", 400);
    if (op === "start" && data.case !== "add" && data.battery === undefined) throw denied("invalid_request", `the case ${String(data.case)} needs the battery that is taken`, 400);
    if (data.battery !== undefined) {
      const battery = data.battery;
      if (typeof battery !== "object" || battery === null || Array.isArray(battery) || typeof (battery as { serial?: unknown }).serial !== "string" || !SERIAL.test((battery as { serial: string }).serial)) throw denied("invalid_request", "the serial is 1 to 24 letters, digits, - and _", 400);
      const { serial, synthetic, ...rest } = battery as { serial: string; synthetic?: unknown };
      try { checkSerialKey(serial); } catch (error) { throw denied("invalid_request", (error as Error).message, 400); }
      const reserved = isReservedSerial(serial);
      // The flag is the server's to fill: it is true exactly for a key made up by the owner, and a real serial cannot say it is one.
      if (synthetic !== undefined && (synthetic !== true || !reserved)) throw denied("invalid_request", `synthetic goes only with a key that starts with ${SYNTHETIC_SERIAL_PREFIX}`, 400);
      data.battery = { serial, ...rest, ...(reserved ? { synthetic: true } : {}) };
    }
    if (op === "answer" && (data.answer === "new_battery") !== (data.serial !== undefined)) throw denied("invalid_request", "the serial goes with the answer new_battery and with no other", 400);
    if (op === "answer" && data.serial !== undefined) {
      if (typeof data.serial !== "string" || !SERIAL.test(data.serial)) throw denied("invalid_request", "the serial is 1 to 24 letters, digits, - and _", 400);
      try { checkSerialKey(data.serial); } catch (error) { throw denied("invalid_request", (error as Error).message, 400); }
    }
    if (op === "answer" && data.answer === "new_battery" && data.serial_source !== "qr") throw denied("qr_required", "the new battery is registered only from its code read with a camera", 422);
    if (op === "answer" && data.answer !== "new_battery" && data.serial_source !== undefined) throw denied("invalid_request", "the source of the serial goes only with the answer new_battery", 400);
    let sessionId = data.session_id;
    if (op === "start") sessionId = sessionId ?? randomBytes(8).toString("hex");
    if (typeof sessionId !== "string" || !HEX16.test(sessionId)) throw denied("invalid_request", "the session is 16 hexadecimal digits", 400);
    if (op === "start") {
      if (data.link_session_id !== undefined && (typeof data.link_session_id !== "string" || !HEX16.test(data.link_session_id))) throw denied("invalid_request", "the link is the 16 hexadecimal digits of the other session", 400);
      try { checkMoveLink({ case: data.case as string, ...(data.link_session_id === undefined ? {} : { link_session_id: data.link_session_id as string }), session_id: sessionId }); } catch (error) { throw denied("invalid_request", (error as Error).message, 400); }
    }
    if (!this.options.known(node, device)) throw denied("unknown_device", "no battery group of that name is reporting", 404);
    this.#expire();
    const open = this.#open(node, device);
    // Taking a battery out for good is the administrator's: an operator opens and closes the stops that bring the same battery back, and the addition of one. A move takes a battery out of its place too.
    const retires = (value: unknown): boolean => value === "long" || value === "swap" || value === "move_out" || value === "move_in";
    if (role !== "admin") {
      if (op === "start" && retires(data.case)) throw denied("administrator_needed", "retiring or moving a battery is for an administrator", 403);
      if (op !== "start" && open && retires(open.case)) throw denied("administrator_needed", "a session that retires or moves a battery is for an administrator", 403);
      if (op === "answer" && (data.answer === "leave_retired" || data.answer === "missing_battery")) throw denied("administrator_needed", "retiring a battery is for an administrator", 403);
    }
    if (op === "start") {
      if (open) throw denied("busy", "that group already has an open session", 409, { busy_by: open.by ?? "" });
    } else {
      if (!open || open.session_id !== sessionId) throw denied("no_session", "that group has no such open session", 404);
      if (op === "step" && !SERVICE_TRANSITIONS[open.phase].includes(data.to as SolarServiceState["phase"])) throw denied("wrong_phase", `a session in ${open.phase} cannot go to ${String(data.to)}`, 409);
    }
    const waiting = this.#orders.find(order => order.state === "waiting" && order.node === node && order.device === device);
    if (waiting) throw denied("busy", "an order for that group is still waiting for its answer", 409, { busy_by: waiting.by });
    // The two halves of a move: a move_in names a move_out that took this very battery out and is not given up; neither half is closed or cancelled in a way that leaves the battery nowhere.
    const battery = data.battery as { serial: string } | undefined;
    if (op === "start" && data.case === "move_in") {
      const half = this.#halves.get(data.link_session_id as string);
      if (!half) throw denied("link_unknown", "the session of the other half of the move is not known", 404);
      if (half.case !== "move_out" || half.state === "cancelled" || half.state === "returned" || (half.partner !== undefined && half.partner !== sessionId)) throw denied("link_mismatch", "that session is not a move that waits for its arrival", 409);
      if (half.serial !== battery?.serial) throw denied("link_mismatch", "the two halves of a move are about the same battery", 409);
    }
    if (op === "close" && open?.case === "move_in") {
      const out = this.#halves.get(this.#halves.get(open.session_id)?.partner ?? "");
      if (out?.state === "open") throw denied("link_open", "the battery has not left its group yet: close the move out first", 409);
    }
    if (op === "cancel" && open?.case === "move_out") {
      const into = this.#halves.get(this.#halves.get(open.session_id)?.partner ?? "");
      if (into?.state === "open") throw denied("link_open", "the battery is already being put in another group: cancel that move in first", 409);
    }
    // Two batteries with the same serial are never registered: a serial that is already somewhere else is refused whole.
    if (op === "start" && battery && this.#taken(battery.serial, { node, device, session: sessionId, ...(data.case === "move_in" ? { arriving: true, except: data.link_session_id as string } : {}) })) throw denied("serial_conflict", "that serial is already somewhere else: no battery is registered twice (to move one, use a move)", 409);
    if (op === "answer" && data.answer === "new_battery" && this.#taken(data.serial as string, { node, device, session: sessionId, anywhere: true })) throw denied("serial_conflict", "that serial is already in the book or in another open session: no battery is registered twice", 409);
    const id = randomBytes(8).toString("hex");
    const command = { kind: "solar_service_command", node_id: node, timestamp_ms: this.#now(), command_id: id, session_id: sessionId, device, op, by: actor,
      ...Object.fromEntries([...rules.need, ...rules.may].filter(field => data[field] !== undefined).map(field => [field, data[field]])) } as SolarServiceCommand;
    const wrong = checkMessage("solar_service_command", command);
    if (wrong) throw denied("invalid_request", wrong.message, 400);
    const plain = command as unknown as Record<string, unknown>;
    try { this.options.publish(`armor/solar/${node}/service/command`, this.options.sign ? this.options.sign(plain) : JSON.stringify(plain)); }
    catch { throw denied("mqtt_unavailable", "the order could not be sent", 503); }
    if (op === "start") {
      this.#expected.set(sessionId, { battery: command.battery?.serial, position: command.position, case: command.case as SolarServiceState["case"], ...(command.link_session_id ? { link: command.link_session_id } : {}) });
      if ((command.case === "move_out" || command.case === "move_in") && command.battery) this.#startHalf(sessionId, command.case, command.battery.serial, node, device, command.position, command.link_session_id);
    }
    if (op === "answer" && command.answer === "new_battery") { const wanted = this.#expected.get(sessionId); if (wanted) wanted.confirmed = command.serial; }
    const order: ServiceOrder = { id, node, device, op: op as Op, session_id: sessionId, state: "waiting", at_ms: command.timestamp_ms, by: actor };
    this.#orders = [order, ...this.#orders].slice(0, KEPT_ORDERS);
    this.options.audit.record({ action: "battery_service.sent", outcome: "allowed", actor, target: `${node}/${device}`, detail: `${op}${command.case ? ` ${command.case}` : ""}${command.to ? ` ${command.to}` : ""}${command.answer ? ` ${command.answer}` : ""}` });
    return { ...order };
  }

  /** A half of a move begins (by an order here or by the state of a session opened on the node): the other half, when known, is linked back. */
  #startHalf(sessionId: string, kind: "move_out" | "move_in", serial: string, node: string, device: string, position?: number, partner?: string): void {
    const before = this.#halves.get(sessionId);
    const half: MoveHalf = before ?? { session_id: sessionId, case: kind, serial, node, device, state: "open" };
    if (position !== undefined) half.position = position;
    if (partner !== undefined) half.partner = partner;
    this.#halves.set(sessionId, half);
    const other = half.partner ? this.#halves.get(half.partner) : undefined;
    if (other && other.partner === undefined) other.partner = sessionId;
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
      if (wanted && result.op === "start") { this.#expected.delete(result.session_id); this.#forgetHalf(result.session_id); }
      if (wanted && result.op === "answer") wanted.confirmed = undefined;
    }
    this.options.audit.record({ action: "battery_service.answer", outcome: result.accepted ? "allowed" : "denied", target: `${node}/${order.device}`, detail: `${result.op} ${result.refusal}` });
  }

  /** The state a node published. Starts and ends are what the book hears; a state of a session nobody here ordered (it was opened on the screen of the node) is taken as it is. */
  handleState(state: SolarServiceState, node: string): void {
    const key = BatteryService.#key(node, state.device);
    const before = this.#sessions.get(key);
    const last = this.#stamp.get(key) ?? 0;
    // an old state that came late; a kept time from the future (a clock that ran ahead) does not shut the node out
    if (before && before.session_id === state.session_id && last > state.timestamp_ms && last <= this.#now() + CLOCK_AHEAD_MS) return;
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
      ...(state.master_involved === undefined ? {} : { master_involved: state.master_involved }), ...(state.bridge === undefined ? {} : { bridge: state.bridge }),
      ...(state.modules_expected === undefined ? {} : { modules_expected: state.modules_expected }), ...(state.modules_seen === undefined ? {} : { modules_seen: state.modules_seen }),
      ...(state.warnings === undefined ? {} : { warnings: state.warnings }), ...(state.reason === undefined ? {} : { reason: state.reason }),
    };
    this.#sessions.set(key, session);
    const wanted = this.#expected.get(state.session_id) ?? { battery: state.battery?.serial, position: state.position, case: state.case, ...(state.link_session_id ? { link: state.link_session_id } : {}) };
    if (wanted.link === undefined && state.link_session_id !== undefined) wanted.link = state.link_session_id;
    const position = state.position ?? wanted.position;
    if (position !== undefined) session.position = position;
    if (wanted.battery) {
      session.battery = wanted.battery; session.book = `/api/v1/solar/batteries?serial=${encodeURIComponent(wanted.battery)}`;
      if (isSyntheticSerial(wanted.battery)) session.synthetic = true;
      if (state.battery?.brand) session.brand = state.battery.brand;
    }
    // Two modules with the same serial, or a serial the book has somewhere else, are shown and never registered.
    const seen = state.modules_seen ?? [];
    const known = new Set(state.modules_expected ?? []);
    const conflicting = new Set<string>(duplicateSerials(seen));
    for (const item of seen) if (!known.has(item.serial) && item.serial !== wanted.battery && this.#taken(item.serial, { node, device: state.device, session: state.session_id, ...(wanted.link ? { except: wanted.link } : {}), anywhere: true })) conflicting.add(item.serial);
    if (conflicting.size > 0) { wanted.conflict = [...conflicting]; session.serial_conflict = [...conflicting]; }
    else delete wanted.conflict;
    // A session that was ended on the node without this server (the screen has its own switch, service.local): the module that came in is the only serial seen that was not expected.
    if (!wanted.confirmed && (state.outcome === "replaced" || state.outcome === "added") && state.modules_seen) {
      const fresh = state.modules_seen.map(item => item.serial).filter(serial => !known.has(serial) && serial !== wanted.battery);
      if (fresh.length === 1 && !conflicting.has(fresh[0])) wanted.confirmed = fresh[0];
    }
    if (state.battery?.serial && wanted.battery === undefined) wanted.battery = state.battery.serial;
    this.#expected.set(state.session_id, wanted);
    if ((state.case === "move_out" || state.case === "move_in") && wanted.battery) this.#startHalf(state.session_id, state.case, wanted.battery, node, state.device, position, wanted.link);
    const isNew = !before || before.session_id !== state.session_id;
    const arriving = state.case === "move_in";
    if (isNew && wanted.battery) {
      // The module that arrives is still in transit (or still in the group it leaves): its place changes only when the move ends.
      this.#event(wanted.battery, { kind: "service_start", at_ms: now, node, device: state.device, session_id: state.session_id, case: state.case, ...(wanted.link ? { link_session_id: wanted.link } : {}), ...(state.by ? { by: state.by } : {}), ...(position ? { position } : {}) },
        arriving ? undefined : "in_service", arriving ? undefined : { node, device: state.device }, state.battery?.brand);
    }
    if (state.phase === "closed" || state.phase === "cancelled") {
      if (!before || (before.phase !== "closed" && before.phase !== "cancelled") || before.session_id !== state.session_id) this.#end(state, wanted, node, now);
      this.#expected.delete(state.session_id);
    }
  }

  #entry(serial: string, brand?: string): BookEntry {
    let entry = this.#book.find(item => item.serial === serial);
    if (!entry) { entry = { serial, status: "installed", events: [] }; this.#book.push(entry); }
    if (brand && !entry.brand) entry.brand = brand;
    if (isSyntheticSerial(serial)) entry.synthetic = true;
    return entry;
  }

  #event(serial: string, event: BookEvent, status: BookEntry["status"] | undefined, where: { node?: string; device?: string; position?: number } | undefined, brand?: string): void {
    const entry = this.#entry(serial, brand);
    // The node says how a session ended again after a restart of the server: what the book already has of that session is not written twice.
    if (event.session_id !== undefined && entry.events.some(old => old.kind === event.kind && old.session_id === event.session_id && old.node === event.node && old.device === event.device)) return;
    entry.events = [...entry.events, event].slice(-KEPT_EVENTS);
    if (status) entry.status = status;
    if (where) { if (where.node !== undefined) entry.node = where.node; if (where.device !== undefined) entry.device = where.device; if (where.position !== undefined) entry.position = where.position; }
    this.#save();
  }

  #end(state: SolarServiceState, wanted: { battery?: string; position?: number; confirmed?: string; link?: string; conflict?: string[] }, node: string, now: number): void {
    const base = { at_ms: now, node, device: state.device, session_id: state.session_id, ...(state.by ? { by: state.by } : {}) };
    const old = wanted.battery;
    const half = this.#halves.get(state.session_id);
    if (state.phase === "cancelled") {
      if (half) half.state = "cancelled";
      // The module of a move in that is given up is still in transit; any other goes back to being installed.
      if (old) this.#event(old, { kind: "service_end", ...base, reason: "cancelled" }, state.case === "move_in" ? undefined : "installed", undefined);
      return;
    }
    const reason = state.reason;
    // A serial seen twice or taken somewhere else is never registered: the owner sorts it out first.
    const confirmed = wanted.confirmed !== undefined && wanted.conflict?.includes(wanted.confirmed) ? undefined : wanted.confirmed;
    if (state.outcome === "reinstated" && old) { if (half) half.state = "returned"; this.#event(old, { kind: "reinstated", ...base, ...(wanted.position ? { position: wanted.position } : {}) }, "installed", { node, device: state.device }); }
    else if (state.outcome === "retired" && old) this.#event(old, { kind: "retired", ...base, ...(reason ? { reason } : {}) }, "retired", undefined);
    else if (state.outcome === "moved_out" && old) { if (half) half.state = "moved"; }
    else if (state.outcome === "moved_in" && old) {
      if (half) half.state = "arrived";
      const out = half?.partner ? this.#halves.get(half.partner) : undefined;
      const entry = this.#book.find(item => item.serial === old);
      const fromNode = out?.node ?? entry?.node, fromDevice = out?.device ?? entry?.device;
      this.#event(old, { kind: "moved", ...base, ...(wanted.position ? { position: wanted.position } : {}), ...(fromNode ? { from_node: fromNode } : {}), ...(fromDevice ? { from_device: fromDevice } : {}), ...(wanted.link ? { link_session_id: wanted.link } : {}) }, "installed", { node, device: state.device, position: wanted.position });
    }
    else if (state.outcome === "replaced") {
      if (old) this.#event(old, { kind: "retired", ...base, ...(reason ? { reason } : {}), ...(confirmed ? { other_serial: confirmed } : {}) }, "retired", undefined);
      if (old) this.#event(old, { kind: "replaced_by", ...base, ...(confirmed ? { other_serial: confirmed } : {}) }, undefined, undefined);
      if (confirmed) this.#event(confirmed, { kind: "installed", ...base, ...(wanted.position ? { position: wanted.position } : {}), ...(old ? { other_serial: old } : {}) }, "installed", { node, device: state.device, position: wanted.position });
    } else if (state.outcome === "added" && confirmed) this.#event(confirmed, { kind: "installed", ...base, ...(wanted.position ? { position: wanted.position } : {}) }, "installed", { node, device: state.device, position: wanted.position });
    // A battery that left on a move stays in transit until a move in puts it in its new place.
    if (state.outcome === "moved_out" && old) this.#event(old, { kind: "service_end", ...base, ...(wanted.link ? { link_session_id: wanted.link } : {}), reason: "moved_out" }, "in_transit", undefined);
    else if (old) this.#event(old, { kind: "service_end", ...base, reason: state.outcome ?? "closed" }, undefined, undefined);
    this.options.audit.record({ action: "battery_service.closed", outcome: "allowed", target: `${node}/${state.device}`, detail: String(state.outcome) });
  }

  #save(): void {
    try { this.options.store?.save(this.#book); }
    catch (error) { console.warn(`the book of batteries could not be saved: ${(error as Error).message}`); }
  }
}
