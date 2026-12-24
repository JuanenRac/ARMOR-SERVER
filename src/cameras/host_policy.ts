/**
 * Where the server may open a connection on behalf of a camera. The address of a camera is typed by an operator and only checked to look like a host name, so a "camera" could
 * be the loopback, the metadata service of a cloud machine or a host on the Internet, with the stored login sent to it. While the option `cameras.allow_public_hosts` is on
 * nothing is checked; with it off (the default) a connection is made only to an address of the house (10/8, 172.16/12, 192.168/16, a unique local IPv6 address): the
 * loopback, the link-local range and every public address are refused, and a host NAME is checked on the address it resolves to when the connection is made.
 * The loopback has its own option, `devices.allow_loopback` (off by default): with it on the machine itself is a camera address too; off, a camera cannot be made or moved there.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import dns from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { isLoopbackAddress, isLoopbackHostName } from "../devices/registry.js";

let allowPublic: () => boolean = () => true;
let allowOwn: () => boolean = () => false;

/** The context tells where the options are read from (functions, so a change in Studio takes effect at once). */
export function setCameraHostPolicy(allow: () => boolean, loopback: () => boolean = () => false): void { allowPublic = allow; allowOwn = loopback; }

/** An address the server may connect to for a camera while public hosts are not allowed. */
const mayConnect = (address: string): boolean => isHouseAddress(address) || (allowOwn() && isLoopbackAddress(address));

/** Whether a camera host is the server itself: written so, or a name that resolves to it. A name that does not resolve is not. */
export async function cameraHostIsServer(host: string): Promise<boolean> {
  if (isLoopbackHostName(host)) return true;
  if (isIP(host.replace(/^\[|\]$/g, "")) !== 0) return false;
  try { return (await dns.promises.lookup(host, { all: true })).some(item => isLoopbackAddress(item.address)); } catch { return false; }
}

/** Whether an IP address is one of the house: private IPv4 ranges, or a unique local IPv6 address (and an IPv4 one written in the IPv6 form). */
export function isHouseAddress(address: string): boolean {
  const text = address.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(text)?.[1];
  const ip = mapped ?? text;
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number) as [number, number];
    return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return isIP(ip) === 6 && /^f[cd][0-9a-f]{2}:/.test(ip);
}

const refused = (): NodeJS.ErrnoException => Object.assign(new Error("the address of the camera is not an address of the house"), { code: "EACCES" });

/** A lookup that refuses what is not of the house, for the connection of a host NAME (the address it resolves to at that moment is the one that is checked). */
export const checkedLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, options, (error, address, family) => {
    if (error) return callback(error, address as never, family as never);
    const list = Array.isArray(address) ? address : [{ address: String(address), family: family ?? 4 }];
    if (list.length === 0 || !list.every(item => mayConnect(item.address))) return callback(refused(), "" as never, 4);
    return callback(null, address as never, family as never);
  });
};

/** What to connect to for a camera: the host and port as they are while public hosts are allowed; otherwise the same with the check of the resolved address, and for an address
 *  that is written as numbers and is not of the house a name that cannot resolve, so that the connection fails the same way. */
export function cameraTarget(host: string, port: number): { host: string; port: number; lookup?: LookupFunction } {
  if (allowPublic()) return { host, port };
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare) !== 0) return mayConnect(bare) ? { host, port } : { host: "refused.invalid", port, lookup: (_name, _options, callback) => callback(refused(), "" as never, 4) };
  return { host, port, lookup: checkedLookup };
}

/** Whether the address typed for a camera may be stored: while public hosts are allowed any host name; otherwise a house address as numbers or a name that resolves to one. */
export async function cameraHostAllowed(host: string): Promise<boolean> {
  if (allowPublic()) return true;
  const bare = host.replace(/^\[|\]$/g, "");
  if (isIP(bare) !== 0) return mayConnect(bare);
  try {
    const found = await dns.promises.lookup(host, { all: true });
    return found.length > 0 && found.every(item => mayConnect(item.address));
  } catch { return false; }
}
