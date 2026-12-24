// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// With devices.refuse_local_command_url on, a device order cannot point at the machine of the server itself; what is saved stays.
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { SECURITY_DEFAULTS, lowers } from "../src/security_settings.js";
import { DeviceError, DeviceRegistry, isLocalUrl } from "../src/devices/registry.js";
import { tempDir } from "./helpers.js";

const plug = (url: string, extra: Record<string, unknown> = {}) => ({ name: "Plug", kind: "smart_plug" as const, commands: { http: { on: url, off: "http://192.168.0.7/off" } }, ...extra });

test("the option is on by default and turning it off is told as a loss", () => {
  assert.equal(SECURITY_DEFAULTS["devices.refuse_local_command_url"], true);
  assert.equal(lowers("devices.refuse_local_command_url", true, false), true);
  assert.equal(lowers("devices.refuse_local_command_url", false, true), false);
});

test("what points at the machine itself is told from what does not", () => {
  for (const url of ["http://localhost/on", "http://LOCALHOST./on", "http://127.0.0.1:8080/on", "http://127.1/on", "http://2130706433/on", "http://127.255.0.3/on", "http://x.localhost/on", "http://0.0.0.0/on", "http://[::1]/on"]) assert.equal(isLocalUrl(url), true, url);
  for (const url of ["http://[::ffff:127.0.0.1]/on", "http://[::ffff:7f00:1]/on", "http://[0:0:0:0:0:0:0:1]/on", "http://[::127.0.0.1]/on", "http://[::ffff:0:0]/on", "http://[::]/on", "http://0x7f.1/on", "http://0177.0.0.1/on", "http://0/on", "http://017700000001/on", "http://localhost.localdomain.localhost/on", "http://user:pw@127.0.0.1/on"]) assert.equal(isLocalUrl(url), true, url);
  for (const url of ["http://[::ffff:192.168.0.7]/on", "http://[2001:db8::1]/on"]) assert.equal(isLocalUrl(url), false, url);
  for (const url of ["http://192.168.0.7/on", "http://plug.local/on", "http://10.0.0.1/on", "http://127.example.lan/on", "not a url"]) assert.equal(isLocalUrl(url), false, url);
  for (const url of ["http://169.254.169.254/latest", "http://169.254.0.1/on", "http://[fe80::1]/on", "http://[febf::2]/on", "http://[::ffff:169.254.169.254]/on"]) assert.equal(isLocalUrl(url), true, url);
  for (const url of ["http://169.253.0.1/on", "http://[fec0::1]/on"]) assert.equal(isLocalUrl(url), false, url);
});

test("a new or changed order at the server itself is refused only while the option is on, and a saved one stays", () => {
  let on = false;
  const file = path.join(tempDir(), "devices.json");
  const registry = new DeviceRegistry({ file, refuseLocalCommandUrl: () => on, allowLoopback: () => !on });
  const saved = registry.create({ id: "old-plug", ...plug("http://127.0.0.1:9/on") });
  assert.equal(saved.commands.http?.on, "http://127.0.0.1:9/on", "off: nothing changes");

  on = true;
  assert.throws(() => registry.create({ id: "new-plug", ...plug("http://localhost/on") }), (error: unknown) => error instanceof DeviceError && error.code === "local_command_url" && error.status === 400);
  assert.equal(registry.get("new-plug"), undefined);
  assert.equal(registry.create({ id: "lan-plug", ...plug("http://192.168.0.9/on") }).id, "lan-plug");

  assert.equal(registry.update("old-plug", { name: "Renamed" }).commands.http?.on, "http://127.0.0.1:9/on", "a saved order stays when the device is changed");
  assert.equal(registry.update("old-plug", { commands: plug("http://127.0.0.1:9/on").commands }).name, "Renamed", "the same order sent back is not a change");
  assert.throws(() => registry.update("old-plug", { commands: plug("http://127.0.0.1:10/on").commands }), { code: "local_command_url" });
  assert.throws(() => registry.update("lan-plug", { commands: plug("http://127.0.0.2/on").commands }), { code: "local_command_url" });
  assert.equal(registry.get("lan-plug")?.commands.http?.on, "http://192.168.0.9/on", "a refused change leaves the device as it was");

  registry.flush();
  const reloaded = new DeviceRegistry({ file, refuseLocalCommandUrl: () => true });
  assert.equal(reloaded.get("old-plug")?.commands.http?.on, "http://127.0.0.1:9/on", "the file is read as it is");
  reloaded.close(); registry.close();
});
