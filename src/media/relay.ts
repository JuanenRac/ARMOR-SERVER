/**
 * Live-video relay: one FFmpeg process per camera turns RTSP into MJPEG for
 * every viewer of that camera. The RTSP source stays inside this process.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { mediaError } from "../cameras/errors.js";
import type { CameraConnection } from "../cameras/model.js";
import { openRtspTunnel } from "../cameras/rtsp_tunnel.js";

/** The quality of a live picture: `low` is for a slow link (a phone on mobile data), with fewer pictures a second and narrower ones (ARMOR_LIVE_LOW_FPS and ARMOR_LIVE_LOW_WIDTH). */
export type LiveQuality = "normal" | "low";
export const isLiveQuality = (value: unknown): value is LiveQuality => value === "normal" || value === "low";

type Relay = { kill: () => void; subscribers: Set<ServerResponse>; stopTimer?: ReturnType<typeof setTimeout>; splitter: FrameSplitter; frames: number; preview: boolean };

const BOUNDARY = Buffer.from("--armorframe");
const MAX_PENDING_BYTES = 8 * 1024 * 1024;

/**
 * Cuts FFmpeg's multipart output into whole pictures. Viewers only ever get whole pictures (so one that joins in the middle of a stream starts on a clean edge),
 * and the latest one is kept to show a new viewer at once instead of making it wait for the next frame of a slow camera.
 */
export class FrameSplitter {
  #pending: Buffer = Buffer.alloc(0);
  #latest: Buffer | undefined;
  get latest(): Buffer | undefined { return this.#latest; }

  /** Feed a chunk; returns the pictures completed by it (each starts with the boundary line). */
  push(chunk: Buffer): Buffer[] {
    this.#pending = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
    const frames: Buffer[] = [];
    for (;;) {
      const first = this.#pending.indexOf(BOUNDARY);
      if (first < 0) break;
      const second = this.#pending.indexOf(BOUNDARY, first + BOUNDARY.length);
      if (second < 0) { if (first > 0) this.#pending = this.#pending.subarray(first); break; }
      const frame = this.#pending.subarray(first, second);
      frames.push(frame);
      this.#latest = frame;
      this.#pending = this.#pending.subarray(second);
    }
    if (this.#pending.length > MAX_PENDING_BYTES) this.#pending = Buffer.alloc(0);
    return frames;
  }
}

/** `fps` and `width` shape the live picture (a console tile does not need more than a dozen pictures a second at under a thousand points wide, and every one costs the machine its decoding). */
/**
 * Send one picture to every viewer, skipping a viewer that has not yet taken what it was sent. A viewer on a slow link would otherwise make the server
 * keep every picture it could not send yet, and its live picture would fall further and further behind (and the memory would grow): it gets the
 * next picture it can take instead, which is what "live" means. Returns how many viewers were skipped.
 */
export function deliver(frame: Buffer, viewers: Iterable<Pick<ServerResponse, "write" | "writableEnded" | "writableNeedDrain">>): number {
  let skipped = 0;
  for (const viewer of viewers) {
    if (viewer.writableEnded) continue;
    if (viewer.writableNeedDrain) { skipped += 1; continue; }
    viewer.write(frame);
  }
  return skipped;
}

export type RelayOptions = { ffmpegPath: string; spawn?: typeof spawn; /** The setting media.rtsp_proxy, read each time a stream starts (default on). */ proxy?: () => boolean; maxRelays: number; idleStopMs?: number; /** A stream that has sent nothing for this long is ended, and its viewers reconnect; 20 s when not given, 0 for never. */ stallMs?: number; fps?: number; /** The lighter profile: pictures a second and width, 4 and 480 when not given. */ lowFps?: number; lowWidth?: number; width?: number };

const keyOf = (cameraId: string, quality: LiveQuality): string => (quality === "low" ? `${cameraId}|low` : cameraId);

export class RelayManager {
  readonly #relays = new Map<string, Relay>();
  /** Cameras whose lighter stream gave nothing (it does not exist on that camera): their live picture uses the main stream from now on. */
  readonly #previewFailed = new Set<string>();
  readonly #options: RelayOptions;
  constructor(options: RelayOptions) { this.#options = options; }

  get active(): number { return this.#relays.size; }
  get capacity(): number { return this.#options.maxRelays; }

  /** Attach a viewer to the camera's relay, starting it when this is the first viewer. */
  attach(camera: CameraConnection, viewer: ServerResponse, quality: LiveQuality = "normal"): () => void {
    const relay = this.#relayFor(camera, quality);
    // The picture the camera showed last goes out at once; the live ones follow it.
    const last = relay.splitter.latest;
    if (last && !viewer.writableEnded) viewer.write(last);
    relay.subscribers.add(viewer);
    return () => {
      relay.subscribers.delete(viewer);
      this.#stopWhenUnused(camera.id, relay);
    };
  }

  /** Start a camera's relay ahead of its first viewer (one asked for a stream address, so a viewer is about to come): the picture is there when it connects. */
  warm(camera: CameraConnection, quality: LiveQuality = "normal"): void {
    try { this.#stopWhenUnused(camera.id, this.#relayFor(camera, quality)); } catch { /* no capacity, no FFmpeg or no complete address: the viewer will be told when it connects */ }
  }

  /** Stop a camera's relay now (its connection was removed or changed). */
  stop(cameraId: string): void { for (const quality of ["normal", "low"] as const) this.#relays.get(keyOf(cameraId, quality))?.kill(); }

  #relayFor(camera: CameraConnection, quality: LiveQuality): Relay {
    const key = keyOf(camera.id, quality);
    const existing = this.#relays.get(key);
    if (existing) {
      if (existing.stopTimer) { clearTimeout(existing.stopTimer); existing.stopTimer = undefined; }
      return existing;
    }
    if (this.#relays.size >= this.#options.maxRelays) throw mediaError("the local live-video relay capacity is currently exhausted");
    const preview = Boolean(camera.previewPath) && !this.#previewFailed.has(camera.id);
    if (!camera.secrets?.username || !camera.secrets.password || !(preview ? camera.previewPath : camera.rtspPath)) throw mediaError("camera RTSP path and complete credentials are required");
    if (!this.#options.ffmpegPath) throw mediaError("FFmpeg is not configured");
    const low = quality === "low";
    const fps = Math.max(1, Math.min(30, Math.round(low ? (this.#options.lowFps ?? 4) : (this.#options.fps ?? 12)))), width = Math.max(160, Math.min(1920, Math.round(low ? (this.#options.lowWidth ?? 480) : (this.#options.width ?? 960))));
    let child: ChildProcess | undefined;
    let cancelled = false;
    const relay: Relay = { kill: () => { cancelled = true; child?.kill("SIGTERM"); }, subscribers: new Set(), splitter: new FrameSplitter(), frames: 0, preview };
    this.#relays.set(key, relay);
    const close = () => this.#close(key, camera.id, relay);
    // FFmpeg is given a loopback address without the camera's login: the tunnel adds it, so it never shows in the list of processes.
    openRtspTunnel(camera, { preview, direct: this.#options.proxy?.() === false }).then(tunnel => {
      if (!tunnel) { close(); return; }
      if (cancelled) { tunnel.close(); close(); return; }
      child = (this.#options.spawn ?? spawn)(this.#options.ffmpegPath, [
        "-hide_banner", "-loglevel", "error", "-fflags", "nobuffer+discardcorrupt", "-flags", "low_delay", "-probesize", "262144", "-analyzeduration", "500000",
        "-rtsp_transport", "tcp", "-i", tunnel.url,
        // Never enlarge a picture (min), and drop to the wanted rate before scaling: the scaler then works on fewer pictures.
        "-an", "-sn", "-dn", "-vf", `fps=${fps},scale='min(${width},iw)':-2`, "-q:v", "6", "-f", "mpjpeg", "-boundary_tag", "armorframe", "pipe:1",
      ], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      // A camera that stops sending without closing the connection would leave the picture frozen and the relay taken.
      const stallMs = this.#options.stallMs ?? 20_000, running = child;
      const watch = stallMs > 0 ? setTimeout(() => { running.kill("SIGKILL"); }, stallMs) : undefined;
      watch?.unref();
      child.stdout?.on("data", (chunk: Buffer) => {
        watch?.refresh();
        for (const frame of relay.splitter.push(chunk)) {
          relay.frames += 1;
          deliver(frame, relay.subscribers);
        }
      });
      // Nobody reads what ffmpeg says on stderr, and a pipe nobody empties fills up (about 64 KB) and blocks ffmpeg: the live picture froze for everybody. It is read and dropped.
      child.stderr?.on("data", () => undefined);
      child.once("error", () => { clearTimeout(watch); tunnel.close(); close(); });
      child.once("close", () => { clearTimeout(watch); tunnel.close(); close(); });
    }, close);
    return relay;
  }

  #stopWhenUnused(cameraId: string, relay: Relay): void {
    if (relay.subscribers.size || relay.stopTimer) return;
    relay.stopTimer = setTimeout(() => { if (!relay.subscribers.size) relay.kill(); }, this.#options.idleStopMs ?? 120_000);
  }

  #close(key: string, cameraId: string, relay: Relay): void {
    if (this.#relays.get(key) !== relay) return;
    if (relay.preview && relay.frames === 0) this.#previewFailed.add(cameraId);   // the viewers that reconnect get the main stream
    if (relay.stopTimer) clearTimeout(relay.stopTimer);
    this.#relays.delete(key);
    for (const client of relay.subscribers) if (!client.writableEnded) client.end();
    relay.subscribers.clear();
  }
}

/** Short-lived, camera-bound grants that let an <img> tag load a stream without any header. */
export class StreamTickets {
  readonly #tickets = new Map<string, { cameraId: string; expiresAt: number; quality: LiveQuality }>();
  readonly #lifetimeMs: number;
  readonly #capacity: number;
  readonly #now: () => number;
  constructor(lifetimeMs = 5 * 60_000, capacity = 256, now: () => number = Date.now) { this.#lifetimeMs = lifetimeMs; this.#capacity = capacity; this.#now = now; }

  /** A ticket carries the quality the picture will have: it is decided when the ticket is asked for, by the one who asks. */
  issue(cameraId: string, quality: LiveQuality = "normal"): { ticket: string; expiresAt: string } {
    const now = this.#now();
    for (const [ticket, grant] of this.#tickets) if (grant.expiresAt <= now) this.#tickets.delete(ticket);
    while (this.#tickets.size >= this.#capacity) this.#tickets.delete(this.#tickets.keys().next().value!);
    const ticket = randomBytes(24).toString("base64url");
    const expiresAt = now + this.#lifetimeMs;
    this.#tickets.set(ticket, { cameraId, expiresAt, quality });
    return { ticket, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** The quality a ticket was issued with, when it is valid for this camera. */
  qualityOf(ticket: unknown, cameraId: string): LiveQuality | undefined { return this.valid(ticket, cameraId) ? this.#tickets.get(ticket as string)!.quality : undefined; }

  /** True only for an unexpired ticket that was issued for this very camera. */
  valid(ticket: unknown, cameraId: string): boolean {
    if (typeof ticket !== "string") return false;
    const grant = this.#tickets.get(ticket);
    if (!grant || grant.expiresAt <= this.#now()) { if (grant) this.#tickets.delete(ticket); return false; }
    return grant.cameraId === cameraId;
  }
}
