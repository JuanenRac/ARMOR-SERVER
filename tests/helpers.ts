// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { createArmorApp, type ArmorApp } from "../src/app.js";
import type { ContextOverrides } from "../src/context.js";
import { readConfig, type ArmorConfig } from "../src/config.js";

// The energy of a "day" is counted in the time zone of the installation; the tests count it in UTC so that they mean the same on every machine.
process.env.ARMOR_TZ = "UTC";

export const SECRETS = {
  ARMOR_INGEST_TOKEN: "i".repeat(32),
  ARMOR_CONTROL_TOKEN: "c".repeat(32),
  ARMOR_OPERATOR_TOKEN: "o".repeat(32),
  ARMOR_CAMERA_CONFIG_KEY: "k".repeat(40),
  ARMOR_STUDIO_USERNAME: "admin",
  ARMOR_STUDIO_PASSWORD: "correct-horse-battery",
};

// Every test file runs in its own process: what it made is removed when that process ends.
const made: string[] = [];
process.on("exit", () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a file still open: the system cleans it later */ }
  }
});

export function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "armor-test-"));
  made.push(dir);
  return dir;
}

export function testConfig(extra: Record<string, string> = {}): ArmorConfig {
  // Most tests come from outside the house to try something else: they say so with the open policy and no second factor. What a fresh installation does is tried in remote_defaults.test.ts.
  return readConfig({ ...SECRETS, ARMOR_REMOTE_POLICY: "full", ARMOR_TOTP_REQUIRED: "off", ARMOR_DATA_DIR: tempDir(), ...extra });
}

export type Running = { app: ArmorApp; base: string; config: ArmorConfig; stop: () => Promise<void> };

export async function startServer(extra: Record<string, string> = {}, overrides: ContextOverrides = {}): Promise<Running> {
  const config = testConfig(extra);
  const app = createArmorApp(config, "test", overrides);
  await new Promise<void>(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const address = app.server.address();
  const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  return { app, base, config, stop: () => app.close() };
}

/** Log in as the Studio user and return the cookie header to send back. */
export async function studioCookie(base: string): Promise<string> {
  const response = await fetch(`${base}/api/v1/studio/session`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: SECRETS.ARMOR_STUDIO_USERNAME, password: SECRETS.ARMOR_STUDIO_PASSWORD }),
  });
  if (response.status !== 201) throw new Error(`login returned ${response.status}`);
  return (response.headers.getSetCookie()[0] ?? "").split(";")[0];
}

/** The reason to skip a test that makes its own certificate on a machine without openssl; false where it is there. */
export const noOpenssl: string | false = (() => { try { execFileSync("openssl", ["version"], { stdio: "ignore", windowsHide: true }); return false; } catch { return "openssl is not available"; } })();
