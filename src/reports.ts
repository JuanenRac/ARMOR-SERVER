/**
 * Two reports that the Python projects of the family make and this server hands to administrators and operators, each behind its own security option (both off by default):
 *
 *   summary.daily   GET /api/v1/summary/daily   the events of one day turned into counts, serious alarms, patterns and a text in one of the eight languages (ARMOR-SERVER-AI)
 *   vision.heatmap  GET /api/v1/vision/heatmap  the count of activity per cell of a grid laid over a camera's scene (ARMOR-VISION)
 *
 * The summary is run as a command (`python -m armor_server_ai.cli --daily-summary ...`), one at a time, with a time limit, a size limit, an environment that holds nothing but what Python needs (never the tokens, keys or passwords of this server) and arguments that are never read by a shell. What a command
 * says on its error output is never passed on (it can name a path), and what it prints is checked before it leaves: the summary must have exactly the keys of a report. The heat map is asked of
 * the live service of ARMOR-VISION, which keeps the activity engine in memory (a GET with nothing of this server in it, to the loopback address unless `vision.service_remote` is on; with a token, ARMOR_VISION_SERVICE_TOKEN or its file, sent to that service and to nobody else), and a map
 * that says it holds a picture is refused. Anything that is not understood is a 502, never a partial answer.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { Alarm } from "./alarms.js";
import type { ArmorConfig } from "./config.js";
import { dayOf, secondOfDay } from "./day.js";
import type { LogEvent } from "./daily_log.js";
import { isLoopbackHost, parseVisionServiceUrl } from "./security_settings.js";

export const SUMMARY_LANGUAGES = ["en", "es", "de", "fr", "it", "ja", "zh", "pt"] as const;
export type SummaryLanguage = typeof SUMMARY_LANGUAGES[number];
export const isSummaryLanguage = (value: unknown): value is SummaryLanguage => typeof value === "string" && (SUMMARY_LANGUAGES as readonly string[]).includes(value);

/** What a command gave back. `code` is -1 when it could not be started or ran out of time. */
export type ReportResult = { code: number; stdout: Buffer; stderr: string };
export type ReportRun = { program: string; args: string[]; env: Record<string, string>; cwd: string; timeoutMs: number; maxBytes: number };
export type RunReport = (run: ReportRun) => Promise<ReportResult>;

export const runReportCommand: RunReport = run => new Promise(resolve => {
  execFile(run.program, run.args, { env: run.env, cwd: run.cwd, timeout: run.timeoutMs, maxBuffer: run.maxBytes, encoding: "buffer", windowsHide: true, shell: false }, (error, stdout, stderr) => {
    if (!error) return resolve({ code: 0, stdout, stderr: stderr.toString("utf8") });
    const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : -1;
    resolve({ code, stdout: code === 0 ? stdout : Buffer.alloc(0), stderr: stderr.toString("utf8") });
  });
});

/** The answer of a report: a status, and either a JSON body or bytes with their type. */
export type ReportAnswer = { status: number; json: unknown } | { status: 200; type: string; bytes: Buffer };

const fail = (status: number, error: string): ReportAnswer => ({ status, json: { error } });

/** The environment of a command: what Python needs to start and nothing of this server's (no token, key or password), and where its code is. */
export function commandEnv(pythonPath: string): Record<string, string> {
  const env: Record<string, string> = { PYTHONPATH: pythonPath, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONNOUSERSITE: "1" };
  for (const name of ["PATH", "Path", "SYSTEMROOT", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[name]) env[name] = process.env[name]!;
  return env;
}

/** One report at a time, and only a few waiting: a burst of requests does not become a burst of Python processes. */
export class Serial {
  #tail: Promise<unknown> = Promise.resolve();
  #waiting = 0;
  /** `limit` is how many may wait; a function is asked at every request, so a change of the setting applies at once. */
  constructor(private readonly limit: number | (() => number) = 3) {}
  async run<T>(task: () => Promise<T>): Promise<T | "busy"> {
    if (this.#waiting >= (typeof this.limit === "function" ? this.limit() : this.limit)) return "busy";
    this.#waiting++;
    const turn = this.#tail.then(task, task);
    this.#tail = turn.catch(() => undefined);
    try { return await turn; } finally { this.#waiting--; }
  }
}

// ------------------------------------------------------------------ the summary of a day

const IDENTIFIER = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const SEVERITY: Record<string, string> = { critical: "critical", high: "high", warning: "medium" };
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a calendar date written YYYY-MM-DD that is a real day (from the year 2000). */
export function validDate(value: string): boolean {
  const match = DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 2000 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * The events of one day for the summary, from the alarms the server kept: one `alarm` event for each alarm raised that day (in the time zone of the installation) whose code is a plain
 * identifier. The silent alarms are not here, and neither is the free text or the detail of an alarm: only its code, severity, zone and node. Oldest first.
 */
export function dailyEvents(alarms: Alarm[], date: string, sources: DailySources = {}): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const alarm of alarms) {
    if (alarm.silent) continue;
    const at = Date.parse(alarm.raised_at);
    if (!Number.isFinite(at) || dayOf(at) !== date || !IDENTIFIER.test(alarm.code)) continue;
    const detail = alarm.detail ?? {};
    const zone = typeof detail.zone === "string" && IDENTIFIER.test(detail.zone) ? detail.zone : undefined;
    const node = typeof detail.node === "string" && IDENTIFIER.test(detail.node) ? detail.node : alarm.source.type === "node" && IDENTIFIER.test(alarm.source.id) ? alarm.source.id : undefined;
    // a link that was lost: the thing that went silent, and for how long (until it came back or, if it never did, until the end of the day)
    if (LINK_CODES.has(alarm.code)) {
      const who = linkName(alarm.source.id);
      if (who) {
        const ended = alarm.cleared_at ? Date.parse(alarm.cleared_at) : Number.NaN;
        const seconds = Number.isFinite(ended) ? Math.max(0, (ended - at) / 1000) : 86_400 - secondOfDay(at);
        events.push({ t_s: secondOfDay(at), type: "node_link_lost", node: who, duration_s: Math.min(86_400, Math.round(seconds)) });
        continue;
      }
    }
    // a false alarm: a person said so (or said it was not one), or, if nobody said, an intrusion alarm that whoever came in ended with the disarm within a few seconds
    const closed = alarm.cleared_at ? Date.parse(alarm.cleared_at) : Number.NaN;
    const inferred = (sources.falseAlarmS ?? 0) > 0 && INTRUSION_CODES.has(alarm.code) && alarm.acknowledged_by === "disarm" && Number.isFinite(closed) && (closed - at) / 1000 <= (sources.falseAlarmS ?? 0);
    events.push({ t_s: secondOfDay(at), type: "alarm", code: alarm.code, severity: SEVERITY[alarm.severity] ?? "medium", ...(zone ? { zone } : {}), ...(node ? { node } : {}), ...(alarm.false_alarm ?? inferred ? { false_alarm: true } : {}) });
  }
  for (const item of sources.logged ?? []) events.push(item.type === "reading" ? { t_s: item.t_s, type: "reading", node: item.node, sensor: item.sensor, value: item.value } : { t_s: item.t_s, type: "power", watts: item.watts });
  return events.sort((a, b) => (a.t_s as number) - (b.t_s as number));
}

/** What else the summary of a day is made from besides the alarms: the samples of the daily log of that day, and how soon a disarm makes an intrusion alarm a false one (0: never inferred). */
export type DailySources = { logged?: LogEvent[]; falseAlarmS?: number };
/** The alarms that say a link was lost: a node, a camera, a device, a solar, alarm, network or electrical node went silent. */
const LINK_CODES = new Set(["node_down", "camera_down", "device_offline", "solar_offline", "alarm_offline", "network_offline", "electrical_offline"]);
const INTRUSION_CODES = new Set(["intrusion", "door_open", "window_open", "motion", "glass_break", "vibration"]);
const linkName = (id: string): string | undefined => { const name = id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64); return IDENTIFIER.test(name) ? name : undefined; };

const REPORT_KEYS = ["findings", "summary", "text"];

export type DailyDeps = { config: ArmorConfig; run: RunReport; alarms: () => Alarm[]; language: SummaryLanguage; timeoutMs?: number; /** The most bytes the command may print (ARMOR_SUMMARY_MAX_BYTES; 4 MiB when not given). */ maxBytes?: number; sources?: (date: string) => DailySources };

/** The summary of `date` in `language`, or the reason it cannot be made. */
export async function dailySummary(deps: DailyDeps, date: string, language: SummaryLanguage): Promise<ReportAnswer> {
  const { python, dailySummaryAiDir, dailySummaryConfig } = deps.config.reports;
  const source = dailySummaryAiDir ? path.join(dailySummaryAiDir, "src") : "";
  if (!dailySummaryAiDir || !dailySummaryConfig || !fs.existsSync(path.join(source, "armor_server_ai", "cli.py")) || !fs.statSync(dailySummaryConfig, { throwIfNoEntry: false })?.isFile()) return fail(503, "daily_summary_not_configured");
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "armor-summary-"));
  try {
    const file = path.join(folder, "day.jsonl");
    fs.writeFileSync(file, dailyEvents(deps.alarms(), date, deps.sources?.(date)).map(event => JSON.stringify(event)).join("\n"), { encoding: "utf8", mode: 0o600 });
    const result = await deps.run({ program: python, args: ["-m", "armor_server_ai.cli", "--daily-summary", file, "--summary-config", dailySummaryConfig, "--json", "--lang", language], env: commandEnv(source), cwd: folder, timeoutMs: deps.timeoutMs ?? 20_000, maxBytes: deps.maxBytes ?? 4 * 1024 * 1024 });
    if (result.code === 2 && /is off/.test(result.stderr)) return fail(503, "daily_summary_off_in_settings");
    if (result.code !== 0) return fail(502, "daily_summary_failed");
    let report: Record<string, unknown>;
    try { report = JSON.parse(result.stdout.toString("utf8")) as Record<string, unknown>; } catch { return fail(502, "daily_summary_failed"); }
    const keys = typeof report === "object" && report !== null && !Array.isArray(report) ? Object.keys(report).sort() : [];
    const known = keys.every(key => REPORT_KEYS.includes(key) || key === "ai_note");
    if (!known || !REPORT_KEYS.every(key => keys.includes(key)) || typeof report.text !== "string" || !Array.isArray(report.findings) || typeof report.summary !== "object" || report.summary === null) return fail(502, "daily_summary_failed");
    return { status: 200, json: { date, language, summary: report.summary, findings: report.findings, text: report.text, ...(typeof report.ai_note === "string" ? { ai_note: report.ai_note } : {}) } };
  } catch {
    return fail(502, "daily_summary_failed");
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ the heat map

export const HEATMAP_FORMATS = ["json", "png", "svg"] as const;
const CAMERA = /^[A-Za-z0-9._-]{1,80}$/;
const TYPES: Record<string, string> = { json: "application/json", png: "image/png", svg: "image/svg+xml" };

/** The query of the heat map, checked: only camera, format and scale, each a plain value. Null when something else is in it. */
export function heatmapQuery(query: Record<string, unknown>): { camera?: string; format: string; scale: string } | null {
  if (Object.keys(query).some(key => !["camera", "format", "scale"].includes(key))) return null;
  const { camera, format = "json", scale = "16" } = query;
  if (camera !== undefined && (typeof camera !== "string" || !CAMERA.test(camera))) return null;
  if (typeof format !== "string" || !(HEATMAP_FORMATS as readonly string[]).includes(format)) return null;
  if (typeof scale !== "string" || !/^\d{1,2}$/.test(scale) || Number(scale) < 1 || Number(scale) > 64) return null;
  return { ...(camera !== undefined ? { camera } : {}), format, scale };
}

/** What the live service of ARMOR-VISION answered, or null when it could not be reached in time. */
export type VisionAnswer = { status: number; type: string; body: Buffer } | null;
export type FetchVision = (url: string, timeoutMs: number, maxBytes: number, token?: string) => Promise<VisionAnswer>;

/**
 * The real call: one GET, no redirect followed, no header of this server sent (no token, no cookie), the answer cut at `maxBytes`. `timeoutMs` is for the whole answer: a service that
 * drips its bytes (each pause short, the whole never ending) or that closes in the middle of its answer is not waited for longer, and a half answer is never handed on.
 */
export const fetchVisionService: FetchVision = (url, timeoutMs, maxBytes, token) => new Promise(resolve => {
  let done = false;
  let request: http.ClientRequest | undefined;
  const finish = (answer: VisionAnswer): void => {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    if (answer === null) request?.destroy();
    resolve(answer);
  };
  const deadline = setTimeout(() => finish(null), timeoutMs);
  try {
    const parsed = new URL(url);
    const get = parsed.protocol === "https:" ? https.get : http.get;
    request = get(parsed, { timeout: timeoutMs, headers: { Accept: "*/*", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, agent: false }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) { finish(null); return; }
        chunks.push(chunk);
      });
      response.on("end", () => finish({ status: response.statusCode ?? 0, type: String(response.headers["content-type"] ?? ""), body: Buffer.concat(chunks) }));
      response.on("error", () => finish(null));
      response.on("aborted", () => finish(null));
      response.on("close", () => { if (!response.complete) finish(null); });
    });
    request.on("timeout", () => finish(null));
    request.on("error", () => finish(null));
  } catch { finish(null); }
});

export type HeatmapDeps = { url: string; remote: boolean; fetch: FetchVision; timeoutMs?: number; token?: string; /** The most bytes the service may answer (ARMOR_VISION_MAX_BYTES; 16 MiB when not given). */ maxBytes?: number };

/**
 * The heat map the query asks for, or the reason it cannot be given. It is asked of the live service of ARMOR-VISION (which keeps the activity engine in memory); nothing is replayed per
 * request. An address that is not set up, not valid, or not this machine while `vision.service_remote` is off is "not configured": the request never leaves.
 */
export async function heatmap(deps: HeatmapDeps, query: { camera?: string; format: string; scale: string }): Promise<ReportAnswer> {
  const service = parseVisionServiceUrl(deps.url);
  if (!service || (!deps.remote && !isLoopbackHost(service.host))) return fail(503, "heatmap_not_configured");
  // a token is never sent in clear to another machine: plain http is for this machine only (what was saved before the rule is held back too)
  if (deps.token && service.origin.startsWith("http:") && !isLoopbackHost(service.host)) return fail(503, "heatmap_not_configured");
  const params = new URLSearchParams({ ...(query.camera ? { camera: query.camera } : {}), format: query.format, scale: query.scale });
  const result = await deps.fetch(`${service.origin}/heatmap?${params.toString()}`, deps.timeoutMs ?? 20_000, deps.maxBytes ?? 16 * 1024 * 1024, deps.token || undefined);
  if (!result) return fail(502, "heatmap_failed");
  if (result.status === 401 || result.status === 403) return fail(502, "heatmap_failed");   // a token the service does not accept is a fault of the set-up; what it said is not passed on
  const body = result.body;
  if (result.status === 400) return fail(400, "invalid_query");
  if (result.status === 404) return fail(404, body.toString("utf8").startsWith("unknown camera") ? "unknown_camera" : "heatmap_pipeline_off");
  if (result.status !== 200 || result.type.split(";")[0]!.trim().toLowerCase() !== TYPES[query.format]) return fail(502, "heatmap_failed");
  if (query.format === "json") {
    // positions only: a map that does not say so, or that is not the shape of a map, is not passed on
    try {
      const map = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      if (map.contains_images !== false || map.schema !== "armor.vision.heatmap/v1" || typeof map.camera_id !== "string" || !CAMERA.test(map.camera_id) || !Array.isArray(map.weights) || !Array.isArray(map.normalized)) return fail(502, "heatmap_failed");
      return { status: 200, json: map };
    } catch { return fail(502, "heatmap_failed"); }
  }
  if (query.format === "png" && !body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return fail(502, "heatmap_failed");
  if (query.format === "svg" && !body.subarray(0, 512).toString("utf8").includes("<svg")) return fail(502, "heatmap_failed");
  return { status: 200, type: TYPES[query.format]!, bytes: body };
}

// ------------------------------------------------------------------ the crossings of the counting lines

/** The crossings of each counting line as ARMOR-VISION counts them: camera -> line -> { to_left, to_right }, whole numbers only. */
export type LineCounts = Record<string, Record<string, { to_left: number; to_right: number }>>;
const LINE_ID = /^[A-Za-z0-9._-]{1,80}$/;

/**
 * The counts of the crossings, asked of the live service of ARMOR-VISION (it keeps them in memory). The answer must be the schema armor.vision.counts/v1 and nothing but counts: a camera or a line
 * with an odd name, a count that is not a whole number, or any other field makes it "failed" and nothing of it is passed on. Not set up is as for the heat map: the request never leaves.
 */
export async function lineCounts(deps: HeatmapDeps): Promise<ReportAnswer> {
  const service = parseVisionServiceUrl(deps.url);
  if (!service || (!deps.remote && !isLoopbackHost(service.host))) return fail(503, "counts_not_configured");
  if (deps.token && service.origin.startsWith("http:") && !isLoopbackHost(service.host)) return fail(503, "counts_not_configured");
  const result = await deps.fetch(`${service.origin}/counts`, deps.timeoutMs ?? 20_000, deps.maxBytes ?? 16 * 1024 * 1024, deps.token || undefined);
  if (!result) return fail(502, "counts_failed");
  if (result.status === 404) return fail(404, "counts_pipeline_off");
  if (result.status !== 200 || result.type.split(";")[0]!.trim().toLowerCase() !== "application/json") return fail(502, "counts_failed");
  try {
    const answer = JSON.parse(result.body.toString("utf8")) as Record<string, unknown>;
    if (typeof answer !== "object" || answer === null || Object.keys(answer).sort().join() !== "cameras,schema" || answer.schema !== "armor.vision.counts/v1") return fail(502, "counts_failed");
    const cameras = answer.cameras;
    if (typeof cameras !== "object" || cameras === null || Array.isArray(cameras)) return fail(502, "counts_failed");
    const out: LineCounts = {};
    for (const [camera, lines] of Object.entries(cameras as Record<string, unknown>)) {
      if (!CAMERA.test(camera) || typeof lines !== "object" || lines === null || Array.isArray(lines)) return fail(502, "counts_failed");
      out[camera] = {};
      for (const [line, counted] of Object.entries(lines as Record<string, unknown>)) {
        const value = counted as { to_left?: unknown; to_right?: unknown } | null;
        if (!LINE_ID.test(line) || typeof value !== "object" || value === null || Object.keys(value).sort().join() !== "to_left,to_right"
          || !Number.isSafeInteger(value.to_left) || !Number.isSafeInteger(value.to_right) || (value.to_left as number) < 0 || (value.to_right as number) < 0) return fail(502, "counts_failed");
        out[camera]![line] = { to_left: value.to_left as number, to_right: value.to_right as number };
      }
    }
    return { status: 200, json: { cameras: out } };
  } catch { return fail(502, "counts_failed"); }
}

