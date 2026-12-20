/**
 * Changing the settings a solar node keeps for a battery port: the chemistry of its cells, the nominal voltage of the pack and the cell limits it judges them by (what the node's own
 * web panel edits). Nothing is sent to a battery. Off unless the security option solar.port_settings is on; the node and the broker have to allow it too. The order is checked against
 * the shared contract, published once (never retained) and followed until the node answers or a time runs out. The list is kept in memory: the audit trail is the record that stays.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { randomBytes } from "node:crypto";
import type { SolarPortSettingsCommand, SolarPortSettingsResult } from "./armor-contracts.js";
import { checkMessage } from "./armor-parsers.js";
import type { AuditLog } from "./audit.js";

export class PortSettingsError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

export interface PortSettingsOrder {
  id: string; node: string; device: string;
  chemistry: SolarPortSettingsCommand["chemistry"]; nominal_v: SolarPortSettingsCommand["nominal_v"];
  cell_limits?: SolarPortSettingsCommand["cell_limits"];
  state: "waiting" | "accepted" | "refused" | "no_answer";
  refusal?: string; restart_needed?: boolean; at_ms: number; by: string;
}

export interface PortSettingsOptions {
  enabled: () => boolean;
  /** Whether a battery of that name of that node is reporting. */
  known: (node: string, device: string) => boolean;
  /** Whether the group has a service session open (the battery service mode): its settings are not changed meanwhile. */
  blocked?: (node: string, device: string) => boolean;
  publish: (topic: string, payload: string) => void;
  /** The payload to publish, signed when node orders are signed. */
  sign?: (command: Record<string, unknown>) => string;
  audit: AuditLog;
  now?: () => number;
}

const NODE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const WAIT_MS = 30_000;
const KEPT = 50;

export const portSettingsTopic = (topic: string): string | undefined => {
  const parts = topic.split("/");
  if (parts.length !== 5 || parts[0] !== "armor" || parts[1] !== "solar" || parts[3] !== "settings" || parts[4] !== "result") return undefined;
  return NODE.test(parts[2]) ? parts[2] : undefined;
};

export function parsePortSettingsResult(value: unknown): SolarPortSettingsResult {
  const error = checkMessage("solar_port_settings_result", value);
  if (error) throw new Error(`invalid port settings result: ${error.message}`);
  const body = value as SolarPortSettingsResult;
  if (body.accepted !== (body.refusal === "none")) throw new Error("the refusal is none exactly when the change was accepted");
  return body;
}

export class PortSettingsService {
  #orders: PortSettingsOrder[] = [];
  constructor(private readonly options: PortSettingsOptions) {}

  get enabled(): boolean { return this.options.enabled(); }
  #now(): number { return (this.options.now ?? Date.now)(); }

  #expire(): void {
    for (const order of this.#orders) if (order.state === "waiting" && this.#now() - order.at_ms >= WAIT_MS) order.state = "no_answer";
  }

  list(): PortSettingsOrder[] { this.#expire(); return this.#orders.map(order => ({ ...order })); }

  send(actor: string, input: Record<string, unknown>): PortSettingsOrder {
    const { node, device, chemistry, nominal_v, cell_limits } = input;
    const denied = (code: string, message: string, status: number): PortSettingsError => {
      this.options.audit.record({ action: "port_settings.request", outcome: "denied", actor, target: `${String(node).slice(0, 64)}/${String(device).slice(0, 64)}`, detail: code });
      return new PortSettingsError(code, message, status);
    };
    if (!this.enabled) throw denied("port_settings_disabled", "changing the settings of a battery port is not turned on", 403);
    if (typeof node !== "string" || !NODE.test(node) || typeof device !== "string" || !NODE.test(device)) throw denied("invalid_request", "that is not the name of a node and a battery", 400);
    const id = randomBytes(8).toString("hex");
    const command = { kind: "solar_port_settings_command", node_id: node, timestamp_ms: this.#now(), command_id: id, device, chemistry, nominal_v, ...(cell_limits === undefined ? {} : { cell_limits }) } as SolarPortSettingsCommand;
    const wrong = checkMessage("solar_port_settings_command", command);
    if (wrong) throw denied("invalid_request", wrong.message, 400);
    const limits = command.cell_limits;
    if (limits && !(limits.low_alarm_mv <= limits.low_warn_mv && limits.low_warn_mv < limits.high_warn_mv && limits.high_warn_mv <= limits.high_alarm_mv)) throw denied("invalid_request", "the cell limits are out of order", 400);
    if (!this.options.known(node, device)) throw denied("unknown_device", "no battery of that name is reporting", 404);
    if (this.options.blocked?.(node, device)) throw denied("service_session_open", "that group is in service: its settings are not changed meanwhile", 409);
    this.#expire();
    if (this.#orders.some(order => order.state === "waiting" && order.node === node && order.device === device)) throw denied("busy", "a change of that port is still waiting for its answer", 409);
    const plain = command as unknown as Record<string, unknown>;
    try { this.options.publish(`armor/solar/${node}/settings/command`, this.options.sign ? this.options.sign(plain) : JSON.stringify(plain)); }
    catch { throw denied("mqtt_unavailable", "the order could not be sent", 503); }
    const order: PortSettingsOrder = { id, node, device, chemistry: command.chemistry, nominal_v: command.nominal_v, ...(limits ? { cell_limits: limits } : {}), state: "waiting", at_ms: command.timestamp_ms, by: actor };
    this.#orders = [order, ...this.#orders].slice(0, KEPT);
    this.options.audit.record({ action: "port_settings.sent", outcome: "allowed", actor, target: `${node}/${device}`, detail: `${command.chemistry} ${command.nominal_v} V${limits ? ` ${limits.low_alarm_mv}/${limits.low_warn_mv}/${limits.high_warn_mv}/${limits.high_alarm_mv} mV` : ""}` });
    return { ...order };
  }

  handleResult(result: SolarPortSettingsResult, node: string): void {
    this.#expire();
    const order = this.#orders.find(item => item.id === result.command_id && item.node === node && item.device === result.device);
    if (!order || order.state === "accepted" || order.state === "refused") return;
    order.state = result.accepted ? "accepted" : "refused";
    if (!result.accepted) order.refusal = result.refusal;
    if (result.restart_needed !== undefined) order.restart_needed = result.restart_needed;
    this.options.audit.record({ action: "port_settings.answer", outcome: result.accepted ? "allowed" : "denied", target: `${node}/${order.device}`, detail: result.refusal });
  }
}
