// Taking the protection off a piece of evidence is an administrator's, and a flood of wrong sign-ins from outside does not keep the house out.
// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { SECRETS, startServer, studioCookie } from "./helpers.js";

const json = { "Content-Type": "application/json" };
const signIn = (base: string, username: string, password: string) => fetch(`${base}/api/v1/studio/session`, { method: "POST", headers: json, body: JSON.stringify({ username, password }) });

test("a person who operates may protect evidence and delete what is not protected, but not take the protection off", async () => {
  const running = await startServer();
  try {
    const admin = await studioCookie(running.base);
    assert.equal((await fetch(`${running.base}/api/v1/users`, { method: "POST", headers: { ...json, Cookie: admin }, body: JSON.stringify({ username: "guard", password: "a-long-password-1", role: "operator" }) })).status, 201);
    const operator = ((await signIn(running.base, "guard", "a-long-password-1")).headers.getSetCookie()[0] ?? "").split(";")[0]!;
    const folder = path.join(running.config.dataDir, "media", "cam-gate", "snapshots");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "shot.jpg"), Buffer.alloc(300, 7));
    const url = `${running.base}/api/v1/media/cam-gate/snapshots/shot.jpg`;
    const protect = (cookie: string, value: boolean) => fetch(`${url}/protected`, { method: "PUT", headers: { ...json, Cookie: cookie }, body: JSON.stringify({ protected: value }) });
    assert.equal((await protect(operator, true)).status, 204);
    assert.equal((await protect(operator, false)).status, 403);
    assert.equal((await fetch(url, { method: "DELETE", headers: { Cookie: operator } })).status, 409);
    assert.equal(fs.existsSync(path.join(folder, "shot.jpg")), true);
    assert.equal((await protect(admin, false)).status, 204);
    assert.equal((await fetch(url, { method: "DELETE", headers: { Cookie: operator } })).status, 204);
  } finally { await running.stop(); }
});

test("many wrong sign-ins from the house never close the door to everybody", async () => {
  const running = await startServer();
  try {
    for (let index = 0; index < 45; index += 1) assert.equal((await signIn(running.base, `nobody-${index}`, "wrong-password-1")).status, 401, `try ${index + 1}`);
    assert.equal((await signIn(running.base, SECRETS.ARMOR_STUDIO_USERNAME, SECRETS.ARMOR_STUDIO_PASSWORD)).status, 201);
  } finally { await running.stop(); }
});

test("from outside the limit of the whole server still holds, and it is written down", async () => {
  const running = await startServer({ ARMOR_LOCAL_NETWORKS: "10.99.0.0/16" });   // the test client is then "outside"
  try {
    const answers: number[] = [];
    for (let index = 0; index < 45; index += 1) answers.push((await signIn(running.base, `nobody-${index}`, "wrong-password-1")).status);
    assert.equal(answers.filter(status => status === 401).length, 40);
    assert.equal(answers.at(-1), 429);
    assert.match(fs.readFileSync(path.join(running.config.dataDir, "audit.log"), "utf8"), /studio\.login_flood/);
  } finally { await running.stop(); }
});
