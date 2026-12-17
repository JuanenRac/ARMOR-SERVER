/**
 * One HTTPS request to a node, whose certificate is its own: nothing is written until the connection is made and the certificate is the one an administrator trusted (the fingerprint kept
 * for the node's panel). `fetch` cannot say that, so the request is made on a socket that has already been checked.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import https from "node:https";
import tls from "node:tls";

export type PinnedTarget = { host: string; port: number; /** SHA-256 of the certificate, 64 lowercase hexadecimal digits. */ fingerprint: string };
export type PinnedInit = { method?: string; headers?: Record<string, string>; body?: string | Buffer; timeoutMs: number; /** Called with the bytes of the body handed over so far. */ progress?: (sent: number) => void };

/** The certificate shown is not the one that was trusted. */
export class PinMismatch extends Error { constructor() { super("the node shows a different certificate from the one that was trusted"); this.name = "PinMismatch"; } }

const MAX_ANSWER_BYTES = 256 * 1024;
const STEP = 16_384;

function connect(target: PinnedTarget, timeoutMs: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    // The certificate of a node is its own, so the chain is not asked to lead to a certificate authority; what is trusted is the exact fingerprint an administrator stored, compared
    // below as soon as the handshake ends and before anything is written (a different certificate destroys the socket).
    const socket = tls.connect({ host: target.host, port: target.port, rejectUnauthorized: false, servername: "", timeout: timeoutMs }, () => {
      const shown = socket.getPeerCertificate().fingerprint256?.replace(/:/g, "").toLowerCase();
      if (shown !== target.fingerprint) { socket.destroy(); reject(new PinMismatch()); return; }
      socket.off("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
    socket.once("timeout", () => { socket.destroy(); reject(new Error("timeout")); });
  });
}

export async function pinnedRequest(target: PinnedTarget, path: string, init: PinnedInit): Promise<Response> {
  const socket = await connect(target, Math.min(init.timeoutMs, 10_000));
  socket.setTimeout(init.timeoutMs);
  return new Promise((resolve, reject) => {
    const body = init.body === undefined ? undefined : Buffer.from(init.body);
    const headers: Record<string, string> = { Host: target.host, Connection: "close", ...(init.headers ?? {}), ...(body ? { "Content-Length": String(body.length) } : {}) };
    const request = https.request({ method: init.method ?? "GET", path, headers, createConnection: () => socket }, reply => {
      const chunks: Buffer[] = [];
      let size = 0;
      reply.on("data", (chunk: Buffer) => { size += chunk.length; if (size > MAX_ANSWER_BYTES) request.destroy(new Error("answer too long")); else chunks.push(chunk); });
      reply.on("end", () => {
        clearTimeout(deadline);
        const out = new Headers();
        for (const [name, value] of Object.entries(reply.headers)) for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) out.append(name, item);
        const status = reply.statusCode ?? 502;
        resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers: out }));
      });
      reply.on("error", reject);
    });
    const deadline = setTimeout(() => request.destroy(new Error("timeout")), init.timeoutMs);
    request.on("error", error => { clearTimeout(deadline); reject(error); });
    if (!body) { request.end(); return; }
    let offset = 0;
    const pump = (): void => {
      while (offset < body.length) {
        const end = Math.min(offset + STEP, body.length);
        const more = request.write(body.subarray(offset, end));
        offset = end;
        init.progress?.(offset);
        if (!more) { request.once("drain", pump); return; }
      }
      request.end();
    };
    pump();
  });
}
