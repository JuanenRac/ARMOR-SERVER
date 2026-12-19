// A spoken order of the solar wall screen is only written down: the route is closed unless panel.voice (or ARMOR_PANEL_VOICE=1) and panel.solar are on, takes the account of a
// wall panel only, hands the closed list of phrases to the voice gateway and gives back what it heard. Nothing is carried out and the words are not kept.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { startServer, studioCookie, type Running } from "./helpers.js";

const TOKEN = "voice-token-voice-token-voice-token";
const GRAMMAR = Buffer.from(JSON.stringify(["go back", "[unk]"])).toString("base64");
const json = { "Content-Type": "application/json" };

async function gateway() {
  const seen: Array<{ path: string; grammar: string; bytes: number }> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      seen.push({ path: request.url ?? "", grammar: String(request.headers["x-armor-grammar"]), bytes: Buffer.concat(chunks).length });
      response.writeHead(200, json);
      response.end(JSON.stringify({ heard: "go back" }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

async function accounts(running: Running) {
  const admin = { ...json, cookie: await studioCookie(running.base) };
  const make = async (username: string, role: string) => {
    const made = await fetch(`${running.base}/api/v1/users`, { method: "POST", headers: admin, body: JSON.stringify({ username, password: `${username}-password-1`, role }) });
    assert.equal(made.status, 201);
    const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username, password: `${username}-password-1` }) });
    return (login.headers.getSetCookie()[0] ?? "").split(";")[0];
  };
  return { admin, panel: await make("wall-screen", "panel"), operator: await make("guard-1", "operator") };
}

const speak = async (running: Running, cookie: string, extra: Record<string, string> = {}, body: Uint8Array = new Uint8Array(640)) => {
  const answer = await fetch(`${running.base}/api/v1/panel/solar/voice`, { method: "POST", body: new Uint8Array(body),
    headers: { cookie, "Content-Type": "audio/L16;rate=16000", "X-Requested-With": "armor", "X-Armor-Language": "en", "X-Armor-Grammar": GRAMMAR, ...extra } });
  return { status: answer.status, body: (await answer.json().catch(() => ({}))) as Record<string, any> };
};

test("a spoken order of the solar screen is closed by default and only written down when it is turned on", async () => {
  const fake = await gateway();
  const off = await startServer({ ARMOR_VOICE_URL: fake.url, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const who = await accounts(off);
    assert.equal((await fetch(`${off.base}/api/v1/security/settings`, { method: "PUT", headers: who.admin, body: JSON.stringify({ "panel.solar": true }) })).status, 200);
    assert.equal((await speak(off, who.panel)).status, 403);
    assert.equal(fake.seen.length, 0);
    const turn = async (on: boolean) => assert.equal((await fetch(`${off.base}/api/v1/security/settings`, { method: "PUT", headers: who.admin, body: JSON.stringify({ "panel.voice": on }) })).status, 200);
    await turn(true);
    assert.equal((await speak(off, who.panel)).status, 200);
    await turn(false);
    assert.equal((await speak(off, who.panel)).status, 403);
    fake.seen.length = 0;
  } finally { await off.stop(); }
  const on = await startServer({ ARMOR_VOICE_URL: fake.url, ARMOR_VOICE_TOKEN: TOKEN, ARMOR_PANEL_VOICE: "1" });
  try {
    const who = await accounts(on);
    assert.equal((await speak(on, who.panel)).status, 403);   // panel.solar is still off
    assert.equal((await fetch(`${on.base}/api/v1/security/settings`, { method: "PUT", headers: who.admin, body: JSON.stringify({ "panel.solar": true }) })).status, 200);
    assert.equal((await speak(on, who.operator)).body.code, "panel_account_only");
    assert.equal((await speak(on, who.panel, { "X-Armor-Grammar": "" })).body.code, "invalid_grammar");
    assert.equal((await speak(on, who.panel, { "X-Armor-Language": "xx" })).body.code, "invalid_language");
    assert.equal((await speak(on, who.panel, {}, new Uint8Array(320_001))).status, 413);
    const heard = await speak(on, who.panel);
    assert.equal(heard.status, 200);
    assert.deepEqual(heard.body, { heard: "go back" });
    assert.deepEqual(fake.seen, [{ path: "/v1/transcribe", grammar: GRAMMAR, bytes: 640 }]);
  } finally { await on.stop(); fake.close(); }
});
