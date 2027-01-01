/**
 * The service orders a wall screen handed over, by the account of the screen and the command_id the screen made, so that one repeated (the screen did not hear the answer) is answered with
 * the same order and sends nothing again, also after a restart of the server. Two screens may use the same command_id: each account has its own list.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { asObject, durableRename, readKeptAs } from "./durable.js";
import type { ServiceOrder } from "./battery_service.js";

const MAX_PER_ACCOUNT = 256;
const MAX_ACCOUNTS = 16;

export class PanelTakenOrders {
  readonly #accounts = new Map<string, Map<string, ServiceOrder>>();
  readonly #file: string;

  constructor(file: string) {
    this.#file = file;
    readKeptAs(file, value => {
      const raw = asObject(value) as { schema?: unknown; accounts?: unknown };
      if (raw.schema !== 1) throw new TypeError("not a file of handed over orders");
      for (const [account, orders] of Object.entries(asObject(raw.accounts)).slice(-MAX_ACCOUNTS)) {
        const kept = Object.entries(asObject(orders)).filter(([, order]) => typeof (order as ServiceOrder | null)?.id === "string");
        this.#accounts.set(account, new Map(kept.slice(-MAX_PER_ACCOUNT) as Array<[string, ServiceOrder]>));
      }
    });
  }

  /** The order taken before under this command_id; none when it was for another operation or another session, which is a new order. */
  find(account: string, commandId: string, op: unknown, sessionId: unknown): ServiceOrder | undefined {
    const order = this.#accounts.get(account)?.get(commandId);
    if (!order || order.op !== op || (sessionId !== undefined && order.session_id !== sessionId)) return undefined;
    return { ...order };
  }

  keep(account: string, commandId: string, order: ServiceOrder): void {
    const orders = this.#accounts.get(account) ?? new Map<string, ServiceOrder>();
    if (!this.#accounts.has(account) && this.#accounts.size >= MAX_ACCOUNTS) this.#accounts.delete(this.#accounts.keys().next().value as string);
    this.#accounts.set(account, orders);
    orders.delete(commandId);
    orders.set(commandId, { ...order });
    if (orders.size > MAX_PER_ACCOUNT) orders.delete(orders.keys().next().value as string);
    this.#save();
  }

  #save(): void {
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      const accounts = Object.fromEntries([...this.#accounts].map(([account, orders]) => [account, Object.fromEntries(orders)]));
      fs.writeFileSync(temporary, JSON.stringify({ schema: 1, accounts }), { encoding: "utf8", mode: 0o600 });
      durableRename(temporary, this.#file);
    } catch { /* still held in memory */ }
  }
}
