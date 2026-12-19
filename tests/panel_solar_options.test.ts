// The two permissions of the solar wall screen, panel.voice and panel.silence: off by default, changed only by an administrator (who proves who they are again from outside the house),
// kept on disk, and fixed by the environment variables of the installations that already set them.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { lowers, SECURITY_DEFAULTS } from "../src/security_settings.js";
import { SECRETS, startServer, studioCookie, type Running } from "./helpers.js";

const json = { "Content-Type": "application/json" };
const KEYS = ["panel.voice", "panel.silence"] as const;

const read = async (running: Running, cookie: string) => (await (await fetch(`${running.base}/api/v1/security/settings`, { headers: { cookie } })).json()) as { settings: Record<string, unknown>; locked: string[] };
const put = async (running: Running, cookie: string, change: Record<string, unknown>) => {
  const answer = await fetch(`${running.base}/api/v1/security/settings`, { method: "PUT", headers: { ...json, cookie }, body: JSON.stringify(change) });
  return { status: answer.status, body: (await answer.json().catch(() => ({}))) as Record<string, any> };
};

async function account(running: Running, admin: string, username: string, role: string): Promise<string> {
  const made = await fetch(`${running.base}/api/v1/users`, { method: "POST", headers: { ...json, cookie: admin }, body: JSON.stringify({ username, password: `${username}-password-1`, role }) });
  assert.equal(made.status, 201);
  const login = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username, password: `${username}-password-1` }) });
  return (login.headers.getSetCookie()[0] ?? "").split(";")[0]!;
}

test("panel.voice and panel.silence are off by default and turning them on is a lowering", () => {
  for (const key of KEYS) {
    assert.equal(SECURITY_DEFAULTS[key], false);
    assert.equal(lowers(key, false, true), true);
    assert.equal(lowers(key, true, false), false);
  }
});

test("only an administrator changes them, and what is set stays after a restart", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "armor-panel-options-"));
  const first = await startServer({ ARMOR_DATA_DIR: dataDir });
  try {
    const admin = await studioCookie(first.base);
    const before = await read(first, admin);
    for (const key of KEYS) assert.equal(before.settings[key], false);
    assert.deepEqual(before.locked, []);
    for (const [username, role] of [["guard-1", "operator"], ["wall-screen", "panel"]] as const) {
      const cookie = await account(first, admin, username, role);
      for (const key of KEYS) assert.equal((await put(first, cookie, { [key]: true })).status, 403, `${role} ${key}`);
    }
    assert.equal((await put(first, admin, { "panel.voice": true, "panel.silence": true })).status, 200);
  } finally { await first.stop(); }
  const again = await startServer({ ARMOR_DATA_DIR: dataDir });
  try {
    const after = await read(again, await studioCookie(again.base));
    for (const key of KEYS) assert.equal(after.settings[key], true);
  } finally { await again.stop(); }
});

test("from outside the house an administrator proves who they are again before changing them", async () => {
  const running = await startServer({ ARMOR_LOCAL_NETWORKS: "10.99.0.0/16", ARMOR_REMOTE_POLICY: "full" });   // the test client is then "outside"
  try {
    const cookie = await studioCookie(running.base);
    for (const key of KEYS) {
      const refused = await put(running, cookie, { [key]: true });
      assert.deepEqual([refused.status, refused.body.code], [403, "elevation_required"], key);
    }
    const elevated = await fetch(`${running.base}/api/v1/studio/elevate`, { method: "POST", headers: { ...json, cookie }, body: JSON.stringify({ password: SECRETS.ARMOR_STUDIO_PASSWORD }) });
    assert.equal(elevated.status, 200);
    assert.equal((await put(running, cookie, { "panel.voice": true, "panel.silence": true })).status, 200);
  } finally { await running.stop(); }
});

test("an environment variable that is set fixes its option, on with 1 and off with anything else", async () => {
  for (const [value, expected] of [["1", true], ["0", false]] as const) {
    const running = await startServer({ ARMOR_PANEL_VOICE: value, ARMOR_PANEL_SILENCE: value });
    try {
      const admin = await studioCookie(running.base);
      const state = await read(running, admin);
      for (const key of KEYS) {
        assert.equal(state.settings[key], expected, `${key} with ${value}`);
        assert.ok(state.locked.includes(key), `${key} is shown as fixed`);
        const refused = await put(running, admin, { [key]: !expected });
        assert.deepEqual([refused.status, refused.body.setting], [400, key]);
      }
    } finally { await running.stop(); }
  }
});
