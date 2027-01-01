// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
// What the server listens to on the broker and how its orders leave it, apart from the radar nodes (mqtt.ts). Kept out of app.ts so that the whole table can be tested without a broker.
import type { MqttClient } from "mqtt";
import { stampOf } from "./mqtt.js";
import { healthTopic, isNodeBirth, isNodeWill, parseNodeHealth } from "./node_health.js";
import { batteryTopic, parseBatteryResult } from "./battery_ops.js";
import { historyTopic, parseHistoryResult } from "./battery_history_reads.js";
import { parseServiceResult, parseServiceState, serviceTopic } from "./battery_service.js";
import { parsePortSettingsResult, portSettingsTopic } from "./port_settings.js";
import { parseRadarEvent, radarEventTopic } from "./radar_events.js";
import { controlTopic, maintenanceTopic, parseControlResult, parseMaintenance } from "./node_control.js";
import { networkTopic, parseNetworkMessage } from "./network.js";
import { electricalTopic, parseElectricalMessage, parseElectricalResult } from "./electrical.js";
import { alarmTopic, parseAlarmMessage, parseAlarmResult } from "./alarm.js";
import { parseSolarMessage, parseSolarSystem, solarSystemTopic, solarTopic } from "./solar.js";
import type { AppContext } from "./context.js";
import type { RouteTable } from "./mqtt_router.js";

/** The orders of this server to the nodes. A command is never retained and is sent at most once: an old one must never be delivered later. */
export function attachCommandLinks(context: AppContext, mqtt: Pick<MqttClient, "connected" | "publish">): void {
  context.switchLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 0, retain: false }); };
  context.alarmLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 0, retain: false }); };
  context.controlLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 0, retain: false }); };
  context.batteryLink.publish = (topic, payload) => { if (!mqtt.connected) throw new Error("the MQTT broker is not connected"); mqtt.publish(topic, payload, { qos: 0, retain: false }); };
}

/** The table (see mqtt_router.ts). The broker lets a node write only its own topics, so a body that names another node or device is refused. */
export function buildRoutes(context: AppContext): RouteTable {
  return [
    // The gateway nodes that read solar inverters and batteries: armor/solar/{node}/{device}/state.
    { subscribe: ["armor/solar/+/+/state"], named: solarTopic, parse: parseSolarMessage, fallback: "invalid solar payload", mismatch: "node_id and device do not match the topic",
      matches: (message: ReturnType<typeof parseSolarMessage>, named: [string, string]) => message.node_id === named[0] && message.device === named[1], apply: message => context.solar.ingest(message) },
    // The summary every solar gateway node publishes of what it reads, with the alerts it raised on its own: armor/solar/{node}/system.
    { subscribe: ["armor/solar/+/system"], named: solarSystemTopic, parse: parseSolarSystem, fallback: "invalid solar system summary",
      matches: (message: ReturnType<typeof parseSolarSystem>, named: string) => message.node_id === named, apply: message => context.solar.ingestSystem(message) },
    // The nodes that measure the house's electrical network: armor/electrical/{node}/state, and what a node answers to a command to its switch.
    { subscribe: ["armor/electrical/+/state"], named: (topic: string) => electricalTopic(topic), parse: parseElectricalMessage, fallback: "invalid electrical payload",
      matches: (message: ReturnType<typeof parseElectricalMessage>, named: string) => message.node_id === named, apply: message => context.electricalNodes.ingest(message) },
    { subscribe: ["armor/electrical/+/result"], named: (topic: string) => electricalTopic(topic, "result"), parse: parseElectricalResult, fallback: "invalid electrical result",
      matches: (message: ReturnType<typeof parseElectricalResult>, named: string) => message.node_id === named, apply: (message, named) => context.electricalSwitching.handleResult(message, named) },
    // What a gateway node answers to an order to write to a battery: armor/solar/{node}/maintenance/result.
    { subscribe: ["armor/solar/+/maintenance/result"], named: (topic: string) => batteryTopic(topic, "result"), parse: parseBatteryResult, fallback: "invalid battery result",
      matches: (message: ReturnType<typeof parseBatteryResult>, named: string) => message.node_id === named, apply: (message, named) => context.batteryWrite.handleResult(message, named) },
    // What a gateway node answers to a request for the history a battery keeps itself, in pieces: armor/solar/{node}/history/result.
    { subscribe: ["armor/solar/+/history/result"], named: (topic: string) => historyTopic(topic, "result"), parse: parseHistoryResult, fallback: "invalid battery history",
      matches: (message: ReturnType<typeof parseHistoryResult>, named: string) => message.node_id === named, apply: (message, named) => context.batteryHistoryReads.handleResult(message, named) },
    // What a gateway node answers to an order of the battery service mode, and the state of a session: armor/solar/{node}/service/result and .../session.
    { subscribe: ["armor/solar/+/service/result"], named: (topic: string) => serviceTopic(topic, "result"), parse: parseServiceResult, fallback: "invalid service result",
      matches: (message: ReturnType<typeof parseServiceResult>, named: string) => message.node_id === named, apply: (message, named) => context.batteryService.handleResult(message, named) },
    { subscribe: ["armor/solar/+/service/session"], named: (topic: string) => serviceTopic(topic, "session"), parse: parseServiceState, fallback: "invalid service state",
      matches: (message: ReturnType<typeof parseServiceState>, named: string) => message.node_id === named, apply: (message, named) => context.batteryService.handleState(message, named) },
    // What a gateway node answers to a change of the settings of a battery port: armor/solar/{node}/settings/result.
    { subscribe: ["armor/solar/+/settings/result"], named: portSettingsTopic, parse: parsePortSettingsResult, fallback: "invalid port settings result",
      matches: (message: ReturnType<typeof parsePortSettingsResult>, named: string) => message.node_id === named, apply: (message, named) => context.portSettings.handleResult(message, named) },
    // What a node answers to an order of remote control (restart, pause, standby ...): armor/control/{node}/result. The orders themselves are published only by this server (the broker's
    // access list allows no one else), and an answer of `all` is no answer.
    { subscribe: ["armor/control/+/result"], named: (topic: string) => controlTopic(topic, "result"), parse: parseControlResult, fallback: "invalid control result",
      matches: (message: ReturnType<typeof parseControlResult>, named: string) => message.node_id === named, apply: (message, named) => context.nodeControl.handleResult(message, named) },
    // A node that is about to be quiet on purpose says so: armor/control/{node}/maintenance, retained (so it is also read when this server starts). The server believes it only for its own bound.
    { subscribe: ["armor/control/+/maintenance"], named: maintenanceTopic, parse: parseMaintenance, fallback: "invalid maintenance signal",
      matches: (message: ReturnType<typeof parseMaintenance>, named: string) => message.node_id === named, apply: (message, named) => context.nodeControl.handleMaintenance(message, named) },
    // The nodes that watch the local network: armor/network/{node}/state.
    { subscribe: ["armor/network/+/state"], named: networkTopic, parse: parseNetworkMessage, fallback: "invalid network payload",
      matches: (message: ReturnType<typeof parseNetworkMessage>, named: string) => message.node_id === named, apply: message => context.networkNodes.ingest(message) },
    // The alarm nodes: their state is armor/alarm/{node}/state and their answer to a command armor/alarm/{node}/result.
    { subscribe: ["armor/alarm/+/result"], named: (topic: string) => alarmTopic(topic, "result"), parse: parseAlarmResult, fallback: "invalid alarm result",
      matches: (message: ReturnType<typeof parseAlarmResult>, named: string) => message.node_id === named, apply: (message, named) => context.alarmCommands.handleResult(message, named) },
    { subscribe: ["armor/alarm/+/state"], named: (topic: string) => alarmTopic(topic), parse: parseAlarmMessage, fallback: "invalid alarm payload",
      // the signed copy this server published itself, heard again: the original was already taken, the copy must not overwrite a newer state
      intercept: (body: unknown) => context.alarmStateSigner.isOwn(body),
      matches: (message: ReturnType<typeof parseAlarmMessage>, named: string) => message.node_id === named, apply: message => context.alarmNodes.ingest(message) },
    // The events of the perimeter engine of a radar node (a zone taken or left, a line crossed, a covered sensor, a sensor whose own Bluetooth is open ...): armor/radar/{node}/events, QoS 1. A
    // repeat of an event (the same start and sequence number) is kept once.
    { subscribe: ["armor/radar/+/events"], named: radarEventTopic, parse: parseRadarEvent, fallback: "invalid radar event",
      matches: (message: ReturnType<typeof parseRadarEvent>, named: string) => message.node_id === named, apply: (message: ReturnType<typeof parseRadarEvent>) => { context.radarEvents.ingest(message); } },
    // The health report of every family of node: armor/health/{node}. A report older than the one before is dropped, and a node without a clock is stamped on arrival. The same
    // topic carries the broker's last will for the node (the node was lost without saying goodbye) and the birth it says each time it connects, both retained: see isNodeWill and isNodeBirth in node_health.ts.
    { subscribe: ["armor/health/+"], named: healthTopic, parse: parseNodeHealth, fallback: "invalid node health payload",
      intercept: (body: unknown, named: string) => { if (isNodeWill(body, named)) { context.nodeLife.gone(named); context.nodeControl.handleOffline(named); return true; } if (isNodeBirth(body, named)) { context.nodeLife.report(named); return true; } return false; },
      matches: (message: ReturnType<typeof parseNodeHealth>, named: string) => message.node_id === named, apply: message => context.nodeHealth.ingest({ ...message, timestamp_ms: stampOf(message.timestamp_ms, Date.now()) }) },
  ];
}
