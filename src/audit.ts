/**
 * A.R.M.O.R. audit trail: one JSON line per security-relevant action, written
 * to the data directory and to the console. Never records a secret, a camera
 * password, a token or a stream URL.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";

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

/** Remove anything that looks like credentials from free text before it is stored. */
export function scrub(text: string): string {
  return text
    .replace(/rtsp:\/\/[^\s@/]+@/gi, "rtsp://***@")
    .replace(/(password|token|secret|authorization)(["'\s:=]+)[^\s"',;]+/gi, "$1$2***")
    .slice(0, 300);
}

export function createAuditLog(dataDir: string, sink: (line: string) => void = line => console.info(line), now: () => Date = () => new Date()): AuditLog {
  const file = path.join(dataDir, "audit.log");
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
      const line = JSON.stringify(entry);
      sink(`ARMOR_AUDIT ${line}`);
      try {
        fs.mkdirSync(dataDir, { recursive: true });
        rotate();
        append((checked || !torn() ? "" : "\n") + line + "\n");
        checked = true;
      } catch { checked = false; /* Auditing must never break the request it describes. */ }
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
