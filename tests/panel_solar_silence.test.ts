// Silencing a battery notice from the solar wall screen: closed unless panel.silence (or ARMOR_PANEL_SILENCE=1) and panel.solar are on, only the account of a wall panel, and the
// PIN of that account each time.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import test from "node:test";
import { startServer, studioCookie, type Running } from "./helpers.js";

const json = { "Content-Type": "application/json" };

async function accounts(running: Running) {
  const admin = { ...json, cookie: await studioCookie(running.base) };
  const make = async (username: string, role: string) => {
    const made = await fetch(`${running.base}/api/v1/users`, { method: "POST", headers: admin, body: JSON.stringify({ username, password: `${username}-password-1`, role }) });
    assert.equal(made.status, 201);
    const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username, password: `${username}-password-1` }) });
    return { ...json, cookie: (login.headers.getSetCookie()[0] ?? "").split(";")[0] };
  };
  return { admin, panel: await make("wall-screen", "panel"), operator: await make("guard-1", "operator") };
}

const silence = async (running: Running, headers: Record<string, string>, body: unknown) => {
  const answer = await fetch(`${running.base}/api/v1/panel/solar/notices/silence`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: answer.status, body: (await answer.json().catch(() => ({}))) as Record<string, any> };
};

test("panel.silence set in Studio opens and closes the route", async () => {
  const running = await startServer();
  try {
    const who = await accounts(running);
    const set = async (change: Record<string, boolean>) => assert.equal((await fetch(`${running.base}/api/v1/security/settings`, { method: "PUT", headers: who.admin, body: JSON.stringify(change) })).status, 200);
    const order = { id: "solar-1/pack-1/2", silenced: true, pin: "4821" };
    await set({ "panel.solar": true });
    assert.equal((await silence(running, who.panel, order)).status, 403);
    await set({ "panel.silence": true });
    assert.equal((await silence(running, who.panel, order)).body.code, "pin_not_set");   // past the switch: the PIN is what is missing now
    await set({ "panel.silence": false });
    assert.equal((await silence(running, who.panel, order)).status, 403);
  } finally { await running.stop(); }
});

test("a battery notice is silenced from the solar screen only when it is turned on, and with the PIN of the panel account", async () => {
  const running = await startServer({ ARMOR_PANEL_SILENCE: "1" });
  try {
    const who = await accounts(running);
    const order = { id: "solar-1/pack-1/2", silenced: true, pin: "4821" };
    assert.equal((await silence(running, who.panel, order)).status, 403);   // panel.solar is off
    assert.equal((await fetch(`${running.base}/api/v1/security/settings`, { method: "PUT", headers: who.admin, body: JSON.stringify({ "panel.solar": true }) })).status, 200);
    assert.equal((await silence(running, who.operator, order)).body.code, "panel_account_only");
    assert.equal((await silence(running, who.panel, order)).body.code, "pin_not_set");
    const users = running.app.context.users;
    const panel = users.list().find(user => user.username === "wall-screen")!;
    await users.setPin(panel.id, "4821");
    assert.equal((await silence(running, who.panel, { ...order, pin: "" })).body.code, "pin_required");
    assert.equal((await silence(running, who.panel, { ...order, pin: "0000" })).body.code, "wrong_pin");
    assert.deepEqual(running.app.context.batteryNotices.silenced(), []);
    assert.equal((await silence(running, who.panel, order)).status, 200);
    assert.equal(running.app.context.batteryNotices.silenced()[0]?.id, "solar-1/pack-1/2");
    assert.equal((await silence(running, who.panel, { ...order, silenced: false })).status, 200);
    assert.deepEqual(running.app.context.batteryNotices.silenced(), []);
  } finally { await running.stop(); }
});
