// What a fresh installation does towards the outside: no administering from there, a second factor asked, and the panels of the nodes on an origin of their own.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import test from "node:test";
import { readConfig } from "../src/config.js";
import { SECURITY_DEFAULTS } from "../src/security_settings.js";
import { SECRETS, tempDir } from "./helpers.js";

test("with nothing set, from outside the house only operating is possible and the second factor is asked", () => {
  const config = readConfig({ ...SECRETS, ARMOR_DATA_DIR: tempDir() });
  assert.equal(config.remotePolicy, "operate");
  assert.equal(config.totpPolicy, "remote");
  assert.equal(config.firmwareUnsignedUploads, false);
  assert.equal(SECURITY_DEFAULTS["panel.separate_origin"], true);
  assert.equal(SECURITY_DEFAULTS["cameras.allow_public_hosts"], false);
});

test("whoever wants it as it was says so", () => {
  const config = readConfig({ ...SECRETS, ARMOR_DATA_DIR: tempDir(), ARMOR_REMOTE_POLICY: "full", ARMOR_TOTP_REQUIRED: "off", ARMOR_FIRMWARE_UNSIGNED_UPLOADS: "1" });
  assert.deepEqual([config.remotePolicy, config.totpPolicy, config.firmwareUnsignedUploads], ["full", "off", true]);
});
