/**
 * The word "home" or "away" that the phone of each signed-in person tells the server (security option `presence.by_user`, off by default). Only the word and the moment it was told are kept:
 * the position of the phone never reaches the server. A word older than a day is not counted (a phone that went silent says nothing). The sum of the fresh words is what the automations with a
 * presence trigger follow: `everyone_away` when there is at least one fresh word, all of them are away and nobody's unexpired last word was "home"; `someone_home` when a fresh
 * word is home; `unknown` otherwise.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { asObject, durableRename, readKeptAs } from "./durable.js";

export type PresenceWord = "home" | "away";
export type PresenceSum = "everyone_away" | "someone_home" | "unknown";
export const PRESENCE_FRESH_MS = 24 * 3600_000;
/** How long a "home" that no longer counts still holds back "everyone away" (ARMOR_PRESENCE_HOME_EXPIRY_H; 0 = until that person says "away"). */
export const PRESENCE_HOME_EXPIRY_MS = 24 * 3600_000;
const MAX_PEOPLE = 200;

export const isPresenceWord = (value: unknown): value is PresenceWord => value === "home" || value === "away";

export class PresenceStore {
  readonly #words = new Map<string, { state: PresenceWord; at: number }>();
  readonly #file: string;
  readonly #now: () => number;
  readonly #homeExpiryMs: number;

  constructor(file: string, now: () => number = Date.now, homeExpiryMs: number = PRESENCE_HOME_EXPIRY_MS) {
    this.#file = file;
    this.#now = now;
    this.#homeExpiryMs = homeExpiryMs;
    readKeptAs(file, value => {
      const raw = asObject(value) as { schema?: unknown; users?: Record<string, { state?: unknown; at?: unknown }> };
      if (raw.schema !== 1 || !raw.users || typeof raw.users !== "object") throw new TypeError("not a presence file");
      for (const [id, word] of Object.entries(raw.users).slice(0, MAX_PEOPLE)) {
        if (isPresenceWord(word?.state) && typeof word.at === "number" && Number.isFinite(word.at)) this.#words.set(id, { state: word.state, at: word.at });
      }
    });
  }

  #fresh(id: string): { state: PresenceWord; at: number } | undefined {
    const word = this.#words.get(id);
    return word && this.#now() - word.at < PRESENCE_FRESH_MS ? word : undefined;
  }

  /** The sum of the fresh words. Somebody whose last word was "home" and is too old to count is not known to have left: until that word expires it is never "everyone_away". */
  sum(): PresenceSum {
    let any = false, unsure = false;
    for (const [id, last] of this.#words) {
      const word = this.#fresh(id);
      if (!word) { unsure ||= last.state === "home" && (this.#homeExpiryMs === 0 || this.#now() - last.at < PRESENCE_FRESH_MS + this.#homeExpiryMs); continue; }
      if (word.state === "home") return "someone_home";
      any = true;
    }
    return any && !unsure ? "everyone_away" : "unknown";
  }

  /** Keeps the word of one person; returns the sum before and after, so the caller can tell whether it changed. */
  set(id: string, state: PresenceWord): { before: PresenceSum; after: PresenceSum } {
    const before = this.sum();
    if (!this.#words.has(id) && this.#words.size >= MAX_PEOPLE) this.#words.delete(this.#words.keys().next().value as string);
    this.#words.set(id, { state, at: this.#now() });
    this.#save();
    return { before, after: this.sum() };
  }

  /** The fresh word of one person, or nulls when there is none. */
  mine(id: string): { state: PresenceWord | null; since: string | null } {
    const word = this.#fresh(id);
    return word ? { state: word.state, since: new Date(word.at).toISOString() } : { state: null, since: null };
  }

  /** The fresh words with the name of each person (`nameOf` gives undefined for a person who no longer exists, who is left out). */
  summary(nameOf: (id: string) => string | undefined): { state: PresenceSum; people: Array<{ user: string; state: PresenceWord; since: string }> } {
    const people: Array<{ user: string; state: PresenceWord; since: string }> = [];
    for (const id of this.#words.keys()) {
      const word = this.#fresh(id), user = nameOf(id);
      if (word && user) people.push({ user, state: word.state, since: new Date(word.at).toISOString() });
    }
    return { state: this.sum(), people };
  }

  /** A person who is deleted leaves no word behind. */
  remove(id: string): void {
    if (this.#words.delete(id)) this.#save();
  }

  #save(): void {
    try {
      fs.mkdirSync(path.dirname(this.#file), { recursive: true });
      const temporary = `${this.#file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ schema: 1, users: Object.fromEntries(this.#words) }, null, 1), { encoding: "utf8", mode: 0o600 });
      durableRename(temporary, this.#file);
    } catch { /* the word stays in memory; the next change tries again */ }
  }
}
