/**
 * The whole installation as one file, to keep or to move to another machine: the cameras (without their passwords), the designs of the site, the electricity and the network,
 * the rules, the automations, the devices, the solar equipment that was declared and the levels of the energy alarms; and, for the record, who the users are (names and roles,
 * never a password: they are not imported, an administrator makes them again).
 *
 * Nothing secret is ever in the file: no camera password, no device credential, no token, no user's password hash. Importing is deliberately careful: the designs, the rules and
 * the alarm levels REPLACE what is there (the designs keep their versions, so a mistake is one version away from being undone), and everything that is a list of things with an
 * identifier (cameras, automations, devices, solar equipment) ADDS only what is missing and leaves what exists exactly as it is. A part that is not asked for is not touched, and a
 * part that does not check out is reported and skipped without spoiling the others.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import { isLoopbackHostName, isLoopbackUrl } from "./devices/registry.js";
import { cameraPublic, parseCameraInput, type CameraConnection } from "./cameras/model.js";
import type { AppContext } from "./context.js";
import { parseRules } from "./rules.js";
import { parseArmingModes } from "./arming_modes.js";
import { parseProfileList } from "./arm_profiles.js";
import { parseNoticeChanges } from "./notices.js";
import { parseSheddingSettings } from "./load_shedding.js";
import { lowers, type SecuritySettingKey } from "./security_settings.js";
import { SiteConflict, SiteInvalid } from "./site.js";

export const INSTALLATION_FORMAT = "armor-installation";
export const INSTALLATION_VERSION = 1;
export const PARTS = ["cameras", "site", "electrical", "network", "alarm_design", "solar_design", "rules", "automations", "devices", "solar_devices", "energy_alarms", "arming_modes", "arm_profiles", "notices", "load_shedding", "security_settings", "users"] as const;
export type Part = (typeof PARTS)[number];

export type InstallationBundle = {
  format: typeof INSTALLATION_FORMAT;
  version: number;
  exported_at: string;
  exported_by: string;
  parts: Partial<Record<Part, unknown>>;
};

export type ImportReport = {
  /** For each part that was applied: what happened to it, in words a person can read. */
  applied: Partial<Record<Part, string>>;
  /** Parts asked for that the file does not hold, or that are only kept for the record. */
  skipped: Partial<Record<Part, string>>;
  /** Parts that did not check out: the reason, and nothing of the part was applied. */
  failed: Partial<Record<Part, string>>;
  /** The cameras that were added and need their username and password typed in (the file never holds them). */
  cameras_need_credentials: string[];
};

const MAX_BUNDLE_PARTS_BYTES = 8 * 1024 * 1024;

function stripSecrets<T extends Record<string, unknown>>(value: T, keys: readonly string[]): T {
  const copy: Record<string, unknown> = { ...value };
  for (const key of keys) delete copy[key];
  return copy as T;
}

/** The installation as it is now. `by` is the administrator who asked. */
export function buildBundle(context: AppContext, by: string): InstallationBundle {
  const ffmpeg = false;   // whether live video is available is not part of what is kept
  const parts: Partial<Record<Part, unknown>> = {
    cameras: context.vault.list().map(camera => {
      const { hasCredentials: _has, liveVideoAvailable: _live, ...rest } = cameraPublic(camera, ffmpeg);
      // what is drawn on the picture of the camera travels with it: the parts to leave out, the counting lines, the detection zones and what each arming mode watches
      const overlays = { ...(context.ignoreZones.get(camera.id).length ? { ignore_zones: context.ignoreZones.get(camera.id) } : {}), ...(context.countLines.get(camera.id).length ? { count_lines: context.countLines.get(camera.id) } : {}), ...(context.detectionZones.get(camera.id).zones.length ? { detection: context.detectionZones.get(camera.id) } : {}) };
      return Object.keys(overlays).length ? { ...rest, overlays } : rest;   // the username is kept (it is not a secret to the person who set it up); the password is not in the public view
    }),
    site: context.site.get().site,
    electrical: context.electrical.get().site,
    network: context.network.get().site,
    alarm_design: context.alarmDesign.get().site,
    solar_design: context.solarDesign.get().site,
    rules: context.rules.get(),
    automations: context.automations.list().map(automation => stripSecrets(automation as unknown as Record<string, unknown>, ["last_run", "runs", "created_at"])),
    devices: context.devices.list().map(device => stripSecrets(device as unknown as Record<string, unknown>, ["state", "online", "last_seen", "created_at"])),
    solar_devices: context.solarRegistry.list(),
    energy_alarms: context.energyAlarms.get(),
    arming_modes: (({ modes, schedule, panel_map }) => ({ modes, schedule, ...(panel_map ? { panel_map } : {}) }))(context.armingModes.get()),
    arm_profiles: context.armProfiles.get().profiles,
    notices: context.notices.settings(),
    load_shedding: context.loadShedding.status().settings,
    security_settings: context.securitySettings.stored,
    users: context.users.list().map(user => ({ username: user.username, role: user.role })),
  };
  return { format: INSTALLATION_FORMAT, version: INSTALLATION_VERSION, exported_at: new Date().toISOString(), exported_by: by.slice(0, 60), parts };
}

/** Whether `value` is a bundle this server can read (the shape only: each part is checked when it is applied). */
export function parseBundle(value: unknown): InstallationBundle | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const bundle = value as Record<string, unknown>;
  if (bundle.format !== INSTALLATION_FORMAT || typeof bundle.version !== "number" || bundle.version < 1 || bundle.version > INSTALLATION_VERSION) return null;
  if (typeof bundle.parts !== "object" || bundle.parts === null || Array.isArray(bundle.parts)) return null;
  if (JSON.stringify(bundle.parts).length > MAX_BUNDLE_PARTS_BYTES) return null;
  return {
    format: INSTALLATION_FORMAT, version: bundle.version, exported_at: typeof bundle.exported_at === "string" ? bundle.exported_at : "", exported_by: typeof bundle.exported_by === "string" ? bundle.exported_by : "",
    parts: bundle.parts as Partial<Record<Part, unknown>>,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The security options of a file that may be taken over: those that differ and do not lower the security of this server. A file never loosens anything. */
function safeOptions(context: AppContext, content: unknown): { take: Array<[SecuritySettingKey, unknown]>; left: string[] } {
  if (!isRecord(content)) throw new Error("not a list of options");
  const now = context.securitySettings.stored as unknown as Record<string, unknown>;
  const take: Array<[SecuritySettingKey, unknown]> = [], left: string[] = [];
  for (const [key, value] of Object.entries(content)) {
    if (!(key in now) || now[key] === value) continue;
    if (lowers(key as SecuritySettingKey, now[key], value)) left.push(key);
    else take.push([key as SecuritySettingKey, value]);
  }
  return { take, left };
}
const leftAlone = (left: string[]): string => (left.length ? `; ${left.length} that would lower the security left as they are (${left.slice(0, 6).join(", ")}${left.length > 6 ? ", ..." : ""})` : "");

/** Applies the parts of `bundle` that were asked for (all of them when `wanted` is empty). */
export function applyBundle(context: AppContext, bundle: InstallationBundle, wanted: readonly string[], by: string): ImportReport {
  const report: ImportReport = { applied: {}, skipped: {}, failed: {}, cameras_need_credentials: [] };
  const chosen = new Set<Part>(wanted.length > 0 ? PARTS.filter(part => wanted.includes(part)) : PARTS);
  for (const part of PARTS) {
    if (!chosen.has(part)) continue;
    const content = bundle.parts[part];
    if (content === undefined || content === null) { if (wanted.length > 0 || part !== "site") report.skipped[part] = wanted.length > 0 ? "the file holds none" : "the file holds none"; continue; }
    try {
      switch (part) {
        case "cameras": {
          if (!Array.isArray(content)) throw new Error("not a list");
          let added = 0, kept = 0, invalid = 0;
          for (const item of content) {
            if (!isRecord(item)) { invalid += 1; continue; }
            const existing = typeof item.id === "string" ? context.vault.get(item.id) : undefined;
            if (existing) { kept += 1; continue; }
            // the form of a new camera: everything the file says, with no password (so no username either: a username needs its password)
            const { overlays, ...cameraItem } = item;
            const parsed: CameraConnection | null = parseCameraInput({ ...cameraItem, username: "", password: "" });
            if (!parsed) { invalid += 1; continue; }
            if (!context.securitySettings.get("devices.allow_loopback") && (isLoopbackHostName(parsed.host) || isLoopbackUrl(parsed.snapshotUrl))) { invalid += 1; continue; }
            context.vault.save(parsed);
            if (isRecord(overlays)) {   // a part that does not pass its own check is left out; the camera is still added
              try { if (overlays.ignore_zones !== undefined) context.ignoreZones.set(parsed.id, overlays.ignore_zones); } catch { /* left out */ }
              try { if (overlays.count_lines !== undefined) context.countLines.set(parsed.id, overlays.count_lines); } catch { /* left out */ }
              try { if (overlays.detection !== undefined) context.detectionZones.set(parsed.id, overlays.detection); } catch { /* left out */ }
            }
            report.cameras_need_credentials.push(parsed.id);
            added += 1;
          }
          report.applied.cameras = `${added} added, ${kept} already there${invalid ? `, ${invalid} refused` : ""}`;
          break;
        }
        case "site": case "electrical": case "network": case "alarm_design": case "solar_design": {
          const store = part === "alarm_design" ? context.alarmDesign : part === "solar_design" ? context.solarDesign : context[part];
          if (!isRecord(content)) throw new Error("not a design");
          try { const saved = store.save(content, store.get().revision, `import by ${by}`); report.applied[part] = `replaced (revision ${saved.revision}; the previous one is kept as a version)`; }
          catch (error) {
            if (error instanceof SiteConflict) throw new Error("it changed while importing: try again");
            if (error instanceof SiteInvalid) throw new Error(error.message);
            throw error;
          }
          break;
        }
        case "rules": {
          const parsed = parseRules(content);
          if (!parsed) throw new Error("not valid rules");
          context.rules.set(parsed);
          context.store.sweep();
          report.applied.rules = `replaced (${parsed.zones.length} zones)`;
          break;
        }
        case "automations": {
          if (!Array.isArray(content)) throw new Error("not a list");
          let added = 0, kept = 0, invalid = 0;
          const have = new Set(context.automations.list().map(item => item.id));
          for (const item of content) {
            if (!isRecord(item) || typeof item.id !== "string") { invalid += 1; continue; }
            if (have.has(item.id)) { kept += 1; continue; }
            try { context.automations.create(item as Parameters<typeof context.automations.create>[0]); added += 1; } catch { invalid += 1; }
          }
          report.applied.automations = `${added} added, ${kept} already there${invalid ? `, ${invalid} refused` : ""}`;
          break;
        }
        case "devices": {
          if (!Array.isArray(content)) throw new Error("not a list");
          let added = 0, kept = 0, invalid = 0;
          const have = new Set(context.devices.list().map(item => item.id));
          for (const item of content) {
            if (!isRecord(item) || typeof item.id !== "string") { invalid += 1; continue; }
            if (have.has(item.id)) { kept += 1; continue; }
            try { context.devices.create(item as Parameters<typeof context.devices.create>[0]); added += 1; } catch { invalid += 1; }
          }
          report.applied.devices = `${added} added, ${kept} already there${invalid ? `, ${invalid} refused` : ""}`;
          break;
        }
        case "solar_devices": {
          if (!Array.isArray(content)) throw new Error("not a list");
          let added = 0, kept = 0, invalid = 0;
          const have = new Set(context.solarRegistry.list().map(item => `${item.node_id}/${item.device}`));
          for (const item of content) {
            if (!isRecord(item) || typeof item.node_id !== "string" || typeof item.device !== "string") { invalid += 1; continue; }
            if (have.has(`${item.node_id}/${item.device}`)) { kept += 1; continue; }
            try { context.solarRegistry.save(item); added += 1; } catch { invalid += 1; }
          }
          report.applied.solar_devices = `${added} added, ${kept} already there${invalid ? `, ${invalid} refused` : ""}`;
          break;
        }
        case "energy_alarms": {
          context.energyAlarms.set(content);
          report.applied.energy_alarms = "replaced";
          break;
        }
        case "arming_modes": context.armingModes.replace(content, context.armingModes.get().revision, by); report.applied.arming_modes = "replaced"; break;
        case "arm_profiles": context.armProfiles.replace(content, context.armProfiles.get().revision, by); report.applied.arm_profiles = "replaced"; break;
        case "notices": context.notices.update(content); report.applied.notices = "replaced"; break;
        case "load_shedding": context.loadShedding.configure(content); report.applied.load_shedding = "replaced"; break;
        case "security_settings": {
          const { take, left } = safeOptions(context, content);
          let taken = 0;
          for (const [key, value] of take) { try { context.securitySettings.update({ [key]: value }); taken += 1; } catch { left.push(key); } }
          report.applied.security_settings = `${taken} changed${leftAlone(left)}`;
          break;
        }
        case "users": report.skipped.users = "kept for the record: users are not imported (an administrator makes them again, with their own passwords)"; break;
      }
    } catch (error) {
      report.failed[part] = error instanceof Error ? error.message : "it could not be applied";
    }
  }
  return report;
}

/**
 * What applying `bundle` would do, changing nothing: the same report as applyBundle, in the future tense, so that a person sees it before anything is replaced. Where a part is only
 * fully checked when it is saved (a design, the alarm levels, the items of a list that has more than an identifier to check), the line says so.
 */
export function previewBundle(context: AppContext, bundle: InstallationBundle, wanted: readonly string[]): ImportReport & { dry_run: true } {
  const report: ImportReport & { dry_run: true } = { dry_run: true, applied: {}, skipped: {}, failed: {}, cameras_need_credentials: [] };
  const chosen = new Set<Part>(wanted.length > 0 ? PARTS.filter(part => wanted.includes(part)) : PARTS);
  const listLine = (items: unknown[], have: Set<string>, idOf: (item: Record<string, unknown>) => string | undefined, valid?: (item: Record<string, unknown>) => boolean): string => {
    let added = 0, kept = 0, invalid = 0;
    for (const item of items) {
      const id = isRecord(item) ? idOf(item) : undefined;
      if (!isRecord(item) || id === undefined) { invalid += 1; continue; }
      if (have.has(id)) { kept += 1; continue; }
      if (valid && !valid(item)) { invalid += 1; continue; }
      added += 1;
    }
    return `would add ${added}, ${kept} already there${invalid ? `, ${invalid} would be refused` : ""}`;
  };
  const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
  for (const part of PARTS) {
    if (!chosen.has(part)) continue;
    const content = bundle.parts[part];
    if (content === undefined || content === null) { if (wanted.length > 0 || part !== "site") report.skipped[part] = "the file holds none"; continue; }
    try {
      switch (part) {
        case "cameras":
          if (!Array.isArray(content)) throw new Error("not a list");
          report.applied.cameras = listLine(content, new Set(context.vault.list().map(camera => camera.id)), item => text(item.id), item => parseCameraInput({ ...(({ overlays: _overlays, ...camera }) => camera)(item), username: "", password: "" }) !== null);
          break;
        case "site": case "electrical": case "network": case "alarm_design": case "solar_design":
          if (!isRecord(content)) throw new Error("not a design");
          report.applied[part] = "would be replaced (the previous one is kept as a version; the design is checked when it is saved)";
          break;
        case "rules": {
          const parsed = parseRules(content);
          if (!parsed) throw new Error("not valid rules");
          report.applied.rules = `would be replaced (${parsed.zones.length} zones)`;
          break;
        }
        case "automations":
          if (!Array.isArray(content)) throw new Error("not a list");
          report.applied.automations = listLine(content, new Set(context.automations.list().map(item => item.id)), item => text(item.id));
          break;
        case "devices":
          if (!Array.isArray(content)) throw new Error("not a list");
          report.applied.devices = listLine(content, new Set(context.devices.list().map(item => item.id)), item => text(item.id));
          break;
        case "solar_devices":
          if (!Array.isArray(content)) throw new Error("not a list");
          report.applied.solar_devices = listLine(content, new Set(context.solarRegistry.list().map(item => `${item.node_id}/${item.device}`)), item => (text(item.node_id) && text(item.device) ? `${String(item.node_id)}/${String(item.device)}` : undefined));
          break;
        case "energy_alarms": report.applied.energy_alarms = "would be replaced (checked when it is saved)"; break;
        case "arming_modes": parseArmingModes(content); report.applied.arming_modes = "would be replaced"; break;
        case "arm_profiles": parseProfileList(content); report.applied.arm_profiles = "would be replaced"; break;
        case "notices": parseNoticeChanges(content, context.notices.settings()); report.applied.notices = "would be replaced"; break;
        case "load_shedding": parseSheddingSettings(content); report.applied.load_shedding = "would be replaced"; break;
        case "security_settings": { const { take, left } = safeOptions(context, content); report.applied.security_settings = `would change ${take.length}${leftAlone(left)}`; break; }
        case "users": report.skipped.users = "kept for the record: users are not imported (an administrator makes them again, with their own passwords)"; break;
      }
    } catch (error) {
      report.failed[part] = error instanceof Error ? error.message : "it could not be read";
    }
  }
  if (report.applied.cameras) report.cameras_need_credentials = [];
  return report;
}
