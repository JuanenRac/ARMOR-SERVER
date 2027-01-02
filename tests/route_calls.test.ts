// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// The routes that only their guards had been checked on are called here on the real server: a call that does what the route is for, and one that is refused.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { SECRETS, startServer, studioCookie } from "./helpers.js";

async function bench() {
  const running = await startServer();
  const cookie = await studioCookie(running.base);
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { cookie }) => {
    const response = await fetch(`${running.base}${route}`, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
  };
  return { running, call };
}

test("the saved versions of every design are listed, read, deleted one by one and all together", async () => {
  const { running, call } = await bench();
  try {
    for (const [prefix, key] of [["/api/v1/site", "site"], ["/api/v1/electrical/design", "electrical"], ["/api/v1/alarm/design", "alarm_design"], ["/api/v1/network/design", "network"], ["/api/v1/solar/design", "solar_design"]]) {
      // a version is kept at most every few minutes, or when a save removes a large part of the design: these saves shrink it twice
      for (let revision = 0; revision < 4; revision += 1) {
        const elements = Array.from({ length: revision % 2 === 0 ? 12 : 1 }, (_, index) => ({ id: `item-${index}` }));
        const saved = await call("PUT", prefix, { revision, [key]: { elements, buildings: elements } });
        assert.equal(saved.status, 200, `${prefix}: ${JSON.stringify(saved.body)}`);
      }
      const { versions } = (await call("GET", `${prefix}/versions`)).body as { versions: Array<{ id?: string; revision?: number }> };
      assert.ok(versions.length >= 2, `${prefix}: ${versions.length} versions`);
      const id = String(versions[0].id ?? versions[0].revision);
      assert.equal((await call("GET", `${prefix}/versions/${id}`)).status, 200, prefix);
      assert.equal((await call("GET", `${prefix}/versions/no-such`)).status, 404, prefix);
      assert.equal((await call("DELETE", `${prefix}/versions/${id}`, undefined, {})).status, 401, prefix);
      assert.equal((await call("DELETE", `${prefix}/versions/${id}`)).status, 204, prefix);
      assert.equal((await call("DELETE", `${prefix}/versions/${id}`)).status, 404, prefix);
      assert.equal((await call("DELETE", `${prefix}/versions`)).body.removed, versions.length - 1, prefix);
      assert.deepEqual((await call("GET", `${prefix}/versions`)).body.versions, [], prefix);
    }
  } finally { await running.stop(); }
});

test("the connection settings are read and saved by an administrator, and a wrong port is refused", async () => {
  const { running, call } = await bench();
  try {
    const before = await call("GET", "/api/v1/system/connection");
    assert.equal(before.status, 200);
    assert.equal(before.body.restart_required, false);
    assert.equal((await call("PUT", "/api/v1/system/connection", { port: 70_000 })).status, 400);
    const saved = await call("PUT", "/api/v1/system/connection", { port: 18_123 });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual([saved.body.saved.port, saved.body.restart_required], [18_123, true]);
    assert.equal((await call("PUT", "/api/v1/system/connection", { port: 18_124 }, {})).status, 401);
  } finally { await running.stop(); }
});

test("battery port settings, the record of alarms and another person's second factor answer an administrator and nobody else", async () => {
  const { running, call } = await bench();
  try {
    const orders = await call("GET", "/api/v1/solar/port-settings");
    assert.equal(orders.status, 200);
    assert.deepEqual(orders.body.orders, []);
    const order = await call("POST", "/api/v1/solar/port-settings", {});
    assert.ok(order.status >= 400 && order.status < 500 && order.status !== 401, `an empty order is refused, not carried out: ${order.status}`);
    assert.equal((await call("POST", "/api/v1/solar/port-settings", {}, {})).status, 401);

    const alarms = running.app.context.alarms;
    const raised = alarms.raise("sweep", { source: { type: "network", id: "n" }, severity: "warning", code: "network_port_opened" })!;
    alarms.acknowledge(raised.id, "admin");
    assert.equal((await call("DELETE", "/api/v1/alarms", undefined, {})).status, 401);
    assert.deepEqual((await call("DELETE", "/api/v1/alarms")).body, { deleted: 1 });

    const made = await call("POST", "/api/v1/users", { username: "other", password: "a-long-password-123", role: "operator" });
    assert.equal(made.status, 201);
    assert.equal((await call("DELETE", `/api/v1/users/${made.body.id}/totp`, undefined, {})).status, 401);
    assert.equal((await call("DELETE", `/api/v1/users/${made.body.id}/totp`)).status, 204);
    assert.equal((await call("DELETE", "/api/v1/users/no-such/totp")).status, 404);

    assert.equal((await call("GET", "/api/v1/admin/firmware/store")).status, 200);
    assert.equal((await call("GET", "/api/v1/admin/firmware/store", undefined, {})).status, 401);
  } finally { await running.stop(); }
});

const vectors = path.resolve(import.meta.dirname, "..", "..", "ARMOR-COMMON", "conformance", "solar_battery.json");

test("the cells seen today of a battery are forgotten when asked, and an unknown battery says so", { skip: fs.existsSync(vectors) ? false : "ARMOR-COMMON is not checked out next to this repository" }, async () => {
  const { running, call } = await bench();
  try {
    assert.equal((await call("POST", "/api/v1/solar/devices/nobody/none/day-cells/reset")).status, 404);
    const all = (JSON.parse(fs.readFileSync(vectors, "utf8")) as { vectors: Array<{ valid: boolean; payload: any }> }).vectors;
    const reading = all.find(vector => vector.valid && JSON.stringify(vector.payload).includes("cells_v"));
    assert.ok(reading, "a valid reading with cells");
    const payload = { ...reading.payload, timestamp_ms: Date.now() };
    const taken = await call("POST", "/api/v1/solar", payload, { Authorization: `Bearer ${SECRETS.ARMOR_INGEST_TOKEN}` });
    assert.ok(taken.status < 300, JSON.stringify(taken.body));
    const route = `/api/v1/solar/devices/${payload.node_id}/${payload.device}/day-cells/reset`;
    assert.equal((await call("POST", route, undefined, {})).status, 401);
    assert.deepEqual((await call("POST", route)).body, { reset: true });
  } finally { await running.stop(); }
});
