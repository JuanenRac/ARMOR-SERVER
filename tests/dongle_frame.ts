/**
 * A frame as a Wi-Fi dongle sends it, for the simulated dongle of the tests. It lives here and not in the server: the server's own module can only build reading questions.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { HEADER_SIZE } from "../src/solar_dongle_protocol.js";

export function dongleFrame(transaction: number, deviceCode: number, address: number, functionCode: number, payload: Uint8Array): Buffer {
  const out = Buffer.alloc(HEADER_SIZE + payload.length);
  out.writeUInt16BE(transaction & 0xffff, 0);
  out.writeUInt16BE(deviceCode & 0xffff, 2);
  out.writeUInt16BE(out.length - 6, 4);
  out.writeUInt8(address & 0xff, 6);
  out.writeUInt8(functionCode, 7);
  out.set(payload, HEADER_SIZE);
  return out;
}
