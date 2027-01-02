// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// What is kept under a person (their trusted phones, their phones that take alarms, their notice level) goes with them, and a new role ends what the old one had registered.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { startServer, studioCookie } from "./helpers.js";

const publicKey = (): string => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({ type: "spki", format: "der" }).toString("base64");

async function withPerson(name: string) {
  const running = await startServer();
  const headers = { "Content-Type": "application/json", cookie: await studioCookie(running.base) };
  const made = await fetch(`${running.base}/api/v1/users`, { method: "POST", headers, body: JSON.stringify({ username: name, password: "a-long-password-123", role: "operator" }) });
  assert.equal(made.status, 201);
  const { id } = await made.json() as { id: string };
  const context = running.app.context;
  const trusted = context.trustedDevices.register(id, "a phone", publicKey());
  assert.equal(typeof trusted, "object", String(trusted));
  assert.equal(context.fcmDevices.add(`token-of-${name}`.padEnd(64, "x"), name), true);
  context.notices.setUserMin(name, 3);
  const kept = () => ({ trusted: context.trustedDevices.list(id).length, phones: context.fcmDevices.forUser(name), level: context.notices.userMin(name) });
  assert.deepEqual(kept(), { trusted: 1, phones: 1, level: 3 });
  return { running, headers, id, kept };
}

test("removing a person takes their trusted phones, their alarm phones and their notice level with them", async () => {
  const { running, headers, id, kept } = await withPerson("leaver");
  try {
    assert.equal((await fetch(`${running.base}/api/v1/users/${id}`, { method: "DELETE", headers })).status, 204);
    assert.deepEqual(kept(), { trusted: 0, phones: 0, level: undefined });
  } finally { await running.stop(); }
});

test("a role changed by an administrator ends the trusted phones and the alarm phones registered under the old one", async () => {
  const { running, headers, id, kept } = await withPerson("mover");
  try {
    assert.equal((await fetch(`${running.base}/api/v1/users/${id}`, { method: "PATCH", headers, body: JSON.stringify({ role: "viewer" }) })).status, 200);
    assert.deepEqual(kept(), { trusted: 0, phones: 0, level: 3 });   // the level is a preference of the person, who stays
  } finally { await running.stop(); }
});
