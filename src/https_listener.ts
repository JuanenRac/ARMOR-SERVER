/**
 * The second, optional HTTPS listener (ARMOR_HTTPS=1): the same application and the same live channels on a port of their own, with the certificate of the installation's local authority.
 * The plain HTTP port is not touched, so the wall panel, the nodes and the apps keep working as before.
 *
 * - A certificate that is not there yet is waited for, and a renewed one is taken without a restart; neither ever stops the HTTP port.
 * - Cookies are not tied to a port, so this listener keeps its session cookies under names of their own (`__Host-` / `__Secure-`, always Secure): translated here, at the edge.
 * - No Strict-Transport-Security is sent from it: the browser would then refuse the HTTP port of the same name.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

/** The session cookies, by their plain name, and the name they have on this listener. */
export const HTTPS_COOKIE_NAMES: Readonly<Record<string, string>> = { armor_studio_sid: "__Host-armor_studio_sid", armor_operator_sid: "__Secure-armor_operator_sid" };

/** The Cookie header as the application is to see it: the plain session cookies (which came, or could have come, over HTTP) are dropped, and the ones of this listener take their names. */
export function incomingCookies(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const secureNames = new Map(Object.entries(HTTPS_COOKIE_NAMES).map(([plain, secure]) => [secure, plain]));
  const kept: string[] = [];
  for (const raw of header.split(";")) {
    const part = raw.trim();
    const separator = part.indexOf("=");
    if (separator < 1) continue;
    const name = part.slice(0, separator);
    if (Object.hasOwn(HTTPS_COOKIE_NAMES, name)) continue;
    const plain = secureNames.get(name);
    kept.push(plain ? `${plain}${part.slice(separator)}` : part);
  }
  return kept.join("; ");
}

/** One Set-Cookie line as it leaves this listener: a session cookie gets the name of this listener and is Secure. Running it again changes nothing. */
export function outgoingCookie(line: string): string {
  const name = line.slice(0, line.indexOf("="));
  const secure = Object.hasOwn(HTTPS_COOKIE_NAMES, name) ? HTTPS_COOKIE_NAMES[name] : undefined;
  if (!secure) return line;
  const renamed = `${secure}${line.slice(name.length)}`;
  return /;\s*secure(;|$)/i.test(renamed) ? renamed : `${renamed}; Secure`;
}

function translate(request: IncomingMessage, response?: ServerResponse): void {
  const cookie = incomingCookies(request.headers.cookie);
  if (cookie !== undefined) request.headers.cookie = cookie;
  if (!response) return;
  const set = response.setHeader.bind(response);
  response.setHeader = (name: string, value: number | string | readonly string[]) => {
    if (name.toLowerCase() !== "set-cookie" || typeof value === "number") return set(name, value);
    return set(name, typeof value === "string" ? outgoingCookie(value) : value.map(outgoingCookie));
  };
}

/** Whether `origin` is Studio's own HTTPS page for a request that reached this server as `host`: the same name, Studio's HTTPS port. */
export function isStudioHttpsOrigin(origin: string | undefined, host: string | undefined, studioPort: number): boolean {
  if (!origin || !host) return false;
  try { return origin === new URL(`https://${new URL(`https://${host}`).hostname}:${studioPort}`).origin; } catch { return false; }
}

export type HttpsListenerOptions = {
  certPath: string; keyPath: string; port: number;
  /** True when the session cookies are already the Secure ones on every listener: nothing to translate. */
  cookiesAlreadySecure: boolean;
  app: RequestListener;
  upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  warn: (message: string) => void;
  log: (message: string) => void;
  /** How often the certificate is looked at again (milliseconds). */
  checkMs?: number;
};

export class HttpsListener {
  readonly #options: HttpsListenerOptions;
  #server: Server | undefined;
  #loaded = "";
  #said = "";
  #timer: NodeJS.Timeout | undefined;
  #host = "";
  #running: Promise<void> = Promise.resolve();

  constructor(options: HttpsListenerOptions) { this.#options = options; }

  /** The port it listens on, or undefined while it is not open. */
  get port(): number | undefined {
    const address = this.#server?.address();
    return address && typeof address === "object" ? (address as AddressInfo).port : undefined;
  }

  async start(host: string): Promise<void> {
    this.#host = host;
    this.#timer ??= setInterval(() => { void this.check(); }, this.#options.checkMs ?? 30_000);
    this.#timer.unref();
    await this.check();
  }

  /** Opens the port when the certificate is there, and takes a new certificate when the files changed. */
  check(): Promise<void> {
    this.#running = this.#running.then(() => this.#check());
    return this.#running;
  }

  async #check(): Promise<void> {
    if (!this.#timer) return;
    const { certPath, keyPath, warn, log } = this.#options;
    let cert: Buffer, key: Buffer;
    try { cert = fs.readFileSync(certPath); key = fs.readFileSync(keyPath); }
    catch { this.#sayOnce(`ARMOR_HTTPS=WAITING the certificate or its key cannot be read (${certPath}); the HTTP port is not affected`); return; }
    const stamp = `${cert.toString("base64")}.${key.length}.${fs.statSync(keyPath).mtimeMs}`;
    if (stamp === this.#loaded) return;
    try {
      if (this.#server) { this.#server.setSecureContext({ cert, key }); log("ARMOR_HTTPS=CERTIFICATE_RELOADED"); }
      else await this.#open(cert, key);
      this.#loaded = stamp;
      this.#said = "";
    } catch (error) {
      // A pair that does not match, a damaged file or a port in use: said once and tried again; what was working keeps working.
      warn(`ARMOR_HTTPS=UNAVAILABLE ${error instanceof Error ? error.message.slice(0, 200) : "cannot start"}`);
    }
  }

  #sayOnce(message: string): void {
    if (this.#said === message) return;
    this.#said = message;
    this.#options.warn(message);
  }

  async #open(cert: Buffer, key: Buffer): Promise<void> {
    const { app, upgrade, port, cookiesAlreadySecure, log } = this.#options;
    const server = createServer({ cert, key }, (request, response) => {
      if (!cookiesAlreadySecure) translate(request, response);
      app(request, response);
    });
    server.on("upgrade", (request, socket, head) => {
      if (!cookiesAlreadySecure) translate(request);
      upgrade(request, socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, this.#host, () => { server.off("error", reject); resolve(); });
    });
    server.on("error", () => undefined);   // a socket that fails later is that socket's loss, not the server's
    this.#server = server;
    log(`ARMOR_HTTPS=LISTENING address=${this.#host}:${this.port}`);
  }

  async close(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#running;
    const server = this.#server;
    if (!server) return;
    this.#server = undefined;
    this.#loaded = "";
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}
