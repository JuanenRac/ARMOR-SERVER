/**
 * A.R.M.O.R. audit trail: one JSON line per security-relevant action, written
 * to the data directory and to the console. Never records a secret, a camera
 * password, a token or a stream URL.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export type AuditEvent = {
  action: string;
  outcome: "allowed" | "denied" | "failed";
  actor?: string;
  target?: string;
  detail?: string;
};

export type AuditLog = { record(event: AuditEvent): void };

const MAX_BYTES = 5 * 1024 * 1024;
const KEPT_FILES = 3;
const oldestFirst = (file: string): string[] => [...Array.from({ length: KEPT_FILES }, (_unused, index) => `${file}.${KEPT_FILES - index}`), file];

/** What the next line says about this one: a changed or removed line no longer matches what follows it. */
const hashOf = (line: string): string => createHash("sha256").update(line).digest("hex").slice(0, 32);

const parsedLine = (line: string): Record<string, unknown> | undefined => {
  try { const value = JSON.parse(line) as unknown; return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined; } catch { return undefined; }
};

/** The last complete line kept, to chain the next one to it; "" when there is none. */
function lastLine(file: string): string {
  for (const name of oldestFirst(file).reverse()) {
    let lines: string[];
    try { lines = fs.readFileSync(name, "utf8").split("\n"); } catch { continue; }
    for (let index = lines.length - 1; index >= 0; index -= 1) if (lines[index] && parsedLine(lines[index]!)) return lines[index]!;
  }
  return "";
}

export type ChainCheck = { ok: boolean; checked: number; torn: number; broken?: { file: string; line: number } };

/**
 * Follows the chain from the oldest file kept to the newest. Lines written before the chain existed (or while it was off and before it started) are accepted; after the first chained line
 * every line must carry the hash of the one before. A line cut by a power cut is counted as torn and skipped. What was taken from the end of the trail cannot be noticed from the trail alone.
 */
export function verifyAuditChain(dataDir: string): ChainCheck {
  const file = path.join(dataDir, "audit.log");
  let previous: string | undefined, chained = false, checked = 0, torn = 0;
  for (const name of oldestFirst(file)) {
    let text: string;
    try { text = fs.readFileSync(name, "utf8"); } catch { continue; }
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const raw = lines[index]!;
      if (!raw) continue;
      const entry = parsedLine(raw);
      if (!entry) { torn += 1; continue; }
      if (typeof entry.prev === "string") {
        if (previous !== undefined && entry.prev !== hashOf(previous)) return { ok: false, checked, torn, broken: { file: path.basename(name), line: index + 1 } };
        chained = true;
      } else if (chained) return { ok: false, checked, torn, broken: { file: path.basename(name), line: index + 1 } };
      previous = raw; checked += 1;
    }
  }
  return { ok: true, checked, torn };
}

/** Remove anything that looks like credentials from free text before it is stored. */
export function scrub(text: string): string {
  return text
    .replace(/rtsp:\/\/[^\s@/]+@/gi, "rtsp://***@")
    .replace(/(password|token|secret|authorization)(["'\s:=]+)[^\s"',;]+/gi, "$1$2***")
    .slice(0, 300);
}

export function createAuditLog(dataDir: string, sink: (line: string) => void = line => console.info(line), now: () => Date = () => new Date(), chain = true): AuditLog {
  const file = path.join(dataDir, "audit.log");
  let last: string | undefined;
  const rotate = (): void => {
    try {
      if (fs.statSync(file).size < MAX_BYTES) return;
      for (let index = KEPT_FILES - 1; index >= 1; index -= 1) {
        if (fs.existsSync(`${file}.${index}`)) fs.renameSync(`${file}.${index}`, `${file}.${index + 1}`);
      }
      fs.renameSync(file, `${file}.1`);
    } catch { /* No log yet, or rotation raced: the next write retries. */ }
  };
  // A power cut can leave half a line at the end: the next one starts on its own line, so that only the torn one is lost.
  let checked = false;
  const torn = (): boolean => {
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, "r");
      const size = fs.fstatSync(fd).size, last = Buffer.alloc(1);
      return size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
    } catch { return false; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  };
  const append = (text: string): void => {
    const fd = fs.openSync(file, "a", 0o600);
    try {
      fs.writeFileSync(fd, text, "utf8");
      try { fs.fsyncSync(fd); } catch { /* a system that cannot does not */ }
    } finally { fs.closeSync(fd); }
  };
  return {
    record(event) {
      const entry = {
        at: now().toISOString(), action: event.action, outcome: event.outcome,
        ...(event.actor ? { actor: scrub(event.actor) } : {}),
        ...(event.target ? { target: scrub(event.target) } : {}),
        ...(event.detail ? { detail: scrub(event.detail) } : {}),
      };
      sink(`ARMOR_AUDIT ${JSON.stringify(entry)}`);
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        if (chain) last ??= lastLine(file);
        const line = JSON.stringify(chain ? { ...entry, prev: last ? hashOf(last) : "" } : entry);
        rotate();
        append((checked || !torn() ? "" : "\n") + line + "\n");
        checked = true;
        last = line;
      } catch { checked = false; last = undefined; /* Auditing must never break the request it describes. */ }
    },
  };
}

/**
 * A stranger asking for protected things in a loop must not push the older lines out of the audit trail: from one address, each kind of refusal is written a few times a
 * minute, and the next minute that writes says how many were left out.
 */
export class RefusalBudget {
  readonly #seen = new Map<string, { since: number; written: number; skipped: number }>();
  constructor(private readonly now: () => number = Date.now, readonly perMinute = 10, readonly max = 1024) {}

  /** Undefined: do not write this one. Otherwise how many were left out since the last that was written. */
  admit(key: string): number | undefined {
    const at = this.now();
    let entry = this.#seen.get(key);
    if (!entry || at - entry.since >= 60_000) {
      const skipped = entry?.skipped ?? 0;
      this.#seen.delete(key);
      if (this.#seen.size >= this.max) this.#seen.delete(this.#seen.keys().next().value!);
      this.#seen.set(key, entry = { since: at, written: 1, skipped: 0 });
      return skipped;
    }
    if (entry.written >= this.perMinute) { entry.skipped++; return undefined; }
    entry.written++;
    return 0;
  }
}
