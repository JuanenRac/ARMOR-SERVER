// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// One limit of refused sign-in tries for the whole server, on top of the one per place and the one per person and place.
import assert from "node:assert/strict";
import test from "node:test";
import { startServer, studioCookie } from "./helpers.js";

const json = { "Content-Type": "application/json" };
// A try that comes from the Internet, as the named reverse proxy tells it.
const outside = { ...json, "X-Forwarded-For": "203.0.113.9", "X-Forwarded-Proto": "https" };

test("many different accounts tried from outside are stopped by the limit of the whole server", async () => {
  const running = await startServer({ ARMOR_TRUST_PROXY: "loopback" });
  try {
    const wrong = async (name: string) => (await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: outside, body: JSON.stringify({ username: name, password: "not-the-password" }) })).status;
    const seen = new Set<number>();
    for (let index = 0; index < 45; index += 1) seen.add(await wrong(`nobody-${index}`));
    assert.equal(seen.has(401), true, "the first tries are plainly refused");
    assert.equal(seen.has(429), true, "after forty refused tries the server says too many");
    assert.ok((await studioCookie(running.base)).length > 0, "the house still signs in");
  } finally { await running.stop(); }
});

test("correct sign-ins never use up the limit of refused tries", async () => {
  const running = await startServer();
  try {
    for (let index = 0; index < 5; index += 1) assert.ok((await studioCookie(running.base)).length > 0);
  } finally { await running.stop(); }
});

test("tries that the limit of one account already refused do not use up the limit of the whole server", async () => {
  const running = await startServer({ ARMOR_TRUST_PROXY: "loopback" });
  try {
    for (let index = 0; index < 45; index += 1) await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: outside, body: JSON.stringify({ username: "nobody", password: "not-the-password" }) });
    const other = await fetch(`${running.base}/api/v1/studio/session`, { method: "POST", headers: outside, body: JSON.stringify({ username: "somebody", password: "not-the-password" }) });
    assert.equal(other.status, 401, "somebody else from outside is still heard");
  } finally { await running.stop(); }
});
