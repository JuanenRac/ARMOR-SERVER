/**
 * A restore asked from the API is done when the server starts again, before anything reads the data folder. The request is kept in `restore-pending.json` (mode 0600, the key of that one
 * backup) and removed before it is tried, so that a restore that fails is never tried in a loop: what was there stays (see restoreInto) and `restore-result.json` says what happened.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { openWithKey } from "./backup.js";
import { restoreInto } from "./backup_restore.js";

export type PendingRestore = { schema: 1; file: string; key: string; at: string; by: string };
export type RestoreResult = { ok: boolean; at: string; file: string; files?: number; copied_to?: string; error?: string };

/** A request older than this is not carried out: nobody expects it any more. */
const PENDING_MAX_MS = 24 * 3_600_000;
const pendingFile = (dataDir: string): string => path.join(dataDir, "restore-pending.json");
const resultFile = (dataDir: string): string => path.join(dataDir, "restore-result.json");

const read = <T>(file: string): T | undefined => { try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return undefined; } };

export function writePendingRestore(dataDir: string, pending: PendingRestore): void {
  fs.writeFileSync(pendingFile(dataDir), JSON.stringify(pending), { mode: 0o600 });
}

export function cancelPendingRestore(dataDir: string): boolean {
  try { fs.unlinkSync(pendingFile(dataDir)); return true; } catch { return false; }
}

export function restoreState(dataDir: string): { pending: { file: string; at: string; by: string } | null; last: RestoreResult | null } {
  const pending = read<PendingRestore>(pendingFile(dataDir));
  return { pending: pending ? { file: path.basename(pending.file), at: pending.at, by: pending.by } : null, last: read<RestoreResult>(resultFile(dataDir)) ?? null };
}

/** Carries out the pending request, if there is one. Never throws: a server that cannot restore starts with what it had. */
export async function applyPendingRestore(dataDir: string, now: Date = new Date()): Promise<RestoreResult | undefined> {
  const pending = read<PendingRestore>(pendingFile(dataDir));
  if (!cancelPendingRestore(dataDir) || !pending) return undefined;
  const result: RestoreResult = { ok: false, at: now.toISOString(), file: path.basename(String(pending.file)) };
  try {
    if (!(now.getTime() - Date.parse(pending.at) <= PENDING_MAX_MS)) throw new Error("the request is too old");
    const files = await openWithKey(fs.readFileSync(pending.file), Buffer.from(pending.key, "hex"));
    const done = restoreInto(files, dataDir, now);
    Object.assign(result, { ok: true, files: done.written, ...(done.copiedTo ? { copied_to: done.copiedTo } : {}) });
  } catch (error) { result.error = error instanceof Error ? error.message : "the restore failed"; }
  try { fs.writeFileSync(resultFile(dataDir), JSON.stringify(result), { mode: 0o600 }); } catch { /* the log of the start says it */ }
  return result;
}
