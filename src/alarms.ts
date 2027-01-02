/**
 * The alarm centre. An alarm is a condition that needs a person: it is raised when something goes wrong (an intrusion, smoke, a door
 * opened while armed, a camera or a device that stopped answering, a low battery), stays on the list until someone acknowledges it AND
 * its cause has ended, and is kept afterwards as a record. The centre decides nothing on its own about sirens or lights: that is what
 * automations are for. Persisted in the data directory.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import type { DeviceChange } from "./devices/registry.js";
import { kindInfo, type Severity } from "./devices/catalog.js";
import type { ArmorEvent, ArmorEventBody } from "./events.js";
import type { ElectricalMessage } from "./electrical.js";
import type { NetworkEvent, NetworkMessage } from "./network.js";
import { SEVERE_COUNTERS, type SolarMessage } from "./solar.js";
import type { AlarmMessage } from "./alarm.js";
import { HEALTH_CODES, SABOTAGE_CODES, type NodeHealthView } from "./node_health.js";
import { ENERGY_ALARM_DEFAULTS, type EnergyAlarmSettings } from "./energy_alarms.js";
import type { SecurityMode } from "./store.js";
import { BATTERY_NOTICE_DEFAULTS, GapGate, type BatteryNoticeSettings } from "./battery_notices.js";
import { BALANCING_ALARM_DEFAULTS, CELL_JUDGE_DEFAULTS, LongBalancing, gapCanBeJudged, type CellJudgeSettings } from "./cell_judge.js";
import { firstProtection, moduleFault, UnreadCells } from "./battery_faults.js";
import { durableRename, readKept } from "./durable.js";

/** What a list of alarms is for: `silent` (an administrator's list) takes in every silent alarm; `shown` (a wall panel, a console) the silent ones that are also `shown`; `hidden` leaves out the alarms a session is kept from seeing. */
export type AlarmQuery = { silent?: boolean; shown?: boolean; hidden?: ReadonlySet<string> };

export type AlarmSource = { type: "node" | "camera" | "device" | "solar" | "electrical" | "network" | "alarm"; id: string };
export type Alarm = {
  id: string; key: string; source: AlarmSource; severity: Severity;
  /** What happened, as a stable code the client translates: intrusion, node_down, camera_down, smoke, water_leak, door_open, tamper, low_battery, device_offline ... */
  code: string;
  raised_at: string; acknowledged_at?: string; acknowledged_by?: string; cleared_at?: string;
  /** What a person needs to act on it, as plain facts the client labels: which device (name, address, MAC, maker), which port, what the numbers were. */
  detail?: AlarmDetail;
  /**
   * A silent alarm (a duress disarm) is told only to the places a person standing at the panel cannot see (the webhook, Telegram, ntfy) and is on the list of an
   * administrator only: it is not on the panel's summary, in the event history, on the broker, in a voice answer, in a push to the phones, and nobody but an
   * administrator can acknowledge or delete it.
   */
  silent?: true;
  /**
   * Only on a silent alarm raised while the option alarm.duress_hide_trail is on: it is also on the lists of the wall panels and of every console except the session that disarmed
   * (see AlarmQuery.hidden); it is still left out of the history, the reports, the voice and everything that could answer it (the automations, the cameras, the broker).
   */
  shown?: true;
  /**
   * Acknowledged from a place that proves nobody (a wall panel's one tap, a voice command): the alarm leaves the unread list but is NOT taken as dealt with by a person, so a critical
   * one keeps being escalated until somebody who signed in acknowledges it.
   */
  acknowledged_unverified?: true;
  /** A person marked it a false alarm (true) or said it was not one (false), and who; absent: nobody said, and the summary of a day infers it from the disarm that ended an intrusion. */
  false_alarm?: boolean; false_alarm_by?: string;
  /** The notice level when it was raised, 1 to 10 (see notices.ts). */
  level?: number;
};
export type AlarmDetail = Record<string, string | number | boolean>;
const MAX_DETAIL_FIELDS = 24, MAX_DETAIL_VALUE = 200;
/** Only short plain values, a bounded number of them: a node's text is never trusted to be small. */
export const cleanDetail = (detail: Record<string, unknown> | undefined): AlarmDetail | undefined => {
  if (!detail) return undefined;
  const clean: AlarmDetail = {};
  for (const [key, value] of Object.entries(detail).slice(0, MAX_DETAIL_FIELDS)) {
    if (!/^[a-z][a-z0-9_]{0,31}$/.test(key)) continue;
    if (typeof value === "string") { if (value !== "") clean[key] = value.slice(0, MAX_DETAIL_VALUE); }
    else if (typeof value === "number" && Number.isFinite(value)) clean[key] = value;
    else if (typeof value === "boolean") clean[key] = value;
  }
  return Object.keys(clean).length ? clean : undefined;
};

const MAX_KEPT = 400;
/** The most alarms ever kept: past it even an open one goes, oldest first (a burst of hundreds of alarms is not a list a person reads). */
const HARD_MAX = 2000;
/** Open ports that a house rarely wants open on something anyone on the network can reach: an old remote shell, an unencrypted file transfer, a remote desktop, a database, the provider's remote management. */
const RISKY_PORTS = new Set([21, 23, 445, 3306, 3389, 5432, 5900, 6379, 7547]);
export type AlarmCentreOptions = { file: string; now?: () => Date; onEvent?: (body: ArmorEventBody) => void; onRaised?: (alarm: Alarm) => void; onCleared?: (alarm: Alarm) => void; warn?: (message: string) => void; /** Why a raised alarm is not announced (asked before its event goes out). */ judge?: (alarm: Alarm) => "known" | "silenced" | undefined; /** The notice level of a new alarm. */ level?: (code: string, severity: Severity) => number };

export class AlarmCentre {
  readonly #options: AlarmCentreOptions;
  readonly #now: () => Date;
  #alarms: Alarm[] = [];
  #counter = 1;
  /** Causes whose alarm somebody took off the list while they were still going on: they stay quiet until the cause ends (clear) and happens again. */
  #muted = new Set<string>();
  #timer: NodeJS.Timeout | undefined;

  constructor(options: AlarmCentreOptions) {
    this.#options = options;
    this.#now = options.now ?? (() => new Date());
    try {
      const raw = (readKept(options.file) ?? {}) as { alarms?: Alarm[]; counter?: number; muted?: string[] };
      if (Array.isArray(raw.alarms)) this.#alarms = raw.alarms.filter(alarm => typeof alarm?.id === "string" && typeof alarm.key === "string" && typeof alarm.raised_at === "string").slice(-HARD_MAX);
      if (typeof raw.counter === "number") this.#counter = raw.counter;
      if (Array.isArray(raw.muted)) this.#muted = new Set(raw.muted.filter(key => typeof key === "string").slice(-MAX_KEPT));
    } catch { /* nothing kept yet */ }
  }

  #save(): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => { this.#timer = undefined; this.flush(); }, 500);
    this.#timer.unref();
  }

  flush(): void {
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = undefined; }
    try {
      fs.mkdirSync(path.dirname(this.#options.file), { recursive: true });
      const temporary = `${this.#options.file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ schema: 1, counter: this.#counter, alarms: this.#alarms, muted: [...this.#muted] }), { encoding: "utf8", mode: 0o600 });
      durableRename(temporary, this.#options.file);
    } catch (error) { this.#options.warn?.(`the alarms file could not be written: ${(error as Error).message}`); }
  }

  #emit(alarm: Alarm, state: "raised" | "acknowledged" | "cleared", announce?: boolean): void {
    // judged before the event goes out, so that no place is told of an alarm that must not be announced
    const quiet = state === "raised" ? this.#options.judge?.(alarm) : undefined;
    this.#options.onEvent?.({ type: "alarm", alarm_id: alarm.id, state, severity: alarm.severity, source: alarm.source.id, source_type: alarm.source.type, code: alarm.code, ...(alarm.silent ? { silent: true as const } : {}), ...(quiet ? { quiet } : {}), ...(announce ? { announce: true as const } : {}) });
  }

  /** The open alarm (its cause has not ended) for a key. */
  #open(key: string): Alarm | undefined { return this.#alarms.find(alarm => alarm.key === key && !alarm.cleared_at); }

  /**
   * Raise an alarm unless one for the same cause is already open. An `instant` alarm is an event, not a condition (somebody disarmed under duress, a watched device came onto the
   * network, a camera saw something): its cause is over the moment it happens, so it is created already ended and leaves the list as soon as somebody acknowledges it.
   */
  raise(key: string, info: { source: AlarmSource; severity: Severity; code: string; detail?: Record<string, unknown>; silent?: boolean; instant?: boolean; shown?: boolean; announce?: boolean }): Alarm | undefined {
    // An event (instant) is raised once per key, whatever became of its alarm since; a condition once while it lasts (and not at all while somebody has taken it off the list).
    if (info.instant ? this.#alarms.some(alarm => alarm.key === key) : (this.#open(key) || this.#muted.has(key))) return undefined;
    const detail = cleanDetail(info.detail);
    const raisedAt = this.#now().toISOString();
    const alarm: Alarm = {
      id: `alm-${String(this.#counter).padStart(5, "0")}`, key, source: info.source, severity: info.severity, code: info.code, raised_at: raisedAt,
      ...(info.instant ? { cleared_at: raisedAt } : {}), ...(detail ? { detail } : {}), ...(info.silent ? { silent: true as const } : {}), ...(info.silent && info.shown ? { shown: true as const } : {}),
    };
    const level = this.#options.level?.(alarm.code, alarm.severity);
    if (level !== undefined) alarm.level = level;
    this.#counter += 1;
    this.#alarms.push(alarm);
    this.#trim();
    this.#save();
    this.#emit(alarm, "raised", info.announce);
    this.#options.onRaised?.(alarm);
    return alarm;
  }

  /** Tells again the alarms of these codes that are still going on: what was only for the consoles while the system was disarmed is news for the people once it is armed. */
  announceOpen(codes: ReadonlySet<string>): void {
    for (const alarm of this.#alarms) if (codes.has(alarm.code) && !alarm.cleared_at) this.#emit(alarm, "raised", true);
  }

  /**
   * The system was disarmed with the duress PIN: somebody is being forced. A critical alarm that is SILENT (see Alarm.silent): it reaches the people who can help and nothing a
   * person standing at the panel, or holding the phone that disarmed, can see or hear. It is an event, so it is created ended.
   */
  raiseDuress(who: string, options: { shown?: boolean } = {}): Alarm | undefined {
    return this.raise(`duress:${this.#now().getTime()}`, { source: { type: "alarm", id: "duress" }, severity: "critical", code: "duress_disarm", detail: { by: who }, silent: true, instant: true, shown: options.shown === true });
  }

  /**
   * Keeps the list to MAX_KEPT by dropping what nobody needs: the oldest alarm that is over and was acknowledged, then the oldest that is over. An alarm that is still going on, or that
   * ended before anybody saw it, is never dropped to make room (a burst of "new device" alarms must not push a critical one off the list); only past HARD_MAX does anything go.
   */
  #trim(): void {
    const drop = (match: (alarm: Alarm) => boolean): boolean => {
      const index = this.#alarms.findIndex(match);
      if (index < 0) return false;
      this.#alarms.splice(index, 1);
      return true;
    };
    while (this.#alarms.length > MAX_KEPT) {
      if (drop(alarm => alarm.cleared_at !== undefined && alarm.acknowledged_at !== undefined)) continue;
      if (drop(alarm => alarm.cleared_at !== undefined)) continue;
      if (this.#alarms.length > HARD_MAX) { this.#alarms.shift(); continue; }
      break;
    }
  }

  /** A cause whose alarm was taken off the list stays quiet until it ends; the memory of that is bounded (the oldest is forgotten first). */
  /** Forgets the mutes of the causes whose key passes the test. */
  unmuteMatching(test: (key: string) => boolean): void {
    let changed = false;
    for (const key of [...this.#muted]) if (test(key)) changed = this.#muted.delete(key);
    if (changed) this.#save();
  }

  #mute(key: string): void {
    this.#muted.add(key);
    while (this.#muted.size > MAX_KEPT) this.#muted.delete(this.#muted.values().next().value as string);
  }

  /** The facts of an alarm that is still open, kept up to date while it goes on (the loss and the latency of a slow line, say). */
  update(key: string, detail: Record<string, unknown>): void {
    const alarm = this.#open(key);
    const clean = cleanDetail(detail);
    if (!alarm || !clean) return;
    alarm.detail = { ...alarm.detail, ...clean };
    this.#save();
  }

  /** The cause ended: the alarm stays on the list until it is acknowledged. */
  clear(key: string): void {
    if (this.#muted.delete(key)) this.#save();   // the cause ended: if it happens again it is news again
    const alarm = this.#open(key);
    if (!alarm) return;
    alarm.cleared_at = this.#now().toISOString();
    this.#save();
    this.#emit(alarm, "cleared");
    this.#options.onCleared?.(alarm);
  }

  /** An open alarm that got worse waits for a person again (the event history keeps who had acknowledged it). */
  waitAgain(id: string): void {
    const alarm = this.#alarms.find(item => item.id === id && !item.cleared_at);
    if (!alarm?.acknowledged_at) return;
    delete alarm.acknowledged_at; delete alarm.acknowledged_by; delete alarm.acknowledged_unverified;
    this.#save();
  }

  /** The id of the open alarm of a cause, if there is one. */
  openId(key: string): string | undefined { return this.#open(key)?.id; }

  clearMatching(test: (alarm: Alarm) => boolean): void {
    for (const alarm of this.#alarms) if (!alarm.cleared_at && test(alarm)) this.clear(alarm.key);
  }

  /** A person says an alarm was a false alarm (true), was not (false), or takes the mark back (undefined). A silent alarm is for an administrator only. */
  markFalse(id: string, value: boolean | undefined, by: string, options: { silent?: boolean } = {}): Alarm | undefined {
    const alarm = this.#alarms.find(item => item.id === id);
    if (!alarm || (alarm.silent && options.silent !== true)) return undefined;
    if (value === undefined) { delete alarm.false_alarm; delete alarm.false_alarm_by; } else { alarm.false_alarm = value; alarm.false_alarm_by = by.slice(0, 60); }
    this.#save();
    return alarm;
  }

  /** A silent alarm is acknowledged only when `silent` is allowed (an administrator's request): for anybody else it is as if it did not exist. */
  acknowledge(id: string, by: string, options: { silent?: boolean; verified?: boolean } = {}): Alarm | undefined {
    const alarm = this.#alarms.find(item => item.id === id);
    if (!alarm || (alarm.silent && options.silent !== true)) return undefined;
    const verified = options.verified !== false;
    if (!alarm.acknowledged_at) {
      alarm.acknowledged_at = this.#now().toISOString(); alarm.acknowledged_by = by.slice(0, 60);
      if (!verified) alarm.acknowledged_unverified = true;
      this.#save();
      this.#emit(alarm, "acknowledged");
    } else if (alarm.acknowledged_unverified && verified) {
      // A person who signed in takes over an acknowledgement nobody vouched for.
      alarm.acknowledged_by = by.slice(0, 60); delete alarm.acknowledged_unverified;
      this.#save();
    }
    return alarm;
  }

  /** Acknowledge the alarms that match (those somebody has not yet), on behalf of `by`. A silent alarm is never acknowledged in bulk. */
  acknowledgeMatching(test: (alarm: Alarm) => boolean, by: string): number {
    let count = 0;
    for (const alarm of this.#alarms) if (!alarm.silent && !alarm.acknowledged_at && test(alarm) && this.acknowledge(alarm.id, by)) count += 1;
    return count;
  }

  /** Every alarm nobody has acknowledged (the silent ones, which only an administrator acknowledges by name, excepted). */
  acknowledgeAll(by: string, options: { verified?: boolean } = {}): number {
    let count = 0;
    for (const alarm of this.#alarms) if (!alarm.silent && !alarm.acknowledged_at && this.acknowledge(alarm.id, by, options)) count += 1;
    return count;
  }

  /**
   * On the list: not yet acknowledged, or still going on. Newest first. The silent alarms are left out unless `silent` is asked for (the list of an administrator): the
   * panel, the summary, the voice and the escalation all read this without it.
   */
  active(options: AlarmQuery = {}): Alarm[] { return this.#alarms.filter(alarm => AlarmCentre.#listed(alarm, options) && (!alarm.acknowledged_at || !alarm.cleared_at)).reverse(); }
  static #listed(alarm: Alarm, options: AlarmQuery): boolean {
    if (options.hidden?.has(alarm.id)) return false;
    return !alarm.silent || options.silent === true || (options.shown === true && alarm.shown === true);
  }
  /** Every alarm kept, open or closed, oldest first, without the silent ones (a duress disarm is never in a report). Copies: the caller cannot change the record. */
  kept(): Alarm[] { return this.#alarms.filter(alarm => !alarm.silent).map(alarm => ({ ...alarm })); }
  /** Closed (acknowledged and ended): the record. Newest first. */
  recent(limit = 50, options: AlarmQuery = {}): Alarm[] { return this.#alarms.filter(alarm => AlarmCentre.#listed(alarm, options) && alarm.acknowledged_at && alarm.cleared_at).reverse().slice(0, limit); }
  /**
   * Take one alarm off the list altogether (open or closed). If its cause is still going on it simply is not on the list any more: the
   * alarm for the same cause is raised again only when the cause happens again (a port that opens anew, the line going bad anew).
   */
  remove(id: string, options: { silent?: boolean } = {}): Alarm | undefined {
    const index = this.#alarms.findIndex(alarm => alarm.id === id && (!alarm.silent || options.silent === true));
    if (index < 0) return undefined;
    const [alarm] = this.#alarms.splice(index, 1);
    // The cause is still going on (nobody cleared it): the same condition reported again must not bring the alarm back.
    if (!alarm.cleared_at) this.#mute(alarm.key);
    this.#save();
    return alarm;
  }

  /** Delete every alarm someone has acknowledged, whether its cause has ended or not (the record, and what was seen and is being lived with). The ones nobody has seen stay. */
  clearAcknowledged(options: { silent?: boolean } = {}): number {
    const before = this.#alarms.length;
    const goes = (alarm: Alarm) => alarm.acknowledged_at !== undefined && (!alarm.silent || options.silent === true);
    for (const alarm of this.#alarms) if (goes(alarm) && !alarm.cleared_at) this.#mute(alarm.key);
    this.#alarms = this.#alarms.filter(alarm => !goes(alarm));
    this.#save();
    return before - this.#alarms.length;
  }

  /** Delete the closed alarms (an administrator clearing the record). */
  deleteRecent(options: { silent?: boolean } = {}): number {
    const before = this.#alarms.length;
    this.#alarms = this.#alarms.filter(alarm => !(alarm.acknowledged_at && alarm.cleared_at && (!alarm.silent || options.silent === true)));
    this.#save();
    return before - this.#alarms.length;
  }
}

const armedOnlyCodes = new Set(["intrusion", "door_open", "window_open", "motion", "glass_break", "vibration"]);
const DEVICE_CODE: Record<string, string> = { smoke: "smoke", co: "co", gas: "gas", water_leak: "water_leak", panic_button: "panic", door: "door_open", window: "window_open", motion: "motion", glass_break: "glass_break", vibration: "vibration" };
/** How long a slow or lossy line has to stay so before it is worth an alarm. */
export const NETWORK_DEGRADED_DWELL_MS = 3 * 60_000;
/** How long the name of the house may point elsewhere than its public address before it is an alarm, when nothing says otherwise (see ARMOR_NETWORK_DNS_DWELL_MIN). */
export const NETWORK_DNS_DWELL_MS = 30 * 60_000;
const LOW_BATTERY = 15, BATTERY_OK = 20;
/** The mains voltage an AC channel of an electrical node may have (about 230 V less 15 % and plus 10 %), with the margin at which a raised alarm ends; below GRID_LOST the channel has no supply at all. */
const MAINS_LOW = 195, MAINS_LOW_OK = 200, MAINS_HIGH = 253, MAINS_HIGH_OK = 250, GRID_LOST = 50, GRID_BACK = 100;
/** The QPIWS flags that mean the inverter is faulty, not just warning. */
export const SOLAR_FAULTS = new Set(["inverter_fault", "bus_over", "bus_under", "bus_soft_fail", "inverter_voltage_low", "inverter_voltage_high", "over_temperature", "fan_locked",
  "eeprom_fault", "inverter_over_current", "inverter_soft_fail", "self_test_fail", "op_dc_voltage_over", "battery_open", "current_sensor_fail", "battery_short"]);

/** What the arming modes tell the rules (see arming_modes.ts): whether the armed system defends a thing right now, and how long an entry sensor waits before it sounds. */
export type ArmingGate = {
  guards(type: "node" | "camera" | "device", id: string): boolean;
  entryDelayMs(type: "node" | "camera" | "device", id: string): number;
  /** Run `run` after `ms`, unless the system is disarmed or the mode changes first (then it never runs). One timer per key. */
  later(key: string, ms: number, run: () => void): void;
  cancelLater(): void;
  waiting?(key: string): boolean;
};

/**
 * What raises and clears alarms: the rules that connect the events of the perimeter (a node, a camera, the mode) and the reports of the
 * devices to the alarm centre.
 */
export class AlarmRules {
  constructor(private readonly centre: AlarmCentre, private readonly mode: () => SecurityMode, private readonly energy: () => EnergyAlarmSettings = () => ENERGY_ALARM_DEFAULTS) {}
  /** Told what an open battery alarm touches now, so that a problem that gets worse is told again (see battery_notices.ts). Set by the context. */
  batteryWorse: ((key: string, openId: string | undefined, subjects: string[]) => void) | undefined;
  /** Whether the battery group has a service session open (the mode of maintenance, see battery_service.ts): its faults and its cut are not raised while it has. Set by the context. */
  serviceOpen: ((node: string, device: string) => boolean) | undefined;
  /** The plausible range of a cell voltage. Set by the context. */
  cellRange: () => Pick<BatteryNoticeSettings, "cell_min_plausible_v" | "cell_max_plausible_v"> = () => BATTERY_NOTICE_DEFAULTS;
  readonly #gaps = new GapGate();

  /** Since when each battery has had its cells further apart than the level (the time of the first message of the stretch), for the alarm that wants the gap to persist. */
  readonly #spreadSince = new Map<string, number>();
  readonly #unread = new UnreadCells();
  /** When a cell gap says something (`cell-judge.json`). Set by the context. */
  cellJudge: CellJudgeSettings = CELL_JUDGE_DEFAULTS;
  /** How long the balancer may leave a cell before its stretch starts again (`balancing-alarm.json`). Set by the context. */
  balancingPauseMinutes: number = BALANCING_ALARM_DEFAULTS.pause_minutes;
  readonly #balancing = new LongBalancing();

  /** Since when each network node has seen the name of the house point elsewhere than its public address (the time of the first message of the stretch). */
  readonly #dnsSince = new Map<string, number>();
  /** Milliseconds of that stretch after which it is an alarm; set by the context from ARMOR_NETWORK_DNS_DWELL_MIN. */
  dnsDwellMs = NETWORK_DNS_DWELL_MS;

  /** The manuals' figures of the battery model declared for a device ("node/device"), when there are any; set by the context. */
  batteryProfileOf: ((id: string) => { over_v?: number } | undefined) | undefined;

  /** The last value of each counter of each module of each battery, to tell when a protection counter goes up (the first time one is seen it is only remembered). */
  readonly #counterSeen = new Map<string, number>();

  /**
   * What is already wrong when the system is armed: a node that fell silent, a camera that stopped answering or a door left open while it was disarmed raised nothing then (they matter
   * only while armed), and the changes that would raise them have already happened. Set by the context, which knows the nodes, the cameras and the devices.
   */
  onArmed: (() => void) | undefined;
  /** The arming modes (arming_modes.ts); absent, or with the modes turned off, every defended thing is defended as always and nothing waits. */
  arming: ArmingGate | undefined;
  /** Whether a device is triggered at this moment (set by the context): an entry sensor that sounds after its delay says what it saw even if it is back to normal. */
  deviceTriggered: ((id: string) => boolean) | undefined;
  /** Whether a node or a camera answers at this moment, and whether a radar node is in intrusion (set by the context): an entry node or camera that sounds after its delay says what it saw even if it has gone back to normal. Unknown (not set): it sounds as a live alarm. */
  nodeUp: ((id: string) => boolean) | undefined;
  cameraUp: ((id: string) => boolean) | undefined;
  nodeIntruding: ((id: string) => boolean) | undefined;
  readonly #guarded = (type: "node" | "camera" | "device", id: string): boolean => this.arming?.guards(type, id) ?? true;

  /**
   * A node or a camera that is listed in the entry of the mode in force waits its entry delay before it sounds (as an entry sensor does); anything else sounds at once. Fail closed: when the delay
   * is over it sounds if the system is still armed and still defends it, also when the thing is back to normal (then as an event already ended); a doubt is an alarm at once.
   */
  #soundAfterEntry(type: "node" | "camera", key: string, id: string, raise: (instant: boolean) => void, stillBad: () => boolean | undefined, held: () => boolean = () => false): void {
    const wait = this.arming?.entryDelayMs(type, id) ?? 0;
    if (!(wait > 0)) { raise(false); return; }
    this.arming!.later(key, wait, () => { if (this.mode() === "armed" && this.#guarded(type, id) && !held()) raise(stillBad() === false); });
  }

  /** True while the silence of a node must not raise an alarm: it is in maintenance, or a restart that was ordered is under way (see node_control_service.ts). */
  held: ((node: string) => boolean) | undefined;

  /** How loudly the profile a panel is armed with wants the server to tell people when it sounds ("urgent" is a critical alarm, "normal" a high one); undefined when the profile is not known. Set by the context. */
  profileNotify: ((profile: string) => "urgent" | "normal" | undefined) | undefined;

  /** The setting alarm.siren_fault_notice: while it is on (and when nothing is wired, it is) a panel whose siren wiring is faulty raises a warning. */
  sirenNotice: (() => boolean) | undefined;

  /** A problem that was there before arming, now that it matters. */
  raisePresentProblems(problems: { nodesDown: string[]; camerasDown: string[]; devicesTriggered: Array<{ id: string; kind: string }> }): void {
    problems = { nodesDown: problems.nodesDown.filter(id => this.#guarded("node", id)), camerasDown: problems.camerasDown.filter(id => this.#guarded("camera", id)),
      devicesTriggered: problems.devicesTriggered.filter(device => this.#guarded("device", device.id)) };
    // What is still waiting out its entry delay is not raised ahead of its time.
    const waits = (key: string): boolean => this.arming?.waiting?.(key) === true;
    problems = { nodesDown: problems.nodesDown.filter(id => !waits(`node:${id}:down`)), camerasDown: problems.camerasDown.filter(id => !waits(`camera:${id}:down`)),
      devicesTriggered: problems.devicesTriggered.filter(device => !waits(`device:${device.id}:trigger`)) };
    for (const id of problems.nodesDown) this.centre.raise(`node:${id}:down`, { source: { type: "node", id }, severity: "warning", code: "node_down", announce: true });
    for (const id of problems.camerasDown) this.centre.raise(`camera:${id}:down`, { source: { type: "camera", id }, severity: "warning", code: "camera_down", announce: true });
    for (const device of problems.devicesTriggered) {
      const info = kindInfo(device.kind as never);
      if (info.alarm === "armed") this.#sound(device.id, device.kind, true);
    }
  }

  /** An entry delay that was running when the server stopped goes on for the time it had left. */
  resumeEntry(id: string, kind: string, remainingMs: number): void {
    const key = `device:${id}:trigger`;
    this.arming?.later(key, Math.max(0, remainingMs), () => { if (this.mode() === "armed" && this.#guarded("device", id)) this.#soundEnded(id, kind); });
  }

  #soundEnded(id: string, kind: string): void {
    const info = kindInfo(kind as never), instant = this.deviceTriggered?.(id) === false, key = `device:${id}:trigger`;
    this.centre.raise(instant ? `${key}:ended:${Date.now()}` : key, { source: { type: "device", id }, severity: info.severity, code: DEVICE_CODE[kind] ?? "triggered", ...(instant ? { instant: true } : {}) });
  }

  /** An intrusion sensor sounds: at once, or after the entry delay of the mode when it is an entry sensor (the system must still be armed, and still defend it, when the delay is over). */
  #sound(id: string, kind: string, immediate = false): void {
    const info = kindInfo(kind as never), key = `device:${id}:trigger`;
    // An event already over is raised once per key: its own key carries the time, so that the next intrusion by the same door sounds again.
    const raise = (instant = false): void => { this.centre.raise(instant ? `${key}:ended:${Date.now()}` : key, { source: { type: "device", id }, severity: info.severity, code: DEVICE_CODE[kind] ?? "triggered", ...(instant ? { instant: true } : {}) }); };
    const wait = this.arming?.entryDelayMs("device", id) ?? 0;
    if (wait <= 0 || immediate) { raise(); return; }
    this.arming!.later(key, wait, () => { if (this.mode() === "armed" && this.#guarded("device", id)) raise(this.deviceTriggered?.(id) === false); });
  }

  /** The arming mode changed from one armed mode to another: what the new one does not defend stops being an alarm (it goes to the record, as on a disarm), and what it defends now and is wrong is raised. */
  modeSwitched(): void {
    const ends = (alarm: Alarm): boolean => (armedOnlyCodes.has(alarm.code) || alarm.code === "node_down" || alarm.code === "camera_down")
      && (alarm.source.type === "node" || alarm.source.type === "camera" || alarm.source.type === "device") && !this.#guarded(alarm.source.type, alarm.source.id);
    this.centre.clearMatching(ends);
    this.centre.acknowledgeMatching(ends, "mode");
    this.onArmed?.();
  }

  /** Node, camera and mode events. */
  handleEvent(event: ArmorEvent | ArmorEventBody): void {
    switch (event.type) {
      case "alert":
        if (event.to === "high") {
          const id = event.node_id;
          this.#soundAfterEntry("node", `node:${id}:intrusion`, id, instant => { this.centre.raise(instant ? `node:${id}:intrusion:ended:${Date.now()}` : `node:${id}:intrusion`, { source: { type: "node", id }, severity: "high", code: "intrusion", ...(instant ? { instant: true } : {}) }); }, () => this.nodeIntruding?.(id));
        }
        else if (event.from === "high") this.centre.clear(`node:${event.node_id}:intrusion`);
        break;
      case "node":
        if (event.to === "online") this.centre.clear(`node:${event.node_id}:down`);
        else if (this.mode() === "armed" && this.#guarded("node", event.node_id) && !this.held?.(event.node_id)) {
          const id = event.node_id;
          this.#soundAfterEntry("node", `node:${id}:down`, id, instant => { this.centre.raise(instant ? `node:${id}:down:ended:${Date.now()}` : `node:${id}:down`, { source: { type: "node", id }, severity: "warning", code: "node_down", ...(instant ? { instant: true } : {}) }); },
            () => (this.nodeUp ? !this.nodeUp(id) : undefined), () => this.held?.(id) === true);
        }
        break;
      case "camera":
        if (event.to === "online") this.centre.clear(`camera:${event.camera_id}:down`);
        else if (event.to === "offline" && this.mode() === "armed" && this.#guarded("camera", event.camera_id)) {
          const id = event.camera_id;
          this.#soundAfterEntry("camera", `camera:${id}:down`, id, instant => { this.centre.raise(instant ? `camera:${id}:down:ended:${Date.now()}` : `camera:${id}:down`, { source: { type: "camera", id }, severity: "warning", code: "camera_down", ...(instant ? { instant: true } : {}) }); },
            () => (this.cameraUp ? !this.cameraUp(id) : undefined));
        }
        break;
      case "mode":
        if (event.mode === "armed") { this.onArmed?.(); this.centre.announceOpen(SABOTAGE_CODES); }
        // Disarming ends every intrusion alarm: nothing is being defended any more.
        if (event.mode === "disarmed") {
          this.arming?.cancelLater();
          const ends = (alarm: Alarm) => armedOnlyCodes.has(alarm.code) || alarm.code === "node_down" || alarm.code === "camera_down";
          this.centre.clearMatching(ends);
          // Nor is a cause that somebody took off the list while it went on still muted the next time the system is armed.
          this.centre.unmuteMatching(key => /^(device:.+:trigger|node:.+:(intrusion|down)|camera:.+:down)$/.test(key));
          // Whoever disarms has dealt with them: they do not wait for a second click to leave the list (they go to the record, with "disarm" as who).
          this.centre.acknowledgeMatching(ends, "disarm");
        }
        break;
      default: break;
    }
  }

  /** A device reported. */
  handleDevice(change: DeviceChange): void {
    const { device } = change, info = kindInfo(device.kind), source: AlarmSource = { type: "device", id: device.id };
    const base = `device:${device.id}`;
    if (change.triggered !== undefined && info.alarm !== "none") {
      const key = `${base}:trigger`;
      if (change.triggered) {
        if (info.alarm === "always") this.centre.raise(key, { source, severity: info.severity, code: DEVICE_CODE[device.kind] ?? "triggered" });
        else if (this.mode() === "armed" && this.#guarded("device", device.id)) this.#sound(device.id, device.kind);
      } else this.centre.clear(key);
    }
    if (change.changes.some(item => item.field === "tamper")) {
      if (device.state.tamper === true) this.centre.raise(`${base}:tamper`, { source, severity: "warning", code: "tamper" });
      else this.centre.clear(`${base}:tamper`);
    }
    const battery = device.state.battery;
    if (typeof battery === "number") {
      if (battery < LOW_BATTERY) this.centre.raise(`${base}:battery`, { source, severity: "warning", code: "low_battery" });
      else if (battery >= BATTERY_OK) this.centre.clear(`${base}:battery`);
    }
    if (change.onlineChanged) {
      if (!device.online && device.expected_interval_s > 0) this.centre.raise(`${base}:offline`, { source, severity: "warning", code: "device_offline" });
      else if (device.online) this.centre.clear(`${base}:offline`);
    }
  }

  /**
   * A solar reading. A fault of an inverter (its mode, or a warning that is a fault) is high; a low battery (or a battery stack that reports an
   * alarm) is a warning that ends when the charge is back above the recovery level. None of these depends on the security mode.
   */
  handleSolar(message: SolarMessage): void {
    const id = `${message.node_id}/${message.device}`, source: AlarmSource = { type: "solar", id };
    const base = `solar:${id}`;
    // Speaking at all ends the silence, whether or not the store saw it begin (after a restart it did not): an "offline" alarm raised before the restart would stay for ever.
    this.centre.clear(`${base}:offline`);
    const level = this.energy();
    if (message.kind === "inverter") {
      const fault = message.mode === "fault" || message.warnings.some(name => SOLAR_FAULTS.has(name));
      if (fault) this.centre.raise(`${base}:fault`, { source, severity: "high", code: "solar_fault" });
      else this.centre.clear(`${base}:fault`);
      const low = message.battery_percent < level.soc_low || message.warnings.includes("battery_low") || message.warnings.includes("battery_under_shutdown");
      if (low) this.centre.raise(`${base}:battery`, { source, severity: "warning", code: "solar_battery_low" });
      else if (message.battery_percent >= level.soc_ok) this.centre.clear(`${base}:battery`);
      if (message.heatsink_c >= level.heatsink_high_c) this.centre.raise(`${base}:hot`, { source, severity: "warning", code: "solar_inverter_hot" });
      else if (message.heatsink_c < level.heatsink_high_c - 5) this.centre.clear(`${base}:hot`);
    } else if (message.modules > 0) {
      const serving = this.serviceOpen?.(message.node_id, message.device) === true;
      // the modules from one position to the last that stopped answering together are one cut of the chain (the cable or the module at that position), not several broken batteries
      const gone = message.stack.filter(module => module.absent === true).sort((a, b) => a.n - b.n);
      const cut = gone[0] && message.stack.every(module => module.n < gone[0]!.n || module.absent === true) ? gone[0].n : undefined;
      if (cut !== undefined && !serving) this.centre.raise(`${base}:chain_cut`, { source, severity: "warning", code: "solar_chain_cut", detail: { module: cut, lost: gone.length } });
      else this.centre.clear(`${base}:chain_cut`);
      // a fault of a module's electronics is its own alarm, named by module, cells (counted from 1) and the battery's word; it lasts as long as the module says it; none while the group is in service
      for (const module of message.stack) {
        if (!module.present) continue;
        const key = `${base}:fault:${module.n}`;
        const fault = serving ? undefined : moduleFault(module, this.#unread.judge(`${id}/${module.n}`, module, message.timestamp_ms));
        if (!fault) { this.centre.clear(key); continue; }
        const detail = { module: module.n, ...(fault.cells.length ? { cell: fault.cells.map(cell => cell + 1).join(", ") } : {}), bms_word: fault.word ?? "0 V" };
        this.centre.raise(key, { source, severity: "high", code: "solar_battery_fault", detail });
        this.centre.update(key, detail);
        this.batteryWorse?.(key, this.centre.openId(key), [...fault.cells.map(String), ...(fault.word ? [fault.word] : [])]);
      }
      if (message.alarm === true) {
        const said = firstProtection(message.stack);
        this.centre.raise(`${base}:battery_alarm`, { source, severity: "high", code: "solar_battery_alarm", ...(said ? { detail: { module: said.module, column: said.column, bms_word: said.word, ...(said.cell !== undefined ? { cell: said.cell + 1 } : {}) } } : {}) });
        this.batteryWorse?.(`${base}:battery_alarm`, this.centre.openId(`${base}:battery_alarm`), message.protecting === true ? ["protection"] : []);
      } else this.centre.clear(`${base}:battery_alarm`);
      // over the voltage at which the battery's own protection acts (its model's figure; a model with none is not judged)
      const over = this.batteryProfileOf?.(id)?.over_v;
      if (over !== undefined && message.voltage_v !== undefined) {
        if (message.voltage_v > over) this.centre.raise(`${base}:overvoltage`, { source, severity: "high", code: "solar_battery_overvoltage", detail: { voltage_v: message.voltage_v, over_v: over } });
        else if (message.voltage_v < over - 0.5) this.centre.clear(`${base}:overvoltage`);
      }
      const soc = message.soc_percent;
      if (soc !== undefined && soc < level.soc_low) this.centre.raise(`${base}:battery`, { source, severity: "warning", code: "solar_battery_low" });
      else if (soc !== undefined && soc >= level.soc_ok) this.centre.clear(`${base}:battery`);
      // the cells of the stack, the temperature and the wear: warnings that end with a margin, so a value on the edge does not flap
      // voltages no cell can have are left out, and a wide gap is believed only when two readings in a row show it (a protection of the BMS above does not wait)
      const range = this.cellRange(), plausible = (v: number): boolean => v >= range.cell_min_plausible_v && v <= range.cell_max_plausible_v;
      const read = message.stack.flatMap(module => (module.present && module.cells_v ? module.cells_v : [])).filter(plausible);
      // the message's own extremes, unless they hold a voltage no cell can have: then those of the cells that can be
      const sound = message.cell_min_v !== undefined && message.cell_max_v !== undefined && plausible(message.cell_min_v) && plausible(message.cell_max_v);
      const low = sound || !read.length ? message.cell_min_v : Math.min(...read), high = sound || !read.length ? message.cell_max_v : Math.max(...read);
      const judged = low !== undefined && high !== undefined && plausible(low) && plausible(high)
        ? this.#gaps.judge(id, Math.round((high - low) * 1000), `${read.join(",")};${low},${high}`, level.cell_spread_mv, message.timestamp_ms) : {};
      // the time a gap has lasted counts from its first reading, believed or not yet
      if (judged.gap === undefined && low !== undefined && high !== undefined && plausible(low) && plausible(high) && !this.#spreadSince.has(id)) this.#spreadSince.set(id, message.timestamp_ms);
      // a gap at the ends of the charge or in the cold neither raises the alarm nor clears it (see cell_judge.ts); a wide one is always judged
      if (judged.gap !== undefined && gapCanBeJudged(message, judged.gap, level.cell_spread_mv, this.cellJudge)) {
        const spreadMv = (high! - low!) * 1000;
        if (spreadMv > level.cell_spread_mv) {
          // Persistent: the gap must last `cell_spread_minutes` without dropping back under the level before it is an alarm (0: at once, as it always was).
          const since = this.#spreadSince.get(id) ?? message.timestamp_ms;
          this.#spreadSince.set(id, since);
          if (message.timestamp_ms - since >= level.cell_spread_minutes * 60_000) this.centre.raise(`${base}:cells`, { source, severity: "warning", code: "solar_cells_unbalanced" });
          this.batteryWorse?.(`${base}:cells`, this.centre.openId(`${base}:cells`), spreadMv > level.cell_spread_mv * 2 ? ["twice"] : []);
        } else {
          this.#spreadSince.delete(id);
          if (spreadMv < level.cell_spread_mv * 0.8) this.centre.clear(`${base}:cells`);
        }
      }
      if (message.temperature_max_c !== undefined) {
        if (message.temperature_max_c >= level.battery_temp_high_c) this.centre.raise(`${base}:hot`, { source, severity: "warning", code: "solar_battery_hot" });
        else if (message.temperature_max_c < level.battery_temp_high_c - 3) this.centre.clear(`${base}:hot`);
      }
      if (message.temperature_min_c !== undefined) {
        if (message.state === "charging" && message.temperature_min_c < level.battery_temp_low_c) this.centre.raise(`${base}:cold`, { source, severity: "warning", code: "solar_battery_cold" });
        else if (message.state !== "charging" || message.temperature_min_c >= level.battery_temp_low_c + 2) this.centre.clear(`${base}:cold`);
      }
      for (const module of message.stack) {
        // a cell the BMS has been balancing for longer than the owner allows (0: never): its own warning, with the cells and the time
        if (level.balancing_minutes <= 0) this.centre.clear(`${base}:balancing:${module.n}`);
        const balanced = module.present ? this.#balancing.note(`${id}/${module.n}`, module.cells_balancing, message.timestamp_ms, { minutes: level.balancing_minutes, pause_minutes: this.balancingPauseMinutes }) : undefined;
        if (balanced) {
          const key = `${base}:balancing:${module.n}`;
          if (balanced.long.length > 0) {
            const detail = { module: module.n, cell: balanced.long.map(cell => cell + 1).join(", "), balancing_minutes: balanced.minutes };
            this.centre.raise(key, { source, severity: "warning", code: "solar_cells_balancing_long", detail });
            this.centre.update(key, detail);
            this.batteryWorse?.(key, this.centre.openId(key), balanced.long.map(String));
          } else if (balanced.over) this.centre.clear(key);
        }
        // a cell the module's own console calls abnormal in its state of health: the weak cell of the stack
        const abnormal = module.present && module.soh_abnormal ? module.soh_abnormal : [];
        if (abnormal.length > 0) this.centre.raise(`${base}:soh:${module.n}`, { source, severity: "warning", code: "solar_cell_soh_abnormal", detail: { module: module.n, cell: abnormal[0]! + 1, cells: abnormal.length } });   // the first cell, counted from 1 as a person counts, and how many
        else if (module.soh_counts !== undefined) this.centre.clear(`${base}:soh:${module.n}`);
        if (abnormal.length > 0) this.batteryWorse?.(`${base}:soh:${module.n}`, this.centre.openId(`${base}:soh:${module.n}`), abnormal.map(String));
        // a current beyond what the module says it allows (its limits are in its info): charge is positive, discharge negative
        if (module.present && module.current_a !== undefined) {
          const limit = module.current_a >= 0 ? module.max_charge_a : module.max_discharge_a;
          const amps = Math.abs(module.current_a);
          if (limit !== undefined && limit > 0 && amps > limit) this.centre.raise(`${base}:overcurrent:${module.n}`, { source, severity: "warning", code: "solar_module_overcurrent", detail: { module: module.n, current_a: module.current_a, limit_a: limit } });
          else if (limit !== undefined && limit > 0 && amps < limit * 0.9) this.centre.clear(`${base}:overcurrent:${module.n}`);
        }
        if (!module.counters) continue;
        for (const [name, value] of Object.entries(module.counters)) {
          if (!SEVERE_COUNTERS.has(name)) continue;
          const seenKey = `${id}/${module.n}/${name}`;
          const before = this.#counterSeen.get(seenKey);
          if (this.#counterSeen.size < 2048 || before !== undefined) this.#counterSeen.set(seenKey, value);
          // a counter that goes up is an event: told once for each new value (a counter that went down was reset by somebody and is only remembered)
          if (before !== undefined && value > before) this.centre.raise(`${base}:counter:${module.n}:${name}:${value}`, { source, severity: "warning", code: "solar_counter_rose", instant: true, detail: { module: module.n, counter: name, from: before, to: value } });
        }
      }
      if (message.health_percent !== undefined) {
        if (message.health_percent < level.health_low_percent) this.centre.raise(`${base}:worn`, { source, severity: "warning", code: "solar_battery_worn" });
        else if (message.health_percent >= level.health_low_percent + 5) this.centre.clear(`${base}:worn`);
      }
    }
  }

  /** A solar device went silent, or came back. */
  handleSolarStale(node: string, device: string, stale: boolean): void {
    const id = `${node}/${device}`;
    if (stale && this.held?.(node)) return;
    if (stale) this.centre.raise(`solar:${id}:offline`, { source: { type: "solar", id }, severity: "warning", code: "solar_offline" });
    else this.centre.clear(`solar:${id}:offline`);
  }

  /**
   * An electrical node's reading. A meter's own alarm flag, an AC channel whose voltage is out of the range of the mains, and the grid input being lost are warnings that end
   * when the cause does (the voltage with a margin, so a value on the edge does not flap). None of these depends on the security mode. A channel that is not in the message
   * says nothing, so what it had raised stays until the node is forgotten or the channel speaks again.
   */
  handleElectrical(message: ElectricalMessage): void {
    this.centre.clear(`electrical:${message.node_id}:offline`);   // it speaks: the silence is over (see handleSolar)
    this.handleElectricalSwitches(message);
    for (const channel of message.channels) {
      const id = `${message.node_id}/${channel.id}`, source: AlarmSource = { type: "electrical", id };
      const base = `electrical:${id}`;
      if (channel.alarm === true) this.centre.raise(`${base}:alarm`, { source, severity: "warning", code: "electrical_alarm" });
      else if (channel.alarm === false) this.centre.clear(`${base}:alarm`);
      if (channel.domain !== "ac" || channel.voltage_v === undefined) continue;
      const volts = channel.voltage_v;
      if (channel.id === "grid") {
        if (volts < GRID_LOST) this.centre.raise(`${base}:lost`, { source, severity: "warning", code: "electrical_grid_lost" });
        else if (volts >= GRID_BACK) this.centre.clear(`${base}:lost`);
      }
      // below GRID_BACK there is no mains to speak of (a circuit that is off, or the grid lost, which is its own alarm): "out of range" is for a supply that is there
      if (volts < GRID_BACK) this.centre.clear(`${base}:voltage`);
      else if (volts < MAINS_LOW || volts > MAINS_HIGH) this.centre.raise(`${base}:voltage`, { source, severity: "warning", code: "electrical_voltage" });
      else if (volts >= MAINS_LOW_OK && volts <= MAINS_HIGH_OK) this.centre.clear(`${base}:voltage`);
    }
  }

  /**
   * The state of an ARMOR-NODE-ALARM node's panel. A sounding alarm is CRITICAL and lasts as long as the node says it is in the alarm phase (it latches until a correct disarm; a siren silenced with the PIN, or one that timed out, changes nothing here: the alarm stays open and unacknowledged, because nobody has looked at its cause); a
   * zone in tamper is a high alarm that ends with the tamper; a panel locked out after wrong PINs is a warning. These come from the node's own panel and do not depend on the
   * security mode of this server: the node decides whether it is armed. A node that goes quiet while it was armed or counting down is a warning.
   */
  handleAlarmNode(message: AlarmMessage, _previous: AlarmMessage | undefined): void {
    const base = `alarm:${message.node_id}`, source: AlarmSource = { type: "alarm", id: message.node_id };
    this.centre.clear(`${base}:offline`);   // it speaks: the silence is over (see handleSolar)
    const zone = message.events.filter(event => event.kind === "alarm" && event.zone !== undefined).at(-1)?.zone;
    // The profile the panel was armed with can ask for a quieter telling ("normal": high instead of critical, so it is not escalated); an unknown profile, or none, is critical as always.
    const level = message.profile !== undefined && this.profileNotify?.(message.profile) === "normal" ? "high" : "critical";
    if (message.phase === "alarm") this.centre.raise(`${base}:sounding`, { source, severity: level, code: "alarm_sounding", detail: { node: message.node_id, mode: message.mode, siren: message.siren, ...(message.profile !== undefined ? { profile: message.profile } : {}), ...(zone ? { zone } : {}) } });
    else this.centre.clear(`${base}:sounding`);
    for (const item of message.zones) {
      const key = `${base}:${item.id}:tamper`;
      if (item.state === "tamper") this.centre.raise(key, { source: { type: "alarm", id: `${message.node_id}/${item.id}` }, severity: "high", code: "alarm_tamper", detail: { node: message.node_id, zone: item.id } });
      else this.centre.clear(key);
      // a zone the node cannot read is not guarding: a warning that lasts as long as the trouble (it never sounds the siren, and the node will not arm with it unless it is left out)
      const troubleKey = `${base}:${item.id}:trouble`;
      if (item.state === "trouble") this.centre.raise(troubleKey, { source: { type: "alarm", id: `${message.node_id}/${item.id}` }, severity: "warning", code: "alarm_zone_trouble", detail: { node: message.node_id, zone: item.id } });
      else this.centre.clear(troubleKey);
    }
    // the siren may not sound when the alarm needs it: a warning that lasts as long as the report says so (it never sounds the siren itself)
    if (message.siren_fault === true && (this.sirenNotice?.() ?? true)) this.centre.raise(`${base}:siren_fault`, { source, severity: "warning", code: "alarm_siren_fault", detail: { node: message.node_id } });
    else this.centre.clear(`${base}:siren_fault`);
    if (message.locked_out) this.centre.raise(`${base}:locked_out`, { source, severity: "warning", code: "alarm_locked_out", detail: { node: message.node_id } });
    else this.centre.clear(`${base}:locked_out`);
  }

  /**
   * The health of a node of any family (armor/health/{node}), already judged by the health store: each of its four warnings is raised while it lasts and cleared when it ends. They are warnings, never
   * more: a node short of memory or restarting is not an intruder, and they are not told outside the consoles, except a covered radar and a suspected Wi-Fi jam while the system is armed (see notify.ts).
   */
  handleNodeHealth(view: NodeHealthView): void {
    const source: AlarmSource = { type: "node", id: view.node_id };
    for (const code of HEALTH_CODES) {
      const key = `health:${view.node_id}:${code}`;
      const warning = view.warnings.find(item => item.code === code);
      if (warning) this.centre.raise(key, { source, severity: "warning", code, detail: { family: view.family, ...warning.detail } });
      else this.centre.clear(key);
    }
  }

  /** A node taken away takes its health warnings with it. */
  forgetNodeHealth(node: string): void {
    for (const code of HEALTH_CODES) this.centre.clear(`health:${node}:${code}`);
  }

  /** An alarm node went silent, or came back. Silence matters only while the panel was guarding, which the alarm raised before it fell silent says. */
  handleAlarmNodeStale(node: string, stale: boolean, phase?: string): void {
    if (stale && this.held?.(node)) return;   // being restarted or in maintenance on purpose: its silence is not news
    if (stale && phase === "disarmed") return;   // a disarmed panel that goes quiet: it was not guarding, so there is nothing to wake anybody for (it is back-to-normal when it speaks again)
    if (stale) this.centre.raise(`alarm:${node}:offline`, { source: { type: "alarm", id: node }, severity: "warning", code: "alarm_offline" });
    else this.centre.clear(`alarm:${node}:offline`);
  }

  /**
   * The switches of an electrical node. A latched fault (a contactor that did not close, one that did not open, both closed) is a HIGH alarm that ends when the node says the
   * fault is gone; both contacts closed at once is one whatever the node says about its own fault. An armed or closing switch is not an alarm: it is what was asked.
   */
  handleElectricalSwitches(message: ElectricalMessage): void {
    for (const item of message.switches ?? []) {
      const id = `${message.node_id}/${item.id}`, key = `electrical:${id}:switch`;
      if (item.fault !== "none" || (item.a_closed && item.b_closed)) this.centre.raise(key, { source: { type: "electrical", id }, severity: "high", code: "electrical_switch_fault" });
      else this.centre.clear(key);
    }
  }

  /**
   * The state of the network an ARMOR-NETWORK node watches: the internet is down (the router answers and nothing beyond it does: the provider's side), the local network is down
   * (the router does not answer either), or the internet is degraded. They end when the node says they have. None depends on the security mode.
   */
  handleNetwork(message: NetworkMessage): void {
    const base = `network:${message.node_id}`, source: AlarmSource = { type: "network", id: message.node_id };
    this.centre.clear(`${base}:offline`);   // it speaks: the silence is over (see handleSolar)
    const state = message.internet.state;
    const facts = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      node: message.node_id, interface: message.interface.name, router: message.interface.gateway ?? "",
      ...(message.internet.latency_ms !== undefined ? { latency_ms: message.internet.latency_ms } : {}),
      ...(message.internet.loss_percent !== undefined ? { loss_percent: message.internet.loss_percent } : {}),
      ...(message.internet.since_ms !== undefined ? { since: new Date(message.internet.since_ms).toISOString() } : {}),
      failing: (message.internet.probes ?? []).filter(probe => !probe.ok).map(probe => `${probe.kind} ${probe.target}`).join(", "),
      ...extra,
    });
    if (state === "down") this.centre.raise(`${base}:internet`, { source, severity: "high", code: "network_internet_down", detail: facts({ router_answers: message.internet.gateway_ok ?? "" }) }); else this.centre.clear(`${base}:internet`);
    if (state === "lan_down") this.centre.raise(`${base}:lan`, { source, severity: "high", code: "network_lan_down", detail: facts() }); else this.centre.clear(`${base}:lan`);
    // A line that is slow or loses packets for a moment is not news: the warning is raised once it has gone on for NETWORK_DEGRADED_DWELL_MS, and kept up to date while it lasts.
    if (state === "degraded") {
      const since = message.internet.since_ms ?? message.timestamp_ms;
      if (message.timestamp_ms - since >= NETWORK_DEGRADED_DWELL_MS) this.centre.raise(`${base}:degraded`, { source, severity: "warning", code: "network_degraded", detail: facts() });
      else this.centre.update(`${base}:degraded`, facts());
    } else this.centre.clear(`${base}:degraded`);
    // The address of a house changes now and then and the dynamic DNS follows within minutes: the alarm is for the name that does not follow, and it ends when it does.
    const dns = message.public?.dns;
    if (dns && !dns.matches) {
      const since = this.#dnsSince.get(message.node_id) ?? message.timestamp_ms;
      this.#dnsSince.set(message.node_id, since);
      const facts = { node: message.node_id, name: dns.name, public_ip: message.public!.ip, resolves_to: dns.addresses.join(", ") };
      if (message.timestamp_ms - since >= this.dnsDwellMs) this.centre.raise(`${base}:dns`, { source, severity: "warning", code: "network_dns_stale", detail: facts });
      else this.centre.update(`${base}:dns`, facts);
    } else { this.#dnsSince.delete(message.node_id); this.centre.clear(`${base}:dns`); }
  }

  /**
   * An event of the network. A device that was never seen (unless the operator already marked it as known), an address answered by another MAC (a machine that took the router's
   * place, or a mistake), and a port that opened (a high alarm when it is one a house rarely wants open, such as Telnet or a remote desktop) raise an alarm; a port that closed
   * or a device that went away ends the one about it. Being offline or online again is news for the list of events, not an alarm.
   */
  handleNetworkEvent(node: string, event: NetworkEvent, isKnown: (deviceId: string) => boolean, describe: (deviceId: string) => Record<string, unknown> = () => ({})): void {
    if (event.kind === "rogue_dhcp" && event.server) {
      // A second DHCP server is a finding about the network, not about a device: the alarm is one per node and server and waits to be acknowledged.
      this.centre.raise(`network:${node}:dhcp:${event.server}`, { source: { type: "network", id: node }, severity: "high", code: "network_rogue_dhcp", detail: { node, server: event.server, recommendation: event.recommendation ?? "", found_at: new Date(event.at_ms).toISOString() } });
      return;
    }
    if (!event.device_id) return;
    const id = `${node}/${event.device_id}`, source: AlarmSource = { type: "network", id }, base = `network:${id}`;
    const facts = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ node, ...describe(event.device_id!), ...extra });
    const conflict = /answered by ([0-9a-f:]{17}); before by ([0-9a-f:]{17})/i.exec(event.detail ?? "");
    if (event.kind === "new_device" && !isKnown(event.device_id)) this.centre.raise(`${base}:new`, { source, severity: "warning", code: "network_new_device", detail: facts({ first_seen: new Date(event.at_ms).toISOString() }) });
    else if (event.kind === "arp_conflict") this.centre.raise(`${base}:arp`, { source, severity: "high", code: "network_arp_conflict", detail: facts(conflict ? { mac_now: conflict[1].toLowerCase(), mac_before: conflict[2].toLowerCase() } : { what_happened: event.detail ?? "" }) });
    else if (event.kind === "port_opened" && event.port !== undefined) this.centre.raise(`${base}:port:${event.port}`, { source, severity: RISKY_PORTS.has(event.port) ? "high" : "warning", code: "network_port_opened", detail: facts({ port: event.port, risky: RISKY_PORTS.has(event.port), opened_at: new Date(event.at_ms).toISOString() }) });
    else if (event.kind === "risky_port" && event.port !== undefined) this.centre.raise(`${base}:risky:${event.port}`, { source, severity: "high", code: "network_risky_port", detail: facts({ port: event.port, recommendation: event.recommendation ?? "", found_at: new Date(event.at_ms).toISOString() }) });
    else if (event.kind === "port_closed" && event.port !== undefined) { this.centre.clear(`${base}:port:${event.port}`); this.centre.clear(`${base}:risky:${event.port}`); }
    else if (event.kind === "device_offline") this.centre.clear(`${base}:arp`);
  }

  /** A device an operator asked to be told about came onto the network. */
  handleNetworkWatched(node: string, event: NetworkEvent, describe: (deviceId: string) => Record<string, unknown>): void {
    if (!event.device_id) return;
    const id = `${node}/${event.device_id}`;
    this.centre.raise(`network:${id}:watch:${event.id}`, { source: { type: "network", id }, severity: "warning", code: "network_watched_online", detail: { node, ...describe(event.device_id), came_at: new Date(event.at_ms).toISOString() }, instant: true });
  }

  /** An operator marked a device as known: its "new device" alarm has no reason left. */
  handleNetworkTrust(deviceId: string): void { this.centre.clearMatching(alarm => alarm.code === "network_new_device" && alarm.source.type === "network" && alarm.source.id.endsWith(`/${deviceId}`)); }

  /** An ARMOR-NETWORK node went silent, or came back. */
  handleNetworkStale(node: string, stale: boolean): void {
    if (stale && this.held?.(node)) return;
    if (stale) this.centre.raise(`network:${node}:offline`, { source: { type: "network", id: node }, severity: "warning", code: "network_offline" });
    else this.centre.clear(`network:${node}:offline`);
  }

  /** An electrical node went silent, or came back. */
  handleElectricalStale(node: string, stale: boolean): void {
    if (stale && this.held?.(node)) return;
    if (stale) this.centre.raise(`electrical:${node}:offline`, { source: { type: "electrical", id: node }, severity: "warning", code: "electrical_offline" });
    else this.centre.clear(`electrical:${node}:offline`);
  }

  /** A camera answered: whatever kept it from answering before is over (after a restart the watcher does not say that it came back). */
  cameraAnswered(id: string): void { this.centre.clear(`camera:${id}:down`); }

  /**
   * A node began a restart that was ordered, or went into maintenance: the alarms about its silence that are up end, and `held` keeps new ones from being raised while it lasts. They come
   * back through the stale handlers above when the hold ends and the node is still silent (see the context).
   */
  holdOffline(node: string): void {
    for (const kind of ["electrical", "alarm", "network"]) this.centre.clear(`${kind}:${node}:offline`);
    this.centre.clear(`node:${node}:down`);
    this.centre.clearMatching(alarm => alarm.source.type === "solar" && alarm.code === "solar_offline" && alarm.source.id.startsWith(`${node}/`));
  }

  /** A field node was taken away on purpose: its silence is not news any more. */
  forgetNode(id: string): void {
    for (const kind of ["electrical", "alarm", "network"]) this.centre.clear(`${kind}:${id}:offline`);
    // a solar gateway is kept by gateway and device (`node/device`): all of its devices go with it
    this.centre.clearMatching(alarm => alarm.source.type === "solar" && alarm.source.id.startsWith(`${id}/`));
  }

  /** A device that was removed can no longer be in trouble. */
  forgetDevice(id: string): void { this.centre.clearMatching(alarm => alarm.source.type === "device" && alarm.source.id === id); }
}
