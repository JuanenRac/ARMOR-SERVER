// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// A camera is made, changed and removed by an administrator only, and a viewer reads the cameras without their login and address.
import assert from "node:assert/strict";
import test from "node:test";
import { SECRETS, startServer, studioCookie } from "./helpers.js";

test("an operator cannot make or remove a camera and a viewer does not read the logins and addresses", async () => {
  const running = await startServer();
  try {
    const json = { "Content-Type": "application/json" };
    const admin = { ...json, cookie: await studioCookie(running.base) };
    const camera = { id: "cam-porch", name: "Porch", host: "192.168.0.50", username: "porch-login", password: "porch-secret-pw", rtspPath: "/live", onvifPort: 80, rtspPort: 554 };
    const send = (headers: Record<string, string>, method: string, url: string, body?: unknown) => fetch(`${running.base}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const signIn = async (role: string) => {
      assert.equal((await send(admin, "POST", "/api/v1/users", { username: `u-${role}`, password: `${role}-password-12345`, role })).status, 201);
      const login = await send(json, "POST", "/api/v1/studio/session", { username: `u-${role}`, password: `${role}-password-12345` });
      return { ...json, cookie: (login.headers.getSetCookie()[0] ?? "").split(";")[0] };
    };
    const operator = await signIn("operator"), viewer = await signIn("viewer");
    const service = { ...json, Authorization: `Bearer ${SECRETS.ARMOR_OPERATOR_TOKEN}` };

    // a signed-in account that is not an administrator is told 403, a service token (no account) 401
    for (const [headers, status] of [[operator, 403], [viewer, 403], [service, 401]] as const) assert.equal((await send(headers, "POST", "/api/v1/cameras/configure", camera)).status, status);
    assert.equal((await send(admin, "POST", "/api/v1/cameras/configure", camera)).status, 200);

    for (const [headers, status] of [[operator, 403], [viewer, 403], [service, 401]] as const) assert.equal((await send(headers, "DELETE", "/api/v1/cameras/cam-porch")).status, status);
    assert.equal((await send(operator, "GET", "/api/v1/cameras")).status, 200, "an operator still reads the list");
    assert.equal((await send(service, "GET", "/api/v1/cameras")).status, 200, "a service still reads the list");

    const refused = await send(viewer, "GET", "/api/v1/cameras");
    assert.equal(refused.status, 403);
    assert.doesNotMatch(await refused.text(), /porch-login|porch-secret-pw|192\.168\.0\.50/);
    const views = await send(viewer, "GET", "/api/v1/camera-views");
    assert.equal(views.status, 200);
    const text = await views.text();
    const listed = (JSON.parse(text) as { cameras: Array<Record<string, unknown>> }).cameras;
    assert.deepEqual(listed.map(camera => [camera.id, camera.name, Object.keys(camera).sort()]), [["cam-porch", "Porch", ["id", "liveVideoAvailable", "name", "previewAvailable"]]], "a viewer is told the name and whether it can be watched, nothing of where it is");
    assert.doesNotMatch(text, /porch-login|porch-secret-pw|192\.168\.0\.50/);
    const operatorViews = await (await send(operator, "GET", "/api/v1/camera-views")).text();
    assert.match(operatorViews, /192\.168\.0\.50/, "an operator still sees where it is");
    assert.doesNotMatch(operatorViews, /porch-login|porch-secret-pw/);

    assert.equal((await send(admin, "DELETE", "/api/v1/cameras/cam-porch")).status, 204);
  } finally { await running.stop(); }
});
