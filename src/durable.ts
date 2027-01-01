/**
 * Writing a file so that a power cut cannot leave it empty: the data are forced to the disk before the new file takes the old one's name, and the folder is forced after, so that
 * the rename itself survives. (A plain write-then-rename is atomic for a program that is killed, but a power cut on ext4 can still leave the new name on an empty file.)
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";

function sync(target: string, flags: string): void {
  let fd: number | undefined;
  try { fd = fs.openSync(target, flags); fs.fsyncSync(fd); } catch { /* a system that cannot sync a folder (Windows) simply does not */ }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* nothing to do */ } }
}

/** Renames `temporary` over `target` after forcing its content to the disk, then forces the folder. */
export function durableRename(temporary: string, target: string): void {
  // the temporary file is always a sibling of the target (`<file>.tmp`): a name that leads anywhere else is refused before any file is touched
  const to = path.resolve(target), from = path.resolve(temporary), folder = path.dirname(to);
  if (temporary.includes("\0") || target.includes("\0") || !from.startsWith(folder + path.sep)) throw new Error("the temporary file is not next to its target");
  sync(from, "r+");
  fs.renameSync(from, to);
  sync(folder, "r");
}

/** Keeps the file that is about to be replaced as `<file>.bak`, when it is there: the last good copy for a file that turns out damaged. */
export function keepBackup(target: string): void {
  try { fs.copyFileSync(target, `${target}.bak`); } catch { /* there was none */ }
}

/** Puts a file that cannot be used aside as `<file>.damaged` (with the time when that name is taken), so that the next save cannot write over it, and says so. */
export function setAside(file: string, warn: (message: string) => void = message => console.warn(message)): void {
  const target = fs.existsSync(`${file}.damaged`) ? `${file}.damaged-${Date.now()}` : `${file}.damaged`;
  try { fs.renameSync(file, target); warn(`${path.basename(file)} cannot be read: it was put aside as ${path.basename(target)} and the server starts without it`); }
  catch { warn(`${path.basename(file)} cannot be read and could not be put aside`); }
}

/**
 * Like readKept, for a file with its own shape: `parse` throws on anything it cannot use, and then the file is put aside just like one that is not JSON.
 */
export function readKeptAs<T>(file: string, parse: (value: unknown) => T, warn?: (message: string) => void): T | undefined {
  try { return parse(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; }
  setAside(file, warn);
  return undefined;
}

/** The value when it is a plain object; throws otherwise (for the `parse` of readKeptAs). */
export function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("not an object");
  return value as Record<string, unknown>;
}

/**
 * Reads a JSON file the server keeps. Only a file that is not there is a first run (undefined). One that is there and cannot be read, or does not hold an object, is put
 * aside (see setAside) before undefined is answered.
 */
export function readKept(file: string, warn?: (message: string) => void): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; }
  setAside(file, warn);
  return undefined;
}
