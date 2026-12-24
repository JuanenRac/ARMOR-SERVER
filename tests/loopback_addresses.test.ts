// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// With devices.allow_loopback off (the default) no camera and no device is made or changed with an address of the server itself; what is saved stays.
import assert from "node:assert/strict";
import test from "node:test";
import { cameraTarget, setCameraHostPolicy } from "../src/cameras/host_policy.js";
import { isLoopbackHostName } from "../src/devices/registry.js";
import { lowers, SECURITY_DEFAULTS } from "../src/security_settings.js";
import { startServer, studioCookie } from "./helpers.js";

const json = { "Content-Type": "application/json" };
const own = ["127.0.0.1", "127.1", "127.9.8.7", "2130706433", "0x7f.1", "0.0.0.0", "localhost", "LOCALHOST.", "x.localhost", "localhost.localdomain", "ip6-localhost", "::1", "[::1]", "::ffff:127.0.0.1", "0:0:0:0:0:0:0:1"];

test("the option is off by default and turning it on is told as a loss", () => {
  assert.equal(SECURITY_DEFAULTS["devices.allow_loopback"], false);
  assert.equal(lowers("devices.allow_loopback", false, true), true);
  assert.equal(lowers("devices.allow_loopback", true, false), false);
  for (const host of own) assert.equal(isLoopbackHostName(host), true, host);
  for (const host of ["192.168.0.7", "127.example.lan", "cam.local", "fd00::1"]) assert.equal(isLoopbackHostName(host), false, host);
});

test("a camera or a device at the server itself is refused until the option is on, and what was saved stays", async () => {
  const running = await startServer();
  try {
    const cookie = await studioCookie(running.base);
    const send = async (method: string, path: string, body: unknown): Promise<[number, string | undefined]> => {
      const response = await fetch(`${running.base}${path}`, { method, headers: { ...json, Cookie: cookie }, body: JSON.stringify(body) });
      return [response.status, ((await response.json().catch(() => ({}))) as { code?: string }).code];
    };
    const option = async (values: Record<string, boolean>) => assert.equal((await send("PUT", "/api/v1/security/settings", values))[0], 200);
    const camera = (id: string, host: string, extra: Record<string, unknown> = {}) => send("POST", "/api/v1/cameras/configure", { id, name: id, host, onvifPort: 80, rtspPort: 554, ...extra });
    const commands = (url: string) => ({ http: { on: url, off: "http://192.168.0.7/off" } });
    const device = (id: string, url: string) => send("POST", "/api/v1/devices", { id, name: id, kind: "smart_plug", commands: commands(url) });

    await option({ "cameras.allow_public_hosts": true });
    for (const host of ["127.0.0.1", "127.1", "localhost"]) assert.deepEqual(await camera("cam-own", host), [422, "camera_host_loopback"], host);
    assert.deepEqual(await camera("cam-lan", "192.168.0.203", { snapshotUrl: "http://127.0.0.1:9/a.jpg" }), [422, "camera_host_loopback"], "nor its picture address");
    for (const url of ["http://127.0.0.1:9/on", "http://localhost/on", "http://127.1/on"]) assert.deepEqual(await device("plug-own", url), [400, "local_command_url"], url);
    // the older switch of the command URLs does not open the loopback by itself
    await option({ "devices.refuse_local_command_url": false });
    assert.deepEqual(await device("plug-own", "http://127.0.0.1:9/on"), [400, "local_command_url"]);
    await option({ "devices.refuse_local_command_url": true });

    await option({ "devices.allow_loopback": true });
    assert.equal((await camera("cam-own", "127.0.0.1"))[0], 200);
    assert.equal((await device("plug-own", "http://127.0.0.1:9/on"))[0], 201);
    await option({ "devices.allow_loopback": false });
    assert.equal((await camera("cam-own", "127.0.0.1", { name: "Renamed" }))[0], 200, "a saved camera keeps its address");
    assert.equal((await send("PATCH", "/api/v1/devices/plug-own", { name: "Renamed", commands: commands("http://127.0.0.1:9/on") }))[0], 200, "a saved order stays");
    assert.deepEqual(await send("PATCH", "/api/v1/devices/plug-own", { commands: commands("http://127.0.0.1:10/on") }), [400, "local_command_url"]);
    assert.deepEqual(await camera("cam-own", "127.0.0.2"), [422, "camera_host_loopback"]);
  } finally { setCameraHostPolicy(() => true); await running.stop(); }
});

test("with the loopback allowed a camera there is connected to even while public hosts are not", () => {
  try {
    setCameraHostPolicy(() => false, () => true);
    assert.deepEqual(cameraTarget("127.0.0.1", 554), { host: "127.0.0.1", port: 554 });
    assert.equal(cameraTarget("8.8.8.8", 554).host, "refused.invalid");
    setCameraHostPolicy(() => false);
    assert.equal(cameraTarget("127.0.0.1", 554).host, "refused.invalid");
  } finally { setCameraHostPolicy(() => true); }
});
