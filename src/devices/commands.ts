/**
 * Sending a command to an actuator: over MQTT (a payload on the device's command topic) or over HTTP (a GET to a URL on the local
 * network). A command a kind does not understand is refused before anything is sent. Nothing here ever logs a URL or a payload.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { isOpeningKind, kindInfo } from "./catalog.js";
import { lookup } from "node:dns/promises";
import { DeviceError, isLanUrl, isLocalUrl, isLoopbackAddress, type Device, type DeviceRegistry } from "./registry.js";

export type Command = "on" | "off" | "toggle";
export const isCommand = (value: unknown): value is Command => value === "on" || value === "off" || value === "toggle";

export type CommandDeps = {
  publish?: (topic: string, payload: string) => Promise<void> | void;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** With this true, a host NAME that resolves to the machine itself is refused when the command is sent (a literal address saved earlier keeps working). */
  refuseLocalCommandUrl?: () => boolean;
  /** With this true, the machine itself is a valid target (simulators and tests on the same machine). */
  allowLoopback?: () => boolean;
  /** The addresses of a host name; the system resolver when none is given. */
  resolveHost?: (host: string) => Promise<string[]>;
};

const defaultResolve = async (host: string): Promise<string[]> => (await lookup(host, { all: true })).map(entry => entry.address);

/** True when the URL's host is a name (not an address written out) and any address it resolves to is the machine itself. A name that does not resolve is left to the request to fail. */
export async function namesThisMachine(url: string, resolveHost: (host: string) => Promise<string[]> = defaultResolve): Promise<boolean> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  if (/^[\d.]+$/.test(host) || host.includes(":") || isLocalUrl(url)) return false;
  const addresses = await resolveHost(host).catch(() => [] as string[]);
  return addresses.some(isLoopbackAddress);
}

/** The state field a command sets (a lock is "locked", a valve "open", the rest "on"). */
export const commandField = (device: Device): "on" | "locked" | "open" => (device.kind === "lock" ? "locked" : isOpeningKind(device.kind) ? "open" : "on");

/** What a toggle turns into, from the state the device last reported. */
export function resolveToggle(device: Device): "on" | "off" { return device.state[commandField(device)] === true ? "off" : "on"; }

export async function sendCommand(registry: DeviceRegistry, id: string, command: Command, deps: CommandDeps): Promise<{ via: "mqtt" | "http"; command: "on" | "off" | "toggle" }> {
  const device = registry.get(id);
  if (!device) throw new DeviceError("not_found", "no such device", 404);
  if (!(kindInfo(device.kind).commands as readonly string[]).includes(command)) throw new DeviceError("unsupported_command", "this kind of device does not take that command");
  const mqtt = device.commands.mqtt, http = device.commands.http;
  if (!mqtt && !http) throw new DeviceError("no_command_channel", "this device has no command topic or URL set up", 409);
  const controller = deps.timeoutMs ?? 5000;
  // Where the device has no toggle of its own, a toggle is the opposite of what it last reported.
  const resolved = command === "toggle" && !((mqtt?.toggle) || (http?.toggle)) ? resolveToggle(device) : command;

  if (mqtt && mqtt[resolved] !== undefined && deps.publish) {
    await deps.publish(mqtt.topic, mqtt[resolved] as string);
    if (mqtt.assume_state && resolved !== "toggle") registry.applyState(id, { [commandField(device)]: resolved === "on" });
    return { via: "mqtt", command: resolved };
  }
  const url = http?.[resolved];
  if (url) {
    if (!isLanUrl(url)) throw new DeviceError("invalid_url", "the command URL is not on the local network");
    if (deps.refuseLocalCommandUrl?.() && !deps.allowLoopback?.() && await namesThisMachine(url, deps.resolveHost ?? defaultResolve)) throw new DeviceError("local_command_url", "a command URL of a device cannot point at the machine of the server itself", 400);
    const response = await (deps.fetchImpl ?? fetch)(url, { method: "GET", signal: AbortSignal.timeout(controller), redirect: "error" }).catch(() => undefined);
    if (!response || !response.ok) throw new DeviceError("command_failed", "the device did not accept the command", 409);
    if (resolved !== "toggle") registry.applyState(id, { [commandField(device)]: resolved === "on" });
    return { via: "http", command: resolved };
  }
  throw new DeviceError("no_command_channel", `this device has nothing set up for "${resolved}"`, 409);
}
