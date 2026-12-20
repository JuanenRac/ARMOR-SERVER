/**
 * The history a Pylontech battery keeps itself (its console's `datalist history`, one point every 1800 s), read through a gateway node only when somebody asks for it: never on a
 * schedule. The server sends the node one request (armor/solar/{node}/history/command), the node reads the battery between two of its readings and answers in pieces of at most 32 points
 * (armor/solar/{node}/history/result); this keeps what came, by port, so that Studio can draw it, and keeps the last reads on disk.
 *
 * It only reads: the node checks the command against the console's list of readings and sends nothing else but the keys of the console's pager. Who may ask is the route's business
 * (an operator or an administrator, never a wall panel); here one read at a time per node and port, a limit of points the contract allows, and a read that hears nothing for a while
 * is called timed out, with the points that came. Every request is audited. Nothing here has run against a real battery.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { randomBytes } from "node:crypto";
import type { SolarHistoryPoint, SolarHistoryResult } from "./armor-contracts.js";
import { checkMessage } from "./armor-parsers.js";
import type { AuditLog } from "./audit.js";
import { JsonFile } from "./history.js";

export type HistoryReadState = "requesting" | "receiving" | "done" | "timeout" | "error";
export type HistoryRead = {
  id: string; node: string; port: number; actor: string; created_at: string; updated_at: string; state: HistoryReadState;
  from_item?: number; max_points?: number; error?: string; save_every_s?: number; parts: number; total?: number; points: SolarHistoryPoint[];
};
/** A read without its points, for a list. */
export type HistoryReadSummary = Omit<HistoryRead, "points"> & { count: number; first?: string; last?: string };

export class HistoryReadError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

export type BatteryHistoryReadsOptions = {
  /** Publish to the broker; throws when it is not connected. */
  publish: (topic: string, payload: string) => void;
  audit: AuditLog;
  /** Makes the payload with the signature of the node (commands.sign_node_orders); absent: plain JSON. A throw means the request is not sent. */
  sign?: (command: Record<string, unknown>) => string;
  /** Whether a node has a battery that reported on this server (a request to a node that never did is refused). */
  knows?: (node: string) => boolean;
  file?: string;
  now?: () => number;
  random?: () => string;
  /** How long a read may hear nothing from the node before it is called timed out (the node's own limit is two minutes by default, plus the time of the broker). */
  silenceMs?: number;
  /** How many reads are kept. */
  keep?: number;
};

const NODE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const COMMAND_ID = /^[0-9a-f]{16}$/;
const MAX_POINTS = 512;

export const historyTopic = (topic: string, leaf: "command" | "result"): string | undefined => {
  const parts = topic.split("/");
  if (parts.length !== 5 || parts[0] !== "armor" || parts[1] !== "solar" || parts[3] !== "history" || parts[4] !== leaf) return undefined;
  return NODE.test(parts[2]) ? parts[2] : undefined;
};

/** A piece of the answer of a node, checked against the shared contract and the rules that join its fields (as ARMOR-COMMON validate_solar_history_result does). Throws when it is not one. */
export function parseHistoryResult(value: unknown): SolarHistoryResult {
  const error = checkMessage("solar_history_result", value);
  if (error) throw new Error(`invalid history result: ${error.message}`);
  const body = value as SolarHistoryResult;
  if (("error" in body) !== (body.state === "error")) throw new Error("an error is named exactly when the state is error");
  if (body.state === "error" && body.points.length > 0) throw new Error("an error carries no points");
  if (("total" in body) === (body.state === "running")) throw new Error("only the last piece says the total");
  if (typeof body.total === "number" && body.points.length > body.total) throw new Error("a piece may not carry more points than the total");
  return body;
}

/** The request this server publishes, checked against the shared contract before it leaves. */
export function historyCommand(node: string, port: number, commandId: string, timestampMs: number, fromItem?: number, maxPoints?: number): Record<string, unknown> {
  const message: Record<string, unknown> = { kind: "solar_history_command", node_id: node, timestamp_ms: timestampMs, command_id: commandId, port };
  if (fromItem !== undefined) message.from_item = fromItem;
  if (maxPoints !== undefined) message.max_points = maxPoints;
  const error = checkMessage("solar_history_command", message);
  if (error) throw new HistoryReadError("invalid_request", "the request is not one the contract allows");
  return message;
}

export class BatteryHistoryReads {
  readonly #o: Required<Omit<BatteryHistoryReadsOptions, "file" | "sign" | "knows">> & Pick<BatteryHistoryReadsOptions, "file" | "sign" | "knows">;
  readonly #reads = new Map<string, HistoryRead>();
  readonly #byCommand = new Map<string, string>();     // command id -> read id
  readonly #heard = new Map<string, number>();         // read id -> when the node last said something (or the request left)
  readonly #file?: JsonFile<{ schema: 1; reads: HistoryRead[] }>;

  constructor(options: BatteryHistoryReadsOptions) {
    this.#o = { ...options, now: options.now ?? (() => Date.now()), random: options.random ?? (() => randomBytes(8).toString("hex")), silenceMs: options.silenceMs ?? 150_000, keep: options.keep ?? 24 };
    if (options.file) {
      this.#file = new JsonFile(options.file);
      const stored = this.#file.read();
      if (stored && Array.isArray(stored.reads)) {
        for (const item of stored.reads.slice(-this.#o.keep)) {
          if (typeof item !== "object" || item === null || typeof item.id !== "string" || !Array.isArray(item.points)) continue;
          // a read that was on its way when the server stopped is over: a late piece finds nothing waiting
          if (item.state === "requesting" || item.state === "receiving") { item.state = "timeout"; item.total = item.points.length; }
          this.#reads.set(item.id, item);
        }
      }
    }
  }

  /** Asks a node for the history of the battery on one of its ports. Throws a HistoryReadError when it must not be sent. */
  request(actor: string, input: { node?: unknown; port?: unknown; from_item?: unknown; max_points?: unknown }): HistoryRead {
    const denied = (code: string, message: string, status = 400): never => {
      this.#o.audit.record({ action: "battery.history", outcome: "denied", actor, target: typeof input.node === "string" ? `${input.node}/${String(input.port)}` : undefined, detail: code });
      throw new HistoryReadError(code, message, status);
    };
    const whole = (value: unknown, low: number, high: number): boolean => typeof value === "number" && Number.isInteger(value) && value >= low && value <= high;
    if (typeof input.node !== "string" || !NODE.test(input.node) || !whole(input.port, 1, 10)) return denied("invalid_request", "a node and a port from 1 to 10 are required");
    if (input.from_item !== undefined && input.from_item !== null && !whole(input.from_item, 0, 9999)) return denied("invalid_request", "the first point is a number from 0 to 9999");
    if (input.max_points !== undefined && input.max_points !== null && !whole(input.max_points, 1, MAX_POINTS)) return denied("invalid_request", `the most points is a number from 1 to ${MAX_POINTS}`);
    const node = input.node, port = input.port as number;
    if (this.#o.knows && !this.#o.knows(node)) return denied("unknown_node", "no battery of that node has reported", 404);
    this.sweep();
    for (const read of this.#reads.values()) {
      if (read.node === node && read.port === port && (read.state === "requesting" || read.state === "receiving")) return denied("busy", "the history of this battery is already being read", 409);
    }
    const now = this.#o.now();
    const id = this.#o.random(), commandId = this.#o.random();
    if (!COMMAND_ID.test(commandId)) return denied("invalid_request", "no command id could be made", 500);
    const fromItem = typeof input.from_item === "number" ? input.from_item : undefined, maxPoints = typeof input.max_points === "number" ? input.max_points : undefined;
    const message = historyCommand(node, port, commandId, now, fromItem, maxPoints);
    const read: HistoryRead = { id, node, port, actor, created_at: new Date(now).toISOString(), updated_at: new Date(now).toISOString(), state: "requesting", parts: 0, points: [],
      ...(fromItem !== undefined ? { from_item: fromItem } : {}), ...(maxPoints !== undefined ? { max_points: maxPoints } : {}) };
    try {
      this.#o.publish(`armor/solar/${node}/history/command`, this.#o.sign ? this.#o.sign(message) : JSON.stringify(message));
    } catch (error) {
      this.#o.audit.record({ action: "battery.history", outcome: "failed", actor, target: `${node}/${port}`, detail: error instanceof Error ? error.message : "not sent" });
      throw new HistoryReadError("mqtt_unavailable", "the request could not be sent: the broker is not connected", 503);
    }
    this.#reads.set(id, read);
    this.#byCommand.set(commandId, id);
    this.#heard.set(id, now);
    this.#trim();
    this.#save();
    this.#o.audit.record({ action: "battery.history", outcome: "allowed", actor, target: `${node}/${port}`, detail: id });
    return this.#copy(read);
  }

  /** A piece of an answer. A piece for a request this server did not make (or forgot), or from another node or port, is dropped. */
  handleResult(message: SolarHistoryResult, topicNode: string): void {
    if (message.node_id !== topicNode) return;
    const id = this.#byCommand.get(message.command_id);
    const read = id ? this.#reads.get(id) : undefined;
    if (!read || read.node !== message.node_id || read.port !== message.port || (read.state !== "requesting" && read.state !== "receiving")) return;
    const now = this.#o.now();
    this.#heard.set(read.id, now);
    read.parts += 1;
    read.updated_at = new Date(now).toISOString();
    if (message.save_every_s !== undefined) read.save_every_s = message.save_every_s;
    const seen = new Set(read.points.map(point => point.item));
    for (const point of message.points) {
      if (read.points.length >= MAX_POINTS) break;
      if (seen.has(point.item)) continue;   // a piece heard twice
      seen.add(point.item);
      read.points.push({ ...point });
    }
    read.points.sort((a, b) => a.item - b.item);
    if (message.state === "running") {
      read.state = "receiving";
    } else {
      read.state = message.state;
      read.total = message.total;
      if (message.error) read.error = message.error;
      this.#byCommand.delete(message.command_id);
      this.#heard.delete(read.id);
    }
    this.#save();
  }

  /** A read that heard nothing for too long is over, with what came. */
  sweep(): void {
    const now = this.#o.now();
    let changed = false;
    for (const [id, at] of this.#heard) {
      if (now - at < this.#o.silenceMs) continue;
      const read = this.#reads.get(id);
      this.#heard.delete(id);
      if (!read || (read.state !== "requesting" && read.state !== "receiving")) continue;
      read.state = "timeout";
      read.total = read.points.length;
      read.updated_at = new Date(now).toISOString();
      for (const [command, readId] of this.#byCommand) if (readId === id) this.#byCommand.delete(command);
      changed = true;
    }
    if (changed) this.#save();
  }

  /** The reads, newest first, without their points; only those of a node (and port) when asked. */
  list(filter: { node?: string; port?: number } = {}): HistoryReadSummary[] {
    this.sweep();
    return [...this.#reads.values()].filter(read => (filter.node === undefined || read.node === filter.node) && (filter.port === undefined || read.port === filter.port))
      .sort((a, b) => b.created_at.localeCompare(a.created_at)).map(read => {
        const { points, ...rest } = read;
        return { ...rest, count: points.length, ...(points.length > 0 ? { first: `${points[0].date} ${points[0].time}`, last: `${points[points.length - 1].date} ${points[points.length - 1].time}` } : {}) };
      });
  }

  get(id: string): HistoryRead | undefined {
    this.sweep();
    const read = this.#reads.get(id);
    return read ? this.#copy(read) : undefined;
  }

  #copy(read: HistoryRead): HistoryRead { return { ...read, points: read.points.map(point => ({ ...point })) }; }

  #trim(): void {
    const kept = [...this.#reads.values()].sort((a, b) => a.created_at.localeCompare(b.created_at));
    while (kept.length > this.#o.keep) {
      const oldest = kept.shift()!;
      if (oldest.state === "requesting" || oldest.state === "receiving") { kept.push(oldest); break; }
      this.#reads.delete(oldest.id);
      this.#heard.delete(oldest.id);
    }
  }

  #save(): void {
    if (!this.#file) return;
    try { this.#file.write({ schema: 1, reads: [...this.#reads.values()] }); } catch { /* the reads stay in memory; the next change tries again */ }
  }
}
