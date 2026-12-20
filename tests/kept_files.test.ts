// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// A data file that is there and cannot be read is not a first run: it is kept, and the second factor stays on.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { restoreInto } from "../src/backup_restore.js";
import { DeviceRegistry } from "../src/devices/registry.js";
import { readKept } from "../src/durable.js";
import { TotpStore } from "../src/totp.js";
import { tempDir } from "./helpers.js";

test("only a missing file is a first run; one that cannot be used is put aside, never written over", () => {
  const file = path.join(tempDir(), "things.json");
  const said: string[] = [];
  assert.equal(readKept(file, message => said.push(message)), undefined);
  assert.equal(said.length, 0);
  fs.writeFileSync(file, "﻿{\"a\":1}");
  assert.deepEqual(readKept(file), { a: 1 });
  for (const damaged of ["{ cut", "[1]", ""]) {
    fs.writeFileSync(file, damaged);
    assert.equal(readKept(file, message => said.push(message)), undefined);
    assert.equal(fs.existsSync(file), false);
  }
  assert.equal(said.length, 3);
  assert.equal(fs.readFileSync(`${file}.damaged`, "utf8"), "{ cut", "the first one is still there");
});

test("a second factor file that cannot be read keeps the second factor on and is not written over", () => {
  const file = path.join(tempDir(), "totp.json");
  fs.writeFileSync(file, "{ cut");
  const store = new TotpStore({ file, secret: "s".repeat(32) });
  assert.equal(store.enabled("anybody"), true);
  assert.equal(store.verify("anybody", "000000"), false);
  assert.throws(() => store.begin("anybody", "name"));
  assert.equal(fs.readFileSync(file, "utf8"), "{ cut");
  assert.equal(new TotpStore({ file: path.join(tempDir(), "totp.json"), secret: "s".repeat(32) }).enabled("anybody"), false);
});

test("a damaged device file is kept when the registry starts", () => {
  const file = path.join(tempDir(), "devices.json");
  fs.writeFileSync(file, "{ cut");
  new DeviceRegistry({ file } as ConstructorParameters<typeof DeviceRegistry>[0]);
  assert.equal(fs.readFileSync(`${file}.damaged`, "utf8"), "{ cut");
});

test("a restore run as root gives the files to the owner of the folder", () => {
  const target = tempDir(), given: string[] = [];
  const owner = fs.statSync(target);
  restoreInto([{ path: "sub/a.json", data: Buffer.from("{}") }], target, new Date(), { uid: 0, chown: (item, uid, gid) => { assert.deepEqual([uid, gid], [owner.uid, owner.gid]); given.push(path.relative(target, item)); } });
  assert.deepEqual(given.sort(), ["", "sub", path.join("sub", "a.json.restore.tmp")].sort());
  const plain: string[] = [];
  restoreInto([{ path: "a.json", data: Buffer.from("{}") }], tempDir(), new Date(), { uid: 1000, chown: item => plain.push(item) });
  assert.equal(plain.length, 0);
});
