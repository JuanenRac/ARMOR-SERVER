// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { isVoiceLanguage, spokenResult, VOICE_LANGUAGES } from "../src/voice.js";
import { parseTelemetry } from "../src/contracts.js";
import { SECRETS, startServer, studioCookie, type Running } from "./helpers.js";

const TOKEN = "v".repeat(32);
const json = { "Content-Type": "application/json" };

/** A stand-in for the voice gateway: the same protocol (token header, two turns for arm and disarm), nothing else. */
async function fakeGateway() {
  const seen: Array<{ text: string; language?: string; confirmation?: string; policy?: unknown; pin?: string }> = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      const send = (status: number, payload: unknown) => { response.writeHead(status, json); response.end(JSON.stringify(payload)); };
      if (request.headers["x-armor-voice-token"] !== TOKEN) return send(401, { error: "unauthorized" });
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { text: string; language?: string; confirmation?: string };
      seen.push(body);
      const intent = ({ arm: "arm", disarm: "disarm", status: "status", silence: "silence", alarms: "alarms", nodes: "nodes", cameras: "cameras", radar: "radar", solar: "solar", electrical: "electrical", network: "network", time: "time", help: "help", "lights on": "lights_on", "lights off": "lights_off" } as Record<string, string>)[body.text];
      if (!intent) return send(200, { accepted: false, requires_confirmation: false, intent: null, outcome: "not-understood", speech: "Command not recognised", reason: "the phrase is not one of the known commands" });
      if ((intent === "arm" || intent === "disarm") && body.confirmation === undefined) return send(200, { accepted: false, requires_confirmation: true, intent, outcome: "confirmation-needed", confirmation_token: `tok-${intent}`, speech: "Please confirm" });
      if ((intent === "arm" || intent === "disarm") && body.confirmation !== `tok-${intent}`) return send(200, { accepted: false, requires_confirmation: false, intent, outcome: "confirmation-refused", speech: "Confirmation refused" });
      return send(200, { accepted: true, requires_confirmation: false, intent, outcome: "accepted", speech: "Command accepted" });
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

const call = async (running: Running, cookie: string, method: string, url: string, body?: unknown) => {
  const reply = await fetch(`${running.base}${url}`, { method, headers: { ...json, Cookie: cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: reply.status, body: await reply.json().catch(() => ({})) as Record<string, any> };   // eslint-disable-line @typescript-eslint/no-explicit-any
};

const mode = (running: Running) => running.app.context.store.snapshot().mode;

test("what is said in every language has its sentences", () => {
  assert.deepEqual([...VOICE_LANGUAGES], ["en", "es", "de", "fr", "it", "ja", "zh", "pt"]);
  assert.equal(isVoiceLanguage("fr"), true);
  assert.equal(isVoiceLanguage("xx"), false);
  for (const language of VOICE_LANGUAGES) {
    for (const spoken of [spokenResult(language, { intent: "arm" }), spokenResult(language, { intent: "disarm" }), spokenResult(language, { intent: "silence", acknowledged: 0 }), spokenResult(language, { intent: "silence", acknowledged: 3 })]) assert.ok(spoken.trim().length > 2, language);
    const status = spokenResult(language, { intent: "status", mode: "armed", alarms: 2, online: 3, nodes: 4 });
    assert.doesNotMatch(status, /\{/);
    for (const number of ["2", "3", "4"]) assert.ok(status.includes(number), `${language}: ${status}`);
  }
});

test("a written command is understood by the gateway and carried out by the server with the session of the person", async () => {
  const gateway = await fakeGateway();
  const running = await startServer({ ARMOR_VOICE_URL: gateway.url, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    assert.deepEqual((await call(running, cookie, "GET", "/api/v1/voice/status")).body, { available: true });

    // arming asks for a confirmation first, and nothing changes until it comes back
    assert.equal(mode(running), "disarmed");
    const first = await call(running, cookie, "POST", "/api/v1/voice/command", { text: "arm", language: "es" });
    assert.deepEqual([first.status, first.body.outcome, first.body.executed, first.body.confirmation_token], [200, "confirmation-needed", false, "tok-arm"]);
    assert.equal(mode(running), "disarmed");
    const second = await call(running, cookie, "POST", "/api/v1/voice/command", { text: "arm", language: "es", confirmation: first.body.confirmation_token });
    assert.deepEqual([second.body.executed, second.body.intent, second.body.speech, second.body.result], [true, "arm", "Sistema armado.", { mode: "armed" }]);
    assert.equal(mode(running), "armed");
    assert.deepEqual(gateway.seen.map(item => item.language), ["es", "es"]);
    // the PIN that silencing asks for goes to the gateway; the PIN of the signed-in user (for disarming) never does
    await call(running, cookie, "POST", "/api/v1/voice/command", { text: "silence", language: "en", silence_pin: "4821", pin: "9999" });
    const sent = gateway.seen[gateway.seen.length - 1];
    assert.equal(sent.pin, "4821");
    assert.doesNotMatch(JSON.stringify(sent), /9999/);
    assert.equal((await call(running, cookie, "POST", "/api/v1/voice/command", { text: "silence", silence_pin: "1".repeat(33) })).status, 422);

    assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "voice.disarm_pin_required": false })).status, 200);
    // a wrong confirmation does nothing
    const refused = await call(running, cookie, "POST", "/api/v1/voice/command", { text: "disarm", confirmation: "forged" });
    assert.deepEqual([refused.body.outcome, refused.body.executed], ["confirmation-refused", false]);
    assert.equal(mode(running), "armed");
    const disarmed = await call(running, cookie, "POST", "/api/v1/voice/command", { text: "disarm", confirmation: "tok-disarm", language: "de" });
    assert.deepEqual([disarmed.body.speech, mode(running)], ["System entschärft.", "disarmed"]);

    // the state and the silence need no confirmation and say what they found
    const status = await call(running, cookie, "POST", "/api/v1/voice/command", { text: "status", language: "en" });
    assert.deepEqual([status.body.executed, status.body.result.mode, status.body.result.alarms], [true, "disarmed", 0]);
    assert.match(status.body.speech, /The system is disarmed\. 0 active alarm/);
    const silence = await call(running, cookie, "POST", "/api/v1/voice/command", { text: "silence", language: "en" });
    assert.deepEqual([silence.body.executed, silence.body.speech], [true, "There are no active alarms."]);

    // a phrase that is not a command is an answer, not a failure
    const unknown = await call(running, cookie, "POST", "/api/v1/voice/command", { text: "open the garage" });
    assert.deepEqual([unknown.status, unknown.body.accepted, unknown.body.executed, unknown.body.outcome], [200, false, false, "not-understood"]);

    // the audit trail has the commands and the person, not the words
    const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    assert.match(audit, /control\.arm.*voice/);
    assert.match(audit, /voice\.command/);
    assert.doesNotMatch(audit, /open the garage|forged/);
  } finally { await running.stop(); await gateway.close(); }
});

test("the checks of the command route", async () => {
  const gateway = await fakeGateway();
  const running = await startServer({ ARMOR_VOICE_URL: gateway.url, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    assert.equal((await call(running, "", "POST", "/api/v1/voice/command", { text: "status" })).status, 401);
    const cookie = await studioCookie(running.base);
    assert.equal((await call(running, cookie, "POST", "/api/v1/voice/command", {})).body.error, "no_text");
    assert.equal((await call(running, cookie, "POST", "/api/v1/voice/command", { text: "x".repeat(201) })).body.error, "text_too_long");
    assert.equal((await call(running, cookie, "POST", "/api/v1/voice/command", { text: "status", language: "xx" })).body.error, "invalid_language");
  } finally { await running.stop(); await gateway.close(); }
  const wrongToken = await fakeGateway();
  const refused = await startServer({ ARMOR_VOICE_URL: wrongToken.url, ARMOR_VOICE_TOKEN: "w".repeat(32) });
  try {
    const cookie = await studioCookie(refused.base);
    assert.deepEqual((await call(refused, cookie, "POST", "/api/v1/voice/command", { text: "status" })).body, { error: "voice_refused_the_token", code: "voice_refused_the_token" });
  } finally { await refused.stop(); await wrongToken.close(); }
});

test("without a voice gateway, or with one that does not answer, the commands say so", async () => {
  const none = await startServer();
  try {
    const cookie = await studioCookie(none.base);
    assert.deepEqual((await call(none, cookie, "GET", "/api/v1/voice/status")).body, { available: false });
    assert.deepEqual((await call(none, cookie, "POST", "/api/v1/voice/command", { text: "status" })).body, { error: "voice_unavailable", code: "voice_unavailable" });
  } finally { await none.stop(); }
  const down = await startServer({ ARMOR_VOICE_URL: "http://127.0.0.1:9", ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(down.base);
    const reply = await call(down, cookie, "POST", "/api/v1/voice/command", { text: "status" });
    assert.deepEqual([reply.status, reply.body.error], [503, "voice_not_answering"]);
  } finally { await down.stop(); }
});

test("the commands that ask say what the server knows, in the language of the person, and say so when there is nothing", async () => {
  const gateway = await fakeGateway();
  const running = await startServer({ ARMOR_VOICE_URL: gateway.url, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    const say = async (text: string, language = "en") => (await call(running, cookie, "POST", "/api/v1/voice/command", { text, language })).body;
    // nothing configured yet
    assert.equal((await say("alarms")).speech, "There are no active alarms.");
    assert.equal((await say("nodes")).speech, "No node has reported yet.");
    assert.equal((await say("cameras")).speech, "There are no cameras set up.");
    assert.equal((await say("radar")).speech, "No radar node is online.");
    assert.equal((await say("solar")).speech, "No solar equipment reports.");
    assert.equal((await say("electrical")).speech, "No electrical node reports.");
    assert.equal((await say("network")).speech, "The network node does not report.");
    assert.equal((await say("lights on")).speech, "There are no lights set up.");
    assert.match((await say("time")).speech, /^It is \d{1,2}:\d{2}/);
    assert.match((await say("help", "es")).speech, /Puedo armar y desarmar el sistema/);
    for (const language of VOICE_LANGUAGES) assert.ok(((await say("help", language)).speech as string).length > 30, language);

    // with a radar node that sees two people, and another that went away
    const now = Date.now();
    running.app.context.store.telemetry(parseTelemetry({ node_id: "nodo-radar-1", timestamp_ms: now, lux: 80, targets: [{ sensor_id: 1, track_id: 1, x_mm: 1, y_mm: 2, speed_mm_s: 3 }, { sensor_id: 1, track_id: 2, x_mm: 4, y_mm: 5, speed_mm_s: 6 }] }));
    const radar = await say("radar");
    assert.deepEqual([radar.speech, radar.result.people], ["The radars see 2 person(s).", 2]);
    assert.equal((await say("radar", "es")).speech, "Los radares ven 2 persona(s).");
    const nodes = await say("nodes");
    assert.deepEqual([nodes.executed, nodes.speech], [true, "1 of 1 node(s) online."]);

    // the lights: every light of the house, and the one that did not answer is named
    const light = (name: string) => running.app.context.devices.create({ name, kind: "smart_light", protocol: "wifi", source: { type: "push" } });
    const kitchen = light("Kitchen"), hall = light("Hall");
    const sent: string[] = [];
    (running.app.context as { sendDeviceCommand: unknown }).sendDeviceCommand = async (id: string, command: string) => { if (id === hall.id) throw new Error("no answer"); sent.push(`${id}=${command}`); return { via: "mqtt", command }; };
    const on = await say("lights on");
    assert.deepEqual([on.speech, sent, on.result.failed], ["1 light(s) turned on. Hall could not be reached.", [`${kitchen.id}=on`], ["Hall"]]);
    assert.equal((await say("lights off", "es")).speech, "1 luz/luces apagada(s). Hall no han respondido.");
    const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    assert.match(audit, /device\.command.*voice/);
  } finally { await running.stop(); await gateway.close(); }
});

test("the wall panel's audio reaches the voice gateway through this server, with the voice token and nothing else", async () => {
  const seen: Array<{ bytes: number; language: string; client: string; token: string }> = [];
  const gateway = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      seen.push({ bytes: Buffer.concat(chunks).length, language: String(request.headers["x-armor-language"]), client: String(request.headers["x-armor-client"]), token: String(request.headers["x-armor-voice-token"]) });
      response.writeHead(200, json); response.end(JSON.stringify({ heard: "status", reply: "ok" }));
    });
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`;
  const running = await startServer({ ARMOR_VOICE_URL: url, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const send = (token: string | undefined, bytes: number, path = "/api/v1/voice/turn") => fetch(`${running.base}${path}`, { method: "POST", headers: { "Content-Type": "audio/L16;rate=16000", "X-Armor-Language": "es", ...(token ? { "X-Armor-Voice-Token": token } : {}) }, body: new Uint8Array(bytes) });
    assert.equal((await send(undefined, 100)).status, 401);
    assert.equal((await send("x".repeat(32), 100)).status, 401);
    const ok = await send(TOKEN, 3200);
    assert.deepEqual([ok.status, await ok.json()], [200, { heard: "status", reply: "ok" }]);
    assert.equal((await send(TOKEN, 3200, "/api/v1/voice/v1/turn")).status, 200);
    assert.equal((await send(TOKEN, 500_000)).status, 413);
    assert.deepEqual(seen.map(item => [item.bytes, item.language, item.token]), [[3200, "es", TOKEN], [3200, "es", TOKEN]]);
  } finally { await running.stop(); await new Promise<void>(resolve => gateway.close(() => resolve())); }
});

test("every order to the gateway carries the silence policy the server keeps, and follows the setting", async () => {
  const gateway = await fakeGateway();
  const running = await startServer({ ARMOR_VOICE_URL: gateway.url, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    await call(running, cookie, "POST", "/api/v1/voice/command", { text: "silence", language: "en" });
    assert.deepEqual(gateway.seen.at(-1)?.policy, { silence_confirmation: "off" });
    assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "voice.silence_confirmation": "double_turn" })).status, 200);
    await call(running, cookie, "POST", "/api/v1/voice/command", { text: "silence", language: "en" });
    assert.deepEqual(gateway.seen.at(-1)?.policy, { silence_confirmation: "double_turn" });
    // a caller cannot lower it by sending its own policy
    await call(running, cookie, "POST", "/api/v1/voice/command", { text: "silence", language: "en", policy: { silence_confirmation: "off" } });
    assert.deepEqual(gateway.seen.at(-1)?.policy, { silence_confirmation: "double_turn" });
  } finally { await running.stop(); await gateway.close(); }
});

test("a command the voice gateway carries for a wall panel is that panel's: its confirmation is its own and the audit trail says which panel", async () => {
  const gateway = await fakeGateway();
  const running = await startServer({ ARMOR_VOICE_URL: gateway.url, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const asGateway = (panel: string | undefined, body: unknown) => fetch(`${running.base}/api/v1/voice/command`, { method: "POST", headers: { ...json, Authorization: `Bearer ${SECRETS.ARMOR_OPERATOR_TOKEN}`, ...(panel ? { "X-Armor-Panel": panel } : {}) }, body: JSON.stringify(body) });
    assert.equal((await asGateway("wall-1", { text: "silence" })).status, 200);
    assert.equal((await asGateway("Bad Panel!", { text: "silence" })).status, 200);
    assert.equal((await asGateway(undefined, { text: "silence" })).status, 200);
    assert.deepEqual(gateway.seen.map(item => (item as { subject?: string }).subject), ["panel:wall-1", "operator", "operator"], "a name that is not a node id is not believed");
    // a person with a session of their own stays themselves, whatever the header says
    const cookie = await studioCookie(running.base);
    const person = await fetch(`${running.base}/api/v1/voice/command`, { method: "POST", headers: { ...json, Cookie: cookie, "X-Armor-Panel": "wall-1" }, body: JSON.stringify({ text: "silence" }) });
    assert.equal(person.status, 200);
    assert.notEqual((gateway.seen.at(-1) as { subject?: string }).subject, "panel:wall-1");
    const audit = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8");
    assert.match(audit, /operator via wall-1/);
    assert.doesNotMatch(audit, /Bad Panel/);
  } finally { await running.stop(); await gateway.close(); }
});

test("the panel that spoke is told to the voice gateway with its turn, when it gave a node id", async () => {
  const seen: string[] = [];
  const gateway = http.createServer((request, response) => {
    request.on("data", () => undefined);
    request.on("end", () => { seen.push(String(request.headers["x-armor-panel"])); response.writeHead(200, json); response.end(JSON.stringify({ heard: "status", reply: "ok" })); });
  });
  await new Promise<void>(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const running = await startServer({ ARMOR_VOICE_URL: `http://127.0.0.1:${(gateway.address() as { port: number }).port}`, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const send = (panel?: string) => fetch(`${running.base}/api/v1/voice/turn`, { method: "POST", headers: { "Content-Type": "audio/L16;rate=16000", "X-Armor-Voice-Token": TOKEN, ...(panel ? { "X-Armor-Panel": panel } : {}) }, body: new Uint8Array(3200) });
    assert.equal((await send("wall-1")).status, 200);
    assert.equal((await send("Wall One")).status, 200);
    assert.equal((await send()).status, 200);
    assert.deepEqual(seen, ["wall-1", "undefined", "undefined"]);
  } finally { await running.stop(); await new Promise<void>(resolve => gateway.close(() => resolve())); }
});

test("the wake word is off until the option is on, and then the chunk is passed on and only the answer comes back", async () => {
  const seen: Array<{ language: string; client: string; bytes: number; contentType: string }> = [];
  const wake = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      if (request.url !== "/v1/wake" || request.headers["x-armor-voice-token"] !== TOKEN) { response.writeHead(401, json); return response.end("{}"); }
      seen.push({ language: String(request.headers["x-armor-language"]), client: String(request.headers["x-armor-client"]), bytes: Buffer.concat(chunks).length, contentType: String(request.headers["content-type"]) });
      response.writeHead(200, json); response.end(JSON.stringify({ wake: true, word: "hey armor", score: 0.93, frames: 2 }));
    });
  });
  await new Promise<void>(resolve => wake.listen(0, "127.0.0.1", resolve));
  const running = await startServer({ ARMOR_VOICE_URL: `http://127.0.0.1:${(wake.address() as { port: number }).port}`, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    const cookie = await studioCookie(running.base);
    const send = (token: string | undefined, bytes: number, language = "es") => fetch(`${running.base}/api/v1/voice/wake`, { method: "POST", headers: { "Content-Type": "audio/L16;rate=16000", "X-Armor-Language": language, "X-Armor-Panel": "hall", ...(token ? { "X-Armor-Voice-Token": token } : {}) }, body: new Uint8Array(bytes) });
    assert.deepEqual([(await send(TOKEN, 2560)).status, seen.length], [403, 0], "off by default: nothing is passed on");
    assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "voice.wake_word": true })).status, 200);
    assert.equal((await send(undefined, 2560)).status, 401);
    assert.equal((await send("w".repeat(32), 2560)).status, 401);
    assert.equal((await send(TOKEN, 0)).status, 411);
    assert.equal((await send(TOKEN, 64_001)).status, 413);
    assert.equal(seen.length, 0, "a refusal here never reaches the gateway");
    const ok = await send(TOKEN, 2560);
    assert.deepEqual([ok.status, await ok.json()], [200, { wake: true, word: "hey armor", score: 0.93, frames: 2 }]);
    assert.deepEqual(seen, [{ language: "es", client: "hall", bytes: 2560, contentType: "audio/L16;rate=16000" }]);
    assert.match(fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8"), /voice\.wake_word/, "turning it on is written down");
  } finally { await running.stop(); await new Promise<void>(resolve => wake.close(() => resolve())); }
});

test("without a voice gateway the wake word says so once the option is on", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    await call(running, cookie, "PUT", "/api/v1/security/settings", { "voice.wake_word": true });
    const reply = await fetch(`${running.base}/api/v1/voice/wake`, { method: "POST", headers: { "Content-Type": "audio/L16;rate=16000", "X-Armor-Voice-Token": TOKEN }, body: new Uint8Array(2560) });
    assert.equal(reply.status, 503);
  } finally { await running.stop(); }
});

test("the subject the server gives the voice service follows the shared path of a spoken silence: the panel behind the operator token, or the operator", { skip: fs.existsSync(path.resolve(import.meta.dirname, "..", "..", "ARMOR-COMMON", "conformance", "voice", "silence_path.json")) ? false : "ARMOR-COMMON is not checked out next to this repository" }, async () => {
  const vector = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "..", "..", "ARMOR-COMMON", "conformance", "voice", "silence_path.json"), "utf8")) as {
    subject: { operator: string; panel_prefix: string; max_length: number }; original: string;
    paths: Array<{ name: string; panel: string; asks: Array<{ confirmation: string; subject?: string }> }>;
  };
  const gateway = await fakeGateway();
  const running = await startServer({ ARMOR_VOICE_URL: gateway.url, ARMOR_VOICE_TOKEN: TOKEN });
  try {
    for (const item of vector.paths) {
      const subject = item.asks.find(ask => ask.confirmation === "issued")?.subject;
      if (subject === undefined) continue;
      gateway.seen.length = 0;
      const reply = await fetch(`${running.base}/api/v1/voice/command`, {
        method: "POST", headers: { ...json, Authorization: `Bearer ${SECRETS.ARMOR_OPERATOR_TOKEN}`, ...(item.panel ? { "X-Armor-Panel": item.panel } : {}) },
        body: JSON.stringify({ text: "silence", language: "en" }),
      });
      assert.equal(reply.status, 200, item.name);
      assert.equal((gateway.seen[0] as { subject?: string }).subject, subject, item.name);
      assert.ok(subject.length <= vector.subject.max_length);
      assert.equal(subject, item.panel ? vector.subject.panel_prefix + item.panel : vector.subject.operator);
    }
  } finally { await running.stop(); await gateway.close(); }
});

test("disarming by voice asks for a PIN as delivered, no longer once voice.disarm_pin_required is turned off, and the trail says which", async () => {
  const gateway = await fakeGateway();
  const running = await startServer({ ARMOR_VOICE_URL: gateway.url, ARMOR_VOICE_TOKEN: TOKEN });
  const disarm = (cookie: string, pin?: string) => call(running, cookie, "POST", "/api/v1/voice/command", { text: "disarm", confirmation: "tok-disarm", language: "es", ...(pin ? { pin } : {}) });
  const armed = async (cookie: string) => { await call(running, cookie, "POST", "/api/v1/voice/command", { text: "arm", confirmation: "tok-arm" }); assert.equal(mode(running), "armed"); };
  try {
    const cookie = await studioCookie(running.base);
    await armed(cookie);
    // as delivered: no PIN typed, nothing is disarmed, and the answer says to use the screen (no try is counted against anybody)
    for (let turn = 0; turn < 4; turn += 1) {
      const asked = await disarm(cookie);
      assert.deepEqual([asked.status, asked.body.executed, asked.body.reason, asked.body.speech], [200, false, "pin_required", "Para desarmar hace falta tu PIN: hazlo en la pantalla."]);
    }
    assert.equal(mode(running), "armed");
    assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "voice.disarm_pin_required": false })).status, 200);
    assert.equal((await disarm(cookie)).body.speech, "Sistema desarmado.");
    assert.equal(mode(running), "disarmed");
    assert.match(fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8"), /control\.disarm.*voice, no pin asked/);

    assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "voice.disarm_pin_required": true })).status, 200);
    await armed(cookie);
    const refused = await disarm(cookie);
    assert.equal(refused.body.executed, false);
    assert.equal(mode(running), "armed");
    // turning the requirement off again lets the voice disarm
    assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "voice.disarm_pin_required": false })).status, 200);
    assert.equal((await disarm(cookie)).body.executed, true);
    // an installation that asks a PIN of everybody keeps asking by voice
    assert.equal((await call(running, cookie, "PUT", "/api/v1/security/settings", { "alarm.disarm_pin": "always" })).status, 200);
    await armed(cookie);
    assert.equal((await disarm(cookie)).body.executed, false);
    assert.equal((await disarm(cookie, "0000")).status, 403);
    assert.equal(mode(running), "armed");
  } finally { await running.stop(); await gateway.close(); }
});
