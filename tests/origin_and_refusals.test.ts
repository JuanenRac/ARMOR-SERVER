// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// A change asked with a cookie from another page is refused; refusals of strangers are written within a budget; a node removal says who did it.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { RefusalBudget } from "../src/audit.js";
import { startServer, studioCookie } from "./helpers.js";

test("a change with a cookie is taken from this host's pages and refused from another page", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const post = (headers: Record<string, string>) => fetch(`${running.base}/api/v1/alarms/acknowledge`, { method: "POST", headers });
    const other = await post({ cookie, origin: "http://other.example:8000" });
    assert.deepEqual([other.status, ((await other.json()) as { code: string }).code], [403, "origin_not_allowed"]);
    for (const headers of [{ cookie }, { cookie, origin: running.base }] as Record<string, string>[]) assert.notEqual((await post(headers)).status, 403);
    await fetch(`${running.base}/api/v1/nodes/gone-1`, { method: "DELETE", headers: { cookie } });
    const line = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8").split("\n").find(item => item.includes("node.remove"));
    assert.ok(line?.includes('"actor"'), "who removed it is written");
  } finally { await running.stop(); }
});

test("repeated anonymous refusals are written a few times a minute and then counted", async () => {
  let now = 0;
  const budget = new RefusalBudget(() => now, 3);
  assert.deepEqual([1, 2, 3, 4, 5].map(() => budget.admit("a")), [0, 0, 0, undefined, undefined]);
  assert.equal(budget.admit("b"), 0, "another address has its own");
  now = 60_000;
  assert.equal(budget.admit("a"), 2);
  const running = await startServer();
  try {
    for (let index = 0; index < 40; index++) await fetch(`${running.base}/api/v1/devices`);
    const lines = fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8").split("\n").filter(item => item.includes("operator.access"));
    assert.equal(lines.length, 10);
  } finally { await running.stop(); }
});
