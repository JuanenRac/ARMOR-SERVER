/**
 * A.R.M.O.R. MQTT ingress adapter.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { connect, type MqttClient } from "mqtt";
import { forwardCompatible, parseHealth, parseInfo, parseTelemetry } from "./contracts.js";
import type { IngestLog } from "./ingest_log.js";
import { ArmorStore } from "./store.js";

export function topicKind(topic: string): "telemetry" | "health" | "info" | undefined {
  const parts = topic.split("/");
  if (parts.length !== 4 || parts[0] !== "armor" || parts[1] !== "node" || !parts[2]) return undefined;
  return parts[3] === "telemetry" || parts[3] === "health" || parts[3] === "info" ? parts[3] : undefined;
}

/** The node a topic belongs to (armor/node/<id>/...), or undefined. */
export function topicNode(topic: string): string | undefined {
  const parts = topic.split("/");
  return parts.length === 4 && parts[0] === "armor" && parts[1] === "node" && parts[2] ? parts[2] : undefined;
}

/**
 * The broker's ACL lets a node write only its own topics, so the identity in the
 * topic is the one that was authenticated. A message whose body claims another
 * node would let one compromised node impersonate a neighbour: refuse it.
 */
export function bodyMatchesTopic(topic: string, body: { node_id: string }): boolean {
  return topicNode(topic) === body.node_id;
}

/**
 * A node whose clock is not set yet (no time server reached) tells the time since it started instead of a date, so that it never falls silent for want of a clock. That is not a date:
 * anything before the year 2001 in milliseconds is replaced by the moment the server received the message. A real date is kept as it came.
 */
export const WALL_CLOCK_FROM_MS = 1_000_000_000_000;
export const CLOCK_AHEAD_MS = 5 * 60_000;
export const stampOf = (timestampMs: number, receivedMs: number): number => (timestampMs < WALL_CLOCK_FROM_MS || timestampMs > receivedMs + CLOCK_AHEAD_MS ? receivedMs : timestampMs);

/**
 * `ca` (the PEM of ARMOR_MQTT_CA_FILE) is the one authority trusted for an mqtts:// broker: the certificate of the broker must be signed by it and must vouch for the name or the address
 * in the URL. Without it an mqtts:// address is checked against the machine's usual authorities, and an mqtt:// address is not encrypted, as before.
 */
export function attachMqtt(store: ArmorStore, brokerUrl: string, username?: string, password?: string, log?: IngestLog, ca?: string): MqttClient {
  const client = connect(brokerUrl, { username, password, reconnectPeriod: 2_000, clean: true, protocolVersion: 5, ...(ca ? { ca: [ca], rejectUnauthorized: true } : {}) });
  client.on("connect", () => client.subscribe(["armor/node/+/telemetry", "armor/node/+/health", "armor/node/+/info"], { qos: 1 }));
  client.on("message", (topic, raw) => {
    try {
      const kind = topicKind(topic);
      if (!kind) return;
      const body: unknown = JSON.parse(raw.toString("utf8"));
      // A radar with a newer firmware may add a field: it is ignored and counted, as for every other kind of node, not a reason to refuse all it says.
      const { value: parsed, ignored } = forwardCompatible(() => (kind === "telemetry" ? parseTelemetry(body) : kind === "info" ? parseInfo(body) : parseHealth(body)));
      const message = { ...parsed, timestamp_ms: stampOf(parsed.timestamp_ms, Date.now()) };
      if (!bodyMatchesTopic(topic, message)) throw new Error("node_id does not match the topic");
      if (kind === "telemetry") store.telemetry(message as ReturnType<typeof parseTelemetry>);
      else if (kind === "info") store.info(message as ReturnType<typeof parseInfo>);
      else store.health(message as ReturnType<typeof parseHealth>);
      log?.ok(topic, ignored, raw);
    } catch (error) {
      log?.rejected(topic, error instanceof Error ? error.message : "invalid payload", raw);
      console.warn("ARMOR_MQTT=REJECTED", error instanceof Error ? error.message : "invalid payload");
    }
  });
  return client;
}
