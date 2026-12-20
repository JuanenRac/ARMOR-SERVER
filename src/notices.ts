/**
 * The notice level of what A.R.M.O.R. tells people, and what is told. Every alarm and message has a level from 1 to 10 (10 the most serious). A notice under the minimum is still raised, kept
 * and shown in the history and on the screens: it is only not sent to the phones and to the other places the alarms go. Critical alarms, the duress PIN, the panic button and escalations are
 * told whatever the minimum. Repeated lesser alarms are held for a moment and told as one summary. A device of the network an administrator silenced raises no notice for the ports it opens.
 * The settings are kept in `notice-settings.json` of the data directory; each person may raise or lower the minimum of their own phones.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { durableRename } from "./durable.js";
import type { ArmorEvent, ArmorEventBody } from "./events.js";
import { ALWAYS_CODES, CODE_LEVELS, DEFAULT_GROUP_MAX_LEVEL, DEFAULT_GROUP_WINDOW_S, DEFAULT_MIN_LEVEL, HIGH_SEVERITY_LEVELS, MESSAGE_LEVELS, NOTICE_GROUPS } from "./notice_levels.js";
import type { AlertMessage } from "./notify.js";

export type NoticeSettings = { min_level: number; group_window_s: number; group_max_level: number; levels: Record<string, number> };
export class NoticesInvalid extends Error {}

const MAX_USERS = 256;
/** A summary counts every alarm; only this many of them are remembered in full. */
const MAX_HELD = 2000;

/** The level of each thing that can be changed, without any change: the codes, the messages and the codes raised as high (`code.high`). */
export const NOTICE_DEFAULT_LEVELS: Readonly<Record<string, number>> = {
  ...CODE_LEVELS, ...MESSAGE_LEVELS, ...Object.fromEntries(Object.entries(HIGH_SEVERITY_LEVELS).map(([code, level]) => [`${code}.high`, level])),
};

const whole = (value: unknown, low: number, high: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= low && value <= high;

export function parseNoticeChanges(value: unknown, current: NoticeSettings): NoticeSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new NoticesInvalid("the settings must be an object");
  const body = value as Record<string, unknown>;
  for (const key of Object.keys(body)) if (!["min_level", "group_window_s", "group_max_level", "levels"].includes(key)) throw new NoticesInvalid(`unknown setting: ${key.slice(0, 40)}`);
  const out: NoticeSettings = { ...current, levels: { ...current.levels } };
  const number = (key: "min_level" | "group_window_s" | "group_max_level", low: number, high: number): void => {
    if (body[key] === undefined) return;
    if (!whole(body[key], low, high)) throw new NoticesInvalid(`${key} is a whole number from ${low} to ${high}`);
    out[key] = body[key] as number;
  };
  number("min_level", 1, 10);
  number("group_window_s", 0, 3600);
  number("group_max_level", 0, 10);
  if (body.levels !== undefined) {
    if (typeof body.levels !== "object" || body.levels === null || Array.isArray(body.levels)) throw new NoticesInvalid("levels is an object");
    out.levels = {};
    for (const [key, level] of Object.entries(body.levels as Record<string, unknown>)) {
      if (!Object.hasOwn(NOTICE_DEFAULT_LEVELS, key)) throw new NoticesInvalid(`unknown kind of notice: ${key.slice(0, 40)}`);
      if (!whole(level, 1, 10)) throw new NoticesInvalid(`the level of ${key} is a whole number from 1 to 10`);
      if (level !== NOTICE_DEFAULT_LEVELS[key]) out.levels[key] = level;
    }
  }
  return out;
}

export class NoticeStore {
  #settings: NoticeSettings = { min_level: DEFAULT_MIN_LEVEL, group_window_s: DEFAULT_GROUP_WINDOW_S, group_max_level: DEFAULT_GROUP_MAX_LEVEL, levels: {} };
  readonly #users = new Map<string, number>();
  readonly #file: string | undefined;

  constructor(file?: string) {
    this.#file = file;
    if (!file) return;
    let raw: { settings?: unknown; users?: unknown };
    try { raw = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return; }
    if (typeof raw !== "object" || raw === null) return;
    // one value that is wrong (a hand edit) loses only itself; a level of a kind that no longer exists is forgotten
    const kept = (typeof raw.settings === "object" && raw.settings !== null ? raw.settings : {}) as Record<string, unknown>;
    for (const [key, item] of Object.entries(kept)) {
      const clean = key === "levels" && typeof item === "object" && item !== null ? Object.fromEntries(Object.entries(item).filter(([name, level]) => Object.hasOwn(NOTICE_DEFAULT_LEVELS, name) && whole(level, 1, 10))) : item;
      try { this.#settings = parseNoticeChanges({ [key]: clean }, this.#settings); } catch { /* the default stays */ }
    }
    if (typeof raw.users === "object" && raw.users !== null) for (const [user, level] of Object.entries(raw.users).slice(0, MAX_USERS)) if (whole(level, 1, 10)) this.#users.set(user, level);
  }

  settings(): NoticeSettings { return { ...this.#settings, levels: { ...this.#settings.levels } }; }
  update(changes: unknown): NoticeSettings {
    this.#settings = parseNoticeChanges(changes, this.#settings);
    this.#save();
    return this.settings();
  }

  userMin(user: string): number | undefined { return this.#users.get(user); }
  /** The minimum that applies to the phones of a person (a phone with no person follows the server). */
  effectiveMin(user: string): number { return this.#users.get(user) ?? this.#settings.min_level; }
  /** The lowest minimum anybody has: under it nobody at all wants to hear. */
  lowestMin(): number { return Math.min(this.#settings.min_level, ...this.#users.values()); }
  setUserMin(user: string, level: unknown): void {
    if (level !== null && !whole(level, 1, 10)) throw new NoticesInvalid("min_level is a whole number from 1 to 10, or null");
    if (level === null) this.#users.delete(user);
    else {
      if (!this.#users.has(user) && this.#users.size >= MAX_USERS) throw new NoticesInvalid("too many users");
      this.#users.set(user, level);
    }
    this.#save();
  }
  renameUser(from: string, to: string): void {
    const level = this.#users.get(from);
    if (level === undefined || from === to) return;
    this.#users.delete(from);
    this.#users.set(to, level);
    this.#save();
  }
  removeUser(user: string): void { if (this.#users.delete(user)) this.#save(); }

  #of(key: string): number { return this.#settings.levels[key] ?? NOTICE_DEFAULT_LEVELS[key] ?? DEFAULT_MIN_LEVEL; }
  /** The level of an alarm by its code and how serious it was raised (a risky port is raised as high). A code nobody described is told. */
  levelOfCode(code: string, severity?: string): number {
    return severity === "high" && Object.hasOwn(HIGH_SEVERITY_LEVELS, code) ? this.#of(`${code}.high`) : this.#of(code);
  }
  levelOfMessage(message: AlertMessage): number {
    if (message.event === "alarm.raised" && message.code) return this.levelOfCode(message.code, message.severity);
    return this.#of(message.event);
  }
  /** The level of a line of the history that could be told to somebody; undefined for the lines that never are. */
  levelOfEvent(event: ArmorEventBody): number | undefined {
    if (event.type === "alarm") return event.state === "raised" ? this.levelOfCode(event.code, event.severity) : undefined;
    if (event.type === "alert") return event.to === "high" ? this.#of("alert.raised") : event.from === "high" ? this.#of("alert.cleared") : undefined;
    if (event.type === "node") return event.to === "offline" ? this.#of("node.offline") : event.to === "stale" ? this.#of("node.stale") : undefined;
    if (event.type === "camera") return event.to === "offline" ? this.#of("camera.offline") : undefined;
    return undefined;
  }

  /** Told whatever the minimum. */
  always(message: AlertMessage): boolean {
    return message.severity === "critical" || message.event === "alarm.escalated" || message.event === "alert.test" || message.silent === true || (message.code !== undefined && ALWAYS_CODES.has(message.code));
  }

  #save(): void {
    if (!this.#file) return;
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ schema: 1, settings: this.#settings, users: Object.fromEntries(this.#users) }, null, 2), { encoding: "utf8", mode: 0o600 });
      durableRename(temporary, this.#file);
    } catch { /* kept in memory until the next change */ }
  }
}

/** What the server writes on a line of the history about telling it: its level and why it was not told at once. A client that knows no levels reads `quiet` and stays silent. */
export type NoticeMark = { level: number; held?: "level" | "muted" | "grouped"; quiet?: "silenced" };

type Alarmed = Extract<ArmorEvent, { type: "alarm" }>;
type Bucket = { items: Array<{ event: Alarmed; message: AlertMessage }>; count: number; sources: Set<string>; timer: NodeJS.Timeout };

/** The summary of the alarms held in one window: what the history gets and what the places get (the message of the only alarm when there was just one). */
export type Summary = { body: ArmorEventBody; message: AlertMessage };

export type NoticeGateOptions = { store: NoticeStore; muted: (source: string) => boolean; tell: (summary: Summary) => void };

export class NoticeGate {
  readonly #options: NoticeGateOptions;
  readonly #buckets = new Map<string, Bucket>();
  constructor(options: NoticeGateOptions) { this.#options = options; }

  #groupOf(code: string): string { return Object.entries(NOTICE_GROUPS).find(([, codes]) => codes.includes(code))?.[0] ?? code; }

  /** Looks at a line before it is written: what to add to it. `message` is what would be told about it (null when nothing would). */
  mark(body: ArmorEventBody, message: AlertMessage | null): NoticeMark | undefined {
    const { store, muted } = this.#options;
    const level = store.levelOfEvent(body);
    if (level === undefined) return undefined;
    if (body.type === "alarm" && (body.quiet || body.silent)) return { level };   // a battery problem told before, or a duress alarm: told (or not) as it always was
    const always = (body.type === "alarm" && (body.severity === "critical" || ALWAYS_CODES.has(body.code)));
    if (always) return { level };
    if (body.type === "alarm" && body.source_type === "network" && NOTICE_GROUPS.ports!.includes(body.code) && muted(body.source)) return { level, held: "muted", quiet: "silenced" };
    const settings = store.settings();
    const under = level < settings.min_level;
    const grouped = body.type === "alarm" && message?.event === "alarm.raised" && settings.group_window_s > 0 && level <= settings.group_max_level && level >= store.lowestMin();
    if (grouped) return { level, held: "grouped", quiet: "silenced" };
    return under ? { level, held: "level", quiet: "silenced" } : { level };
  }

  /** Holds a grouped alarm until its window ends. */
  hold(event: Alarmed, message: AlertMessage): void {
    const key = `${this.#groupOf(event.code)}:${event.level}`;
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      const timer = setTimeout(() => this.#close(key), this.#options.store.settings().group_window_s * 1000);
      timer.unref();
      bucket = { items: [], count: 0, sources: new Set(), timer };
      this.#buckets.set(key, bucket);
    }
    bucket.count += 1;
    bucket.sources.add(event.source);
    if (bucket.items.length < MAX_HELD) bucket.items.push({ event, message });
  }

  #close(key: string): void {
    const bucket = this.#buckets.get(key);
    if (!bucket) return;
    this.#buckets.delete(key);
    clearTimeout(bucket.timer);
    const first = bucket.items[0]!;
    const { event, message } = first, count = bucket.count, devices = bucket.sources.size, level = event.level!;
    const under = level < this.#options.store.settings().min_level;
    const body: ArmorEventBody = { type: "alarm", alarm_id: event.alarm_id, state: "raised", severity: event.severity, source: event.source, source_type: event.source_type, code: event.code, level, count, devices, ...(under ? { held: "level" as const, quiet: "silenced" as const } : {}) };
    this.#options.tell({ body, message: count === 1 ? { ...message, level } : { ...message, event: "alarm.summary", at: new Date().toISOString(), level, count, devices } });
  }

  /** Tells everything held now (the server is stopping, or a test does not want to wait). */
  flush(): void { for (const key of [...this.#buckets.keys()]) this.#close(key); }
}
