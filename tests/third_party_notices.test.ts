// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
// @ts-expect-error a plain script, without types
import { render } from "../tools/third_party_notices.mjs";

const root = path.resolve(import.meta.dirname, "..");
const read = (name: string): string => fs.readFileSync(path.join(root, name), "utf8").replace(/\r\n/g, "\n");

test("the notices of third-party software are current, name every production dependency and FFmpeg, and travel in the image", () => {
  const text = (render as () => string)();
  assert.equal(read("docs/THIRD_PARTY_NOTICES.md"), text, "run node tools/third_party_notices.mjs");
  for (const name of Object.keys((JSON.parse(read("package.json")) as { dependencies: Record<string, string> }).dependencies)) assert.ok(text.includes(`| ${name} |`), name);
  assert.match(text, /FFmpeg/);
  assert.match(read("Dockerfile"), /^COPY .*docs\/THIRD_PARTY_NOTICES\.md/m);
});
