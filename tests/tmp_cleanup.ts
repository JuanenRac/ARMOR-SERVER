// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// Loaded before every test file (see the "test" script of package.json): every folder that a test makes in the temporary folder of the system
// with fs.mkdtempSync is removed when the process of that test file ends, so a run leaves nothing behind. tests/helpers.ts does the same for tempDir().
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

const original = fs.mkdtempSync;
const made: string[] = [];
const root = path.resolve(os.tmpdir());

fs.mkdtempSync = ((prefix: string, options?: unknown) => {
  const dir = (original as (prefix: string, options?: unknown) => string)(prefix, options);
  if (path.resolve(dir).startsWith(root + path.sep)) made.push(dir);
  return dir;
}) as typeof fs.mkdtempSync;
syncBuiltinESMExports();

process.on("exit", () => {
  for (const dir of made) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* a file still open: the system cleans it later */ }
  }
});
