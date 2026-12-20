/**
 * The store of firmware packages: every image of A.R.M.O.R. firmware this machine holds for the local network (the nodes, the solar screen and its radio chip), kept on disk with its
 * signature, so that nodes and the screen can ask here whether there is a newer version and Studio can send one without GitHub. Only an image whose manifest
 * `armor-fw/1|<project>|<board>|<version>|<sha256>` is signed with the key of the releases is taken (the check the nodes make themselves, see firmware.ts); the last `keep` versions
 * of each type and board stay, the older ones are moved to an archive folder and never deleted. Packages arrive by upload or from a folder of this machine that is only read,
 * and only when asked. Off unless ARMOR_FIRMWARE_STORE=1.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { durableRename } from "./durable.js";
import { imageProject, imageVersion, manifestSignatureOk, MIN_IMAGE_BYTES, projectMatchesKind, RELEASE_PUBLIC_KEY_HEX, versionOlder } from "./firmware.js";

export const STORE_TYPES = ["radar", "solar", "electrical", "alarm", "hmi", "solar-hmi", "c6"] as const;
export type StoreType = (typeof STORE_TYPES)[number];
export const isStoreType = (value: unknown): value is StoreType => (STORE_TYPES as readonly unknown[]).includes(value);

/** The largest image of each type (the application partition it goes into). */
export const storeMaxBytes = (type: StoreType): number => (type === "hmi" || type === "solar-hmi" ? 6 : 4) * 1024 * 1024;

export class StoreError extends Error {
  constructor(readonly code: string, readonly status = 422) { super(code); }
}

export type StoreEntry = {
  id: string; type: StoreType; board: string; project: string; version: string; sha256: string; size: number; signature: string; signed: true;
  uploaded_at: string; uploaded_by: string; source: "upload" | "folder"; archived_at?: string;
};
export type Attempt = { at: string; version_before?: string; version_after?: string; to_version?: string; ok: boolean; error?: string };
export type ScanResult = { file: string; result: "added" | "already_held" | "rejected" | "unchanged"; id?: string; error?: string };

const BOARD = /^[a-z0-9][a-z0-9-]{0,30}$/;
const VERSION = /^[\w.+-]{1,31}$/;
const NODE_ID = /^[a-z0-9][a-z0-9:._-]{0,63}$/;
const SIGNATURE = /^[0-9a-fA-F]{128}$/;
const TYPES_IN_NAMES = "radar|solar_hmi|solar|electrical|alarm|hmi|c6";

export const storeId = (type: string, board: string, version: string): string => `${type}:${board}:${version}`;
export function parseStoreId(id: string): { type: StoreType; board: string; version: string } | undefined {
  const parts = id.split(":");
  if (parts.length !== 3 || !isStoreType(parts[0]) || !BOARD.test(parts[1]) || !VERSION.test(parts[2])) return undefined;
  return { type: parts[0], board: parts[1], version: parts[2] };
}

/** The type and board a package file name says (`armor_radar-s3-eth.bin`, `armor_solar_hmi-rev3.bin`), or undefined. */
export function typeAndBoardFromName(name: string): { type: StoreType; board: string } | undefined {
  const found = new RegExp(`^armor_(${TYPES_IN_NAMES})-([a-z0-9][a-z0-9-]{0,30})\\.bin$`, "i").exec(name);
  return found ? { type: found[1].toLowerCase().replace("_", "-") as StoreType, board: found[2].toLowerCase() } : undefined;
}

/** Whether the project an image says it is built for is the one of this type (the radio chip's image says whatever its own firmware is called: the signature binds it). */
export function projectMatchesType(project: string, type: StoreType): boolean {
  const flat = project.replace(/_/g, "-");
  if (type === "c6") return true;
  if (type === "solar-hmi") return flat === "armor-solar-hmi";
  if (flat === "armor-solar-hmi") return false;   // the screen is not a node of the kind solar
  return projectMatchesKind(project, type);
}

const sha256Of = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");

/** The absolute form of `file`, which must lie inside `root`: a name that climbs out of it (or holds a NUL) is refused before any file is touched. */
export function insideRoot(root: string, file: string): string {
  const base = path.resolve(root), full = path.resolve(file);
  if (file.includes("\0") || (full !== base && !full.startsWith(base + path.sep))) throw new StoreError("path_outside_store", 400);
  return full;
}

function writeAtomic(root: string, target: string, data: Buffer | string): void {
  // checked here, in the same function that opens the files, so that no path reaches the disk without having been checked
  const base = path.resolve(root), file = path.resolve(target);
  if (target.includes("\0") || !file.startsWith(base + path.sep)) throw new StoreError("path_outside_store", 400);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, data, { mode: 0o600 });
  durableRename(temporary, file);
}

export type StoreOptions = { dir: string; inbox?: string; keep?: number; keyHex?: string; now?: () => number };

export class FirmwareStore {
  readonly dir: string;
  readonly inbox: string;
  readonly keep: number;
  readonly #keyHex: string;
  readonly #now: () => number;

  constructor(options: StoreOptions) {
    this.dir = options.dir;
    this.inbox = options.inbox ?? path.join(options.dir, "inbox");
    this.keep = Math.max(1, Math.min(20, Math.floor(options.keep ?? 3)));
    this.#keyHex = options.keyHex ?? RELEASE_PUBLIC_KEY_HEX;
    this.#now = options.now ?? Date.now;
  }

  // ---- reading --------------------------------------------------------------------------------------------------------------------

  #folder(archived: boolean, type: string, board: string, version: string): string {
    if (!isStoreType(type) || !BOARD.test(board) || !VERSION.test(version) || version === "." || version === "..") throw new StoreError("unknown_package", 404);
    return insideRoot(this.dir, path.join(this.dir, archived ? "archive" : "images", type, board, version));
  }

  #read(archived: boolean): StoreEntry[] {
    const root = path.join(this.dir, archived ? "archive" : "images"), found: StoreEntry[] = [];
    const list = (folder: string): string[] => { try { return fs.readdirSync(folder); } catch { return []; } };
    for (const type of list(root)) for (const board of list(path.join(root, type))) for (const version of list(path.join(root, type, board))) {
      try {
        const entry = JSON.parse(fs.readFileSync(path.join(root, type, board, version, "manifest.json"), "utf8")) as StoreEntry;
        // the folder names are what the files are found by: a manifest that says something else is not trusted
        if (entry.type === type && entry.board === board && entry.version === version && isStoreType(type) && SIGNATURE.test(entry.signature) && /^[0-9a-f]{64}$/.test(entry.sha256)) found.push({ ...entry, id: storeId(type, board, version) });
      } catch { /* a folder without a readable manifest is not a package */ }
    }
    return found;
  }

  /** The versions held, newest first (by type and board, then version). */
  list(): StoreEntry[] { return this.#sorted(this.#read(false)); }
  archived(): StoreEntry[] { return this.#sorted(this.#read(true)); }
  #sorted(entries: StoreEntry[]): StoreEntry[] {
    return entries.sort((a, b) => a.type.localeCompare(b.type) || a.board.localeCompare(b.board) || (versionOlder(a.version, b.version) ? 1 : versionOlder(b.version, a.version) ? -1 : 0));
  }

  /** The newest version held for a type and board, if any. */
  latest(type: StoreType, board: string): StoreEntry | undefined { return this.list().find(entry => entry.type === type && entry.board === board); }

  get(id: string): StoreEntry | undefined { return this.list().find(entry => entry.id === id); }

  /** The image of a version held, read again and checked again against its SHA-256 and its signature: what is sent is exactly what was signed. */
  image(id: string): { entry: StoreEntry; bytes: Buffer } {
    const entry = this.get(id);
    if (!entry) throw new StoreError("unknown_package", 404);
    let bytes: Buffer;
    try { bytes = fs.readFileSync(path.join(this.#folder(false, entry.type, entry.board, entry.version), "image.bin")); } catch { throw new StoreError("package_unreadable", 500); }
    if (sha256Of(bytes) !== entry.sha256) throw new StoreError("package_corrupt", 500);
    if (!manifestSignatureOk(this.#keyHex, entry.project, entry.board, entry.version, entry.sha256, entry.signature)) throw new StoreError("package_bad_signature", 500);
    return { entry, bytes };
  }

  /** What a node or the screen is told when it asks: is there a version newer than the one it runs? Only the newest held version counts. */
  check(type: StoreType, board: string, current: string | undefined): { update_available: boolean; current?: string; latest?: Pick<StoreEntry, "id" | "version" | "sha256" | "size" | "signed" | "uploaded_at"> } {
    const latest = this.latest(type, board);
    const summary = latest ? { id: latest.id, version: latest.version, sha256: latest.sha256, size: latest.size, signed: latest.signed, uploaded_at: latest.uploaded_at } : undefined;
    return { update_available: Boolean(latest && current && versionOlder(current, latest.version)), ...(current ? { current } : {}), ...(summary ? { latest: summary } : {}) };
  }

  // ---- adding ---------------------------------------------------------------------------------------------------------------------

  /** Checks a package and keeps it. Throws a StoreError and writes nothing when anything is wrong. */
  add(input: { bytes: Buffer; name: string; signature: string; by: string; source: "upload" | "folder"; type?: StoreType; board?: string }): { entry: StoreEntry; added: boolean; archived: string[] } {
    const named = typeAndBoardFromName(input.name);
    const type = input.type ?? named?.type, board = (input.board ?? named?.board ?? "").toLowerCase();
    if (!type) throw new StoreError("unknown_type");
    if (!BOARD.test(board)) throw new StoreError("unknown_board");
    const { bytes } = input;
    if (typeof bytes === "string" || Array.isArray(bytes) || !(bytes instanceof Uint8Array)) throw new StoreError("not_firmware");
    if (bytes.length < MIN_IMAGE_BYTES || bytes.length > storeMaxBytes(type)) throw new StoreError("bad_size");
    if (bytes[0] !== 0xe9) throw new StoreError("not_firmware");
    const project = imageProject(bytes), version = imageVersion(bytes);
    if (!project || !version) throw new StoreError("not_firmware");
    if (!projectMatchesType(project, type)) throw new StoreError("wrong_image_type");
    const signature = input.signature.trim();
    if (!signature) throw new StoreError("no_signature");
    const sha256 = sha256Of(bytes);
    if (!manifestSignatureOk(this.#keyHex, project, board, version, sha256, signature)) throw new StoreError("bad_signature");

    const id = storeId(type, board, version);
    const held = this.#read(false).find(entry => entry.id === id) ?? this.#read(true).find(entry => entry.id === id);
    if (held) {
      if (held.sha256 !== sha256) throw new StoreError("version_exists_different", 409);
      return { entry: held, added: false, archived: [] };
    }
    const same = this.#read(false).filter(entry => entry.type === type && entry.board === board);
    if (same.length >= this.keep && same.every(entry => versionOlder(version, entry.version))) throw new StoreError("older_than_retained", 409);

    const entry: StoreEntry = { id, type, board, project, version, sha256, size: bytes.length, signature: signature.toLowerCase(), signed: true, uploaded_at: new Date(this.#now()).toISOString(), uploaded_by: (typeof input.by === "string" ? input.by : "unknown").slice(0, 64), source: input.source };
    const folder = this.#folder(false, type, board, version);
    writeAtomic(this.dir, path.join(folder, "image.bin"), bytes);
    writeAtomic(this.dir, path.join(folder, "manifest.json"), `${JSON.stringify(entry, null, 2)}\n`);
    return { entry, added: true, archived: this.#retain(type, board) };
  }

  // ---- retention and archive ------------------------------------------------------------------------------------------------------

  #move(source: string, destination: string): void {
    const base = path.resolve(this.dir), from = path.resolve(source), to = path.resolve(destination);
    if (source.includes("\0") || destination.includes("\0") || !from.startsWith(base + path.sep) || !to.startsWith(base + path.sep)) throw new StoreError("path_outside_store", 400);
    if (fs.existsSync(to)) throw new StoreError("destination_exists", 409);
    fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
    fs.renameSync(from, to);
  }

  /** Keeps the newest `keep` versions of a type and board; the others go to the archive. Returns the ids archived. */
  #retain(type: StoreType, board: string): string[] {
    const held = this.#sorted(this.#read(false).filter(entry => entry.type === type && entry.board === board));
    return held.slice(this.keep).map(entry => this.archive(entry.id).id);
  }

  /** Moves a version to the archive (nothing is deleted). */
  archive(id: string): StoreEntry {
    const entry = this.get(id);
    if (!entry) throw new StoreError("unknown_package", 404);
    this.#move(this.#folder(false, entry.type, entry.board, entry.version), this.#folder(true, entry.type, entry.board, entry.version));
    const archived: StoreEntry = { ...entry, archived_at: new Date(this.#now()).toISOString() };
    writeAtomic(this.dir, path.join(this.#folder(true, entry.type, entry.board, entry.version), "manifest.json"), `${JSON.stringify(archived, null, 2)}\n`);
    return archived;
  }

  /** Brings a version back from the archive; the retention then applies again (the oldest held version may go to the archive in its place). */
  restore(id: string): { entry: StoreEntry; archived: string[] } {
    const parsed = parseStoreId(id), entry = this.archived().find(item => item.id === id);
    if (!parsed || !entry) throw new StoreError("unknown_package", 404);
    // one older than everything that is held, with the places full, would go straight back to the archive
    const same = this.#read(false).filter(item => item.type === parsed.type && item.board === parsed.board);
    if (same.length >= this.keep && same.every(item => versionOlder(parsed.version, item.version))) throw new StoreError("older_than_retained", 409);
    this.#move(this.#folder(true, parsed.type, parsed.board, parsed.version), this.#folder(false, parsed.type, parsed.board, parsed.version));
    const { archived_at: _gone, ...held } = entry;
    writeAtomic(this.dir, path.join(this.#folder(false, parsed.type, parsed.board, parsed.version), "manifest.json"), `${JSON.stringify(held, null, 2)}\n`);
    return { entry: held as StoreEntry, archived: this.#retain(parsed.type, parsed.board).filter(other => other !== id) };
  }

  // ---- the folder of this machine -------------------------------------------------------------------------------------------------

  /**
   * Reads the folder once, now (nothing watches it): every `<name>.bin` with its signature next to it (`<name>.bin.sig2` or `<name>.sig2`) is checked and kept like an upload.
   * The folder is only read; what was seen (name, size and time) is remembered in the store so a file is not checked again until it changes.
   */
  scanInbox(by: string): ScanResult[] {
    let names: string[];
    try { names = fs.readdirSync(this.inbox).filter(name => /\.bin$/i.test(name)).sort(); } catch { return []; }
    const seenFile = path.join(this.dir, "inbox-seen.json");
    let seen: Record<string, { key: string; result: ScanResult["result"]; id?: string; error?: string }> = {};
    try { seen = JSON.parse(fs.readFileSync(seenFile, "utf8")); } catch { /* first scan */ }
    const results: ScanResult[] = [];
    for (const name of names.slice(0, 200)) {
      const file = path.join(this.inbox, name);
      let stat: fs.Stats;
      try { stat = fs.lstatSync(file); } catch { continue; }
      if (!stat.isFile()) continue;
      const key = `${stat.size}:${Math.round(stat.mtimeMs)}`;
      const before = seen[name];
      if (before?.key === key) { results.push({ file: name, result: "unchanged", ...(before.id ? { id: before.id } : {}), ...(before.error ? { error: before.error } : {}) }); continue; }
      let outcome: ScanResult;
      try {
        if (stat.size > storeMaxBytes("hmi")) throw new StoreError("bad_size");
        const signatureFile = [`${file}.sig2`, file.replace(/\.bin$/i, ".sig2")].find(candidate => fs.existsSync(candidate));
        if (!signatureFile) throw new StoreError("no_signature");
        const signature = fs.readFileSync(signatureFile, "utf8").trim();
        const added = this.add({ bytes: fs.readFileSync(file), name, signature, by, source: "folder" });
        outcome = { file: name, result: added.added ? "added" : "already_held", id: added.entry.id };
      } catch (error) { outcome = { file: name, result: "rejected", error: error instanceof StoreError ? error.code : "failed" }; }
      seen[name] = { key, result: outcome.result, ...(outcome.id ? { id: outcome.id } : {}), ...(outcome.error ? { error: outcome.error } : {}) };
      results.push(outcome);
    }
    writeAtomic(this.dir, seenFile, JSON.stringify(seen));
    return results;
  }

  // ---- the last try on each node --------------------------------------------------------------------------------------------------

  attempts(): Record<string, Attempt> {
    try { return JSON.parse(fs.readFileSync(path.join(this.dir, "attempts.json"), "utf8")) as Record<string, Attempt>; } catch { return {}; }
  }

  recordAttempt(nodeId: string, attempt: Omit<Attempt, "at">): void {
    if (!NODE_ID.test(nodeId)) return;
    const all = this.attempts();
    all[nodeId] = { at: new Date(this.#now()).toISOString(), ...attempt };
    for (const key of Object.keys(all).slice(0, Math.max(0, Object.keys(all).length - 500))) delete all[key];
    writeAtomic(this.dir, path.join(this.dir, "attempts.json"), JSON.stringify(all));
  }
}
