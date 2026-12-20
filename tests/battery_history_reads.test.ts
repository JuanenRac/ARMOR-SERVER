// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// Reading the history a Pylontech battery keeps itself, on demand: the shared vectors, the request the server sends, the pieces the node answers, the silence that ends a read, what is
// kept on disk and the routes (an operator or an administrator asks; a viewer and a wall panel never do). No node answers in these tests: its pieces are made here.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { AuditEvent, AuditLog } from "../src/audit.js";
import { BatteryHistoryReads, HistoryReadError, historyCommand, historyTopic, parseHistoryResult } from "../src/battery_history_reads.js";
import { checkMessage } from "../src/armor-parsers.js";
import type { SolarBattery } from "../src/solar.js";
import { SECRETS, startServer, studioCookie, tempDir } from "./helpers.js";

const directory = path.resolve(import.meta.dirname, "..", "..", "ARMOR-COMMON", "conformance");
type Vector = { name: string; valid: boolean; payload: unknown };
const vectors = (kind: string): Vector[] => (JSON.parse(fs.readFileSync(path.join(directory, `${kind}.json`), "utf8")) as { vectors: Vector[] }).vectors;
const skip = fs.existsSync(path.join(directory, "solar_history_result.json")) ? false : "ARMOR-COMMON is not checked out next to this repository";

test("solar_history_result parsing agrees with every shared conformance vector", { skip }, () => {
  const all = vectors("solar_history_result");
  assert.ok(all.length >= 20);
  for (const vector of all) {
    if (vector.valid) assert.doesNotThrow(() => parseHistoryResult(vector.payload), `should accept: ${vector.name}`);
    else assert.throws(() => parseHistoryResult(vector.payload), `should reject: ${vector.name}`);
  }
});

test("solar_history_command checking agrees with every shared conformance vector", { skip }, () => {
  const all = vectors("solar_history_command");
  assert.ok(all.length >= 10);
  for (const vector of all) assert.equal(checkMessage("solar_history_command", vector.payload) === undefined, vector.valid, vector.name);
});

test("the topics of a request and of an answer name a node and nothing else", () => {
  assert.equal(historyTopic("armor/solar/solar-1/history/command", "command"), "solar-1");
  assert.equal(historyTopic("armor/solar/solar-1/history/result", "result"), "solar-1");
  for (const topic of ["armor/solar/solar-1/history/state", "armor/solar/solar-1/maintenance/result", "armor/solar/Solar/history/result", "armor/solar/history/result", "armor/electrical/solar-1/history/result"]) assert.equal(historyTopic(topic, "result"), undefined, topic);
  assert.equal(historyTopic("armor/solar/solar-1/history/command", "result"), undefined);
});

test("the request leaves only as the contract allows it", () => {
  const message = historyCommand("solar-1", 2, "0123456789abcdef", 5, 0, 96);
  assert.deepEqual(message, { kind: "solar_history_command", node_id: "solar-1", timestamp_ms: 5, command_id: "0123456789abcdef", port: 2, from_item: 0, max_points: 96 });
  assert.equal(historyCommand("solar-1", 2, "0123456789abcdef", 5).from_item, undefined);
  assert.throws(() => historyCommand("solar-1", 11, "0123456789abcdef", 5), HistoryReadError);
  assert.throws(() => historyCommand("solar-1", 2, "0123456789abcdef", 5, undefined, 513), HistoryReadError);
});

const point = (item: number, over: Record<string, unknown> = {}) => ({ item, date: "24-05-01", time: `0${item % 10}:00:00`, voltage_v: 52.1, current_a: -1.5, temperature_c: 21, cell_low_v: 3.47, cell_high_v: 3.49, ...over });

function bench(options: { known?: boolean; file?: string; publishFails?: boolean; sign?: boolean } = {}) {
  let clock = 1_000_000, counter = 0;
  const sent: Array<{ topic: string; payload: string }> = [];
  const audit: AuditEvent[] = [];
  const log: AuditLog = { record: event => { audit.push(event); } };
  const reads = new BatteryHistoryReads({
    publish: (topic, payload) => { if (options.publishFails) throw new Error("broker down"); sent.push({ topic, payload }); },
    audit: log, file: options.file, now: () => clock, random: () => (++counter).toString(16).padStart(16, "0"),
    knows: node => (options.known ?? true) && node === "solar-1", silenceMs: 60_000, keep: 3,
    ...(options.sign ? { sign: (command: Record<string, unknown>) => JSON.stringify({ ...command, sig: "signed" }) } : {}),
  });
  const piece = (commandId: string, over: Record<string, unknown> = {}) => parseHistoryResult({ kind: "solar_history_result", node_id: "solar-1", timestamp_ms: clock, command_id: commandId, port: 2, state: "running", part: 0, points: [], ...over });
  return { reads, sent, audit, piece, advance: (ms: number) => { clock += ms; } };
}

test("a request is checked, sent once, signed when the server signs orders and audited", () => {
  const { reads, sent, audit } = bench({ sign: true });
  const code = (input: Record<string, unknown>): string | undefined => { try { reads.request("ana", input); } catch (error) { return error instanceof HistoryReadError ? error.code : "other"; } return undefined; };
  assert.equal(code({ node: "solar-1" }), "invalid_request");
  assert.equal(code({ node: "solar-1", port: 0 }), "invalid_request");
  assert.equal(code({ node: "Solar 1", port: 2 }), "invalid_request");
  assert.equal(code({ node: "solar-1", port: 2, from_item: -1 }), "invalid_request");
  assert.equal(code({ node: "solar-1", port: 2, max_points: 513 }), "invalid_request");
  assert.equal(code({ node: "solar-1", port: 2.5 }), "invalid_request");
  assert.equal(code({ node: "solar-9", port: 2 }), "unknown_node");
  assert.equal(sent.length, 0, "nothing leaves for a request that is refused");
  const read = reads.request("ana", { node: "solar-1", port: 2, max_points: 48 });
  assert.equal(read.state, "requesting");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].topic, "armor/solar/solar-1/history/command");
  const payload = JSON.parse(sent[0].payload) as Record<string, unknown>;
  assert.equal(payload.sig, "signed");
  assert.equal(payload.max_points, 48);
  const { sig: _sig, ...unsigned } = payload;
  assert.equal(checkMessage("solar_history_command", unsigned), undefined);
  assert.equal(code({ node: "solar-1", port: 2 }), "busy", "one read at a time per battery");
  assert.equal(code({ node: "solar-1", port: 3 }), undefined, "another port is another battery");
  assert.ok(audit.some(event => event.action === "battery.history" && event.outcome === "allowed" && event.actor === "ana"));
  assert.ok(audit.some(event => event.action === "battery.history" && event.outcome === "denied" && event.detail === "busy"));
});

test("a broker that is down refuses the request and keeps nothing waiting", () => {
  const { reads, audit } = bench({ publishFails: true });
  assert.throws(() => reads.request("ana", { node: "solar-1", port: 2 }), (error: unknown) => error instanceof HistoryReadError && error.code === "mqtt_unavailable" && error.status === 503);
  assert.deepEqual(reads.list(), []);
  assert.ok(audit.some(event => event.outcome === "failed"));
});

test("the pieces fill the read in order, a piece heard twice counts once and the last piece ends it", () => {
  const { reads, sent, piece } = bench();
  const read = reads.request("ana", { node: "solar-1", port: 2 });
  const commandId = (JSON.parse(sent[0].payload) as { command_id: string }).command_id;
  reads.handleResult(piece(commandId, { points: [point(3), point(2)], save_every_s: 1800 }), "solar-1");
  assert.equal(reads.get(read.id)?.state, "receiving");
  reads.handleResult(piece(commandId, { points: [point(3), point(2)] }), "solar-1");         // the same piece again
  reads.handleResult(piece(commandId, { points: [point(4)] }), "solar-2");                   // another node's topic
  reads.handleResult(piece(commandId, { node_id: "solar-1", port: 3, points: [point(9)] }), "solar-1");   // another port
  reads.handleResult(piece("ffffffffffffffff", { points: [point(8)] }), "solar-1");          // a request this server did not make
  reads.handleResult(piece(commandId, { state: "done", part: 2, total: 3, points: [point(1)] }), "solar-1");
  const done = reads.get(read.id)!;
  assert.equal(done.state, "done");
  assert.deepEqual(done.points.map(item => item.item), [1, 2, 3]);
  assert.equal(done.total, 3);
  assert.equal(done.save_every_s, 1800);
  assert.equal(done.parts, 3);
  reads.handleResult(piece(commandId, { points: [point(7)] }), "solar-1");                   // late, after the end
  assert.equal(reads.get(read.id)!.points.length, 3);
  const [summary] = reads.list({ node: "solar-1", port: 2 });
  assert.equal(summary.count, 3);
  assert.equal("points" in summary, false);
  assert.equal(summary.first, "24-05-01 01:00:00");
  assert.equal(summary.last, "24-05-01 03:00:00");
  assert.deepEqual(reads.list({ port: 3 }), []);
});

test("a node that says why it cannot read ends the read with that reason", () => {
  const { reads, sent, piece } = bench();
  const read = reads.request("ana", { node: "solar-1", port: 2 });
  const commandId = (JSON.parse(sent[0].payload) as { command_id: string }).command_id;
  reads.handleResult(piece(commandId, { state: "error", error: "not_pylontech", total: 0 }), "solar-1");
  const ended = reads.get(read.id)!;
  assert.deepEqual([ended.state, ended.error], ["error", "not_pylontech"]);
  assert.throws(() => parseHistoryResult({ kind: "solar_history_result", node_id: "solar-1", timestamp_ms: 1, command_id: commandId, port: 2, state: "error", part: 0, total: 0, points: [] }), /error/);
  assert.throws(() => parseHistoryResult({ kind: "solar_history_result", node_id: "solar-1", timestamp_ms: 1, command_id: commandId, port: 2, state: "running", part: 0, total: 1, points: [] }), /total/);
});

test("a read that hears nothing for a while is timed out with what came, and the battery may be asked again", () => {
  const { reads, sent, piece, advance } = bench();
  const read = reads.request("ana", { node: "solar-1", port: 2 });
  const commandId = (JSON.parse(sent[0].payload) as { command_id: string }).command_id;
  advance(40_000);
  reads.handleResult(piece(commandId, { points: [point(5)] }), "solar-1");
  advance(40_000);
  reads.sweep();
  assert.equal(reads.get(read.id)!.state, "receiving", "a piece keeps the read alive");
  advance(61_000);
  reads.sweep();
  const ended = reads.get(read.id)!;
  assert.deepEqual([ended.state, ended.total, ended.points.length], ["timeout", 1, 1]);
  reads.handleResult(piece(commandId, { state: "done", total: 2, points: [point(6)] }), "solar-1");
  assert.equal(reads.get(read.id)!.points.length, 1, "a piece after the end is dropped");
  assert.equal(reads.request("ana", { node: "solar-1", port: 2 }).state, "requesting");
});

test("the last reads are kept on disk, a read on its way when the server stopped comes back timed out", () => {
  const file = path.join(tempDir(), "battery_history_reads.json");
  const first = bench({ file });
  const finished = first.reads.request("ana", { node: "solar-1", port: 2 });
  const commandId = (JSON.parse(first.sent[0].payload) as { command_id: string }).command_id;
  first.reads.handleResult(first.piece(commandId, { state: "done", total: 1, points: [point(1)] }), "solar-1");
  const pending = first.reads.request("ana", { node: "solar-1", port: 3 });
  const again = bench({ file });
  assert.equal(again.reads.get(finished.id)?.state, "done");
  assert.equal(again.reads.get(finished.id)?.points.length, 1);
  assert.equal(again.reads.get(pending.id)?.state, "timeout");
  // only the last few are kept
  const many = bench({ file: path.join(tempDir(), "reads.json") });
  const ids: string[] = [];
  for (let port = 1; port <= 5; port++) {
    const made = many.reads.request("ana", { node: "solar-1", port });
    const id = (JSON.parse(many.sent[many.sent.length - 1].payload) as { command_id: string }).command_id;
    many.reads.handleResult(many.piece(id, { port, state: "done", total: 0 }), "solar-1");
    ids.push(made.id);
    many.advance(1000);
  }
  assert.equal(many.reads.list().length, 3);
  assert.equal(many.reads.get(ids[0]), undefined);
  assert.ok(many.reads.get(ids[4]));
});

const battery = (): SolarBattery => ({ kind: "battery", node_id: "solar-1", device: "pack", timestamp_ms: 1, modules: 1, voltage_v: 51, current_a: 0, stack: [{ n: 1, present: true }] }) as SolarBattery;

test("the routes: an operator or an administrator asks, a viewer and a wall panel only look or not at all, and the read is followed to its points", async () => {
  const running = await startServer();
  try {
    const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    running.app.context.batteryLink.publish = (topic, payload) => { published.push({ topic, payload: JSON.parse(payload) as Record<string, unknown> }); };
    running.app.context.solar.ingest(battery());
    const json = { "Content-Type": "application/json" };
    const admin = { ...json, cookie: await studioCookie(running.base) };
    const send = (headers: Record<string, string>, method: string, url: string, body?: unknown) => fetch(`${running.base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const signIn = async (role: string) => {
      assert.equal((await send(admin, "POST", "/api/v1/users", { username: `u-${role}`, password: `${role}-password-12345`, role })).status, 201);
      const login = await send(json, "POST", "/api/v1/studio/session", { username: `u-${role}`, password: `${role}-password-12345` });
      return { ...json, cookie: (login.headers.getSetCookie()[0] ?? "").split(";")[0] };
    };
    const viewer = await signIn("viewer"), panel = await signIn("panel"), operator = await signIn("operator");
    const service = { ...json, Authorization: `Bearer ${SECRETS.ARMOR_OPERATOR_TOKEN}` };
    assert.equal((await send(json, "POST", "/api/v1/solar/battery-history", { node: "solar-1", port: 2 })).status, 401);
    assert.equal((await send(viewer, "POST", "/api/v1/solar/battery-history", { node: "solar-1", port: 2 })).status, 403);
    assert.ok([401, 403].includes((await send(panel, "POST", "/api/v1/solar/battery-history", { node: "solar-1", port: 2 })).status), "a wall panel never asks");
    assert.equal(published.length, 0);
    assert.equal((await send(admin, "POST", "/api/v1/solar/battery-history", { node: "solar-1" })).status, 400);
    assert.equal((await send(admin, "POST", "/api/v1/solar/battery-history", { node: "solar-9", port: 2 })).status, 404);
    const asked = await send(operator, "POST", "/api/v1/solar/battery-history", { node: "solar-1", port: 2, max_points: 64 });
    assert.equal(asked.status, 202);
    const read = (await asked.json()) as { id: string; state: string };
    assert.equal(read.state, "requesting");
    assert.equal(published.length, 1);
    assert.equal(published[0].topic, "armor/solar/solar-1/history/command");
    assert.equal(published[0].payload.max_points, 64);
    const busy = await send(service, "POST", "/api/v1/solar/battery-history", { node: "solar-1", port: 2 });
    assert.deepEqual([busy.status, ((await busy.json()) as { code: string }).code], [409, "busy"]);
    running.app.context.batteryHistoryReads.handleResult(parseHistoryResult({ kind: "solar_history_result", node_id: "solar-1", timestamp_ms: 2, command_id: published[0].payload.command_id, port: 2, state: "done", part: 0, total: 2, save_every_s: 1800, points: [point(1), point(0)] }), "solar-1");
    const shown = await send(operator, "GET", `/api/v1/solar/battery-history/${read.id}`);
    assert.equal(shown.status, 200);
    const whole = (await shown.json()) as { state: string; points: Array<{ item: number }> };
    assert.equal(whole.state, "done");
    assert.deepEqual(whole.points.map(item => item.item), [0, 1]);
    const listed = (await (await send(admin, "GET", "/api/v1/solar/battery-history?node=solar-1&port=2")).json()) as { reads: Array<{ id: string; count: number }> };
    assert.deepEqual(listed.reads.map(item => [item.id, item.count]), [[read.id, 2]]);
    assert.equal(((await (await send(admin, "GET", "/api/v1/solar/battery-history?port=3")).json()) as { reads: unknown[] }).reads.length, 0);
    assert.equal((await send(admin, "GET", "/api/v1/solar/battery-history/nope")).status, 404);
    assert.equal((await send(admin, "GET", "/api/v1/solar/battery-history/ffffffffffffffff")).status, 404);
  } finally { await running.stop(); }
});
