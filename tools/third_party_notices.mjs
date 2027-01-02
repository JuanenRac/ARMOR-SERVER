// Writes docs/THIRD_PARTY_NOTICES.md: what the container image carries that was written by others, taken from package-lock.json (production packages only) and the Dockerfile.
// Run `node tools/third_party_notices.mjs` to write it and `node tools/third_party_notices.mjs --check` to see whether it is current (the test suite does).
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D). GPL-3.0-or-later.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function render() {
  const packages = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")).packages;
  const rows = Object.entries(packages)
    .filter(([where, item]) => where && !item.dev && !item.devOptional)
    .map(([where, item]) => `| ${where.split("node_modules/").pop()} | ${item.version} | ${item.license ?? "see the package"} |`);
  const base = /^FROM (node:\S+)(?! AS)\s*$/m.exec(fs.readFileSync(path.join(root, "Dockerfile"), "utf8").split("\n").filter(line => line.startsWith("FROM ") && !line.includes(" AS ")).join("\n"));
  return ["# Third-party software in the container image", "",
    "The image built by the `Dockerfile` carries, besides this server (GPL-3.0-or-later), software written by others under its own licences. This file is generated from `package-lock.json` and the `Dockerfile`.", "",
    "## In the base of the image", "",
    `- Node.js, from the official image \`${base?.[1] ?? "node"}\` (MIT, with the licences of what it bundles in \`/usr/local/LICENSE\`).`,
    "- FFmpeg, the build of the Debian package `ffmpeg` of that image's distribution (GPL-2.0-or-later, as Debian configures it). Its source is the Debian source package of the same version (`apt-get source ffmpeg`); its licence text is in `/usr/share/doc/ffmpeg/copyright`.",
    "- The other Debian packages of the image, each with its licence in `/usr/share/doc/<package>/copyright`.", "",
    "## npm packages", "",
    "The licence text of each one is in its folder under `/app/node_modules`.", "",
    "| Package | Version | Licence |", "| --- | --- | --- |", ...[...new Set(rows)].sort(), ""].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = path.join(root, "docs", "THIRD_PARTY_NOTICES.md");
  const text = render();
  if (process.argv.includes("--check")) {
    const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8").replace(/\r\n/g, "\n") : "";
    if (current !== text) { console.error("docs/THIRD_PARTY_NOTICES.md is out of date: run node tools/third_party_notices.mjs"); process.exit(1); }
    console.log("NOTICES=CURRENT");
  } else { fs.writeFileSync(target, text); console.log("NOTICES=WRITTEN"); }
}
