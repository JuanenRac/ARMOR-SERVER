/**
 * When the difference between the cells of a battery says something, and what it was at each full charge.
 *
 * A gap measured at the ends of the charge, or in the cold, is naturally wide and does not by itself mean an unbalanced battery. Such a gap is neither raised nor taken
 * as cleared. It never hides much: a gap of `hard_factor` times the level is judged whatever the conditions, a reading that does not give the state of charge, the current
 * or the temperature is judged as before, and the protections and faults of the battery do not pass through here. The levels are those of `cell-judge.json` in the data
 * directory (they are starting values, not a maker's figures; the history of the full charges is there to compare them with).
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { JsonFile } from "./history.js";

export type CellJudgeSettings = {
  /** The state of charge between which a battery that is charging or discharging is judged. */
  soc_min: number; soc_max: number;
  /** The same for a battery at rest (under `rest_current_a` either way). */
  rest_soc_min: number; rest_soc_max: number; rest_current_a: number;
  /** At or under this temperature (degrees) the gap is not judged. */
  temp_min_c: number;
  /** A gap of this many times the level is judged always. 1 judges everything, as without these conditions. */
  hard_factor: number;
  /** A charge counts as full from this state of charge; its figures are those of its last `full_minutes`. */
  full_soc: number; full_minutes: number;
};

export const CELL_JUDGE_DEFAULTS: CellJudgeSettings = { soc_min: 15, soc_max: 95, rest_soc_min: 10, rest_soc_max: 85, rest_current_a: 0.5, temp_min_c: 5, hard_factor: 2, full_soc: 98, full_minutes: 15 };

const RANGES: Record<keyof CellJudgeSettings, readonly [number, number]> = {
  soc_min: [0, 100], soc_max: [0, 100], rest_soc_min: [0, 100], rest_soc_max: [0, 100], rest_current_a: [0, 100], temp_min_c: [-40, 40], hard_factor: [1, 10], full_soc: [50, 100], full_minutes: [1, 240],
};

/** The settings of a file's content: each value that is missing or out of its range keeps its default. */
export function parseCellJudgeSettings(value: unknown): CellJudgeSettings {
  const out = { ...CELL_JUDGE_DEFAULTS };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
  const body = value as Record<string, unknown>;
  for (const key of Object.keys(RANGES) as Array<keyof CellJudgeSettings>) {
    const item = body[key], [low, high] = RANGES[key];
    if (typeof item === "number" && Number.isFinite(item) && item >= low && item <= high) out[key] = item;
  }
  return out;
}

/**
 * A cell the BMS keeps balancing for a very long time is a cell that does not stay with the others. The solar alarm levels (or `balancing-alarm.json` in the data directory) give the
 * minutes: `minutes` is how long a cell must have been balanced (120 unless set, 0: never), `pause_minutes` how long the balancer may leave it (it stops to measure) before the stretch starts again.
 */
export type BalancingAlarmSettings = { minutes: number; pause_minutes: number };
export const BALANCING_ALARM_DEFAULTS: BalancingAlarmSettings = { minutes: 120, pause_minutes: 10 };

/** The settings of a file's content: each value that is missing or out of its range keeps its default. */
export function parseBalancingAlarmSettings(value: unknown): BalancingAlarmSettings {
  const out = { ...BALANCING_ALARM_DEFAULTS };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
  const body = value as Record<string, unknown>;
  const ranges: Record<keyof BalancingAlarmSettings, readonly [number, number]> = { minutes: [0, 10_080], pause_minutes: [1, 240] };
  for (const key of Object.keys(ranges) as Array<keyof BalancingAlarmSettings>) {
    const item = body[key], [low, high] = ranges[key];
    if (typeof item === "number" && Number.isFinite(item) && item >= low && item <= high) out[key] = item;
  }
  return out;
}

const MAX_BALANCED_MODULES = 256;

/** Follows since when each cell of each module has been balanced. Kept in memory only: after a restart the stretch starts again. */
export class LongBalancing {
  readonly #cells = new Map<string, Map<number, { since: number; last: number }>>();

  /**
   * One reading of a module: the cells being balanced now (from 0). `long` are those balanced for the minutes of the settings or more, `minutes` the longest of their stretches;
   * `over` says that no cell is long any more, so an open alarm ends. A reading that does not say which cells are balanced tells nothing: undefined.
   */
  note(key: string, cells: readonly number[] | undefined, at: number, settings: BalancingAlarmSettings): { long: number[]; minutes: number; over: boolean } | undefined {
    if (settings.minutes <= 0 || cells === undefined) return undefined;
    let known = this.#cells.get(key);
    if (!known) {
      if (this.#cells.size >= MAX_BALANCED_MODULES) return undefined;
      known = new Map();
      this.#cells.set(key, known);
    }
    const pause = settings.pause_minutes * 60_000;
    for (const [cell, stretch] of known) if (at - stretch.last > pause || at < stretch.since) known.delete(cell);
    for (const cell of cells.slice(0, 32)) {
      const stretch = known.get(cell);
      if (stretch) stretch.last = at;
      else known.set(cell, { since: at, last: at });
    }
    const long: number[] = [];
    let longest = 0, waiting = false;
    for (const [cell, stretch] of known) {
      const lasted = stretch.last - stretch.since;
      if (lasted < settings.minutes * 60_000) continue;
      if (stretch.last !== at) { waiting = true; continue; }   // in a pause of the balancer: neither told again nor ended yet
      long.push(cell);
      longest = Math.max(longest, lasted);
    }
    return { long: long.sort((a, b) => a - b), minutes: Math.floor(longest / 60_000), over: long.length === 0 && !waiting };
  }
}

export type CellReading = { soc_percent?: number | undefined; current_a?: number | undefined; temperature_min_c?: number | undefined };

/** Whether a gap of `spreadMv` over a level of `levelMv` can be judged with this reading. */
export function gapCanBeJudged(reading: CellReading, spreadMv: number, levelMv: number, settings: CellJudgeSettings = CELL_JUDGE_DEFAULTS): boolean {
  if (spreadMv >= levelMv * settings.hard_factor) return true;
  const { soc_percent: soc, current_a: current, temperature_min_c: cold } = reading;
  if (soc === undefined || current === undefined || cold === undefined) return true;
  if (cold <= settings.temp_min_c) return false;
  const resting = Math.abs(current) < settings.rest_current_a;
  return resting ? soc >= settings.rest_soc_min && soc <= settings.rest_soc_max : soc >= settings.soc_min && soc <= settings.soc_max;
}

export type FullCharge = { ended_ms: number; minutes: number; mean_gap_mv: number; max_gap_mv: number };
type Running = { since: number; samples: Array<[number, number]>; max: number };
type Saved = { id: string; charges: FullCharge[] };

const MAX_BATTERIES = 64, MAX_CHARGES = 30, MAX_SAMPLES = 2000;
/** A stretch with no reading for this long is another charge. */
const SILENCE_MS = 10 * 60_000;

/** Follows every full charge of every battery stack: the mean and widest cell gap of its last minutes. Kept in the data directory. */
export class FullCharges {
  readonly #charges = new Map<string, FullCharge[]>();
  readonly #running = new Map<string, Running>();
  readonly #file: JsonFile<Saved[]> | undefined;

  constructor(file?: string, private readonly settings: CellJudgeSettings = CELL_JUDGE_DEFAULTS) {
    if (!file) return;
    this.#file = new JsonFile<Saved[]>(file);
    const saved = this.#file.read();
    if (Array.isArray(saved)) for (const item of saved.slice(0, MAX_BATTERIES)) if (typeof item?.id === "string" && Array.isArray(item.charges)) this.#charges.set(item.id, item.charges.slice(-MAX_CHARGES));
  }

  /** One reading of a stack: its state of charge and the gap between its highest and lowest cell (millivolts). */
  note(id: string, at: number, soc: number | undefined, gapMv: number | undefined): void {
    let running = this.#running.get(id);
    if (running && at - running.samples[running.samples.length - 1]![0] > SILENCE_MS) { this.#close(id, running); running = undefined; }
    if (soc === undefined) return;
    if (soc >= this.settings.full_soc && gapMv !== undefined) {
      if (!running) {
        if (this.#running.size >= MAX_BATTERIES) return;
        running = { since: at, samples: [], max: 0 };
        this.#running.set(id, running);
      }
      running.samples.push([at, gapMv]);
      if (running.samples.length > MAX_SAMPLES) running.samples.shift();
      running.max = Math.max(running.max, gapMv);
    } else if (running && soc < this.settings.full_soc - 1) this.#close(id, running);
  }

  list(): Array<{ id: string; charges: FullCharge[] }> {
    return [...this.#charges].sort(([a], [b]) => a.localeCompare(b)).map(([id, charges]) => ({ id, charges }));
  }

  #close(id: string, running: Running): void {
    this.#running.delete(id);
    const end = running.samples[running.samples.length - 1]![0];
    const last = running.samples.filter(([at]) => at >= end - this.settings.full_minutes * 60_000);
    const mean = Math.round(last.reduce((sum, [, gap]) => sum + gap, 0) / last.length);
    const charge = { ended_ms: end, minutes: Math.round((end - running.since) / 60_000), mean_gap_mv: mean, max_gap_mv: Math.round(running.max) };
    if (!this.#charges.has(id) && this.#charges.size >= MAX_BATTERIES) return;
    this.#charges.set(id, [...(this.#charges.get(id) ?? []), charge].slice(-MAX_CHARGES));
    this.#file?.write([...this.#charges].map(([key, charges]) => ({ id: key, charges })));
  }
}
