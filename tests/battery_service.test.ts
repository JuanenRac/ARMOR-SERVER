// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
/** The battery service mode: off by default, checked before it is sent, followed with a simulated node, and the book of batteries by serial number. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as it } from "node:test";

import { BatteryService, SERVICE_TRANSITIONS, fileBookStore, parseServiceResult, parseServiceState, serviceTopic, type BookEntry } from "../src/battery_service.js";

const SESSION = "c3c3c3c312345678";
const OLD = "PPTBH01234567";
const NEW = "PPTBH09999999";

function make(enabled = true, store?: { load(): BookEntry[]; save(entries: BookEntry[]): void }) {
  const sent: { topic: string; payload: string }[] = [];
  let now = 1_000_000;
  const service = new BatteryService({
    enabled: () => enabled, known: (node, device) => node === "solar-1" && ["battery-1", "battery-2"].includes(device),
    publish: (topic, payload) => { sent.push({ topic, payload }); }, audit: { record: () => undefined }, now: () => now, ...(store ? { store } : {}),
  });
  const last = () => JSON.parse(sent[sent.length - 1].payload) as Record<string, unknown>;
  return { service, sent, last, later: (ms: number) => { now += ms; } };
}
const start = { node: "solar-1", device: "battery-1", op: "start", session_id: SESSION, case: "short", expected_minutes: 90, battery: { serial: OLD, brand: "pylontech" }, position: 4 };
const code = (run: () => unknown): string => { try { run(); } catch (error) { return (error as { code: string }).code; } return "none"; };

/** What the simulated node says about the session, at the phase asked. */
function state(change: Record<string, unknown> = {}) {
  return parseServiceState(Object.fromEntries(Object.entries({ kind: "solar_service_state", node_id: "solar-1", timestamp_ms: 5, session_id: SESSION, device: "battery-1", case: "short", phase: "preparing", group_data: "reading", elapsed_s: 1,
    overdue: false, question: "none", by: "owner", battery: { serial: OLD, brand: "pylontech" }, position: 4, ...change }).filter(([, value]) => value !== undefined)));
}
function accepted(service: BatteryService, order: { id: string; op: string; device?: string }, session = SESSION, device = "battery-1") {
  service.handleResult(parseServiceResult({ kind: "solar_service_result", node_id: "solar-1", timestamp_ms: 6, command_id: order.id, session_id: session, device, op: order.op, accepted: true, refusal: "none" }), "solar-1");
}
const say = (service: BatteryService, change: Record<string, unknown>) => service.handleState(state(change), "solar-1");

it("sends nothing while the option is off", () => {
  const { service, sent } = make(false);
  assert.equal(code(() => service.send("admin", start)), "service_disabled");
  assert.equal(sent.length, 0);
});

it("publishes the order on the service topic, signed or not, and follows the answer", () => {
  const { service, sent, last } = make();
  const order = service.send("admin", start);
  assert.equal(sent[0].topic, "armor/solar/solar-1/service/command");
  assert.deepEqual([last().kind, last().op, last().case, last().session_id, last().by], ["solar_service_command", "start", "short", SESSION, "admin"]);
  assert.equal(code(() => service.send("admin", { ...start, session_id: "d4d4d4d412345678" })), "busy");   // the first one is still waiting
  accepted(service, order);
  assert.deepEqual([service.orders()[0].state, service.orders()[0].op], ["accepted", "start"]);
});

it("makes the session id of a start when none is given, and refuses a wrong one", () => {
  const { service, last } = make();
  const { session_id: _gone, ...without } = start;
  const order = service.send("admin", without);
  assert.match(order.session_id, /^[0-9a-f]{16}$/);
  assert.equal(last().session_id, order.session_id);
  assert.equal(code(() => make().service.send("admin", { ...start, session_id: "nope" })), "invalid_request");
});

it("refuses what the op does not carry, what it lacks, and a group that does not report", () => {
  const { service, sent } = make();
  assert.equal(code(() => service.send("admin", { ...start, expected_minutes: undefined })), "invalid_request");
  assert.equal(code(() => service.send("admin", { ...start, case: "add" })), "invalid_request");             // adding takes no battery
  assert.equal(code(() => service.send("admin", { ...start, case: "swap", battery: undefined })), "invalid_request");
  assert.equal(code(() => service.send("admin", { ...start, to: "removed" })), "invalid_request");            // a step field in a start
  assert.equal(code(() => service.send("admin", { ...start, op: "format" })), "invalid_request");
  assert.equal(code(() => service.send("admin", { ...start, expected_minutes: 0 })), "invalid_request");
  assert.equal(code(() => service.send("admin", { ...start, device: "other" })), "unknown_device");
  assert.equal(code(() => service.send("admin", { node: "solar-1", device: "battery-1", op: "answer", session_id: SESSION, answer: "new_battery" })), "invalid_request");   // a serial goes with it
  assert.equal(sent.length, 0);
});

it("lets only one session at a time in a group, and says who opened it", () => {
  const { service } = make();
  accepted(service, service.send("alice", start));
  say(service, { phase: "preparing", by: "alice" });
  const error = (() => { try { service.send("bob", { ...start, session_id: "d4d4d4d412345678" }); } catch (caught) { return caught as { code: string; busy_by?: string }; } throw new Error("no refusal"); })();
  assert.deepEqual([error.code, error.busy_by], ["busy", "alice"]);
  service.send("bob", { ...start, device: "battery-2", session_id: "d4d4d4d412345678", battery: { serial: NEW } });   // another group is free
});

it("follows the order of the phases and refuses a step out of order or for another session", () => {
  const { service } = make();
  accepted(service, service.send("admin", start));
  say(service, { phase: "preparing" });
  const step = (to: string, session = SESSION) => service.send("admin", { node: "solar-1", device: "battery-1", op: "step", session_id: session, to });
  assert.equal(code(() => step("removed")), "wrong_phase");   // the group is switched off first
  assert.equal(code(() => step("group_off", "e5e5e5e512345678")), "no_session");
  accepted(service, step("group_off"));
  say(service, { phase: "group_off", group_data: "none" });
  accepted(service, step("removed"));
  assert.equal(code(() => service.send("admin", { node: "solar-1", device: "battery-1", op: "close", session_id: "e5e5e5e512345678" })), "no_session");
});

it("keeps the same table of phases as the contract (when the repository is next to this one)", t => {
  const file = path.resolve(import.meta.dirname, "../../ARMOR-COMMON/src/armor_common/service_phases.json");
  if (!fs.existsSync(file)) { assert.ok(!process.env.ARMOR_REQUIRE_SIBLINGS, `${file} is missing`); t.skip("ARMOR-COMMON is not checked out next to this repository"); return; }
  const table = JSON.parse(fs.readFileSync(file, "utf8")) as { transitions: Record<string, string[]> };
  assert.deepEqual(SERVICE_TRANSITIONS, table.transitions);
});

it("a short stop of a module ends with the same module back and the book remembers it", () => {
  const { service } = make();
  accepted(service, service.send("alice", start));
  say(service, { phase: "preparing", by: "alice" });
  assert.deepEqual(service.book().map(entry => [entry.serial, entry.status]), [[OLD, "in_service"]]);
  say(service, { phase: "removed", group_data: "partial", blind_from: 4, elapsed_s: 600 });
  say(service, { phase: "verifying", elapsed_s: 5000 });
  say(service, { phase: "closed", outcome: "reinstated", elapsed_s: 5100, timestamp_ms: 9 });
  const entry = service.book()[0];
  assert.equal(entry.status, "installed");
  assert.deepEqual(entry.events.map(event => event.kind), ["service_start", "reinstated", "service_end"]);
  assert.equal(service.sessions()[0].phase, "closed");
});

it("takes a module away for good: it is retired with its reason and keeps its history", () => {
  const { service } = make();
  accepted(service, service.send("alice", { ...start, case: "long" }));
  say(service, { case: "long", phase: "preparing" });
  say(service, { case: "long", phase: "closed", outcome: "retired", reason: "weak cells", timestamp_ms: 9 });
  const entry = service.book()[0];
  assert.equal(entry.status, "retired");
  assert.equal(entry.events.at(-2)?.reason, "weak cells");
  assert.deepEqual(entry.events.map(event => event.kind), ["service_start", "retired", "service_end"]);
});

it("a swap registers the new module only with the serial the owner confirmed, never by itself", () => {
  const { service } = make();
  accepted(service, service.send("alice", { ...start, case: "swap" }));
  say(service, { case: "swap", phase: "preparing" });
  say(service, { case: "swap", phase: "awaiting_answer", question: "serial_new", modules_seen: [{ n: 4, serial: NEW }] });
  assert.equal(service.book().some(entry => entry.serial === NEW), false);   // seen, not registered
  const answer = service.send("alice", { node: "solar-1", device: "battery-1", op: "answer", session_id: SESSION, answer: "new_battery", serial: NEW, serial_source: "qr" });
  accepted(service, answer);
  say(service, { case: "swap", phase: "closed", outcome: "replaced", reason: "worn out", timestamp_ms: 9 });
  const book = Object.fromEntries(service.book().map(entry => [entry.serial, entry]));
  assert.equal(book[OLD].status, "retired");
  assert.equal(book[NEW].status, "installed");
  assert.equal(book[OLD].events.find(event => event.kind === "replaced_by")?.other_serial, NEW);
  assert.equal(book[NEW].events.find(event => event.kind === "installed")?.other_serial, OLD);
  assert.equal(book[NEW].position, 4);
});

it("an answer the node refused is not remembered, and a closed swap without an answer registers no new module", () => {
  const { service } = make();
  accepted(service, service.send("alice", { ...start, case: "swap" }));
  say(service, { case: "swap", phase: "preparing" });
  const answer = service.send("alice", { node: "solar-1", device: "battery-1", op: "answer", session_id: SESSION, answer: "new_battery", serial: NEW, serial_source: "qr" });
  service.handleResult(parseServiceResult({ kind: "solar_service_result", node_id: "solar-1", timestamp_ms: 6, command_id: answer.id, session_id: SESSION, device: "battery-1", op: "answer", accepted: false, refusal: "wrong_phase" }), "solar-1");
  assert.deepEqual([service.orders()[0].state, service.orders()[0].refusal], ["refused", "wrong_phase"]);
  say(service, { case: "swap", phase: "closed", outcome: "replaced", timestamp_ms: 9 });
  assert.equal(service.book().some(entry => entry.serial === NEW), false);
});

it("adding a module registers it only when the owner said which", () => {
  const { service } = make();
  accepted(service, service.send("alice", { ...start, case: "add", battery: undefined, position: 9 }));
  say(service, { case: "add", phase: "preparing", battery: undefined, position: 9 });
  accepted(service, service.send("alice", { node: "solar-1", device: "battery-1", op: "answer", session_id: SESSION, answer: "new_battery", serial: NEW, serial_source: "qr" }));
  say(service, { case: "add", phase: "closed", outcome: "added", battery: undefined, position: 9, timestamp_ms: 9 });
  assert.deepEqual(service.book().map(entry => [entry.serial, entry.status, entry.position]), [[NEW, "installed", 9]]);
});

it("a cancelled session leaves the module installed and nothing else changes", () => {
  const { service } = make();
  accepted(service, service.send("alice", start));
  say(service, { phase: "preparing" });
  say(service, { phase: "cancelled", timestamp_ms: 9 });
  assert.equal(service.book()[0].status, "installed");
  assert.equal(service.book()[0].events.at(-1)?.reason, "cancelled");
  assert.equal(service.sessions()[0].phase, "cancelled");
});

it("takes the state of a session opened on the node's own screen and ignores a state that came late", () => {
  const { service } = make();
  say(service, { phase: "removed", group_data: "none", timestamp_ms: 20, elapsed_s: 100 });
  say(service, { phase: "group_off", group_data: "none", timestamp_ms: 10, elapsed_s: 50 });
  assert.equal(service.sessions()[0].phase, "removed");
});

it("keeps what the node asked and the overdue flag", () => {
  const { service } = make();
  say(service, { phase: "removed", group_data: "none", overdue: true, question: "overdue" });
  const session = service.sessions()[0];
  assert.deepEqual([session.overdue, session.question, session.group_data], [true, "overdue", "none"]);
});

it("reads only its own topics and coherent messages", () => {
  assert.equal(serviceTopic("armor/solar/solar-1/service/result", "result"), "solar-1");
  assert.equal(serviceTopic("armor/solar/solar-1/service/session", "session"), "solar-1");
  assert.equal(serviceTopic("armor/solar/solar-1/service/command", "result"), undefined);
  assert.equal(serviceTopic("armor/solar/solar-1/service/state", "session"), undefined);   // the state of a device named service
  assert.throws(() => parseServiceResult({ kind: "solar_service_result", node_id: "solar-1", timestamp_ms: 1, command_id: "a1a1a1a112345678", session_id: SESSION, device: "battery-1", op: "start", accepted: true, refusal: "busy" }));
  assert.throws(() => state({ phase: "awaiting_answer" }));        // waits for an answer and asks nothing
  assert.throws(() => state({ phase: "closed" }));                 // closed without an outcome
  assert.throws(() => state({ group_data: "partial" }));           // partly read without where
  assert.throws(() => state({ phase: "group_off", group_data: "reading" }));
});

it("keeps the book in a file that a new server reads again", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "armor-book-"));
  try {
    const file = path.join(dir, "battery-book.json");
    const first = make(true, fileBookStore(file));
    accepted(first.service, first.service.send("alice", { ...start, case: "long" }));
    say(first.service, { case: "long", phase: "preparing" });
    say(first.service, { case: "long", phase: "closed", outcome: "retired", reason: "gone", timestamp_ms: 9 });
    const second = make(true, fileBookStore(file));
    assert.deepEqual(second.service.book().map(entry => [entry.serial, entry.status]), [[OLD, "retired"]]);
    fs.writeFileSync(file, "{ not json");
    assert.deepEqual(make(true, fileBookStore(file)).service.book(), []);   // a damaged file is put aside, not used
    assert.equal(fs.existsSync(`${file}.damaged`), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("gives up on a node that does not answer", () => {
  const { service, later } = make();
  service.send("admin", start);
  later(31_000);
  assert.equal(service.orders()[0].state, "no_answer");
});

it("an operator opens and closes the stops that bring the same battery back, and only an administrator retires one", () => {
  const { service } = make();
  assert.equal(code(() => service.send("olga", { ...start, case: "long" }, "operator")), "administrator_needed");
  assert.equal(code(() => service.send("olga", { ...start, case: "swap" }, "operator")), "administrator_needed");
  accepted(service, service.send("olga", start, "operator"));
  say(service, { phase: "removed", group_data: "none", by: "olga" });
  accepted(service, service.send("olga", { node: "solar-1", device: "battery-1", op: "step", session_id: SESSION, to: "group_on" }, "operator"));
  accepted(service, service.send("olga", { node: "solar-1", device: "battery-1", op: "close", session_id: SESSION }, "operator"));
  assert.equal(code(() => service.send("olga", { node: "solar-1", device: "battery-1", op: "answer", session_id: SESSION, answer: "leave_retired" }, "operator")), "administrator_needed");
  assert.doesNotThrow(() => service.send("admin", { node: "solar-1", device: "battery-1", op: "answer", session_id: SESSION, answer: "leave_retired" }, "admin"));
});

it("an operator cannot move along a session that retires a battery", () => {
  const { service, later } = make();
  accepted(service, service.send("admin", { ...start, case: "swap" }));
  say(service, { case: "swap", phase: "removed", group_data: "none" });
  later(1000);
  assert.equal(code(() => service.send("olga", { node: "solar-1", device: "battery-1", op: "extend", session_id: SESSION, add_minutes: 30 }, "operator")), "administrator_needed");
  assert.doesNotThrow(() => service.send("admin", { node: "solar-1", device: "battery-1", op: "extend", session_id: SESSION, add_minutes: 30 }));
});

it("the new battery is registered only from its code read with a camera", () => {
  const { service, last } = make();
  accepted(service, service.send("alice", { ...start, case: "swap" }));
  say(service, { case: "swap", phase: "awaiting_answer", question: "serial_new", modules_seen: [{ n: 4, serial: NEW }] });
  const typed = { node: "solar-1", device: "battery-1", op: "answer", session_id: SESSION, answer: "new_battery", serial: NEW };
  assert.equal(code(() => service.send("alice", typed)), "qr_required");
  assert.equal(code(() => service.send("alice", { ...typed, serial_source: "typed" })), "qr_required");
  assert.equal(code(() => service.send("alice", { ...typed, answer: "missing_battery", serial: undefined, serial_source: "qr" })), "invalid_request");
  service.send("alice", { ...typed, serial_source: "qr" });
  assert.equal(last().serial_source, "qr");
});

it("a difference of voltage over 500 mV is marked and only warns; the time past is told for the screens", () => {
  const { service } = make();
  assert.equal(service.maxVoltageDeltaMv, 500);
  say(service, { phase: "awaiting_answer", question: "voltage_mismatch", voltage_delta_mv: 620, overdue: true, expected_s: 600, elapsed_s: 4200 });
  const session = service.sessions()[0];
  assert.deepEqual([session.voltage_over, session.overdue_s], [true, 3600]);
  say(service, { phase: "awaiting_answer", question: "voltage_mismatch", voltage_delta_mv: 120, timestamp_ms: 9 });
  assert.equal(service.sessions()[0].voltage_over, false);
});

it("the voltage threshold comes from the settings", () => {
  const service = new BatteryService({ enabled: () => true, known: () => true, publish: () => undefined, audit: { record: () => undefined }, maxVoltageDeltaMv: 300 });
  service.handleState(state({ voltage_delta_mv: 350, question: "voltage_mismatch", phase: "awaiting_answer" }), "solar-1");
  assert.equal(service.sessions()[0].voltage_over, true);
});

it("a session of the screen with no network is taken when the node speaks again, with the new module it saw, and is marked as reconciled", () => {
  const { service } = make();
  say(service, { case: "swap", phase: "closed", outcome: "replaced", origin: "screen", group_data: "reading", modules_expected: [OLD], modules_seen: [{ n: 4, serial: NEW }], reason: "worn" });
  const [session] = service.sessions();
  assert.deepEqual([session.reconciled, session.origin, session.outcome], [true, "screen", "replaced"]);
  assert.equal(service.book().find(entry => entry.serial === OLD)?.status, "retired");
  assert.equal(service.book().find(entry => entry.serial === NEW)?.status, "installed");
});

it("knows which groups of a node have a session open, only while the mode is on", () => {
  const { service } = make();
  say(service, { phase: "removed", group_data: "none" });
  assert.deepEqual(service.openDevices("solar-1"), ["battery-1"]);
  assert.deepEqual(service.openDevices("solar-2"), []);
  assert.notEqual(service.openSession("solar-1", "battery-1"), undefined);
  say(service, { phase: "closed", outcome: "reinstated", timestamp_ms: 9 });
  assert.deepEqual(service.openDevices("solar-1"), []);
  assert.deepEqual(make(false).service.openDevices("solar-1"), []);
});

it("a session says which module it is about and where its history is", () => {
  const { service } = make();
  accepted(service, service.send("alice", start));
  say(service, { phase: "removed", group_data: "none" });
  assert.deepEqual([service.sessions()[0].battery, service.sessions()[0].book], [OLD, `/api/v1/solar/batteries?serial=${OLD}`]);
});

const SYN = "SYN-ANT-01";
const OUTID = "a1a1a1a1a1a1a1a1";
const INID = "b2b2b2b2b2b2b2b2";
const answerNew = (service: BatteryService, serial: string, session = SESSION, by = "alice") => service.send(by, { node: "solar-1", device: "battery-1", op: "answer", session_id: session, answer: "new_battery", serial, serial_source: "qr" });

it("a key the owner made up for a battery with no serial carries the flag, and a real serial cannot take the reserved prefix", () => {
  const { service, last } = make();
  accepted(service, service.send("alice", { ...start, battery: { serial: SYN, brand: "ant" } }));
  assert.deepEqual(last().battery, { serial: SYN, brand: "ant", synthetic: true });   // the server fills the flag
  say(service, { phase: "preparing", battery: { serial: SYN, brand: "ant", synthetic: true } });
  assert.equal(service.book().find(entry => entry.serial === SYN)?.synthetic, true);
  assert.equal(service.sessions()[0].synthetic, true);
  assert.equal(service.book().find(entry => entry.serial === SYN)?.status, "in_service");
  const fresh = make().service;
  assert.equal(code(() => fresh.send("alice", { ...start, battery: { serial: "syn-ant-01" } })), "invalid_request");          // the prefix in lowercase
  assert.equal(code(() => fresh.send("alice", { ...start, battery: { serial: "SYN-" } })), "invalid_request");               // nothing after it
  assert.equal(code(() => fresh.send("alice", { ...start, battery: { serial: OLD, synthetic: true } })), "invalid_request");  // a real serial that says it is a key
  assert.equal(code(() => fresh.send("alice", { ...start, battery: { serial: OLD, synthetic: false } })), "invalid_request");
  assert.equal(code(() => fresh.send("alice", { ...start, battery: { serial: "a:b" } })), "invalid_request");
  assert.equal(code(() => fresh.send("alice", { ...start, case: "swap", battery: { serial: OLD } })), "none");
  assert.equal(code(() => make().service.send("alice", { node: "solar-1", device: "battery-1", op: "answer", session_id: SESSION, answer: "new_battery", serial: "Syn-9", serial_source: "qr" })), "invalid_request");
});

it("the new battery with a key of the owner is registered like any other, flagged in the book", () => {
  const { service } = make();
  accepted(service, service.send("alice", { ...start, case: "swap" }));
  say(service, { case: "swap", phase: "awaiting_answer", question: "serial_new", modules_seen: [{ n: 4, serial: "SYN-CAN-2", synthetic: true }] });
  accepted(service, answerNew(service, "SYN-CAN-2"));
  say(service, { case: "swap", phase: "closed", outcome: "replaced", timestamp_ms: 9 });
  const entry = service.book().find(item => item.serial === "SYN-CAN-2");
  assert.deepEqual([entry?.status, entry?.synthetic], ["installed", true]);
  assert.equal(service.book().find(item => item.serial === OLD)?.synthetic, undefined);
  assert.throws(() => state({ modules_seen: [{ n: 1, serial: "SYN-CAN-2" }] }));                                           // a key that does not say it is one
  assert.throws(() => state({ modules_seen: [{ n: 1, serial: OLD, synthetic: true }] }));                                  // a real serial that says it is
  assert.throws(() => state({ modules_expected: ["syn-1"] }));
});

it("two batteries with the same serial are a conflict: it is said and none is registered", () => {
  const { service } = make();
  accepted(service, service.send("alice", { ...start, case: "swap" }));
  say(service, { case: "swap", phase: "removed", group_data: "none" });
  // the node sees the same serial twice and asks
  say(service, { case: "swap", phase: "awaiting_answer", question: "serial_conflict", timestamp_ms: 7, modules_seen: [{ n: 2, serial: NEW }, { n: 5, serial: NEW }] });
  assert.deepEqual(service.sessions()[0].serial_conflict, [NEW]);
  assert.equal(service.book().some(entry => entry.serial === NEW), false);
  assert.throws(() => state({ phase: "verifying", modules_seen: [{ n: 2, serial: NEW }, { n: 5, serial: NEW }] }));                                       // two modules and no question
  assert.throws(() => state({ phase: "closed", outcome: "reinstated", question: "none", modules_seen: [{ n: 2, serial: NEW }, { n: 5, serial: NEW }] }));  // closed over a serial seen twice
  assert.doesNotThrow(() => state({ phase: "cancelled", modules_seen: [{ n: 2, serial: NEW }, { n: 5, serial: NEW }] }));
});

it("a serial that is already in the book or in another open session is refused and nothing is registered", () => {
  const { service } = make();
  accepted(service, service.send("alice", start));                                    // OLD is in service in battery-1
  say(service, { phase: "preparing" });
  // another group asks to take the same serial as its new battery, or to start a session about it
  accepted(service, service.send("bob", { ...start, device: "battery-2", session_id: "d4d4d4d412345678", case: "swap", battery: { serial: NEW } }), "d4d4d4d412345678", "battery-2");
  service.handleState(state({ device: "battery-2", session_id: "d4d4d4d412345678", case: "swap", phase: "preparing", battery: { serial: NEW } }), "solar-1");
  const again = (serial: string, device: string, session: string) => service.send("bob", { node: "solar-1", device, op: "answer", session_id: session, answer: "new_battery", serial, serial_source: "qr" });
  assert.equal(code(() => again(OLD, "battery-2", "d4d4d4d412345678")), "serial_conflict");   // in the book, in service in the other group
  assert.equal(code(() => again(NEW, "battery-2", "d4d4d4d412345678")), "serial_conflict");   // the module the same session takes out
  // a start about a serial that the book keeps somewhere else
  say(service, { phase: "closed", outcome: "reinstated", timestamp_ms: 9 });
  service.handleState(state({ device: "battery-2", session_id: "d4d4d4d412345678", case: "swap", phase: "cancelled", battery: { serial: NEW }, timestamp_ms: 9 }), "solar-1");
  assert.equal(code(() => service.send("bob", { ...start, device: "battery-2", session_id: "e5e5e5e512345678", battery: { serial: OLD } })), "serial_conflict");   // OLD is installed in battery-1
  assert.equal(code(() => service.send("bob", { ...start, device: "battery-1", session_id: "e5e5e5e512345678", battery: { serial: OLD } })), "none");          // its own place
});

it("a serial that two sessions want at the same time is a conflict for the second", () => {
  const { service } = make();
  accepted(service, service.send("alice", start));
  say(service, { phase: "preparing" });
  assert.equal(code(() => service.send("bob", { ...start, device: "battery-2", session_id: "d4d4d4d412345678" })), "serial_conflict");
});

it("the node says a serial that the book has elsewhere: it is marked and the new module is not registered", () => {
  const { service } = make();
  accepted(service, service.send("alice", start));
  say(service, { phase: "closed", outcome: "reinstated", timestamp_ms: 9 });                       // OLD is installed in battery-1
  service.handleState(state({ device: "battery-2", session_id: "d4d4d4d412345678", case: "add", phase: "closed", outcome: "added", battery: undefined, origin: "screen",
    modules_expected: [], modules_seen: [{ n: 3, serial: OLD }], timestamp_ms: 20 }), "solar-1");
  const session = service.sessions().find(item => item.device === "battery-2");
  assert.deepEqual(session?.serial_conflict, [OLD]);
  assert.equal(service.book().filter(entry => entry.serial === OLD).length, 1);
  assert.equal(service.book().find(entry => entry.serial === OLD)?.device, "battery-1");
});

function moveOut(service: BatteryService, extra: Record<string, unknown> = {}) {
  const order = service.send("admin", { ...start, session_id: OUTID, case: "move_out", position: 3, ...extra });
  accepted(service, order, OUTID);
  say(service, { session_id: OUTID, case: "move_out", phase: "preparing", position: 3 });
  return order;
}
function moveIn(service: BatteryService, extra: Record<string, unknown> = {}) {
  const order = service.send("admin", { ...start, device: "battery-2", session_id: INID, case: "move_in", link_session_id: OUTID, position: 5, ...extra });
  service.handleResult(parseServiceResult({ kind: "solar_service_result", node_id: "solar-1", timestamp_ms: 6, command_id: order.id, session_id: INID, device: "battery-2", op: "start", accepted: true, refusal: "none" }), "solar-1");
  service.handleState(state({ device: "battery-2", session_id: INID, case: "move_in", phase: "preparing", position: 5, link_session_id: OUTID }), "solar-1");
  return order;
}
const finish = (service: BatteryService, session: string, device: string, kase: string, outcome: string, at: number, link?: string, extra: Record<string, unknown> = {}) =>
  service.handleState(state({ device, session_id: session, case: kase, phase: "closed", outcome, timestamp_ms: at, ...(link ? { link_session_id: link } : {}), ...extra }), "solar-1");

it("moving a battery is two linked sessions and the book follows the serial from one group to the other", () => {
  const { service, sent } = make();
  moveOut(service);
  assert.equal(JSON.parse(sent[0].payload).case, "move_out");
  finish(service, OUTID, "battery-1", "move_out", "moved_out", 10);
  let entry = service.book().find(item => item.serial === OLD)!;
  assert.deepEqual([entry.status, entry.node, entry.device], ["in_transit", "solar-1", "battery-1"]);       // on its way: nowhere else yet
  assert.equal(service.sessions().find(item => item.session_id === OUTID)?.link_warning, "no_partner");     // the battery left and nobody took it in
  moveIn(service);
  assert.equal(JSON.parse(sent[1].payload).link_session_id, OUTID);
  assert.equal(service.book().find(item => item.serial === OLD)?.status, "in_transit");                      // starting the arrival changes nothing yet
  assert.equal(service.sessions().find(item => item.session_id === OUTID)?.link_session_id, INID);
  finish(service, INID, "battery-2", "move_in", "moved_in", 20, OUTID);
  entry = service.book().find(item => item.serial === OLD)!;
  assert.deepEqual([entry.status, entry.device, entry.position], ["installed", "battery-2", 5]);
  const moved = entry.events.find(event => event.kind === "moved");
  assert.deepEqual([moved?.device, moved?.from_device, moved?.from_node, moved?.link_session_id], ["battery-2", "battery-1", "solar-1", OUTID]);
  assert.equal(service.sessions().find(item => item.session_id === OUTID)?.link_warning, undefined);
});

it("a move in names a move out that exists, is not given up and is about the same battery", () => {
  const { service } = make();
  const arrive = (extra: Record<string, unknown>) => service.send("admin", { ...start, device: "battery-2", session_id: INID, case: "move_in", link_session_id: OUTID, ...extra });
  assert.equal(code(() => arrive({})), "link_unknown");
  assert.equal(code(() => arrive({ link_session_id: undefined })), "invalid_request");                       // a move in without its move out
  assert.equal(code(() => service.send("admin", { ...start, link_session_id: OUTID })), "invalid_request");   // a link in a short stop
  assert.equal(code(() => service.send("admin", { ...start, case: "move_in", session_id: INID, link_session_id: INID })), "invalid_request");   // to itself
  moveOut(service);
  assert.equal(code(() => arrive({ battery: { serial: NEW } })), "link_mismatch");                           // another battery
  finish(service, OUTID, "battery-1", "move_out", "reinstated", 10);                                          // the battery came back: nothing moved
  assert.equal(code(() => arrive({})), "link_mismatch");
});

it("a move in is not closed while its move out is open, and a move out is not cancelled while its move in is open", () => {
  const { service } = make();
  moveOut(service);
  moveIn(service);
  const order = (op: string, device: string, session: string) => service.send("admin", { node: "solar-1", device, op, session_id: session });
  assert.equal(code(() => order("close", "battery-2", INID)), "link_open");
  finish(service, OUTID, "battery-1", "move_out", "moved_out", 10);
  assert.equal(code(() => order("close", "battery-2", INID)), "none");
  const other = make();
  moveOut(other.service);
  moveIn(other.service);
  assert.equal(code(() => other.service.send("admin", { node: "solar-1", device: "battery-1", op: "cancel", session_id: OUTID })), "link_open");
});

it("a move that is given up half way leaves the battery in transit and says so", () => {
  const { service } = make();
  moveOut(service);
  finish(service, OUTID, "battery-1", "move_out", "moved_out", 10);
  moveIn(service);
  service.handleState(state({ device: "battery-2", session_id: INID, case: "move_in", phase: "cancelled", timestamp_ms: 30, link_session_id: OUTID }), "solar-1");
  assert.equal(service.book().find(item => item.serial === OLD)?.status, "in_transit");                      // not "installed" in the group it never reached
  assert.equal(service.sessions().find(item => item.session_id === OUTID)?.link_warning, "partner_cancelled");
});

it("a move that is cancelled before the battery left puts it back", () => {
  const { service } = make();
  moveOut(service);
  service.handleState(state({ case: "move_out", session_id: OUTID, phase: "cancelled", timestamp_ms: 12 }), "solar-1");
  assert.equal(service.book().find(item => item.serial === OLD)?.status, "installed");
});

it("an operator cannot start or end a move", () => {
  const { service } = make();
  assert.equal(code(() => service.send("olga", { ...start, case: "move_out" }, "operator")), "administrator_needed");
  moveOut(service);
  assert.equal(code(() => service.send("olga", { node: "solar-1", device: "battery-1", op: "cancel", session_id: OUTID }, "operator")), "administrator_needed");
});

it("a restarted server still knows the two halves of a move from the book", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "armor-book-"));
  try {
    const file = path.join(dir, "battery-book.json");
    const first = make(true, fileBookStore(file));
    moveOut(first.service);
    finish(first.service, OUTID, "battery-1", "move_out", "moved_out", 10);
    const second = make(true, fileBookStore(file));
    assert.equal(second.service.book()[0].status, "in_transit");
    moveIn(second.service);   // the arrival names the move out the first server saw
    finish(second.service, INID, "battery-2", "move_in", "moved_in", 20, OUTID);
    assert.deepEqual(second.service.book().map(entry => [entry.serial, entry.status, entry.device]), [[OLD, "installed", "battery-2"]]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("the list of sessions carries the module, its position, the serials, the voltage difference and the warnings", () => {
  const { service } = make();
  accepted(service, service.send("alice", start));
  say(service, { phase: "verifying", group_data: "reading", position: 4, master_involved: true, bridge: true, modules_expected: [OLD, NEW], modules_seen: [{ n: 1, serial: OLD }, { n: 2, serial: NEW }],
    voltage_delta_mv: 620, warnings: ["master_removal", "power_cycle_required"], overdue: false, expected_s: 5400, elapsed_s: 100 });
  const [session] = service.sessions();
  assert.deepEqual([session.battery, session.position, session.modules_expected, session.modules_seen, session.voltage_delta_mv, session.voltage_over, session.warnings, session.master_involved, session.bridge],
    [OLD, 4, [OLD, NEW], [{ n: 1, serial: OLD }, { n: 2, serial: NEW }], 620, true, ["master_removal", "power_cycle_required"], true, true]);
});

it("a refusal because the group is busy says who is in the way, whether a session or an order is", () => {
  const { service } = make();
  const caught = (run: () => unknown): { code: string; busy_by?: string } => { try { run(); } catch (error) { return error as { code: string; busy_by?: string }; } throw new Error("no refusal"); };
  service.send("alice", start);                                                                                 // an order of alice is waiting
  assert.deepEqual([caught(() => service.send("bob", { ...start, session_id: "d4d4d4d412345678" })).code, caught(() => service.send("bob", { ...start, session_id: "d4d4d4d412345678" })).busy_by], ["busy", "alice"]);
  const second = make();
  say(second.service, { phase: "removed", group_data: "none", by: undefined });                                  // a session opened on the screen of the node that names nobody
  const error = caught(() => second.service.send("bob", { ...start, session_id: "d4d4d4d412345678" }));
  assert.deepEqual([error.code, error.busy_by], ["busy", ""]);
});
