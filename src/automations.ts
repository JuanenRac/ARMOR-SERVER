/**
 * Automations: "when this happens, do that". A trigger is a device reaching a state, an alarm being raised, or the system being armed
 * or disarmed; it may be limited to one mode; its actions switch a device on or off (optionally for a while, then back) or send the

 * alarm notification. A trigger of the kind `schedule` (presence simulation, "vacation mode") fires once a day at a time of day moved by a random but repeatable amount (`jitter_min`,
 * from a seed, so that a test and a log can say why it fired when it did), on the chosen days, and only while the security option `vacation.mode` is on and the system is armed in
 * the mode away: it never runs at home. An automation can run at most a few times a minute, so a flapping sensor cannot make a light strobe or flood a phone.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import type { Alarm } from "./alarms.js";
import type { DeviceChange } from "./devices/registry.js";
import type { Severity } from "./devices/catalog.js";
import type { SecurityMode } from "./store.js";
import { durableRename, readKept } from "./durable.js";

export type Trigger =
  /** `op` (numbers only): "eq" (the default) waits for the value, "gt" for it to go above `equals` and "lt" for it to go below: a temperature over 30, a battery under 20. */
  | { type: "device"; device_id: string; field: string; equals: boolean | number; op?: "eq" | "gt" | "lt" }
  | { type: "alarm"; severity?: Severity; source_type?: "node" | "camera" | "device" | "solar" | "electrical" | "network" | "alarm"; source_id?: string }
  | { type: "mode"; mode: SecurityMode }
  /** Once a day at `at` (HH:MM, the clock of the server) moved by up to `jitter_min` minutes either way, on `days` (0 = Sunday; all when absent), from `seed` (the id of the automation when absent). Only in vacation mode, armed away. */
  | { type: "schedule"; at: string; days?: number[]; jitter_min?: number; seed?: string }
  /** Fires when the sum of the words "home" and "away" that the phones told the server becomes this one (option `presence.by_user`; see presence.ts). */
  | { type: "presence"; state: "everyone_away" | "someone_home" };
export type Action = { type: "device"; device_id: string; command: "on" | "off" | "toggle"; /** Switch back after this many seconds. */ for_s?: number } | { type: "notify" };
export type Automation = {
  id: string; name: string; enabled: boolean; trigger: Trigger; when_mode: "any" | SecurityMode; actions: Action[];
  created_at: string; last_run: string | null; runs: number;
};
export type AutomationInput = Partial<Pick<Automation, "name" | "enabled" | "trigger" | "when_mode" | "actions">>;

export const MAX_AUTOMATIONS = 100, MAX_ACTIONS = 6, MAX_FOR_S = 3600, MAX_RUNS_PER_MINUTE = 6;
const AUTOMATION_ID = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const SEVERITIES: readonly string[] = ["critical", "high", "warning"];
const FIELD = /^[a-z_]{2,20}$/;
const ID = /^[A-Za-z0-9._-]{1,80}$/;
/** How long a reversal that fails waits before each new try (the last one repeats), and for how long after its time it is still tried. */
export const REVERSAL_RETRY_MS: readonly number[] = [5_000, 15_000, 60_000, 300_000];
export const REVERSAL_GIVE_UP_MS = 24 * 3600_000;
export const MAX_JITTER_MIN = 120;
/** A schedule fires only this long after its moment (a server that was down at that hour does not switch a light on at noon). */
export const SCHEDULE_GRACE_MIN = 30;
const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)$/;
const SEED = /^[A-Za-z0-9._-]{1,32}$/;

/** A number from 0 up to 1 that depends only on the text (FNV-1a and a mixing step): the same seed and day give the same minute of jitter, on every machine. */
export function seededUnit(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 0x01000193) >>> 0; }
  hash = Math.imul(hash ^ (hash >>> 15), 0x2c1b3c6d) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 12), 0x297a2d39) >>> 0;
  return ((hash ^ (hash >>> 15)) >>> 0) / 4294967296;
}

/** The minute of the day (0 to 1439) at which a schedule fires on a day, with its jitter. */
export function scheduledMinute(trigger: { at: string; jitter_min?: number }, seed: string, day: string): number {
  const match = TIME_OF_DAY.exec(trigger.at);
  const base = match ? Number(match[1]) * 60 + Number(match[2]) : 0;
  const jitter = trigger.jitter_min ?? 0;
  const offset = jitter > 0 ? Math.round((seededUnit(`${seed}|${day}`) * 2 - 1) * jitter) : 0;
  return Math.min(1439, Math.max(0, base + offset));
}

export class AutomationError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 404 | 409 = 400) { super(message); }
}

function cleanTrigger(raw: unknown): Trigger {
  const t = (raw ?? {}) as Record<string, unknown>;
  if (t.type === "device") {
    if (typeof t.device_id !== "string" || !ID.test(t.device_id)) throw new AutomationError("invalid_trigger", "the trigger needs a device");
    if (typeof t.field !== "string" || !FIELD.test(t.field)) throw new AutomationError("invalid_trigger", "the trigger needs a field");
    if (typeof t.equals !== "boolean" && !(typeof t.equals === "number" && Number.isFinite(t.equals))) throw new AutomationError("invalid_trigger", "the trigger needs a value to wait for");
    if (t.op !== undefined && t.op !== "eq" && t.op !== "gt" && t.op !== "lt") throw new AutomationError("invalid_trigger", "the comparison is eq, gt or lt");
    if ((t.op === "gt" || t.op === "lt") && typeof t.equals !== "number") throw new AutomationError("invalid_trigger", "gt and lt compare numbers");
    return { type: "device", device_id: t.device_id, field: t.field, equals: t.equals, ...(t.op === "gt" || t.op === "lt" ? { op: t.op } : {}) };
  }
  if (t.type === "alarm") {
    const trigger: Trigger = { type: "alarm" };
    if (t.severity !== undefined && t.severity !== "") { if (!SEVERITIES.includes(t.severity as string)) throw new AutomationError("invalid_trigger", "unknown severity"); trigger.severity = t.severity as Severity; }
    if (t.source_type !== undefined && t.source_type !== "") { if (!["node", "camera", "device", "solar", "electrical", "network", "alarm"].includes(t.source_type as string)) throw new AutomationError("invalid_trigger", "unknown source"); trigger.source_type = t.source_type as NonNullable<Extract<Trigger, { type: "alarm" }>["source_type"]>; }
    if (typeof t.source_id === "string" && t.source_id) { if (!ID.test(t.source_id)) throw new AutomationError("invalid_trigger", "invalid source id"); trigger.source_id = t.source_id; }
    return trigger;
  }
  if (t.type === "schedule") {
    if (typeof t.at !== "string" || !TIME_OF_DAY.test(t.at)) throw new AutomationError("invalid_trigger", "the schedule needs a time of day, HH:MM");
    const out: Trigger = { type: "schedule", at: t.at };
    if (t.days !== undefined) {
      if (!Array.isArray(t.days) || t.days.length === 0 || t.days.length > 7 || !t.days.every(day => Number.isInteger(day) && day >= 0 && day <= 6)) throw new AutomationError("invalid_trigger", "the days are whole numbers from 0 (Sunday) to 6");
      out.days = [...new Set(t.days as number[])].sort();
    }
    if (t.jitter_min !== undefined) {
      if (typeof t.jitter_min !== "number" || !Number.isInteger(t.jitter_min) || t.jitter_min < 0 || t.jitter_min > MAX_JITTER_MIN) throw new AutomationError("invalid_trigger", `the jitter is a whole number of minutes from 0 to ${MAX_JITTER_MIN}`);
      if (t.jitter_min > 0) out.jitter_min = t.jitter_min;
    }
    if (t.seed !== undefined && t.seed !== "") {
      if (typeof t.seed !== "string" || !SEED.test(t.seed)) throw new AutomationError("invalid_trigger", "the seed is up to 32 letters, digits, dots, dashes or underscores");
      out.seed = t.seed;
    }
    return out;
  }
  if (t.type === "presence") {
    if (t.state !== "everyone_away" && t.state !== "someone_home") throw new AutomationError("invalid_trigger", "the presence trigger waits for everyone_away or someone_home");
    return { type: "presence", state: t.state };
  }
  if (t.type === "mode" && (t.mode === "armed" || t.mode === "disarmed")) return { type: "mode", mode: t.mode };
  throw new AutomationError("invalid_trigger", "unknown kind of trigger");
}

function cleanActions(raw: unknown): Action[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new AutomationError("invalid_actions", "an automation needs at least one action");
  if (raw.length > MAX_ACTIONS) throw new AutomationError("invalid_actions", `at most ${MAX_ACTIONS} actions`);
  return raw.map(item => {
    const a = (item ?? {}) as Record<string, unknown>;
    if (a.type === "notify") return { type: "notify" } as Action;
    if (a.type === "device" && typeof a.device_id === "string" && ID.test(a.device_id) && (a.command === "on" || a.command === "off" || a.command === "toggle")) {
      const forS = typeof a.for_s === "number" && Number.isFinite(a.for_s) ? Math.min(MAX_FOR_S, Math.max(0, Math.round(a.for_s))) : 0;
      return { type: "device", device_id: a.device_id, command: a.command, ...(forS > 0 && a.command !== "toggle" ? { for_s: forS } : {}) } as Action;
    }
    throw new AutomationError("invalid_actions", "an action is not valid");
  });
}

export type AutomationOptions = {
  file: string;
  now?: () => Date;
  mode: () => SecurityMode;
  /** Whether the schedules may run now: the option `vacation.mode` is on and the system is armed away. Absent: they never run. */
  scheduling?: () => boolean;
  /** Runs one action. Rejections are caught and reported through `onResult`. */
  run: (action: Action, automation: Automation) => Promise<void>;
  onResult?: (automation: Automation, action: Action, ok: boolean, detail?: string) => void;
  warn?: (message: string) => void;
};

type PendingReversal = { automation_id: string; device_id: string; command: "on" | "off"; due_ms: number };

export class AutomationEngine {
  readonly #options: AutomationOptions;
  readonly #now: () => Date;
  #automations = new Map<string, Automation>();
  readonly #recent = new Map<string, number[]>();
  readonly #timers = new Set<NodeJS.Timeout>();
  /** The timer of each pending reversal, by key: a second trigger replaces it, so the first cannot switch the thing back before the new time is up. */
  readonly #reversalTimers = new Map<string, NodeJS.Timeout>();
  /** The "switch it back after N seconds" that are still to be done: kept in the file, so that a restart in between does not leave a siren or a light on for ever. */
  readonly #pending = new Map<string, PendingReversal>();
  #saveTimer: NodeJS.Timeout | undefined;
  /** The day each schedule last ran on, so that it runs once a day (kept in memory: a restart the same day inside the grace could repeat it once). */
  readonly #scheduledDay = new Map<string, string>();

  constructor(options: AutomationOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    try {
      const raw = (readKept(options.file) ?? {}) as { automations?: unknown };
      for (const item of Array.isArray(raw.automations) ? raw.automations.slice(0, MAX_AUTOMATIONS) : []) {
        try {
          const a = item as Automation;
          if (typeof a.id !== "string" || !AUTOMATION_ID.test(a.id)) continue;
          this.#automations.set(a.id, { id: a.id, name: String(a.name ?? a.id).slice(0, 80), enabled: a.enabled !== false, trigger: cleanTrigger(a.trigger), when_mode: a.when_mode === "armed" || a.when_mode === "disarmed" ? a.when_mode : "any", actions: cleanActions(a.actions), created_at: String(a.created_at ?? this.#now().toISOString()), last_run: typeof a.last_run === "string" ? a.last_run : null, runs: Number.isInteger(a.runs) ? a.runs : 0 });
        } catch { /* skip a damaged entry */ }
      }
      for (const item of Array.isArray((raw as { pending?: unknown }).pending) ? (raw as { pending: unknown[] }).pending.slice(0, 200) : []) {
        const entry = item as Partial<PendingReversal>;
        if (typeof entry?.automation_id === "string" && typeof entry.device_id === "string" && ID.test(entry.device_id) && (entry.command === "on" || entry.command === "off") && Number.isFinite(entry.due_ms)) {
          this.#pending.set(`${entry.automation_id}:${entry.device_id}`, { automation_id: entry.automation_id, device_id: entry.device_id, command: entry.command, due_ms: entry.due_ms as number });
        }
      }
    } catch { /* none yet */ }
  }

  /** Called once the server is running (the devices and the broker are there): the reversals left over from before a restart are done, the ones not yet due are waited for. */
  resumePending(): void {
    for (const entry of [...this.#pending.values()]) this.#scheduleReversal(entry, Math.max(1000, entry.due_ms - this.#now().getTime()));
  }

  #closed = false;

  #scheduleReversal(entry: PendingReversal, waitMs: number, failures = 0): void {
    const key = `${entry.automation_id}:${entry.device_id}`;
    this.#pending.set(key, entry);
    this.#save();
    const earlier = this.#reversalTimers.get(key);
    if (earlier) { clearTimeout(earlier); this.#timers.delete(earlier); }
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#reversalTimers.delete(key);
      const automation = this.#automations.get(entry.automation_id) ?? ({ id: entry.automation_id, name: entry.automation_id, enabled: true, trigger: { type: "mode", mode: "armed" }, when_mode: "any", actions: [], runs: 0 } as unknown as Automation);
      const revert: Action = { type: "device", device_id: entry.device_id, command: entry.command };
      // It is forgotten only once it has worked (a siren is not left on because the broker was away for a moment). A newer run of the automation replaces it.
      const done = (): void => { if (this.#pending.get(key) === entry) { this.#pending.delete(key); this.#save(); } };
      void this.#options.run(revert, automation).then(() => { done(); this.#options.onResult?.(automation, revert, true); }, (error: Error) => {
        const giveUp = this.#now().getTime() - entry.due_ms >= REVERSAL_GIVE_UP_MS;
        if (failures === 0 || giveUp) this.#options.onResult?.(automation, revert, false, error.message);
        if (giveUp) done();
        else if (!this.#closed && this.#pending.get(key) === entry) this.#scheduleReversal(entry, REVERSAL_RETRY_MS[Math.min(failures, REVERSAL_RETRY_MS.length - 1)], failures + 1);
      });
    }, waitMs);
    timer.unref();
    this.#timers.add(timer);
    this.#reversalTimers.set(key, timer);
  }

  #save(): void {
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => { this.#saveTimer = undefined; this.flush(); }, 500);
    this.#saveTimer.unref();
  }

  flush(): void {
    if (this.#saveTimer) { clearTimeout(this.#saveTimer); this.#saveTimer = undefined; }
    try {
      fs.mkdirSync(path.dirname(this.#options.file), { recursive: true });
      const temporary = `${this.#options.file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ schema: 1, automations: [...this.#automations.values()], pending: [...this.#pending.values()] }, null, 1), { encoding: "utf8", mode: 0o600 });
      durableRename(temporary, this.#options.file);
    } catch (error) { this.#options.warn?.(`the automations file could not be written: ${(error as Error).message}`); }
  }

  close(): void { this.#closed = true; for (const timer of this.#timers) clearTimeout(timer); this.#timers.clear(); this.#reversalTimers.clear(); this.flush(); }

  list(): Automation[] { return [...this.#automations.values()]; }
  get(id: string): Automation | undefined { return this.#automations.get(id); }

  create(input: AutomationInput & { id?: string }): Automation {
    if (this.#automations.size >= MAX_AUTOMATIONS) throw new AutomationError("too_many", `at most ${MAX_AUTOMATIONS} automations`, 409);
    const name = typeof input.name === "string" ? input.name.trim().slice(0, 80) : "";
    if (!name) throw new AutomationError("invalid_name", "an automation needs a name");
    let id = input.id ?? name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
    if (!AUTOMATION_ID.test(id)) id = `auto-${Date.now()}`;
    for (let index = 2; this.#automations.has(id) && index < 1000; index += 1) id = `${id.replace(/-\d+$/, "")}-${index}`;
    const automation: Automation = {
      id, name, enabled: input.enabled !== false, trigger: cleanTrigger(input.trigger), when_mode: input.when_mode === "armed" || input.when_mode === "disarmed" ? input.when_mode : "any",
      actions: cleanActions(input.actions), created_at: this.#now().toISOString(), last_run: null, runs: 0,
    };
    this.#automations.set(id, automation);
    this.#save();
    return automation;
  }

  update(id: string, input: AutomationInput): Automation {
    const current = this.#automations.get(id);
    if (!current) throw new AutomationError("not_found", "no such automation", 404);
    const next: Automation = {
      ...current,
      ...(input.name !== undefined ? { name: (typeof input.name === "string" ? input.name.trim().slice(0, 80) : "") || current.name } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled === true } : {}),
      ...(input.trigger !== undefined ? { trigger: cleanTrigger(input.trigger) } : {}),
      ...(input.when_mode !== undefined ? { when_mode: input.when_mode === "armed" || input.when_mode === "disarmed" ? input.when_mode : "any" } : {}),
      ...(input.actions !== undefined ? { actions: cleanActions(input.actions) } : {}),
    };
    this.#automations.set(id, next);
    this.#save();
    return next;
  }

  remove(id: string): void {
    if (!this.#automations.delete(id)) throw new AutomationError("not_found", "no such automation", 404);
    this.#save();
  }

  #allowed(automation: Automation): boolean {
    const now = this.#now().getTime(), recent = (this.#recent.get(automation.id) ?? []).filter(time => now - time < 60_000);
    if (recent.length >= MAX_RUNS_PER_MINUTE) { this.#recent.set(automation.id, recent); return false; }
    recent.push(now);
    this.#recent.set(automation.id, recent);
    return true;
  }

  /** Run an automation now (for a test from Studio), regardless of its trigger, but not of the rate limit. */
  async runNow(id: string): Promise<void> {
    const automation = this.#automations.get(id);
    if (!automation) throw new AutomationError("not_found", "no such automation", 404);
    await this.#execute(automation);
  }

  async #execute(automation: Automation): Promise<void> {
    if (!this.#allowed(automation)) { this.#options.onResult?.(automation, automation.actions[0], false, "rate limited"); return; }
    automation.last_run = this.#now().toISOString();
    automation.runs += 1;
    this.#save();
    for (const action of automation.actions) {
      try {
        await this.#options.run(action, automation);
        this.#options.onResult?.(automation, action, true);
        if (action.type === "device" && action.for_s) {
          this.#scheduleReversal({ automation_id: automation.id, device_id: action.device_id, command: action.command === "on" ? "off" : "on", due_ms: this.#now().getTime() + action.for_s * 1000 }, action.for_s * 1000);
        }
      } catch (error) { this.#options.onResult?.(automation, action, false, error instanceof Error ? error.message : "failed"); }
    }
  }

  #fire(match: (automation: Automation) => boolean): void {
    const mode = this.#options.mode();
    for (const automation of this.#automations.values()) {
      if (!automation.enabled || (automation.when_mode !== "any" && automation.when_mode !== mode) || !match(automation)) continue;
      void this.#execute(automation);
    }
  }

  handleDevice(change: DeviceChange): void {
    for (const item of change.changes) {
      this.#fire(a => {
        const trigger = a.trigger;
        if (trigger.type !== "device" || trigger.device_id !== change.device.id || trigger.field !== item.field) return false;
        // A threshold fires when the value crosses it, not on every report beyond it.
        if (trigger.op === "gt") return typeof item.to === "number" && typeof trigger.equals === "number" && item.to > trigger.equals && !(typeof item.from === "number" && item.from > trigger.equals);
        if (trigger.op === "lt") return typeof item.to === "number" && typeof trigger.equals === "number" && item.to < trigger.equals && !(typeof item.from === "number" && item.from < trigger.equals);
        return trigger.equals === item.to;
      });
    }
  }
  handleAlarm(alarm: Alarm): void {
    // A silent alarm (a duress disarm) sets nothing off: a siren or a light that answers it would tell whoever is forcing the person that it has been noticed.
    if (alarm.silent) return;
    this.#fire(a => a.trigger.type === "alarm" && (!a.trigger.severity || a.trigger.severity === alarm.severity) && (!a.trigger.source_type || a.trigger.source_type === alarm.source.type) && (!a.trigger.source_id || a.trigger.source_id === alarm.source.id));
  }
  /** Once a minute: runs the schedules whose moment of today has come (not more than the grace after it, and once a day). Returns how many were run. */
  tick(): number {
    if (!this.#options.scheduling?.()) return 0;
    const now = this.#now();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const minute = now.getHours() * 60 + now.getMinutes();
    let ran = 0;
    this.#fire(automation => {
      const trigger = automation.trigger;
      if (trigger.type !== "schedule" || (trigger.days && !trigger.days.includes(now.getDay())) || this.#scheduledDay.get(automation.id) === day) return false;
      const due = scheduledMinute(trigger, trigger.seed ?? automation.id, day);
      if (minute < due || minute - due > SCHEDULE_GRACE_MIN) return false;
      this.#scheduledDay.set(automation.id, day);
      ran += 1;
      return true;
    });
    return ran;
  }

  /** The sum of the words of home or away became `state`: the automations that wait for it run (the caller only calls this while the option is on and the sum changed). */
  handlePresence(state: "everyone_away" | "someone_home"): void { this.#fire(a => a.trigger.type === "presence" && a.trigger.state === state); }

  handleMode(mode: SecurityMode): void { this.#fire(a => a.trigger.type === "mode" && a.trigger.mode === mode); }
}
