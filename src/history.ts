/**
 * The long memory of the readings: a fine history (one sample every few seconds, kept for a day) and, behind it, the same numbers averaged over five minutes and kept for a month, so the
 * charts can reach back days. It is kept in a file and read again when the server starts, so a restart does not empty the charts.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { durableRename } from "./durable.js";

export type Sample = { t: number } & Record<string, number | string>;
export const COARSE_EVERY_MS = 5 * 60_000;
export const COARSE_KEEP = 30 * 24 * 12;   // a month of five-minute averages

/** Averages the samples that arrive into buckets of `COARSE_EVERY_MS`; a bucket is closed (and kept) when a sample of a later one comes. Text values keep the last one. */
export class CoarseTier {
  readonly samples: Sample[] = [];
  #bucket = -1;
  #sums = new Map<string, number>();
  #count = 0;
  #last = new Map<string, string>();

  add(sample: Sample): void {
    const bucket = Math.floor(sample.t / COARSE_EVERY_MS);
    if (bucket !== this.#bucket) { this.#close(); this.#bucket = bucket; }
    this.#count += 1;
    for (const [key, value] of Object.entries(sample)) {
      if (key === "t") continue;
      if (typeof value === "number") this.#sums.set(key, (this.#sums.get(key) ?? 0) + value); else this.#last.set(key, value);
    }
  }

  #close(): void {
    if (this.#bucket < 0 || this.#count === 0) return;
    const sample: Sample = { t: this.#bucket * COARSE_EVERY_MS + COARSE_EVERY_MS / 2 };
    for (const [key, sum] of this.#sums) sample[key] = Math.round((sum / this.#count) * 1000) / 1000;
    for (const [key, text] of this.#last) sample[key] = text;
    // The bucket may already be there: it was saved while it was still open, the server restarted and the same five minutes were filled again. One point per time.
    const last = this.samples[this.samples.length - 1];
    if (last && last.t === sample.t) this.samples[this.samples.length - 1] = sample; else this.samples.push(sample);
    if (this.samples.length > COARSE_KEEP) this.samples.splice(0, this.samples.length - COARSE_KEEP);
    this.#sums.clear(); this.#last.clear(); this.#count = 0;
  }

  /** The closed buckets plus the one that is still filling, as they stand now. */
  all(): Sample[] {
    if (this.#count === 0) return this.samples;
    const open: Sample = { t: this.#bucket * COARSE_EVERY_MS + COARSE_EVERY_MS / 2 };
    for (const [key, sum] of this.#sums) open[key] = Math.round((sum / this.#count) * 1000) / 1000;
    for (const [key, text] of this.#last) open[key] = text;
    const last = this.samples[this.samples.length - 1];
    return last && last.t === open.t ? [...this.samples.slice(0, -1), open] : [...this.samples, open];
  }

  load(samples: readonly Sample[]): void { this.samples.splice(0, this.samples.length, ...samples.slice(-COARSE_KEEP)); }
}

/**
 * At most `most` samples of the window of `minutes` that ends at `now`: the window is cut into `most` equal steps and every step with something recorded becomes one sample, the mean of
 * its numbers (a text keeps the last one) at the start of the step. Peaks and dips stay in the mean, unlike picking one sample out of every few. Fewer samples than `most` are given as they are.
 */
export function averageSteps(samples: readonly Sample[], minutes: number, most: number, now: number): { samples: Sample[]; step_s?: number } {
  if (samples.length <= most || most < 1) return { samples: [...samples] };
  const span = Math.max(1, minutes) * 60_000;
  const step = Math.max(1000, Math.ceil(span / most / 1000) * 1000);
  const since = now - span;
  const out: Sample[] = [];
  let bucket = -1, count = 0;
  const sums = new Map<string, number>(), counts = new Map<string, number>(), last = new Map<string, string>();
  const close = (): void => {
    if (count === 0) return;
    const sample: Sample = { t: since + bucket * step };
    for (const [key, sum] of sums) sample[key] = Math.round((sum / (counts.get(key) ?? 1)) * 1000) / 1000;   // a number some samples lack is the mean of those that have it
    for (const [key, text] of last) sample[key] = text;
    out.push(sample);
    sums.clear(); counts.clear(); last.clear(); count = 0;
  };
  for (const sample of samples) {
    const index = Math.min(most - 1, Math.max(0, Math.floor((sample.t - since) / step)));
    if (index !== bucket) { close(); bucket = index; }
    count += 1;
    for (const [key, value] of Object.entries(sample)) {
      if (key === "t") continue;
      if (typeof value === "number") { sums.set(key, (sums.get(key) ?? 0) + value); counts.set(key, (counts.get(key) ?? 0) + 1); } else last.set(key, value);
    }
  }
  close();
  return { samples: out, step_s: step / 1000 };
}

/** A file that holds one JSON document, written whole through a temporary file so a power cut never leaves half of it. */
export class JsonFile<T> {
  constructor(readonly file: string) {}
  read(): T | undefined {
    try { return JSON.parse(fs.readFileSync(this.file, "utf8")) as T; } catch { return undefined; }
  }
  write(value: T): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
    durableRename(temporary, this.file);
  }
}
