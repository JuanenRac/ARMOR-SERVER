// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
/** Changing the settings of a battery port: off by default, checked before it is sent, followed until the node answers. */
import assert from "node:assert/strict";
import { test as it } from "node:test";

import { PortSettingsService, parsePortSettingsResult, portSettingsTopic } from "../src/port_settings.js";

function make(enabled = true, blocked?: () => boolean) {
  const sent: { topic: string; payload: string }[] = [];
  let now = 1_000_000;
  const service = new PortSettingsService({
    ...(blocked ? { blocked } : {}), enabled: () => enabled, known: (node, device) => node === "solar-1" && device === "battery-1",
    publish: (topic, payload) => { sent.push({ topic, payload }); }, audit: { record: () => undefined }, now: () => now,
  });
  return { service, sent, later: (ms: number) => { now += ms; } };
}
const good = { node: "solar-1", device: "battery-1", chemistry: "lto", nominal_v: 24 };
const limits = { low_alarm_mv: 1800, low_warn_mv: 2000, high_warn_mv: 2700, high_alarm_mv: 2800 };
const code = (run: () => unknown): string => { try { run(); } catch (error) { return (error as { code: string }).code; } return "none"; };

  it("sends nothing while the option is off", () => {
    const { service, sent } = make(false);
    assert.equal(code(() => service.send("admin", good)), "port_settings_disabled");
    assert.equal(sent.length, 0);
  });
  it("publishes the order on the settings topic and takes the answer of the node", () => {
    const { service, sent } = make();
    const order = service.send("admin", { ...good, cell_limits: limits });
    assert.equal(sent[0].topic, "armor/solar/solar-1/settings/command");
    const body = JSON.parse(sent[0].payload);
    assert.deepEqual([body.kind, body.device, body.chemistry, body.nominal_v, body.cell_limits], ["solar_port_settings_command", "battery-1", "lto", 24, limits]);
    assert.equal(code(() => service.send("admin", good)), "busy");
    service.handleResult(parsePortSettingsResult({ kind: "solar_port_settings_result", node_id: "solar-1", timestamp_ms: 1, command_id: order.id, device: "battery-1", accepted: false, refusal: "disabled" }), "solar-1");
    assert.deepEqual([service.list()[0].state, service.list()[0].refusal], ["refused", "disabled"]);
  });
  it("refuses wrong values, limits out of order and an unknown battery", () => {
    const { service, sent } = make();
    assert.equal(code(() => service.send("admin", { ...good, chemistry: "nimh" })), "invalid_request");
    assert.equal(code(() => service.send("admin", { ...good, nominal_v: 36 })), "invalid_request");
    assert.equal(code(() => service.send("admin", { ...good, cell_limits: { ...limits, low_warn_mv: 2750 } })), "invalid_request");
    assert.equal(code(() => service.send("admin", { ...good, device: "other" })), "unknown_device");
    assert.equal(sent.length, 0);
  });
  it("gives up on a node that does not answer", () => {
    const { service, later } = make();
    service.send("admin", good);
    later(31_000);
    assert.equal(service.list()[0].state, "no_answer");
  });
  it("reads only its own topic and a coherent answer", () => {
    assert.equal(portSettingsTopic("armor/solar/solar-1/settings/result"), "solar-1");
    assert.equal(portSettingsTopic("armor/solar/solar-1/settings/command"), undefined);
    assert.throws(() => parsePortSettingsResult({ kind: "solar_port_settings_result", node_id: "solar-1", timestamp_ms: 1, command_id: "a1a1a1a112345678", device: "battery-1", accepted: true, refusal: "invalid" }));
  });

it("does not change the settings of a group that is in service", () => {
  let inService = true;
  const { service, sent } = make(true, () => inService);
  assert.throws(() => service.send("admin", good), (error: { code?: string }) => error.code === "service_session_open");
  assert.equal(sent.length, 0);
  inService = false;
  assert.doesNotThrow(() => service.send("admin", good));
});
