// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// The routes of the proof of custody and of the incident record: what is refused, the exact edges of the window, and a file that changed after its proof was made.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import { MAX_WINDOW_MS } from "../src/incident_export.js";
import { startServer, studioCookie, type Running } from "./helpers.js";

let server: Running;
let cookie: string;
const call = (route: string, init: { method?: string; body?: string } = {}) => fetch(`${server.base}${route}`, { ...init, headers: { Cookie: cookie, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) } });
const folder = () => path.join(server.config.dataDir, "media", "cam-gate", "snapshots");

before(async () => {
  server = await startServer();
  cookie = await studioCookie(server.base);
  fs.mkdirSync(folder(), { recursive: true });
  fs.writeFileSync(path.join(folder(), "shot.jpg"), Buffer.alloc(300, 7));
});
after(async () => { await server.stop(); });

test("a proof is made for a file that exists, verifies, and stops matching when the file changes", async () => {
  const made = await call("/api/v1/media/cam-gate/snapshots/shot.jpg/proof");
  assert.equal(made.status, 200);
  const proof = await made.json() as { file: { bytes: number; sha256: string } };
  assert.equal(proof.file.bytes, 300);
  assert.match(proof.file.sha256, /^[0-9a-f]{64}$/);
  const verify = async (body: unknown) => (await call("/api/v1/media/proof/verify", { method: "POST", body: JSON.stringify(body) })).json() as Promise<{ genuine: boolean; matches: boolean }>;
  const intact = await verify(proof);
  assert.equal(intact.genuine, true);
  assert.equal(intact.matches, true);
  const forged = JSON.parse(JSON.stringify(proof));
  forged.file.bytes = 301;
  assert.deepEqual(await verify(forged), { genuine: false, matches: false });
  for (const notAProof of [{}, [], { version: 1 }, { file: null }]) assert.deepEqual(await verify(notAProof), { genuine: false, matches: false });
  fs.writeFileSync(path.join(folder(), "shot.jpg"), Buffer.alloc(300, 8));
  const changed = await verify(proof);
  assert.equal(changed.genuine, true, "the document itself is still the one that was issued");
  assert.equal(changed.matches, false, "but the file is no longer the one it describes");
  fs.writeFileSync(path.join(folder(), "shot.jpg"), Buffer.alloc(300, 7));
});

test("no proof, hash or file for what is not there, whatever the kind says", async () => {
  for (const route of ["cam-gate/snapshots/missing.jpg/proof", "cam-gate/videos/shot.jpg/proof", "cam-gate/snapshots/missing.jpg/sha256", "cam-gate/videos/shot.jpg/sha256", "other-cam/snapshots/shot.jpg/proof", "cam-gate/recordings/shot.jpg/proof"]) {
    assert.equal((await call(`/api/v1/media/${route}`)).status, 404, route);
  }
});

test("the incident window is a week at most and must run forward, to the millisecond", async () => {
  const from = Date.parse("2030-01-01T00:00:00.000Z");
  const ask = (a: unknown, b: unknown) => call(`/api/v1/admin/incident?from=${encodeURIComponent(String(a))}&to=${encodeURIComponent(String(b))}`);
  const iso = (ms: number) => new Date(ms).toISOString();
  assert.equal((await ask(iso(from), iso(from + MAX_WINDOW_MS))).status, 200, "exactly seven days");
  assert.equal((await ask(iso(from), iso(from + MAX_WINDOW_MS + 1))).status, 400, "one millisecond more");
  assert.equal((await ask(iso(from), iso(from + 1))).status, 200, "the shortest window");
  assert.equal((await ask(iso(from), iso(from))).status, 400, "an empty window");
  assert.equal((await ask(iso(from + 1), iso(from))).status, 400, "backwards");
  assert.equal((await ask("not a date", iso(from))).status, 400);
  assert.equal((await ask(iso(from), "NaN")).status, 400);
  assert.equal((await call("/api/v1/admin/incident")).status, 400, "no window at all");
  assert.equal((await call(`/api/v1/admin/incident?from=${iso(from)}&from=${iso(from)}&to=${iso(from + 10)}`)).status, 400, "a repeated parameter is a list, not a time");
});

test("an incident record is genuine as issued, and a file that changed is told apart from a forged record", async () => {
  const created = fs.statSync(path.join(folder(), "shot.jpg")).mtime.getTime();
  const window = `from=${encodeURIComponent(new Date(created - 60_000).toISOString())}&to=${encodeURIComponent(new Date(created + 60_000).toISOString())}`;
  const issued = await call(`/api/v1/admin/incident?${window}`);
  assert.equal(issued.status, 200);
  assert.match(issued.headers.get("content-disposition") ?? "", /armor-incident\.json/);
  const record = await issued.json() as { files: Array<{ name: string; sha256: string | null }> };
  assert.deepEqual(record.files.map(file => file.name), ["shot.jpg"]);
  const verify = async (body: unknown) => (await call("/api/v1/admin/incident/verify", { method: "POST", body: JSON.stringify(body) })).json() as Promise<{ genuine: boolean; files_match: boolean }>;
  assert.deepEqual({ ...(await verify(record)), issued_at: undefined }, { genuine: true, files_match: true, issued_at: undefined });
  const forged = JSON.parse(JSON.stringify(record));
  forged.files[0].sha256 = "0".repeat(64);
  assert.deepEqual(await verify(forged), { genuine: false, files_match: false });
  fs.writeFileSync(path.join(folder(), "shot.jpg"), Buffer.alloc(300, 9));
  const afterChange = await verify(record);
  assert.equal(afterChange.genuine, true);
  assert.equal(afterChange.files_match, false, "the record is the one issued, the file is not the one it lists");
  fs.writeFileSync(path.join(folder(), "shot.jpg"), Buffer.alloc(300, 7));
  for (const notARecord of [{}, [], { version: 1 }]) assert.deepEqual(await verify(notARecord), { genuine: false, files_match: false });
});
