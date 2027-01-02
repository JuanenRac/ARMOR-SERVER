// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// The HTTP routes that order something of a battery, as a client meets them: the battery service mode, the book of batteries by serial number and the firmware campaigns.
// Who is refused (nobody signed in, a service token, an administrator without a fresh proof), what is answered when the option is off or the broker is away, and that
// nothing is published by a refused request. No node exists here: what would be published is kept in a list.
import assert from "node:assert/strict";
import test from "node:test";
import type { SolarBattery } from "../src/solar.js";
import { SECRETS, startServer, studioCookie, type Running } from "./helpers.js";

const pack = (): SolarBattery => ({ kind: "battery", node_id: "solar-1", device: "battery-1", timestamp_ms: 1, modules: 1, voltage_v: 51, current_a: 0, stack: [{ n: 1, present: true }] }) as SolarBattery;
const start = { node: "solar-1", device: "battery-1", op: "start", case: "short", expected_minutes: 90, battery: { serial: "PPTBH01234567" } };
const operator = { Authorization: `Bearer ${SECRETS.ARMOR_OPERATOR_TOKEN}` };
const id = "0123456789abcdef";

async function asAdmin(running: Running) {
  const cookie = await studioCookie(running.base);
  const send = async (method: string, url: string, body?: unknown, headers: Record<string, string> = { cookie }) => {
    const response = await fetch(`${running.base}${url}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const proof = async () => assert.equal((await send("POST", "/api/v1/studio/elevate", { password: SECRETS.ARMOR_STUDIO_PASSWORD })).status, 200);
  return { send, proof };
}

test("nobody signed in reaches neither the service mode, nor the book, nor a campaign", async () => {
  const running = await startServer({ ARMOR_BATTERY_WRITE: "1" });
  try {
    const calls: Array<[string, string]> = [["GET", "/api/v1/solar/service"], ["POST", "/api/v1/solar/service"], ["GET", "/api/v1/solar/batteries"], ["GET", "/api/v1/solar/battery-campaigns"], ["POST", "/api/v1/solar/battery-campaigns"],
      ...["check", "execute", "retry", "cancel", "finish"].map((step): [string, string] => ["POST", `/api/v1/solar/battery-campaigns/${id}/${step}`])];
    for (const [method, url] of calls) assert.equal((await fetch(`${running.base}${url}`, { method })).status, 401, `${method} ${url}`);
    // the operator token is a program's: it reads the service mode, and it is not an administrator for a campaign
    for (const [method, url] of calls.filter(call => call[1].includes("campaigns"))) assert.equal((await fetch(`${running.base}${url}`, { method, headers: operator })).status, 401, `${method} ${url}`);
  } finally { await running.stop(); }
});

test("an order of the service mode needs a fresh proof, even from inside the house, and the option", async () => {
  const running = await startServer();
  try {
    const published: string[] = [];
    running.app.context.controlLink.publish = topic => { published.push(topic); };
    running.app.context.solar.ingest(pack());
    const { send, proof } = await asAdmin(running);
    const byProgram = await send("POST", "/api/v1/solar/service", start, operator);
    assert.deepEqual([byProgram.status, byProgram.body.code], [403, "elevation_required"]);     // a token has no way to prove anything
    const noProof = await send("POST", "/api/v1/solar/service", start);
    assert.deepEqual([noProof.status, noProof.body.code], [403, "elevation_required"]);
    await proof();
    const off = await send("POST", "/api/v1/solar/service", start);
    assert.deepEqual([off.status, off.body.code, off.body.busy_by], [403, "service_disabled", undefined]);
    const status = await send("GET", "/api/v1/solar/service", undefined, operator);
    assert.deepEqual([status.status, status.body.enabled, status.body.sessions, status.body.orders], [200, false, [], []]);
    assert.deepEqual(status.body.settings, { max_voltage_delta_mv: 500, reminder_minutes: 60, reminder_on: "screen" });
    assert.deepEqual(published, []);
  } finally { await running.stop(); }
});

test("with the option on: a broker that is away, an accepted order, a second one while it waits, and requests that are not one", async () => {
  const running = await startServer();
  try {
    running.app.context.solar.ingest(pack());
    const { send, proof } = await asAdmin(running);
    await proof();
    assert.equal((await send("PUT", "/api/v1/security/settings", { "solar.service": true })).status, 200);

    const away = await send("POST", "/api/v1/solar/service", start);
    assert.deepEqual([away.status, away.body.code], [503, "mqtt_unavailable"]);
    assert.deepEqual((await send("GET", "/api/v1/solar/service")).body.orders, [], "an order that did not leave is not waiting");

    const published: Array<{ topic: string; payload: Record<string, any> }> = [];
    running.app.context.controlLink.publish = (topic, payload) => { published.push({ topic, payload: JSON.parse(payload) as Record<string, any> }); };
    // a body that is not an object, not JSON at all, or names a group that does not report
    for (const body of [[1, 2], {}]) {
      const refused = await send("POST", "/api/v1/solar/service", body);
      assert.deepEqual([refused.status, refused.body.code], [400, "invalid_request"], JSON.stringify(body));
    }
    const asText = await send("POST", "/api/v1/solar/service", "start", { cookie: await studioCookie(running.base), "Content-Type": "text/plain" });
    assert.notEqual(asText.status, 202);
    const unknown = await send("POST", "/api/v1/solar/service", { ...start, device: "battery-9" });
    assert.deepEqual([unknown.status, unknown.body.code], [404, "unknown_device"]);
    assert.equal(published.length, 0);

    const sent = await send("POST", "/api/v1/solar/service", start);
    assert.deepEqual([sent.status, sent.body.state, sent.body.op, sent.body.by], [202, "waiting", "start", SECRETS.ARMOR_STUDIO_USERNAME]);
    assert.deepEqual([published[0].topic, published[0].payload.by], ["armor/solar/solar-1/service/command", SECRETS.ARMOR_STUDIO_USERNAME]);
    const again = await send("POST", "/api/v1/solar/service", start);
    assert.deepEqual([again.status, again.body.code, again.body.busy_by], [409, "busy", SECRETS.ARMOR_STUDIO_USERNAME]);
    assert.equal(published.length, 1);

    const book = await send("GET", "/api/v1/solar/batteries", undefined, operator);
    assert.equal(book.status, 200);
    assert.ok(Array.isArray(book.body.batteries));
    assert.deepEqual((await send("GET", "/api/v1/solar/batteries?serial=NOBODY", undefined, operator)).body.batteries, []);

    // a failure that is not a refusal says nothing of what broke
    running.app.context.batteryService.send = () => { throw new Error("a path of the server"); };
    const broken = await send("POST", "/api/v1/solar/service", start);
    assert.deepEqual([broken.status, broken.body], [500, { error: "internal error", code: "internal_error" }]);
  } finally { await running.stop(); }
});

test("orders of the service mode are limited per minute", async () => {
  const running = await startServer();
  try {
    const { send, proof } = await asAdmin(running);
    await proof();
    const statuses: number[] = [];
    for (let turn = 0; turn < 31; turn += 1) statuses.push((await send("POST", "/api/v1/solar/service", start)).status);
    assert.deepEqual([statuses.filter(status => status === 403).length, statuses[30]], [30, 429]);   // 403: the option is off
  } finally { await running.stop(); }
});

test("a campaign route asks for the proof where something is sent, and refuses an id that is not one", async () => {
  const running = await startServer({ ARMOR_BATTERY_WRITE: "1" });
  try {
    const { send, proof } = await asAdmin(running);
    for (const url of ["/api/v1/solar/battery-campaigns", ...["check", "execute", "retry"].map(step => `/api/v1/solar/battery-campaigns/${id}/${step}`)]) {
      const refused = await send("POST", url, {});
      assert.deepEqual([refused.status, refused.body.code], [403, "elevation_required"], url);
    }
    // giving a campaign up or closing it sends nothing new to a battery: no proof is asked
    for (const step of ["cancel", "finish"]) {
      const answer = await send("POST", `/api/v1/solar/battery-campaigns/${id}/${step}`, {});
      assert.deepEqual([answer.status, answer.body.code], [404, "unknown_campaign"], step);
    }
    await proof();
    for (const step of ["check", "execute", "retry", "cancel", "finish"]) {
      const answer = await send("POST", `/api/v1/solar/battery-campaigns/NOT-AN-ID/${step}`, {});
      assert.deepEqual([answer.status, answer.body.code], [404, "unknown_campaign"], step);
    }
    for (const step of ["execute", "cancel", "restore"]) {
      const answer = await send("POST", `/api/v1/solar/battery-ops/NOT-AN-ID/${step}`, {});
      assert.deepEqual([answer.status, answer.body.code], [404, "unknown_operation"], step);
    }
  } finally { await running.stop(); }
});

test("while sending firmware is blocked no campaign starts or moves, and with writing off none either", async () => {
  for (const [environment, expected] of [[{ ARMOR_BATTERY_WRITE: "1" }, [409, "disabled"]], [{}, [403, "battery_write_disabled"]]] as const) {
    const running = await startServer({ ...environment });
    try {
      const published: string[] = [];
      running.app.context.batteryLink.publish = topic => { published.push(topic); };
      const { send, proof } = await asAdmin(running);
      await proof();
      for (const url of ["/api/v1/solar/battery-campaigns", ...["check", "execute", "retry"].map(step => `/api/v1/solar/battery-campaigns/${id}/${step}`)]) {
        const answer = await send("POST", url, { node: "solar-1", port: 2, device: "battery-1", image_id: id, serial: "PPTBH01234567" });
        assert.deepEqual([answer.status, answer.body.code], expected, url);
      }
      const list = await send("GET", "/api/v1/solar/battery-campaigns");
      assert.deepEqual([list.status, list.body.enabled, list.body.campaigns], [200, "ARMOR_BATTERY_WRITE" in environment, []]);
      assert.deepEqual(published, []);
    } finally { await running.stop(); }
  }
});
