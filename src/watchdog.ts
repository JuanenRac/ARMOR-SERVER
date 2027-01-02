/**
 * A program that hangs without ending is not restarted by systemd or Docker: a thread of its own counts the seconds without a beat of the main loop and ends the process, which the
 * service manager then starts again. It counts its own ticks, not the clock, so a machine that was suspended is not taken for a hang. ARMOR_WATCHDOG_S (60; 0 = off).
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { Worker } from "node:worker_threads";

const WATCHER = `
const { workerData } = require("node:worker_threads");
let last = -1, still = 0;
setInterval(() => {
  const now = Atomics.load(workerData.beat, 0);
  still = now === last ? still + 1 : 0;
  last = now;
  if (still >= workerData.seconds) {
    try { require("node:fs").writeSync(2, "ARMOR_SERVER=HUNG no answer for " + workerData.seconds + " s: ending so that the service is started again\\n"); } catch {}
    process.kill(process.pid, "SIGKILL");
  }
}, 1000);
`;

/** Starts the watch and returns what stops it. */
export function startWatchdog(seconds: number): () => void {
  if (seconds <= 0) return () => {};
  const beat = new Int32Array(new SharedArrayBuffer(4));
  const timer = setInterval(() => { Atomics.add(beat, 0, 1); }, 500);
  timer.unref();
  const worker = new Worker(WATCHER, { eval: true, workerData: { beat, seconds } });
  worker.on("error", (error: Error) => console.warn(`ARMOR_SERVER=WARNING the watchdog stopped: ${error.message}`));
  worker.unref();
  return () => { clearInterval(timer); void worker.terminate(); };
}
