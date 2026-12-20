/**
 * Sending a signed firmware image from the store to the solar screen, done by this server and not by the browser of Studio: the page of Studio and the web of the screen are two
 * origins, and the screen answers no CORS headers, so a browser may not make the call at all. Here the server makes it over HTTPS pinned to the certificate an administrator trusted
 * for the screen's panel (the registry of node panels), signs in to the screen with the account and password the administrator gave for this one job (used for the job only: never
 * kept, never written to the audit trail), hands over the image and waits for the screen to come back with the new version.
 *
 * Nothing is sent that is not checked first: the package comes from the store (signed with the key of the releases, read again and checked against its SHA-256 and its signature),
 * it is an image of the screen's program, it is of a size the screen's application slot takes, and it is newer than what the screen runs. The screen itself checks the signature, the
 * board and the version again, writes the image to its OTHER slot, starts it only when everything holds and goes back to the previous slot by itself when it does not start: so a
 * transfer that breaks half way leaves the screen on the version it had. One job at a time.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import crypto from "node:crypto";
import { versionOlder } from "./firmware.js";
import { PinMismatch, pinnedRequest, type PinnedTarget } from "./pinned_https.js";

/** The slot of the screen's application: a smaller body is not an image of its program, a larger one does not fit. The screen refuses both too. */
export const SCREEN_IMAGE_MIN_BYTES = 64 * 1024;
export const SCREEN_IMAGE_MAX_BYTES = 0x600000;

export class ScreenPushError extends Error {
  constructor(readonly code: string, readonly status = 422) { super(code); }
}

export type ScreenPushState = "checking" | "signing_in" | "uploading" | "restarting" | "done" | "failed";
export type ScreenPushJob = {
  id: string; panel_id: string; store_id: string; version: string; state: ScreenPushState; started: number; finished?: number;
  version_before?: string; version_after?: string; error?: string;
  /** The screen answered again with the version it had before, after it had restarted: it went back to the previous slot by itself. */
  rolled_back?: boolean;
  /** Bytes handed to the screen so far and in all. */
  sent?: number; total: number; progress: number;
};

/** What the job needs of the store (see firmware_store.ts): an image held, read and checked again. */
export type ScreenPushStore = {
  image(id: string): { entry: { type: string; board: string; version: string; sha256: string; signature: string }; bytes: Buffer };
  recordAttempt(nodeId: string, attempt: { version_before?: string; version_after?: string; to_version?: string; ok: boolean; error?: string }): void;
};

export type ScreenPushOptions = {
  /** The pinned HTTPS door of the screen registered under this id, or undefined when there is none (not registered, not https, certificate not trusted). */
  pinned: (panelId: string) => PinnedTarget | undefined;
  store: () => ScreenPushStore | undefined;
  now?: () => number;
  /** How long to wait for the screen to come back with the new version, how often to ask it, and how long it is given before the first question (milliseconds). */
  restartWaitMs?: () => number;
  pollMs?: number;
  settleMs?: number;
  /** How long the hand-over of the image may take. */
  uploadTimeoutMs?: number;
  /** Told when a job ends: the outcome of one screen. */
  onFinished?: (job: ScreenPushJob) => void;
};

const MAX_JOBS = 20;
const CODE = /^[a-z][a-z0-9_]{2,40}$/;
const HEADERS = { Accept: "application/json", "X-Requested-With": "armor" } as const;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export class ScreenPushService {
  readonly #jobs = new Map<string, ScreenPushJob>();
  readonly #options: ScreenPushOptions;
  #running = false;

  constructor(options: ScreenPushOptions) { this.#options = options; }

  get busy(): boolean { return this.#running; }
  job(id: string): ScreenPushJob | undefined { return this.#jobs.get(id); }
  latest(): ScreenPushJob | undefined { return [...this.#jobs.values()].at(-1); }

  /**
   * Checks everything that can be checked here and starts the job. Throws a ScreenPushError, with nothing sent, when anything is wrong. The password is held by the running job only
   * until it ends.
   */
  start(input: { panelId: string; storeId: string; login: { user: string; password: string } }): ScreenPushJob {
    if (this.#running) throw new ScreenPushError("job_running", 409);
    // the screen reads the password from a header as it comes, so it must be one a header can carry
    if (!input.login.user || !input.login.password || input.login.user.length > 64 || input.login.password.length > 128) throw new ScreenPushError("no_panel_login");
    if (!/^[\x20-\x7e]+$/.test(input.login.password)) throw new ScreenPushError("password_not_sendable");
    const pin = this.#options.pinned(input.panelId);
    if (!pin) throw new ScreenPushError("panel_not_pinned", 409);
    const store = this.#options.store();
    if (!store) throw new ScreenPushError("firmware_store_disabled", 403);
    let held: ReturnType<ScreenPushStore["image"]>;
    try { held = store.image(input.storeId); }
    catch (error) {
      const code = error instanceof Error && CODE.test(error.message) ? error.message : "store_image_failed";
      throw new ScreenPushError(code, (error as { status?: number }).status ?? 422);
    }
    const { entry, bytes } = held;
    if (entry.type !== "solar-hmi") throw new ScreenPushError("wrong_image_kind");
    if (bytes.length < SCREEN_IMAGE_MIN_BYTES || bytes.length > SCREEN_IMAGE_MAX_BYTES) throw new ScreenPushError("bad_size", 422);
    const job: ScreenPushJob = { id: crypto.randomUUID(), panel_id: input.panelId, store_id: input.storeId, version: entry.version, state: "checking", started: (this.#options.now ?? Date.now)(), total: bytes.length, progress: 0 };
    this.#jobs.set(job.id, job);
    while (this.#jobs.size > MAX_JOBS) this.#jobs.delete(this.#jobs.keys().next().value as string);
    this.#running = true;
    void this.#run(job, pin, bytes, entry.signature, input.login)
      .catch(error => this.#fail(job, error))
      .finally(() => {
        this.#running = false;
        job.finished = (this.#options.now ?? Date.now)();
        try { store.recordAttempt(`screen-${job.panel_id}`.slice(0, 64), { version_before: job.version_before, version_after: job.version_after, to_version: job.version, ok: job.state === "done", ...(job.error ? { error: job.error } : {}) }); } catch { /* the note is only a note */ }
        try { this.#options.onFinished?.(job); } catch { /* the audit must not undo the job */ }
      });
    return job;
  }

  #fail(job: ScreenPushJob, error: unknown): void {
    job.state = "failed";
    job.error = error instanceof ScreenPushError ? error.code : error instanceof PinMismatch ? "screen_certificate_changed" : "screen_unreachable";
  }

  async #call(pin: PinnedTarget, path: string, init: { method?: string; headers?: Record<string, string>; body?: string | Buffer; timeoutMs: number; progress?: (sent: number) => void }): Promise<Response> {
    try { return await pinnedRequest(pin, path, init); }
    catch (error) { if (error instanceof PinMismatch) throw error; throw new ScreenPushError("screen_unreachable", 502); }
  }

  /** The code the screen gave in its refusal (its own words: push_off, wrong_credentials, signature_invalid ...), or one made of the status when it gave none. */
  async #refusal(reply: Response): Promise<ScreenPushError> {
    let code = "";
    try { const body = await reply.json() as { error?: unknown }; if (typeof body.error === "string" && CODE.test(body.error)) code = body.error; } catch { /* no usable body */ }
    return new ScreenPushError(code || `screen_http_${reply.status}`, 502);
  }

  async #session(pin: PinnedTarget): Promise<{ version?: string; kind?: string }> {
    const reply = await this.#call(pin, "/api/v1/session", { headers: { ...HEADERS }, timeoutMs: 6_000 });
    if (!reply.ok) throw new ScreenPushError("screen_unreachable", 502);
    try { return await reply.json() as { version?: string; kind?: string }; } catch { throw new ScreenPushError("screen_unreachable", 502); }
  }

  async #run(job: ScreenPushJob, pin: PinnedTarget, bytes: Buffer, signature: string, login: { user: string; password: string }): Promise<void> {
    // 1. Is it the screen, and is the image newer than what it runs? (the screen decides too; this spares the transfer)
    const before = await this.#session(pin);
    if (before.kind !== "solar-hmi") throw new ScreenPushError("not_a_screen", 422);
    if (typeof before.version === "string") job.version_before = before.version.slice(0, 31);
    if (job.version_before && !versionOlder(job.version_before, job.version)) throw new ScreenPushError("not_newer", 409);

    // 2. Sign in with the account of the screen (its cookie stays here)
    job.state = "signing_in";
    const signIn = await this.#call(pin, "/api/v1/login", { method: "POST", headers: { ...HEADERS, "Content-Type": "application/json" }, body: JSON.stringify({ user: login.user, password: login.password }), timeoutMs: 15_000 });
    if (!signIn.ok) throw signIn.status === 401 ? new ScreenPushError("wrong_credentials", 502) : await this.#refusal(signIn);
    const cookie = signIn.headers.getSetCookie().map(line => line.split(";")[0]).filter(Boolean).join("; ");
    if (!cookie) throw new ScreenPushError("not_signed_in", 502);
    try {
      // 3. Hand over the image: the screen writes it to the other slot and starts it only when its own checks hold
      job.state = "uploading";
      job.sent = 0;
      const pushed = await this.#call(pin, "/api/v1/update/push", {
        method: "POST", timeoutMs: this.#options.uploadTimeoutMs ?? 5 * 60_000, body: bytes,
        headers: { ...HEADERS, "Content-Type": "application/octet-stream", Cookie: cookie, "X-Armor-Signature": signature, "X-Armor-Password": login.password },
        progress: sent => { job.sent = sent; job.progress = Math.round((sent / bytes.length) * 80); },
      });
      if (!pushed.ok) throw await this.#refusal(pushed);
    } finally {
      // the screen ends the session by itself in time; this is only tidiness and may fail
      try { await this.#call(pin, "/api/v1/logout", { method: "POST", headers: { ...HEADERS, Cookie: cookie }, timeoutMs: 5_000 }); } catch { /* nothing to do */ }
    }

    // 4. Wait for the screen to come back with the new version; when it comes back with the old one it has gone back to the previous slot
    job.state = "restarting";
    job.progress = 80;
    await sleep(this.#options.settleMs ?? 5_000);
    const deadline = (this.#options.now ?? Date.now)() + (this.#options.restartWaitMs?.() ?? 180_000);
    let wentAway = false;
    while ((this.#options.now ?? Date.now)() < deadline) {
      try {
        const now = await this.#session(pin);
        if (now.version === job.version) { job.state = "done"; job.version_after = job.version; job.progress = 100; return; }
        if (wentAway && now.version === job.version_before) { job.rolled_back = true; throw new ScreenPushError("screen_went_back", 502); }
      } catch (error) {
        if (error instanceof PinMismatch) throw error;
        if (error instanceof ScreenPushError && error.code === "screen_went_back") throw error;
        wentAway = true;
      }
      job.progress = Math.min(98, job.progress + 1);
      await sleep(this.#options.pollMs ?? 2_000);
    }
    throw new ScreenPushError("screen_not_back", 504);
  }
}
