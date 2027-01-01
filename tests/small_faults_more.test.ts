// More small faults: the schedules of the house's own time, a refused push pass, kept battery events, a live picture that cannot start and a sign-in that waits while the account changes.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { AutomationEngine } from "../src/automations.js";
import { fcmChannel, FcmDevices } from "../src/push_fcm.js";
import { SolarEventLog } from "../src/solar_events.js";
import { startServer, studioCookie, tempDir } from "./helpers.js";

test("a schedule of an automation runs at the time of the house (ARMOR_TZ), not the one of the machine", () => {
  const before = process.env.ARMOR_TZ;
  process.env.ARMOR_TZ = "Asia/Tokyo";
  try {
    const engine = new AutomationEngine({ file: path.join(tempDir(), "automations.json"), mode: () => "armed", scheduling: () => true, now: () => new Date("2026-03-03T06:00:00Z"), run: async () => undefined });
    engine.create({ name: "evening light", trigger: { type: "schedule", at: "15:00" }, actions: [{ type: "notify" }] } as never);
    assert.equal(engine.tick(), 1);
  } finally { process.env.ARMOR_TZ = before; }
});

test("a pass the push service refuses is asked for again", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const account = { project_id: "armor-test-1", client_email: "a@b.example", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), token_uri: "https://oauth2.example/token" };
  const devices = new FcmDevices(path.join(tempDir(), "fcm.json"));
  devices.add("t".repeat(140));
  let passes = 0;
  const fetchImpl = (async (url: string | URL | Request) => String(url) === account.token_uri
    ? new Response(JSON.stringify({ access_token: `pass-${++passes}`, expires_in: 3600 }), { status: 200 })
    : new Response("{}", { status: passes === 1 ? 401 : 200 })) as unknown as typeof fetch;
  const channel = fcmChannel({ account: account as never, devices, fetchImpl, now: () => 5_000_000 });
  const message = { event: "alarm.raised", severity: "critical" } as never;
  await channel.deliver(message, "Door open", "en", AbortSignal.timeout(5000));
  const second = await channel.deliver(message, "Door open", "en", AbortSignal.timeout(5000));
  assert.deepEqual([passes, second.ok], [2, true]);
});

test("the events of module 17 to 32 of a battery are read back after a restart", () => {
  const log = new SolarEventLog();
  log.import({ "solar-1/pack-1": [{ n: 32, seen_at: 1, event: { index: 1, time: "now" } }] });
  assert.equal(log.list("solar-1/pack-1").length, 1);
});

test("a live picture that cannot start answers its error as JSON", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const { context } = running.app;
    context.vault.get = (() => ({ id: "gate" })) as never;
    context.relays.attach = (() => { throw new Error("no room"); }) as never;
    const answer = await fetch(`${running.base}/api/v1/cameras/gate/mjpeg`, { headers: { cookie } });
    assert.equal(answer.status, 503);
    assert.match(answer.headers.get("content-type") ?? "", /^application\/json/);
  } finally { await running.stop(); }
});
