// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
/** What says the server is well, that the audit trail was not touched, that a hang ends, that a refusal has a code and that a backup can be asked back. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { createAuditLog, verifyAuditChain } from "../src/audit.js";
import { applyPendingRestore, restoreState } from "../src/backup_pending.js";
import { withCode } from "../src/http/error_codes.js";
import { SECRETS, startServer, studioCookie, tempDir } from "./helpers.js";

const send = async (base: string, cookie: string, method: string, route: string, body?: unknown) => {
  const response = await fetch(base + route, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
};

test("the health answer says when the data folder cannot be written, with the detail only for who is signed in", async () => {
  const running = await startServer();
  const broken = await startServer();
  try {
    assert.deepEqual((await send(running.base, "", "GET", "/healthz")).body, { ok: true, service: "armor-server" });
    assert.equal((await send(running.base, await studioCookie(running.base), "GET", "/healthz")).body.data_writable, true);
    // a folder where the probe file should go: writing it fails on every system
    fs.mkdirSync(path.join(broken.config.dataDir, ".healthz"), { recursive: true });
    const answer = await send(broken.base, "", "GET", "/healthz");
    assert.deepEqual([answer.status, answer.body.ok, answer.body.status], [503, false, "degraded"]);
  } finally { await running.stop(); await broken.stop(); }
});

test("every refusal has a code, its own one first, and the sentence stays", async () => {
  assert.deepEqual(withCode(400, { error: "unknown electrical channel" }), { error: "unknown electrical channel", code: "bad_request" });
  assert.deepEqual(withCode(409, { error: "no_session" }), { error: "no_session", code: "no_session" });
  assert.deepEqual(withCode(403, { error: "a sentence", code: "mine" }), { error: "a sentence", code: "mine" });
  assert.deepEqual(withCode(200, { error: "not a refusal" }), { error: "not a refusal" });
  const running = await startServer();
  try {
    const refused = await fetch(running.base + "/api/v1/telemetry", { method: "POST", headers: { Authorization: `Bearer ${SECRETS.ARMOR_INGEST_TOKEN}`, "Content-Type": "application/json" }, body: "{}" });
    const answer = { status: refused.status, body: await refused.json() as Record<string, unknown> };
    assert.ok(answer.status >= 400 && typeof answer.body.code === "string", JSON.stringify(answer));
  } finally { await running.stop(); }
});

test("the audit trail shows a changed or removed line, across a restart too", () => {
  const dir = tempDir(), file = path.join(dir, "audit.log");
  const record = (count: number) => { const log = createAuditLog(dir, () => undefined); for (let index = 0; index < count; index++) log.record({ action: `step.${index}`, outcome: "allowed" }); };
  record(3);
  record(2);
  assert.deepEqual(verifyAuditChain(dir), { ok: true, checked: 5, torn: 0 });
  const lines = fs.readFileSync(file, "utf8").split("\n");
  fs.writeFileSync(file, lines.map((line, index) => (index === 1 ? line.replace("step.1", "step.9") : line)).join("\n"));
  assert.deepEqual(verifyAuditChain(dir).broken, { file: "audit.log", line: 3 });
  fs.writeFileSync(file, lines.filter((_line, index) => index !== 2).join("\n"));
  assert.equal(verifyAuditChain(dir).ok, false);
});

test("the audit routes check the chain and do not show it", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    assert.equal((await send(running.base, cookie, "GET", "/api/v1/audit/verify")).body.ok, true);
    assert.equal((await send(running.base, "", "GET", "/api/v1/audit/verify")).status, 401);
    const { entries } = (await send(running.base, cookie, "GET", "/api/v1/audit")).body;
    assert.ok(entries.length > 0 && entries.every((entry: object) => !("prev" in entry)));
  } finally { await running.stop(); }
});

test("a program whose main loop stops answering is ended, and one that answers is not", async () => {
  const dir = tempDir();
  const script = path.join(dir, "hang.mjs");
  const module = pathToFileURL(path.resolve("src/watchdog.ts")).href;
  fs.writeFileSync(script, `const { startWatchdog } = await import(${JSON.stringify(module)});\nstartWatchdog(2);\nsetTimeout(() => { process.stdout.write("ALIVE\\n"); for (;;) { /* stuck */ } }, 4000);\n`);
  const child = spawn(process.execPath, ["--import", "tsx", script], { windowsHide: true });
  let out = "", err = "";
  child.stdout.on("data", data => { out += data; });
  child.stderr.on("data", data => { err += data; });
  const guard = setTimeout(() => child.kill("SIGKILL"), 60_000);
  const code = await new Promise(resolve => child.on("exit", (status, signal) => resolve(signal ?? status)));
  clearTimeout(guard);
  assert.match(out, /ALIVE/);
  assert.match(err, /ARMOR_SERVER=HUNG/);
  assert.notEqual(code, 0);
});

const PASSPHRASE = "a long passphrase for the test";

test("a backup asked from the API is restored at the next start; a damaged one changes nothing", async () => {
  const off = await startServer();
  try {
    const answer = await send(off.base, await studioCookie(off.base), "POST", "/api/v1/admin/backup/restore", { name: "armor-backup-20260101T000000Z.armorbk", confirm: "RESTORE" });
    assert.deepEqual([answer.status, answer.body.code], [403, "backup_restore_disabled"]);
  } finally { await off.stop(); }

  const running = await startServer({ ARMOR_BACKUP_RESTORE: "1" });
  const { dataDir } = running.config;
  const marker = path.join(dataDir, "marker.json");
  let name = "";
  try {
    const cookie = await studioCookie(running.base);
    running.app.context.securitySettings.update({ "admin.backup": true });
    fs.writeFileSync(marker, "before");
    assert.equal((await send(running.base, cookie, "PUT", "/api/v1/admin/backup", { passphrase: PASSPHRASE, require_mount: false })).status, 200);
    name = (await send(running.base, cookie, "POST", "/api/v1/admin/backup/run")).body.file;
    fs.writeFileSync(marker, "after");
    assert.equal((await send(running.base, cookie, "POST", "/api/v1/admin/backup/restore", { name })).body.code, "confirmation_required");
    const asked = await send(running.base, cookie, "POST", "/api/v1/admin/backup/restore", { name, confirm: "RESTORE" });
    assert.deepEqual([asked.status, asked.body.restart_required], [202, true]);
    assert.equal((await send(running.base, cookie, "GET", "/api/v1/admin/backup")).body.restore.pending.file, name);
    assert.equal(fs.readFileSync(marker, "utf8"), "after");   // nothing happens before the restart
  } finally { await running.stop(); }

  const done = await applyPendingRestore(dataDir);
  assert.equal(done?.ok, true, done?.error);
  assert.equal(fs.readFileSync(marker, "utf8"), "before");
  assert.equal(restoreState(dataDir).pending, null);
  assert.equal(await applyPendingRestore(dataDir), undefined);

  // damaged after it was asked for: the folder stays as it is
  fs.writeFileSync(marker, "kept");
  const backup = path.join(dataDir, "backups", name);
  const bytes = fs.readFileSync(backup);
  bytes[bytes.length - 1]! ^= 1;
  fs.writeFileSync(backup, bytes);
  fs.writeFileSync(path.join(dataDir, "restore-pending.json"), JSON.stringify({ schema: 1, file: backup, key: "00".repeat(32), at: new Date().toISOString(), by: "admin" }));
  const failed = await applyPendingRestore(dataDir);
  assert.equal(failed?.ok, false);
  assert.equal(fs.readFileSync(marker, "utf8"), "kept");
  fs.rmSync(done!.copied_to!, { recursive: true, force: true });
});
