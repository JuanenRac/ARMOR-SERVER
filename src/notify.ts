/**
 * A.R.M.O.R. alarm output: turns the events that matter into a signed webhook
 * call and an MQTT message. Delivery never blocks ingestion, retries with
 * back-off, and its failures are audited, never thrown into the request path.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AuditLog } from "./audit.js";
import { durableRename, readKept } from "./durable.js";
import type { ArmorEvent } from "./events.js";
import type { SecurityMode } from "./store.js";
import { alertText, type AlertLanguage } from "./alert_text.js";
import { SABOTAGE_CODES } from "./node_health.js";
import { skipUsers, type NotifyChannel } from "./channels.js";
import type { NoticeStore } from "./notices.js";

export const ALERT_TOPIC = "armor/server/alert";
export type AlertMessage = {
  service: "armor-server";
  event: "alert.raised" | "alert.cleared" | "node.offline" | "node.stale" | "camera.offline" | "alarm.raised" | "alarm.escalated" | "automation.notify" | "login.remote" | "alert.test" | "alarm.summary";
  at: string;
  mode: SecurityMode;
  node_id?: string;
  camera_id?: string;
  targets?: number;
  /** For a device or a solar alarm: which alarm, how serious, what, and the device (or, for solar equipment, its "node/device" path). */
  /** For an escalation: the minutes the alarm has waited for a person. */
  minutes?: number;
  /** The notice level, 1 to 10 (see notices.ts). */
  level?: number;
  /** On a summary of repeated alarms: how many, and from how many devices. */
  count?: number; devices?: number;
  alarm_id?: string; severity?: "critical" | "high" | "warning"; code?: string; device_id?: string; solar_id?: string; electrical_id?: string; alarm_node_id?: string; network_id?: string;
  /** A silent alarm (a duress disarm): sent only to the places that carry silent news (the webhook, Telegram, ntfy), never to the broker, a push or Home Assistant. */
  silent?: true;
  /** For an automation that notifies: which one, and the alarm or device that set it off when there is one. */
  automation?: string;
  /** For a sign-in from outside the house at a place not seen before: who, and from which address. */
  login_user?: string; login_from?: string;
  /** The country of that address (two capital letters) when the server has a country database, and `true` when the person had never signed in from it. */
  login_country?: string; login_country_new?: true;
};

/**
 * Which events are worth waking someone for: a node reaching "high" (and
 * clearing), and a node that goes offline or silent while the system is armed
 * (a dead sensor is how a perimeter is defeated), and a camera that stops
 * answering while armed.
 */
/** What a phone needs to tell an event in its own language: the data of a push message (see pushDataOf). Kept apart from the message, which is what the webhook and the broker carry. */
const pushData = new WeakMap<AlertMessage, Record<string, string>>();
export const pushDataOf = (message: AlertMessage): Record<string, string> | undefined => pushData.get(message);

function pushDataFor(event: ArmorEvent, mode: SecurityMode): Record<string, string> {
  const data: Record<string, string> = { event_id: String(event.id), type: event.type, at: event.at, armed: String(mode === "armed") };
  const put = (key: string, value: unknown) => { if (value !== undefined && value !== null && value !== "") data[key] = String(value); };
  put("level", event.level); put("count", event.count); put("devices", event.devices);
  switch (event.type) {
    case "alert": put("node_id", event.node_id); put("from", event.from); put("to", event.to); put("targets", event.targets); break;
    case "node": put("node_id", event.node_id); put("from", event.from); put("to", event.to); break;
    case "camera": put("camera_id", event.camera_id); put("from", event.from); put("to", event.to); break;
    case "device": put("device_id", event.device_id); put("field", event.field); put("to", event.to); break;
    case "alarm": if (!(event.count !== undefined && event.count > 1)) put("alarm_id", event.alarm_id); put("source", event.source); put("source_type", event.source_type); put("to", event.state); put("severity", event.severity); put("code", event.code); break;
    default: break;
  }
  return data;
}

export function alertMessageFor(event: ArmorEvent, mode: SecurityMode): AlertMessage | null {
  const message = alertMessageForEvent(event, mode);
  if (message) {
    if (event.level !== undefined) message.level = event.level;
    pushData.set(message, pushDataFor(event, mode));
  }
  return message;
}

/** Gives a message that was not made from this line (the summary of repeated alarms) the data a phone needs to tell it in its own language. */
export function withPushData(message: AlertMessage, event: ArmorEvent, mode: SecurityMode): AlertMessage {
  pushData.set(message, pushDataFor(event, mode));
  return message;
}

function alertMessageForEvent(event: ArmorEvent, mode: SecurityMode): AlertMessage | null {
  const base = { service: "armor-server" as const, at: event.at, mode };
  // a battery problem told before (or silenced) stays in the history and on the screens, and is not announced again
  if (event.type === "alarm" && event.quiet && !event.held) return null;   // `held` says it was the notice settings that quietened it, which are applied where it is sent
  if (event.type === "alert") {
    if (event.to === "high") return { ...base, event: "alert.raised", node_id: event.node_id, targets: event.targets };
    if (event.from === "high") return { ...base, event: "alert.cleared", node_id: event.node_id, targets: event.targets };
  }
  if (event.type === "node" && mode === "armed") {
    if (event.to === "offline") return { ...base, event: "node.offline", node_id: event.node_id };
    if (event.to === "stale") return { ...base, event: "node.stale", node_id: event.node_id };
  }
  if (event.type === "camera" && mode === "armed" && event.to === "offline") return { ...base, event: "camera.offline", camera_id: event.camera_id };
  // Nodes and cameras already have their own messages above; a device alarm (smoke, a door, a flood...) is announced here.
  if (event.type === "alarm" && event.state === "raised" && event.source_type === "device") return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, device_id: event.source };
  // A node or a camera that was already down when the system was armed: its fall was not news then, and nothing else would say it now.
  if (event.type === "alarm" && event.state === "raised" && event.announce && event.source_type === "node") return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, node_id: event.source };
  if (event.type === "alarm" && event.state === "raised" && event.announce && event.source_type === "camera") return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, camera_id: event.source };
  // A radar that has been covered or suspects its Wi-Fi is being jammed is somebody working against the system: told while it is armed. Every other health warning of a node stays in the consoles.
  if (event.type === "alarm" && event.state === "raised" && event.source_type === "node" && mode === "armed" && SABOTAGE_CODES.has(event.code)) return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, node_id: event.source };
  // Solar equipment: an inverter fault, a battery that is low or protecting itself, or equipment that went silent (the alarm centre raises each once until it clears).
  // A camera that saw movement (the observation service): told with the camera; "camera_down" has its own message above.
  if (event.type === "alarm" && event.state === "raised" && event.source_type === "camera" && event.code === "camera_motion") return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, camera_id: event.source };
  if (event.type === "alarm" && event.state === "raised" && event.source_type === "solar") return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, solar_id: event.source };
  // An electrical node: a meter's alarm, the mains out of range, the grid lost or a node that went silent.
  if (event.type === "alarm" && event.state === "raised" && event.source_type === "electrical") return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, electrical_id: event.source };
  // The panel of an ARMOR-NODE-ALARM node (sounding, tamper, locked out, gone quiet) and the local network (a new device, an open port, the internet down): the most serious
  // events of the system must reach the same places as any other alarm, whether the server is armed or not (the panel decides on its own whether it is armed).
  if (event.type === "alarm" && event.state === "raised" && event.source_type === "alarm") return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, alarm_node_id: event.source, ...(event.silent ? { silent: true as const } : {}) };
  if (event.type === "alarm" && event.state === "raised" && event.source_type === "network") return { ...base, event: "alarm.raised", alarm_id: event.alarm_id, severity: event.severity, code: event.code, network_id: event.source };
  return null;
}

export const signBody = (secret: string, body: string): string => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

export type NotifierOptions = {
  webhookUrl?: string;
  webhookSecret?: string;
  audit: AuditLog;
  fetchImpl?: typeof fetch;
  /** Waits before each retry; the number of entries is the number of retries. */
  retryDelaysMs?: number[];
  timeoutMs?: number;
  /** Other places the alarms go (Telegram, Home Assistant), and the language their sentences are told in. */
  channels?: NotifyChannel[];
  language?: AlertLanguage;
  /** True while a silent alarm may also go to the places that are marked `pushesSilent` (option alarm.duress_hide_trail). */
  silentPush?: () => boolean;
  /** The levels and the minimum (see notices.ts): without them everything is told. */
  notices?: NoticeStore;
  /** Where the important notices not yet delivered are kept, so that a network that is down or a restart does not lose them. Without it they are only held in memory. */
  pendingFile?: string;
  /** How often what is waiting is tried again, how old it may get and how many are kept. */
  pendingRetryMs?: number; pendingMaxAgeMs?: number; pendingMax?: number;
};

/** A notice that a place has not taken yet, with what a phone needs to tell it (kept apart from the message, see pushDataOf and skipUsers). */
type Pending = { lane: string; since: number; message: AlertMessage; push?: Record<string, string>; skip?: string[] };

/** The news that is still worth having hours later: an alarm, an intrusion, a sensor gone silent. A test, a clearing or a sign-in is not kept. */
const KEPT_EVENTS: ReadonlySet<AlertMessage["event"]> = new Set(["alarm.raised", "alarm.escalated", "alarm.summary", "alert.raised", "node.offline", "node.stale", "camera.offline", "automation.notify"]);

/** What a test of one place came to. */
export type ChannelTest = { channel: string; ok: boolean; detail: string };

const MAX_QUEUE = 100;

/** A critical alarm (or one that has gone unattended) does not wait behind the messages of lesser news. */
const urgent = (message: AlertMessage): boolean => message.severity === "critical" || message.event === "alarm.escalated";

/**
 * One place the alarms go (the webhook, Telegram, ntfy, ...) with its own queue and its own worker: a place that is down - each message of it takes minutes of retries - delays
 * only itself, never the news for the other places, and an urgent message goes in front of the ones that are not.
 */
/** What one place has come to since the server started: the messages it took, the ones that never arrived after the retries, the ones dropped from a full queue, and the last of each. */
export type ChannelMetrics = { delivered: number; failed: number; dropped: number; queued: number; last_delivered_at?: string; last_failure_at?: string; last_failure?: string };
type Lane = { id: string; action: string; queue: AlertMessage[]; running: boolean; counts: Omit<ChannelMetrics, "queued">; attempt: (message: AlertMessage) => Promise<{ ok: boolean; detail: string; final?: boolean }> };

export class AlertNotifier {
  readonly #options: NotifierOptions;
  readonly #fetch: typeof fetch;
  readonly #delays: number[];
  #publish: ((topic: string, payload: string) => void) | undefined;
  readonly #lanes = new Map<string, Lane>();
  #closed = false;
  readonly #timers = new Set<NodeJS.Timeout>();
  #pending: Pending[] = [];
  /** The kept notices whose retries are spent: they wait for the place to answer again. The others are in a queue. */
  readonly #waiting = new Set<Pending>();
  readonly #kept = new WeakMap<AlertMessage, Map<string, Pending>>();
  readonly #retrying = new Set<string>();

  constructor(options: NotifierOptions) {
    this.#options = options;
    this.#fetch = options.fetchImpl ?? fetch;
    this.#delays = options.retryDelaysMs ?? [1_000, 4_000, 15_000];
    this.#loadPending();
  }

  #loadPending(): void {
    if (!this.#options.pendingFile) return;
    const list = (readKept(this.#options.pendingFile) as { pending?: unknown } | undefined)?.pending;
    if (!Array.isArray(list)) return;
    for (const item of list as Pending[]) {
      if (!item || typeof item.lane !== "string" || !Number.isFinite(item.since) || !item.message || typeof item.message.event !== "string") continue;
      this.#remember(item);
      this.#waiting.add(item);
    }
  }

  /**
   * Sends what an earlier run could not deliver, and keeps trying every so often. Called once, when the places are set up (the broker and the channels).
   */
  resume(): void {
    if (this.#closed || !this.#options.pendingFile) return;
    const timer = setInterval(() => { void this.retryPending(); }, this.#options.pendingRetryMs ?? 60_000);
    timer.unref(); this.#timers.add(timer);
    void this.retryPending();
  }

  /** Tries the waiting notices of every place once, oldest first; a place that still does not answer keeps them. */
  async retryPending(): Promise<void> {
    this.#expire();
    const lanes = new Set([...this.#waiting].map(item => item.lane));
    await Promise.all([...lanes].map(id => this.#retryLane(id)));
  }

  async #retryLane(id: string): Promise<void> {
    if (this.#retrying.has(id) || this.#closed) return;
    const lane = this.#laneFor(id);
    if (!lane) return;   // the place is no longer set up: its notices go when they are too old
    this.#retrying.add(id);
    try {
      for (const item of [...this.#waiting].filter(entry => entry.lane === id)) {
        if (this.#closed) return;
        const result = await lane.attempt(item.message);
        if (result.ok) {
          lane.counts.delivered += 1; lane.counts.last_delivered_at = new Date().toISOString();
          this.#options.audit.record({ action: lane.action, outcome: "allowed", target: item.message.event, detail: "delivered late" });
          this.#forget(item);
        } else if (result.final) {
          this.#options.audit.record({ action: lane.action, outcome: "failed", target: item.message.event, detail: result.detail });
          this.#forget(item);
        } else return;
      }
    } finally { this.#retrying.delete(id); }
  }

  #remember(item: Pending): void {
    if (item.push) pushData.set(item.message, item.push);
    if (item.skip) skipUsers.set(item.message, new Set(item.skip));
    this.#pending.push(item);
    let lanes = this.#kept.get(item.message);
    if (!lanes) this.#kept.set(item.message, lanes = new Map());
    lanes.set(item.lane, item);
  }

  #keep(lane: string, message: AlertMessage): void {
    if (!this.#options.pendingFile || !(KEPT_EVENTS.has(message.event) || message.severity === "critical")) return;
    const push = pushData.get(message), skip = skipUsers.get(message);
    this.#remember({ lane, since: Date.now(), message, ...(push ? { push } : {}), ...(skip ? { skip: [...skip] } : {}) });
    while (this.#pending.length > (this.#options.pendingMax ?? 100)) this.#forget(this.#pending[0], false);
    this.#writePending();
  }

  #forget(item: Pending, write = true): void {
    const at = this.#pending.indexOf(item);
    if (at < 0) return;
    this.#pending.splice(at, 1);
    this.#waiting.delete(item);
    this.#kept.get(item.message)?.delete(item.lane);
    if (write) this.#writePending();
  }

  #expire(): void {
    const oldest = Date.now() - (this.#options.pendingMaxAgeMs ?? 24 * 3_600_000);
    for (const item of this.#pending.filter(entry => entry.since < oldest)) {
      this.#options.audit.record({ action: `alert.${item.lane}`, outcome: "failed", target: item.message.event, detail: "too old, given up" });
      this.#forget(item);
    }
  }

  #writePending(): void {
    const file = this.#options.pendingFile;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ schema: 1, pending: this.#pending }), { encoding: "utf8", mode: 0o600 });
      durableRename(temporary, file);
    } catch { /* a full disk: the notice is still tried from memory */ }
  }

  /** Connect the MQTT output once the broker client exists. */
  setPublisher(publish: (topic: string, payload: string) => void): void { this.#publish = publish; }

  get enabled(): boolean { return Boolean(this.#options.webhookUrl || this.#publish || this.#channels.length > 0); }

  get #channels(): NotifyChannel[] { return this.#options.channels ?? []; }
  get #language(): AlertLanguage { return this.#options.language ?? "es"; }

  /** Which places the alarms are sent to (nothing secret). */
  status(): { webhook: boolean; mqtt: boolean; telegram: boolean; homeassistant: boolean; ntfy: boolean; language: AlertLanguage; metrics: Record<string, ChannelMetrics> } {
    return { webhook: Boolean(this.#options.webhookUrl), mqtt: Boolean(this.#publish), telegram: this.#channels.some(channel => channel.id === "telegram"), homeassistant: this.#channels.some(channel => channel.id === "homeassistant"), ntfy: this.#channels.some(channel => channel.id === "ntfy"), language: this.#language, metrics: this.metrics() };
  }

  /** The counters of every place that has been sent something, for the administration (nothing secret: no message, no address). */
  metrics(): Record<string, ChannelMetrics> {
    return Object.fromEntries([...this.#lanes.values()].map(lane => [lane.id, { ...lane.counts, queued: lane.queue.length }]));
  }

  /** Sends one test message to every place (or to the one asked for), once and at once, and says what each came to. */
  async test(mode: SecurityMode, only?: string): Promise<ChannelTest[]> {
    const message: AlertMessage = { service: "armor-server", event: "alert.test", at: new Date().toISOString(), mode };
    const text = alertText(message, this.#language);
    const results: ChannelTest[] = [];
    if ((!only || only === "webhook") && this.#options.webhookUrl) { const attempt = await this.#postWebhook(message); results.push({ channel: "webhook", ok: attempt.ok, detail: attempt.detail }); }
    if ((!only || only === "mqtt") && this.#publish) {
      try { this.#publish(ALERT_TOPIC, JSON.stringify(message)); results.push({ channel: "mqtt", ok: true, detail: ALERT_TOPIC }); } catch { results.push({ channel: "mqtt", ok: false, detail: "the broker did not take it" }); }
    }
    for (const channel of this.#channels) {
      if (only && only !== channel.id) continue;
      const attempt = await channel.deliver(message, text, this.#language, AbortSignal.timeout(this.#options.timeoutMs ?? 5_000));
      results.push({ channel: channel.id, ok: attempt.ok, detail: attempt.detail });
    }
    this.#options.audit.record({ action: "alert.test", outcome: results.length > 0 && results.every(item => item.ok) ? "allowed" : "failed", detail: results.map(item => `${item.channel}:${item.ok ? "ok" : item.detail}`).join(" ") || "no place configured" });
    return results;
  }

  notify(event: ArmorEvent, mode: SecurityMode, options: { skipUsers?: ReadonlySet<string> } = {}): void {
    const message = alertMessageFor(event, mode);
    if (message) this.send(message, options);
  }

  /** Send a message to the MQTT alarm topic and the webhook (used by automations as well). */
  send(message: AlertMessage, options: { skipUsers?: ReadonlySet<string> } = {}): void {
    if (this.#closed) return;
    if (options.skipUsers && options.skipUsers.size > 0) skipUsers.set(message, options.skipUsers);
    // Under the minimum of the server a notice goes to no place; a phone whose person set a lower one of their own still gets it (the push channel looks at each person's).
    const notices = this.#options.notices;
    if (notices) message.level ??= notices.levelOfMessage(message);
    const general = !notices || notices.always(message) || (message.level as number) >= notices.settings().min_level;
    if (!general && (message.level as number) < (notices as NoticeStore).lowestMin()) return;
    // A silent alarm is not put on the broker (anything that listens to it - a panel on the wall - would show it); it goes only to the places that can carry silent news.
    if (general && !message.silent) { try { this.#publish?.(ALERT_TOPIC, JSON.stringify(message)); } catch { /* MQTT down: the webhook still goes out. */ } }
    if (general && this.#options.webhookUrl) this.#enqueue(this.#laneFor("webhook") as Lane, message);
    for (const channel of this.#channels) {
      if (!general && channel.id !== "fcm") continue;
      if (message.silent && channel.quiet !== true && !(channel.pushesSilent === true && this.#options.silentPush?.() === true)) continue;
      this.#enqueue(this.#laneFor(channel.id) as Lane, message);
    }
  }

  /** The queue of a place that is set up; undefined when it is not. */
  #laneFor(id: string): Lane | undefined {
    if (id === "webhook") return this.#options.webhookUrl ? this.#lane(id, "alert.webhook", item => this.#postWebhook(item)) : undefined;
    const channel = this.#channels.find(item => item.id === id);
    return channel && this.#lane(id, `alert.${id}`, item => channel.deliver(item, alertText(item, this.#language), this.#language, AbortSignal.timeout(this.#options.timeoutMs ?? 5_000)));
  }

  #lane(id: string, action: string, attempt: Lane["attempt"]): Lane {
    let lane = this.#lanes.get(id);
    if (!lane) { lane = { id, action, queue: [], running: false, counts: { delivered: 0, failed: 0, dropped: 0 }, attempt }; this.#lanes.set(id, lane); }
    else lane.attempt = attempt;
    return lane;
  }

  #enqueue(lane: Lane, message: AlertMessage): void {
    this.#keep(lane.id, message);
    if (lane.queue.length >= MAX_QUEUE) {
      lane.queue.shift();
      lane.counts.dropped += 1;
      this.#options.audit.record({ action: lane.action, outcome: "failed", detail: "queue full, oldest message dropped" });
    }
    if (urgent(message)) {
      const firstLesser = lane.queue.findIndex(item => !urgent(item));
      lane.queue.splice(firstLesser < 0 ? lane.queue.length : firstLesser, 0, message);
    } else lane.queue.push(message);
    void this.#drain(lane);
  }

  /** Resolves when everything queued has been attempted (for tests and shutdown). */
  async idle(): Promise<void> {
    while ([...this.#lanes.values()].some(lane => lane.running || lane.queue.length > 0)) await new Promise(resolve => setTimeout(resolve, 5));
  }

  close(): void {
    this.#closed = true;
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    for (const lane of this.#lanes.values()) lane.queue.length = 0;
  }

  async #drain(lane: Lane): Promise<void> {
    if (lane.running) return;
    lane.running = true;
    try {
      for (let message = lane.queue.shift(); message && !this.#closed; message = lane.queue.shift()) {
        const current = message;
        const end = await this.#withRetries(lane.counts, lane.action, current, () => lane.attempt(current));
        const item = this.#kept.get(current)?.get(lane.id);
        if (end === "delivered") { if (item) this.#forget(item); void this.#retryLane(lane.id); }
        else if (item && end === "refused") this.#forget(item);
        else if (item && end === "spent") this.#waiting.add(item);
      }
    } finally { lane.running = false; }
  }

  async #postWebhook(message: AlertMessage): Promise<{ ok: boolean; detail: string; final?: boolean }> {
    const { webhookUrl, webhookSecret } = this.#options;
    const body = JSON.stringify(message);
    const headers: Record<string, string> = { "Content-Type": "application/json", "User-Agent": "armor-server" };
    if (webhookSecret) headers["X-Armor-Signature"] = signBody(webhookSecret, body);
    try {
      const response = await this.#fetch(webhookUrl as string, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(this.#options.timeoutMs ?? 5_000) });
      if (response.ok) return { ok: true, detail: `HTTP ${response.status}` };
      // A client error will not get better by retrying; a server error or rate limit might.
      return { ok: false, detail: `HTTP ${response.status}`, final: response.status >= 400 && response.status < 500 && response.status !== 429 };
    } catch (error) { return { ok: false, detail: error instanceof Error ? error.name : "network error" }; }
  }

  /** Tries until it is delivered, a client error says it never will be, or the retries are spent; every end is in the audit trail. */
  async #withRetries(counts: Lane["counts"], action: string, message: AlertMessage, attemptOnce: () => Promise<{ ok: boolean; detail: string; final?: boolean }>): Promise<"delivered" | "refused" | "spent" | "closed"> {
    let detail = "no attempt", end: "refused" | "spent" = "spent";
    for (let attempt = 0; attempt <= this.#delays.length; attempt += 1) {
      if (this.#closed) return "closed";
      const result = await attemptOnce();
      if (result.ok) { counts.delivered += 1; counts.last_delivered_at = new Date().toISOString(); this.#options.audit.record({ action, outcome: "allowed", target: message.event }); return "delivered"; }
      detail = result.detail;
      if (result.final) { end = "refused"; break; }
      if (attempt < this.#delays.length) await new Promise<void>(resolve => { const timer = setTimeout(() => { this.#timers.delete(timer); resolve(); }, this.#delays[attempt]); timer.unref(); this.#timers.add(timer); });
    }
    counts.failed += 1; counts.last_failure_at = new Date().toISOString(); counts.last_failure = detail.slice(0, 80);
    this.#options.audit.record({ action, outcome: "failed", target: message.event, detail });
    return end;
  }
}
