/**
 * Updating the firmware of field nodes from Studio, without opening the page of each node. The server does the work: it holds the image (a file the administrator
 * uploaded, or the newest release of the node's repository on GitHub, downloaded here and checked against the SHA-256 the release publishes and the Ed25519 signature of its manifest) and sends it, one node at
 * a time, to the node's own update route with the node's own administrator login - used for the job and never kept or written anywhere - then waits for the node to come
 * back with the new version. So it works for every kind of node, also one with no route to the Internet.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import crypto from "node:crypto";
import { splitWave, type RolloutChannel, type RolloutSettings } from "./firmware_rollout.js";
import { PinMismatch, pinnedRequest, type PinnedTarget } from "./pinned_https.js";

export type NodeKind = "radar" | "solar" | "electrical" | "alarm" | "hmi";
export const NODE_KINDS: readonly NodeKind[] = ["radar", "solar", "electrical", "alarm", "hmi"];

/**
 * The repository whose releases carry each kind's image, and the file of the release that is that image (next to it: the same name with `.sha256`). A release carries one image per
 * board, `armor_<kind>-<board>.bin`; one from before that naming has only `armor_<kind>.bin`, the image of the kind's default board (see DEFAULT_BOARDS).
 */
export const RELEASE_SOURCES: Record<NodeKind, { repo: string; asset: string }> = {
  radar: { repo: "JuanenRac/ARMOR-NODE-RADAR", asset: "armor_radar.bin" },
  solar: { repo: "JuanenRac/ARMOR-NODE-SOLAR", asset: "armor_solar.bin" },
  electrical: { repo: "JuanenRac/ARMOR-NODE-ELECTRICAL", asset: "armor_electrical.bin" },
  alarm: { repo: "JuanenRac/ARMOR-NODE-ALARM", asset: "armor_alarm.bin" },
  hmi: { repo: "JuanenRac/ARMOR-NODE-HMI", asset: "armor_hmi.bin" },
};
/** The board whose image carries the plain name in a release that predates the board in the name. */
export const DEFAULT_BOARDS: Record<NodeKind, string> = { radar: "s3-eth", solar: "s3-eth", electrical: "s3-eth", alarm: "s3-eth", hmi: "lcd7box" };

/** The files of a release that are the image for `board` and its checksum: the one built for the board; the plain name only for the kind's default board (or when the board is not known). */
export function imageNames(kind: NodeKind, board?: string): { image: string[] } {
  const plain = RELEASE_SOURCES[kind].asset, stem = plain.replace(/\.bin$/, "");
  if (!board) return { image: [plain] };
  return { image: board === DEFAULT_BOARDS[kind] ? [`${stem}-${board}.bin`, plain] : [`${stem}-${board}.bin`] };
}

/**
 * The public key of the A.R.M.O.R. releases (Ed25519, 32 bytes as hex): the same one the nodes trust in `firmware_base/core/fw_trust.hpp` (a test compares them when ARMOR-COMMON is next to
 * this repository). A release image is installed only when the manifest `armor-fw/1|<project>|<board>|<version>|<sha256>` is signed with it (`<image>.sig2`): the SHA-256 beside the image
 * only says the download is whole, and whoever can change a release on GitHub can change it too.
 */
export const RELEASE_PUBLIC_KEY_HEX = "664478b12a8799ab18970f58e974f14a6d0bf5623f0a22c65c3aaa32997054d2";

/** True when `signatureHex` (128 hex digits) is the signature of the manifest of this image by the key `keyHex`. A part that holds a space or a '|' is refused: it could be read as another part. */
export function manifestSignatureOk(keyHex: string, project: string, board: string, version: string, sha256: string, signatureHex: string): boolean {
  if ([project, board, version, sha256].some(part => !part || /[|\s]/.test(part))) return false;
  const signature = signatureHex.trim();
  if (!/^[0-9a-fA-F]{128}$/.test(signature) || !/^[0-9a-f]{64}$/.test(keyHex)) return false;
  try {
    const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(keyHex, "hex")]), format: "der", type: "spki" });
    return crypto.verify(null, Buffer.from(`armor-fw/1|${project}|${board}|${version}|${sha256}`, "utf8"), key, Buffer.from(signature, "hex"));
  } catch { return false; }
}

/** A private IPv4 address (10/8, 172.16/12, 192.168/16) of a node's panel; the loopback only when `loopbackToo` (the tests, which set a port for the nodes). Nothing else is ever connected to. */
export function isNodeAddress(address: unknown, loopbackToo = false): address is string {
  if (typeof address !== "string") return false;
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) return false;
  const [a, b] = parts.map(Number) as [number, number];
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (loopbackToo && address === "127.0.0.1");
}

export const MIN_IMAGE_BYTES = 100 * 1024;
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
/** The largest image each kind of node can hold in its application partition (the touch panel has 6 MB, the others 4 MB): a larger one is refused before it is sent. */
export const maxImageBytes = (kind: NodeKind): number => (kind === "hmi" ? 6 : 4) * 1024 * 1024;

/**
 * The name the image says it is built for ("armor_alarm"), from the description of the application in an ESP32 image (the magic word 0xABCD5432 at offset 32, the project name at
 * offset 80), or undefined when the file has none. A file is not an image of a kind just because someone says it is.
 */
export function imageProject(bytes: Buffer): string | undefined {
  if (typeof bytes === "string" || Array.isArray(bytes) || !(bytes instanceof Uint8Array)) return undefined;
  if (bytes.length < 112 || bytes.readUInt32LE(32) !== 0xabcd5432) return undefined;
  const name = bytes.subarray(80, 112).toString("latin1").replace(/\0.*$/s, "");
  return /^[\w.-]{1,31}$/.test(name) ? name : undefined;
}
/** The version an ESP32 application image says it is (esp_app_desc_t), the one its release signature binds. */
export function imageVersion(bytes: Buffer): string | undefined {
  if (typeof bytes === "string" || Array.isArray(bytes) || !(bytes instanceof Uint8Array)) return undefined;
  if (bytes.length < 80 || bytes.readUInt32LE(32) !== 0xabcd5432) return undefined;
  const version = bytes.subarray(48, 80).toString("latin1").replace(/\0.*$/s, "");
  return /^[\w.+-]{1,31}$/.test(version) ? version : undefined;
}
const SIGNATURE = /^[0-9a-fA-F]{128}$/;
const MAX_UPLOADS = 6;
const UPLOAD_TTL_MS = 60 * 60 * 1000;
const MAX_JOBS = 20;
const MAX_TARGETS = 20;

export type TargetState = "waiting" | "checking" | "signing_in" | "uploading" | "restarting" | "done" | "failed";
/** `progress` is 0-100 for this node (the steps weigh what they take: the picture goes from 15 to 80, the restart from 80 to 98), `sent` and `total` are bytes of the picture, `waited_s` the seconds since the node was told to restart. */
export type JobTarget = { address: string; node_id?: string; state: TargetState; version_before?: string; version_after?: string; error?: string; skipped?: boolean; rolled_back?: boolean; rollback_error?: string; progress?: number; sent?: number; total?: number; waited_s?: number };
export type FirmwareJob = {
  id: string; kind: NodeKind; source: "github" | "upload" | "store"; state: "preparing" | "running" | "done" | "failed";
  version?: string; bytes?: number; sha256?: string; error?: string; targets: JobTarget[]; started: number; finished?: number;
  /** Only when the staged rollout was on for the job: the channel, the percent, the nodes left for a later job and whether a failure stopped the rest. */
  rollout?: { channel: RolloutChannel; percent: number; deferred: Array<{ address: string; node_id?: string }>; halted: boolean };
};
export type UploadInfo = { id: string; name: string; bytes: number; sha256: string; project?: string };
export type ReleaseInfo = { kind: NodeKind; repo: string; version: string; bytes: number; checksum: boolean };

export class FirmwareError extends Error {
  constructor(readonly code: string) { super(code); }
}

type Image = { bytes: Buffer; sha256: string; version?: string; /** The board the file name says it was built for (`armor_<kind>-<board>.bin`), when it says one: an uploaded image carries no board inside, so this is the only thing that can tell it from another board's. */ board?: string; /** The signature of its manifest (the .sig2 file of a release), sent along to the node. */ signature?: string };
/** The board an image file name says (`armor_electrical-s3-wifi.bin` is for `s3-wifi`); undefined for a name that does not say one (the plain name, or one the person changed). */
export function boardFromName(name: string): string | undefined {
  const found = /^armor_(?:radar|solar|electrical|alarm|hmi)-([a-z0-9][a-z0-9-]{0,30})\.bin$/i.exec(name);
  return found ? found[1].toLowerCase() : undefined;
}

export type FirmwareOptions = {
  now?: () => number;
  /** The key a release must be signed with (default: the key of the A.R.M.O.R. releases) and whether a release without a valid signature is refused (default: yes; only a test turns it off). */
  releaseKeyHex?: string;
  requireSignature?: boolean;
  /** For a bench: take an uploaded image without a signature (the security option admin.firmware_unsigned_bench, which starts from ARMOR_FIRMWARE_UNSIGNED_UPLOADS=1). Off: an upload needs the signature a release has. Read at every job, so Studio can turn it off again. */
  allowUnsignedUploads?: boolean | (() => boolean);
  /** The pinned HTTPS door of a node, when an administrator trusted the certificate of its panel. */
  pinned?: (address: string) => PinnedTarget | undefined;
  /** The port of a node's panel: 80, except in tests. */
  nodePort?: () => number;
  /** Where releases are read from (GitHub's API); a test points it at a stand-in. */
  releaseApi?: () => string;
  /** How long to wait for a node to come back, and how often to ask it (milliseconds). */
  restartWaitMs?: number;
  pollMs?: number;
  /** How long the node is given before it is asked whether it is back (it restarts a moment after it has answered). */
  settleMs?: number;
  /** The pause between one node and the next, and between the tries of a step that could not reach the node. */
  betweenMs?: number;
  retryMs?: number;
  /** The staged rollout: undefined, or null while its option is off, means a job updates every node with the latest release as always. */
  rollout?: () => RolloutSettings | null;
  /** Whether a job refuses to put on a node a version older than the one it runs (default: yes), unless the job says it may. */
  refuseDowngrade?: () => boolean;
};

/** Whether the project an image says it is built for is the one of this kind of node (`armor-alarm` or `armor_alarm` for the kind alarm). */
export const projectMatchesKind = (project: string, kind: NodeKind): boolean => project.replace(/_/g, "-").includes(`armor-${kind}`);

/** Whether version `a` is older than version `b` (numbers separated by dots or dashes, any length; a missing number counts as 0; what follows the numbers is ignored). */
export function versionOlder(a: string, b: string): boolean {
  const parts = (text: string): number[] => (/^v?(\d+(?:[.-]\d+)*)/.exec(text.trim())?.[1] ?? "").split(/[.-]/).filter(Boolean).map(Number);
  const left = parts(a), right = parts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const x = left[index] ?? 0, y = right[index] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

const sha256Of = (bytes: Buffer) => crypto.createHash("sha256").update(bytes).digest("hex");
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** The 64 hex digits at the start of a `sha256sum` line (a bare hash also works), in lowercase; undefined when the text does not start with one. */
export function parseChecksum(text: string): string | undefined {
  const match = /^\s*([0-9a-fA-F]{64})(?![0-9a-fA-F])/.exec(text);
  return match ? match[1].toLowerCase() : undefined;
}

/** How far a node is, 0-100: the quick steps count a little, sending the picture most of it, and the restart fills the end. */
function progressOf(target: JobTarget): number {
  switch (target.state) {
    case "waiting": return 0;
    case "checking": return 5;
    case "signing_in": return 12;
    case "uploading": return 15 + 65 * (target.total ? Math.min(1, (target.sent ?? 0) / target.total) : 0);
    case "restarting": return 80 + Math.min(18, target.waited_s ?? 0);
    default: return target.progress ?? 0;
  }
}

/** What a job needs of the store of firmware packages (firmware_store.ts): the image of a version, read and checked again, and a place to note how each node got on. */
export type StoreLink = {
  image(id: string): { entry: { type: string; board: string; version: string; sha256: string; signature: string }; bytes: Buffer };
  recordAttempt(nodeId: string, attempt: { version_before?: string; version_after?: string; to_version?: string; ok: boolean; error?: string }): void;
};

export class FirmwareService {
  readonly #uploads = new Map<string, { info: UploadInfo; image: Image; at: number }>();
  readonly #jobs = new Map<string, FirmwareJob>();
  readonly #now: () => number;
  readonly #nodePort: () => number;
  readonly #releaseApi: () => string;
  readonly #releaseKeyHex: string;
  readonly #requireSignature: boolean;
  readonly #restartWaitMs: number;
  readonly #pollMs: number;
  readonly #settleMs: number;
  readonly #betweenMs: number;
  readonly #retryMs: number;
  readonly #rollout: () => RolloutSettings | null;
  readonly #refuseDowngrade: () => boolean;
  readonly #unsignedUploads: () => boolean;
  #store: StoreLink | undefined;
  readonly #pinned: (address: string) => PinnedTarget | undefined;
  #running = false;
  readonly #restartedAt = new WeakMap<JobTarget, number>();

  constructor(options: FirmwareOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#nodePort = options.nodePort ?? (() => 0);
    this.#releaseApi = options.releaseApi ?? (() => "https://api.github.com");
    this.#releaseKeyHex = options.releaseKeyHex ?? RELEASE_PUBLIC_KEY_HEX;
    this.#requireSignature = options.requireSignature ?? true;
    this.#restartWaitMs = options.restartWaitMs ?? 120_000;
    this.#pollMs = options.pollMs ?? 2_000;
    this.#settleMs = options.settleMs ?? 4_000;
    this.#betweenMs = options.betweenMs ?? 3_000;
    this.#retryMs = options.retryMs ?? 2_000;
    this.#rollout = options.rollout ?? (() => null);
    this.#refuseDowngrade = options.refuseDowngrade ?? (() => true);
    const unsigned = options.allowUnsignedUploads ?? false;
    this.#unsignedUploads = typeof unsigned === "function" ? unsigned : () => unsigned;
    this.#pinned = options.pinned ?? (() => undefined);
  }

  /** An uploaded image carries the same signature a release does, checked for the board it goes to: without that anyone with an administrator's session could reprogram every node. */
  #checkUploadSignature(image: Image, kind: NodeKind): void {
    if (this.#unsignedUploads()) return;
    if (!image.signature) throw new FirmwareError("upload_no_signature");
    const project = imageProject(image.bytes), version = imageVersion(image.bytes);
    if (!project || !version || !manifestSignatureOk(this.#releaseKeyHex, project, image.board ?? DEFAULT_BOARDS[kind], version, image.sha256, image.signature)) throw new FirmwareError("upload_bad_signature");
  }

  /** Lets jobs take their image from the store (source "store") and note the result of each node in it. Called when the store is on. */
  attachStore(store: StoreLink): void { this.#store = store; }

  // ---- the images -------------------------------------------------------------------------------------------------------------------

  /** Keeps an uploaded image for a job. Only what looks like an ESP32 application image of a sensible size is kept. */
  addUpload(bytes: Buffer, name: string, signature = ""): UploadInfo {
    if (bytes.length < MIN_IMAGE_BYTES || bytes.length > MAX_IMAGE_BYTES) throw new FirmwareError("bad_size");
    if (bytes[0] !== 0xe9) throw new FirmwareError("not_firmware");   // the magic byte of an ESP32 image
    this.#expireUploads();
    while (this.#uploads.size >= MAX_UPLOADS) this.#uploads.delete(this.#uploads.keys().next().value as string);
    const sha256 = sha256Of(bytes);
    const info: UploadInfo = { id: crypto.randomUUID(), name: name.replace(/[^\w.-]/g, "_").slice(0, 80) || "firmware.bin", bytes: bytes.length, sha256, ...(imageProject(bytes) ? { project: imageProject(bytes) } : {}) };
    const board = boardFromName(info.name);
    const signed = signature.trim();
    this.#uploads.set(info.id, { info, image: { bytes, sha256, ...(board ? { board } : {}), ...(SIGNATURE.test(signed) ? { signature: signed } : {}) }, at: this.#now() });
    return info;
  }

  #expireUploads(): void {
    for (const [id, item] of this.#uploads) if (this.#now() - item.at > UPLOAD_TTL_MS) this.#uploads.delete(id);
  }

  async #get(url: string, accept?: string): Promise<Response> {
    return fetch(url, { headers: { "User-Agent": "ARMOR-SERVER", ...(accept ? { Accept: accept } : {}) }, signal: AbortSignal.timeout(30_000) });
  }

  /** The newest release of the repository of this kind of node: its image, downloaded and checked against the hash the release publishes. A release without that hash is refused. */
  async fetchRelease(kind: NodeKind, board?: string, channel: RolloutChannel = "stable"): Promise<Image & { version: string }> {
    const source = RELEASE_SOURCES[kind];
    // stable: the latest release (GitHub leaves pre-releases and drafts out of it); beta: the newest release that is not a draft, a pre-release included
    const meta = await this.#get(`${this.#releaseApi()}/repos/${source.repo}/releases${channel === "beta" ? "?per_page=10" : "/latest"}`, "application/vnd.github+json").catch(() => undefined);
    if (!meta) throw new FirmwareError("github_unreachable");
    if (meta.status === 404) throw new FirmwareError("no_release");
    if (!meta.ok) throw new FirmwareError(`github_http_${meta.status}`);
    type Release = { tag_name?: string; draft?: boolean; assets?: Array<{ name?: string; browser_download_url?: string }> };
    const body = await meta.json() as Release | Release[];
    const release: Release | undefined = Array.isArray(body) ? body.find(item => !item.draft) : body;
    if (!release) throw new FirmwareError("no_release");
    const version = String(release.tag_name ?? "").replace(/^v/, "");
    // the image built for the node's board first, then (only for the default board) the plain name; the checksum is the one next to the image that was taken
    let name: string | undefined;
    for (const wanted of imageNames(kind, board).image) if (!name && release.assets?.some(item => item.name === wanted)) name = wanted;
    const asset = name ? release.assets?.find(item => item.name === name)?.browser_download_url : undefined;
    const checksum = name ? release.assets?.find(item => item.name === `${name}.sha256`)?.browser_download_url : undefined;
    if (!version || !asset) throw new FirmwareError(board && board !== DEFAULT_BOARDS[kind] ? "no_image_for_board" : "no_image_in_release");
    if (!checksum) throw new FirmwareError("no_checksum");
    const signatureAsset = name ? release.assets?.find(item => item.name === `${name}.sig2`)?.browser_download_url : undefined;
    if (this.#requireSignature && !signatureAsset) throw new FirmwareError("no_signature");
    const [imageReply, checksumReply, signatureReply] = await Promise.all([this.#get(asset).catch(() => undefined), this.#get(checksum).catch(() => undefined),
      signatureAsset ? this.#get(signatureAsset).catch(() => undefined) : Promise.resolve(undefined)]);
    if (!imageReply?.ok || !checksumReply?.ok || (this.#requireSignature && !signatureReply?.ok)) throw new FirmwareError("download_failed");
    const expected = parseChecksum(await checksumReply.text());
    if (!expected) throw new FirmwareError("no_checksum");
    const declared = Number(imageReply.headers.get("content-length") ?? 0);
    if (declared > maxImageBytes(kind)) throw new FirmwareError("bad_size");
    const bytes = Buffer.from(await imageReply.arrayBuffer());
    if (bytes.length < MIN_IMAGE_BYTES || bytes.length > maxImageBytes(kind)) throw new FirmwareError("bad_size");
    if (sha256Of(bytes) !== expected) throw new FirmwareError("checksum_mismatch");
    let signature: string | undefined;
    if (this.#requireSignature) {
      // the board is the one in the name of the image taken; the plain name is the kind's default board
      const taken = /^armor_[a-z]+-(.+)\.bin$/.exec(name ?? "")?.[1] ?? DEFAULT_BOARDS[kind];
      const project = imageProject(bytes);
      // The signature binds the project the image says it is built for, so the image must be the one of the kind that was asked for (the way an uploaded file is checked).
      if (project && !projectMatchesKind(project, kind)) throw new FirmwareError("wrong_image_kind");
      signature = signatureReply ? (await signatureReply.text()).trim() : undefined;
      if (!project || !signature || !manifestSignatureOk(this.#releaseKeyHex, project, taken, version, expected, signature)) throw new FirmwareError("bad_signature");
    }
    return { bytes, sha256: expected, version, ...(signature ? { signature } : {}) };
  }

  /** What the newest release of a kind of node is (it is downloaded and checked, which is how it is known to be usable). */
  async releaseInfo(kind: NodeKind): Promise<ReleaseInfo> {
    const image = await this.fetchRelease(kind, undefined, this.#rollout()?.channel);
    return { kind, repo: RELEASE_SOURCES[kind].repo, version: image.version, bytes: image.bytes.length, checksum: true };
  }

  // ---- the nodes --------------------------------------------------------------------------------------------------------------------

  #base(address: string): string {
    const port = this.#nodePort();
    // The host is built again from four numbers (never from the text that was received) and only for a private address (or the loopback while the tests set a node port).
    const octets = typeof address === "string" ? address.split(".") : [];
    if (octets.length !== 4 || !octets.every(part => /^(0|[1-9]\d{0,2})$/.test(part)) || !isNodeAddress(address, port > 0)) throw new FirmwareError("invalid_address");
    const [a, b, c, d] = octets.map(Number);
    const url = new URL(`http://${a}.${b}.${c}.${d}`);
    if (url.hostname !== `${a}.${b}.${c}.${d}`) throw new FirmwareError("invalid_address");
    if (port > 0) url.port = String(port);
    return url.origin;
  }

  /**
   * One request to a node: over HTTPS with the certificate pinned when an administrator trusted the one of its panel, else over plain HTTP, as before. The password goes again in a header
   * (what the node asks for before it changes its firmware) only over the pinned connection, never in clear.
   */
  async #node(address: string, path: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs: number }): Promise<Response> {
    const pin = this.#pinned(address);
    if (pin) {
      try { return await pinnedRequest(pin, path, init); }
      catch (error) { if (error instanceof PinMismatch) throw new FirmwareError("node_certificate_changed"); throw error; }
    }
    return fetch(`${this.#base(address)}${path}`, { method: init.method, headers: { Connection: "close", ...(init.headers ?? {}) }, body: init.body, signal: AbortSignal.timeout(init.timeoutMs) });
  }

  #again(address: string, password: string): Record<string, string> {
    return this.#pinned(address) ? { "X-Armor-Password": encodeURIComponent(password) } : {};
  }

  /** What a node says about itself without a login: its id, its version, its board and, from the firmware that says it, its kind (radar, solar, electrical, hmi). */
  async probe(address: string): Promise<{ address: string; reachable: boolean; node_id?: string; version?: string; board?: string; kind?: string }> {
    try {
      const reply = await this.#node(address, "/api/v1/session", { timeoutMs: 4_000 });
      if (!reply.ok) return { address, reachable: false };
      const data = await reply.json() as { node_id?: string; version?: string; board?: string; kind?: string };
      return { address, reachable: true, node_id: data.node_id, version: data.version, board: data.board, ...(typeof data.kind === "string" ? { kind: data.kind } : {}) };
    } catch { return { address, reachable: false }; }
  }

  async #updateNode(target: JobTarget, kind: NodeKind, image: Image, login: { user: string; password: string }, skipSame = false, allowDowngrade = false): Promise<void> {
    const set = (state: TargetState) => { target.state = state; };
    set("checking");
    // A node that was spoken to a long time ago (the first node of a job takes minutes) may not answer at the first try: a short node has few sockets and closes the idle ones.
    let before = await this.probe(target.address);
    for (let attempt = 1; !before.reachable && attempt < 3; attempt += 1) { await sleep(this.#retryMs); before = await this.probe(target.address); }
    if (!before.reachable) throw new FirmwareError("node_not_reachable");
    target.node_id = before.node_id; target.version_before = before.version;
    // A node that says what it is must be the kind this job updates: the updates of a kind go only to nodes of that kind (the image of another one would be taken for good).
    if (before.kind && before.kind !== kind) throw new FirmwareError("wrong_node_kind");
    // A release older than the one the node runs is a step back to a firmware with known faults: refused unless the job says it may (and that is written in the audit trail).
    if (image.version && before.version && !allowDowngrade && this.#refuseDowngrade() && versionOlder(image.version, before.version)) throw new FirmwareError("downgrade_refused");
    // A job of the staged rollout that is started again with a larger percent meets the nodes that took the version before: they are left as they are.
    if (skipSame && image.version && before.version === image.version) { target.version_after = before.version; target.skipped = true; return; }
    // An uploaded image whose name says a board goes only to a node of that board (an image for the Wi-Fi board would be taken for good by the Ethernet one, and the signed way would never have allowed it).
    if (image.board && before.board && image.board.toLowerCase() !== before.board.toLowerCase()) throw new FirmwareError("wrong_board");

    // Signing in and sending the image are tried twice when the node cannot be reached (a connection that dropped, a socket the node had closed): the second try starts from a new sign-in.
    let answer: { error?: string; version?: string; sha256?: string } = {};
    for (let attempt = 1; ; attempt += 1) {
      try { answer = await this.#signInAndSend(target, image, login, set); break; }
      catch (error) {
        const again = error instanceof FirmwareError && (error.code === "node_not_reachable" || error.code === "upload_failed") && attempt < 2;
        if (!again) throw error;
        await sleep(this.#retryMs);
      }
    }
    const total = image.bytes.length;
    target.sent = total;
    set("restarting");
    this.#restartedAt.set(target, this.#now());
    const expected = answer.version ?? image.version;
    await sleep(this.#settleMs);
    const deadline = this.#now() + this.#restartWaitMs;
    for (;;) {
      const state = await this.probe(target.address);
      if (state.reachable && (!expected || state.version === expected)) { target.version_after = state.version; return; }
      if (this.#now() > deadline) throw new FirmwareError("did_not_come_back");
      await sleep(this.#pollMs);
    }
  }

  async #signInAndSend(target: JobTarget, image: Image, login: { user: string; password: string }, set: (state: TargetState) => void): Promise<{ error?: string; version?: string; sha256?: string }> {
    set("signing_in");
    const signIn = await this.#node(target.address, "/api/v1/login", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "armor" }, body: JSON.stringify(login), timeoutMs: 10_000 })
      .catch(error => { if (error instanceof FirmwareError) throw error; return undefined; });
    const cookie = signIn?.headers.get("set-cookie")?.split(";")[0];
    if (!signIn) throw new FirmwareError("node_not_reachable");
    if (signIn.status === 401) throw new FirmwareError("panel_login_refused");
    if (!signIn.ok || !cookie) throw new FirmwareError("panel_login_failed");

    set("uploading");
    // The image goes as a stream that counts what has been taken, so the console can show how far it is (a node needs the length: it does not read chunked bodies).
    const total = image.bytes.length;
    let offset = 0;
    target.total = total; target.sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= total) { controller.close(); return; }
        const end = Math.min(offset + 16_384, total);
        controller.enqueue(new Uint8Array(image.bytes.subarray(offset, end)));
        offset = end; target.sent = offset;
      },
    });
    const headers: Record<string, string> = { Cookie: cookie, "X-Requested-With": "armor", "Content-Type": "application/octet-stream", ...(image.signature ? { "X-Armor-Signature": image.signature } : {}), ...this.#again(target.address, login.password) };
    const pin = this.#pinned(target.address);
    const sent = await (pin
      ? pinnedRequest(pin, "/api/v1/ota", { method: "POST", headers, body: image.bytes, timeoutMs: 240_000, progress: done => { target.sent = done; } })
      : fetch(`${this.#base(target.address)}/api/v1/ota`, {
        method: "POST", headers: { ...headers, "Content-Length": String(total), Connection: "close" }, body: stream, duplex: "half", signal: AbortSignal.timeout(240_000),
      } as RequestInit & { duplex: "half" })).catch(() => undefined);
    if (!sent) throw new FirmwareError("upload_failed");
    const answer = await sent.json().catch(() => ({})) as { error?: string; version?: string; sha256?: string };
    if (!sent.ok) throw new FirmwareError(answer.error ? `node_${answer.error}` : `node_http_${sent.status}`);
    if (answer.sha256 && answer.sha256.toLowerCase() !== image.sha256) throw new FirmwareError("hash_mismatch");
    return answer;
  }

  /** Asks a node that took an image and did not come back with it to start from its previous slot (its own `ota/switch`), and waits for it to answer with the version it had. */
  async #rollBack(target: JobTarget, login: { user: string; password: string }): Promise<void> {
    try {
      const signIn = await this.#node(target.address, "/api/v1/login", { method: "POST", headers: { "Content-Type": "application/json", "X-Requested-With": "armor" }, body: JSON.stringify(login), timeoutMs: 10_000 }).catch(() => undefined);
      const cookie = signIn?.headers.get("set-cookie")?.split(";")[0];
      if (!signIn?.ok || !cookie) throw new FirmwareError("rollback_login_failed");
      const switched = await this.#node(target.address, "/api/v1/ota/switch", { method: "POST", headers: { Cookie: cookie, "X-Requested-With": "armor", "Content-Type": "application/json", ...this.#again(target.address, login.password) }, body: "{}", timeoutMs: 20_000 }).catch(() => undefined);
      if (!switched?.ok) throw new FirmwareError("rollback_refused");
      await sleep(this.#settleMs);
      const deadline = this.#now() + this.#restartWaitMs;
      for (;;) {
        const state = await this.probe(target.address);
        if (state.reachable && (!target.version_before || state.version === target.version_before)) { target.rolled_back = true; target.version_after = state.version; return; }
        if (this.#now() > deadline) throw new FirmwareError("rollback_did_not_come_back");
        await sleep(this.#pollMs);
      }
    } catch (error) { target.rollback_error = error instanceof FirmwareError ? error.code : "rollback_failed"; }
  }

  // ---- the jobs ---------------------------------------------------------------------------------------------------------------------

  /** Starts a job and returns at once; the nodes are updated one at a time in the background. The login is held only by that run. */
  start(input: { kind: NodeKind; source: "github" | "upload" | "store"; uploadId?: string; storeId?: string; allowDowngrade?: boolean; targets: Array<{ address: string; node_id?: string }>; login: { user: string; password: string }; onNode?: (job: FirmwareJob, target: JobTarget) => void }): FirmwareJob {
    if (this.#running) throw new FirmwareError("job_running");
    if (input.targets.length < 1 || input.targets.length > MAX_TARGETS) throw new FirmwareError("bad_targets");
    let upload: (Image & { version?: string }) | undefined;
    if (input.source === "upload") {
      this.#expireUploads();
      const kept = this.#uploads.get(input.uploadId ?? "");
      upload = kept?.image;
      if (!kept || !upload) throw new FirmwareError("unknown_upload");
      // An image that says which project it is built for must be the one of this kind of node (a radar's image sent to an alarm panel would be taken for good and break it).
      if (kept.info.project && !projectMatchesKind(kept.info.project, input.kind)) throw new FirmwareError("wrong_image_kind");
      if (upload.bytes.length > maxImageBytes(input.kind)) throw new FirmwareError("bad_size");
      this.#checkUploadSignature(upload, input.kind);
    }
    if (input.source === "store") {
      // A version held in the store was checked when it came in and is checked again as it is read; it must be the image of this kind of node.
      if (!this.#store) throw new FirmwareError("store_off");
      try {
        const { entry, bytes } = this.#store.image(input.storeId ?? "");
        if (entry.type !== input.kind) throw new FirmwareError("wrong_image_kind");
        upload = { bytes, sha256: entry.sha256, version: entry.version, board: entry.board, signature: entry.signature };
      } catch (error) { throw error instanceof FirmwareError ? error : new FirmwareError(error instanceof Error && /^[a-z_]{3,40}$/.test(error.message) ? error.message : "store_image_failed"); }
    }
    const job: FirmwareJob = {
      id: crypto.randomUUID(), kind: input.kind, source: input.source, state: "preparing", started: this.#now(),
      targets: input.targets.map(target => ({ address: target.address, ...(target.node_id ? { node_id: target.node_id } : {}), state: "waiting" as TargetState })),
    };
    this.#jobs.set(job.id, job);
    while (this.#jobs.size > MAX_JOBS) this.#jobs.delete(this.#jobs.keys().next().value as string);
    this.#running = true;
    void this.#run(job, upload, input.login, input.onNode, input.allowDowngrade === true).finally(() => { this.#running = false; job.finished = this.#now(); });
    return job;
  }

  async #run(job: FirmwareJob, upload: (Image & { version?: string }) | undefined, login: { user: string; password: string }, onNode?: (job: FirmwareJob, target: JobTarget) => void, allowDowngrade = false): Promise<void> {
    // Each node gets the image built for ITS board: a job that mixes boards (an Ethernet and a Wi-Fi node of one kind) fetches one image per board. An uploaded file is the
    // administrator's choice and goes to every node as it is.
    const rollout = job.source === "github" ? this.#rollout() : null;   // the staged rollout applies to the releases of GitHub, not to a file an administrator chose
    const images = new Map<string, Image & { version?: string }>();
    const boardOf = new Map<JobTarget, string | undefined>();
    let image: Image & { version?: string };
    try {
      if (upload) image = upload;
      else {
        await Promise.all(job.targets.map(async target => { boardOf.set(target, await this.probe(target.address).then(probe => probe.board).catch(() => undefined)); }));
        for (const board of new Set(job.targets.map(target => boardOf.get(target)))) images.set(board ?? "", await this.fetchRelease(job.kind, board, rollout?.channel));
        image = images.values().next().value as Image & { version?: string };
      }
    } catch (error) {
      job.state = "failed"; job.error = error instanceof FirmwareError ? error.code : "preparing_failed";
      for (const target of job.targets) { target.state = "failed"; target.error = job.error; }
      return;
    }
    job.version = image.version; job.bytes = image.bytes.length; job.sha256 = image.sha256; job.state = "running";
    if (rollout) {
      // the nodes that go now, in the order of this version; the others wait for a later job with a larger percent
      const wave = splitWave(job.targets, target => target.node_id ?? target.address, image.version ?? "", rollout.percent);
      job.rollout = { channel: rollout.channel, percent: rollout.percent, deferred: wave.deferred.map(target => ({ address: target.address, ...(target.node_id ? { node_id: target.node_id } : {}) })), halted: false };
      job.targets = wave.now;
    }
    for (let index = 0; index < job.targets.length; index += 1) {
      const target = job.targets[index];
      try { await this.#updateNode(target, job.kind, upload ?? images.get(boardOf.get(target) ?? "") ?? image, login, Boolean(rollout), allowDowngrade); }
      catch (error) {
        const cameBackNot = target.state === "restarting";   // the image was taken and the node did not answer with it
        target.state = "failed"; target.error = error instanceof FirmwareError ? error.code : "failed";
        if (rollout?.rollback && cameBackNot) await this.#rollBack(target, login);
      }
      if (target.state !== "failed") target.state = "done";
      onNode?.(job, target);
      if (job.source === "store" && target.node_id) this.#store?.recordAttempt(target.node_id, { ...(target.version_before ? { version_before: target.version_before } : {}), ...(target.version_after ? { version_after: target.version_after } : {}), ...(job.version ? { to_version: job.version } : {}), ok: target.state !== "failed", ...(target.error ? { error: target.error } : {}) });
      if (target.state === "failed" && rollout?.halt_on_failure && job.rollout) {
        // the nodes still to come are left alone and listed as deferred
        const rest = job.targets.splice(index + 1);
        job.rollout.deferred.push(...rest.map(item => ({ address: item.address, ...(item.node_id ? { node_id: item.node_id } : {}) })));
        job.rollout.halted = rest.length > 0;
        break;
      }
      if (target !== job.targets[job.targets.length - 1]) await sleep(this.#betweenMs);   // the next node is spoken to after the network has had a moment
    }
    job.state = job.targets.every(target => target.state === "done") ? "done" : "failed";
    if (job.state === "failed") job.error = "some_nodes_failed";
  }

  /** A job as it stands now, with the progress of every node worked out. */
  job(id: string): FirmwareJob | undefined {
    const job = this.#jobs.get(id);
    if (!job) return undefined;
    for (const target of job.targets) {
      const since = this.#restartedAt.get(target);
      if (since !== undefined) target.waited_s = Math.max(0, Math.round((this.#now() - since) / 1000));
      if (target.state === "done") target.progress = 100;
      else if (target.state === "failed") target.progress = target.progress ?? 0;
      else target.progress = Math.round(progressOf(target));
    }
    return job;
  }
}
