/**
 * The shared context every route module receives: configuration, stores and
 * the two authorisation checks. Building it in one place keeps the routes small
 * and lets tests assemble an isolated server.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
import fs from "node:fs";
import type { RequestHandler } from "express";
import { unixTransport, type AdminAgent } from "./admin.js";
import { FirmwareService } from "./firmware.js";
import { pinnedPanelOf } from "./node_panel_proxy.js";
import { gatePath } from "./gate_path.js";
import { remoteMayUseAdminRoute } from "./remote_admin_gate.js";
import { remoteMayRequest } from "./remote_policy.js";
import { AiGateway } from "./ai.js";
import { SecuritySettings } from "./security_settings.js";
import { setCameraHostPolicy } from "./cameras/host_policy.js";
import { ingestCaller as ingestCallerOf, NodeTokens, SharedTokenWatch, type IngestCaller } from "./http/node_token.js";
import { createAuditLog, RefusalBudget, type AuditLog } from "./audit.js";
import { CameraVault } from "./cameras/vault.js";
import { LiveNotices } from "./live_events.js";
import { DiscoveryGate } from "./cameras/discovery.js";
import { cameraGlance, cameraPublic, cameraView, type CameraConnection } from "./cameras/model.js";
import type { ArmorConfig } from "./config.js";
import { hasBearer, SessionStore, type EndedSession, type HeaderSource } from "./http/auth.js";
import { UserStore, type PublicUser } from "./users.js";
import { classify, type Origin } from "./origin.js";
import { TotpStore } from "./totp.js";
import { BalanceWatcher } from "./energy_balance.js";
import { TrustedDevices } from "./trusted_devices.js";
import { EvidenceLibrary } from "./media/evidence.js";
import { RelayManager, StreamTickets } from "./media/relay.js";
import { AlarmCapture } from "./capture_on_alarm.js";
import { CameraWatcher } from "./cameras/health.js";
import { Escalator } from "./escalation.js";
import { BackupService } from "./backup.js";
import { ElectricalEnergy } from "./electrical_energy.js";
import { LoadShedding } from "./load_shedding.js";
import { RolloutStore } from "./firmware_rollout.js";
import { PtzController } from "./cameras/ptz.js";
import { CommandSigner } from "./command_signature.js";
import { EventLog, type ArmorEventBody } from "./events.js";
import { AlarmCentre, AlarmRules, type AlarmQuery } from "./alarms.js";
import { DuressLog, type DuressVia } from "./duress_log.js";
import { AutomationEngine, type Action } from "./automations.js";
import { DeviceRegistry, type DeviceChange } from "./devices/registry.js";
import { sendCommand, type Command } from "./devices/commands.js";
import { isTriggered } from "./devices/catalog.js";
import { AlarmZoneFeed, ZoneFeedSigner } from "./alarm_zone_feed.js";
import { AlarmStateSigner } from "./alarm_state_signature.js";
import { VisionTimeline } from "./vision_timeline.js";
import { CaptureOnDetect } from "./capture_on_detect.js";
import { IgnoreZones } from "./ignore_zones.js";
import { IgnoreProposals } from "./ignore_proposals.js";
import { CountLines } from "./count_lines.js";
import { DetectionZones } from "./detection_zones.js";
import { FcmDevices, fcmChannel, parseServiceAccount } from "./push_fcm.js";
import { GeoIpDatabase } from "./geoip.js";
import { LoginCountries } from "./login_places.js";
import { KnownNodes } from "./known_nodes.js";
import { SiteStore } from "./site.js";
import { SolarStore, parseSolarInverter } from "./solar.js";
import { DONGLE_FILE, SolarDongle } from "./solar_dongle.js";
import { BatteryHistory } from "./battery_history.js";
import { ElectricalStore, STALE_READING_MS } from "./electrical.js";
import { EnergyHistory } from "./energy_history.js";
import { TopologyStore } from "./energy_topology.js";
import { SwitchingService } from "./electrical_switching.js";
import { BatteryWriteService } from "./battery_write.js";
import { BatteryCampaignService } from "./battery_campaign.js";
import { BatteryHistoryReads } from "./battery_history_reads.js";
import { AlarmStore, type AlarmMessage, type AlarmOrigin } from "./alarm.js";
import { ArmProfileStore } from "./arm_profiles.js";
import { ArmingModes } from "./arming_modes.js";
import { ModePanelSync } from "./mode_panel_sync.js";

/** The key of the alarm for a panel that did not confirm the arming mode: one at a time. */
const MODE_PANEL_ALARM = "mode_panel_sync";
import { NodeHealthStore } from "./node_health.js";
import { PortSettingsService } from "./port_settings.js";
import { BatteryService, fileBookStore } from "./battery_service.js";
import { NodeControlService } from "./node_control_service.js";
import { AlarmCommands } from "./alarm_commands.js";
import { DeviceNotes, NetworkStore } from "./network.js";
import { NetworkCommands } from "./network_commands.js";
import { DeviceCredentials } from "./device_credentials.js";
import { SystemMonitor } from "./system_metrics.js";
import { Heartbeat } from "./heartbeat.js";
import { SolarRegistry, batteryProfile } from "./solar_registry.js";
import { AlertNotifier, alertMessageFor, withPushData } from "./notify.js";
import { NoticeGate, NoticeStore } from "./notices.js";
import { homeAssistantChannel, ntfyChannel, telegramChannel, type NotifyChannel } from "./channels.js";
import { FileStatePersistence } from "./persistence.js";
import { RulesFile } from "./rules.js";
import { ArmorStore, type SystemState } from "./store.js";
import { PreferencesStore } from "./preferences.js";
import { PresenceStore } from "./presence.js";
import { IngestLog } from "./ingest_log.js";
import { VisionCounters } from "./vision_counters.js";
import { IngestRecorder } from "./ingest_recorder.js";
import { DiagnosticTokens } from "./diagnostic_tokens.js";
import { NodeDiagnosticsStore } from "./node_diagnostics.js";
import { RadarEventStore, type RadarEvent } from "./radar_events.js";
import { EnergyAlarmStore } from "./energy_alarms.js";
import { JsonFile } from "./history.js";
import { FullCharges, parseBalancingAlarmSettings, parseCellJudgeSettings } from "./cell_judge.js";
import { BatteryNotices } from "./battery_notices.js";
import { ClientRegistry, ConnectionTracker, identify, NodeLife, systemBody, systemFromAudit, type Sighting, type SystemInput } from "./connections.js";
import path from "node:path";
import { SoundLibrary, SpokenCache } from "./alarm_audio.js";
import { DailyLog } from "./daily_log.js";
import { fetchVisionService, runReportCommand, type FetchVision, type RunReport } from "./reports.js";

export type AppContext = {
  config: ArmorConfig;
  /** The clients that connect (Studio, the phone, the panels of the nodes, the voice service...) and the connection events of the history. */
  connections: ConnectionTracker;
  /** Writes an event of the system (a node, the broker, a setting, a service...) in the history. */
  recordSystem: (input: SystemInput) => void;
  /** The sighting of the client that made this request, with the user when there is one. */
  sightingOf: (request: HeaderSource & { ip?: string }, user?: string) => Sighting;
  /** Which nodes are there, to tell when one appears or disappears. */
  nodeLife: NodeLife;
  store: ArmorStore;
  events: EventLog;
  rules: RulesFile;
  notifier: AlertNotifier;
  /** Whether the link to the MQTT broker is up (false without a broker); app.ts sets it. */
  brokerConnected: () => boolean;
  /** The notice levels and the minimum, and the gate that sums up repeated alarms. */
  notices: NoticeStore;
  noticeGate: NoticeGate;
  escalator: Escalator;
  cameraWatcher: CameraWatcher;
  ptz: PtzController;
  audit: AuditLog;
  studioSessions: SessionStore;
  operatorSessions: SessionStore;
  /** The second factor of the sign-in, and the proof of identity that critical actions ask for when the session came from outside the house. */
  totp: TotpStore;
  /** The phones that hold a key pair registered with the server and may renew their session by signing a challenge (see trusted_devices.ts). */
  trustedDevices: TrustedDevices;
  /** Where a request comes from, by the address the server sees (behind a proxy: the one ARMOR_TRUST_PROXY names). */
  originOfRequest: (request: { ip?: string }) => Origin;
  requireElevated: RequestHandler;
  users: UserStore;
  /** Language, theme and the saved weather place, kept per account rather than per browser or address. */
  preferences: PreferencesStore;
  presence: PresenceStore;
  devices: DeviceRegistry;
  alarms: AlarmCentre;
  /** The record of the duress alarms, apart from every trail (see duress_log.ts). */
  duressLog: DuressLog;
  /**
   * Raises the silent duress alarm for the request's signed-in person and records it in the duress log. With the option alarm.duress_hide_trail on the alarm is also shown to the wall panels and to
   * every session but this one (which is kept from seeing it) and goes to the phones of everybody else; off, it is the silent alarm it always was.
   */
  raiseDuress(request: HeaderSource, actor: string, via: DuressVia): void;
  /** What the sessions of this request may see of the alarms: an administrator takes in the silent ones, everybody the ones shown to all, and nobody the ones kept from this session. */
  alarmQuery(request: HeaderSource): AlarmQuery;
  alarmRules: AlarmRules;
  /** The levels at which batteries and inverters raise alarms (editable from Studio). */
  energyAlarms: EnergyAlarmStore;
  fullCharges: FullCharges;
  batteryNotices: BatteryNotices;
  automations: AutomationEngine;
  /** Signs the critical commands and gives each node its own key (see command_signature.ts). */
  commandSigner: CommandSigner;
  backup: BackupService;
  site: SiteStore;
  electrical: SiteStore;
  /** What the ARMOR-NODE-ELECTRICAL nodes measure on the house's network. */
  electricalNodes: ElectricalStore;
  /** The energy of every electrical channel, day by day (a meter that wraps or is reset does not break the sum). */
  electricalEnergy: ElectricalEnergy;
  /** What the ARMOR-NETWORK nodes see on the local network, the names an operator gave the devices, and the network design drawn in Studio. */
  networkNodes: NetworkStore;
  networkNotes: DeviceNotes;
  /** The manual orders waiting for an ARMOR-NETWORK node and what it reported of them. */
  networkCommands: NetworkCommands;
  /** The logins kept for the web administration of the devices of the network, encrypted (see device_credentials.ts). */
  deviceCredentials: DeviceCredentials;
  /** How the machine is doing (processor, memory, temperatures, disks, network cards): sampled while the server runs, see system_metrics.ts. */
  systemMonitor: SystemMonitor;
  /** The dead-man ping (heartbeat.ts): sends only while the option heartbeat.enabled is on and ARMOR_HEARTBEAT_URL is set. */
  heartbeat: Heartbeat;
  network: SiteStore;
  /** The alarm drawn in Studio's Alarm Designer (panels, sensors, sirens and how they are joined). */
  alarmDesign: SiteStore;
  solarDesign: SiteStore;
  /** The one way a command reaches an electrical node's switch: off unless the operator turned it on (see electrical_switching.ts). */
  electricalSwitching: SwitchingService;
  /** Where its commands are published; set when the broker is connected (never retained, at most once). */
  switchLink: { publish?: (topic: string, payload: string) => void };
  /** The firmware campaigns on battery stacks, one module at a time (see battery_campaign.ts). */
  batteryCampaigns: BatteryCampaignService;
  /** The history a battery keeps itself, read through its node only when somebody asks (battery_history_reads.ts). */
  batteryHistoryReads: BatteryHistoryReads;
  /** The one way an order to write to a Pylontech battery leaves this server: off unless the operator turned it on (see battery_write.ts). */
  batteryWrite: BatteryWriteService;
  /** Where its orders are published; set when the broker is connected (never retained, at most once). */
  batteryLink: { publish?: (topic: string, payload: string) => void };
  /** What the ARMOR-NODE-ALARM nodes say about the house's alarm. */
  alarmNodes: AlarmStore;
  /** The one way a command reaches an alarm node's panel: off unless the operator turned it on (see alarm_commands.ts). */
  alarmCommands: AlarmCommands;
  /** The named ways of arming a panel (Away, Home, Night, the owner's own), sent inside the arm command (see arm_profiles.ts). */
  armProfiles: ArmProfileStore;
  /** The arming modes (away, home, night) with their zones, delays and timetable; off unless the setting alarm.arming_modes is on (see arming_modes.ts). */
  armingModes: ArmingModes;
  /** Choosing a mode also arms the alarm panels with its profile; off unless the setting alarm.mode_panel_sync is on (see mode_panel_sync.ts). */
  modePanelSync: ModePanelSync;
  /** Arm away for a caller that knows no modes (the control token, the voice assistant): with the arming modes on it is the mode away, with its panel sync; off, the armed of always. */
  armAway: (by: string) => SystemState;
  /** Disarm for a caller that checked its own access (the control token, the voice assistant): with the arming modes on the report of the panels is cleared (a panel is not disarmed from here). */
  disarmAll: (by: string) => SystemState;
  /** The latest health report of every node and what is wrong with it (see node_health.ts). */
  nodeHealth: NodeHealthStore;
  /** The read-only diagnostic tokens an administrator issues (see diagnostic_tokens.ts): only their hash is kept. */
  diagnosticTokens: DiagnosticTokens;
  /** The latest diagnostic package and log each node delivered when it was asked (see node_diagnostics.ts). */
  nodeDiagnostics: NodeDiagnosticsStore;
  /** The newest events of the perimeter engine of each radar node (see radar_events.ts). */
  radarEvents: RadarEventStore;
  /** The orders given to the nodes from Studio and the phone (restart, pause, standby, identify, diagnostics, maintenance) and what each node did (see node_control_service.ts). */
  nodeControl: NodeControlService;
  portSettings: PortSettingsService;
  /** The battery service mode and the book of batteries by serial number (see battery_service.ts). */
  batteryService: BatteryService;
  /** Where its orders are published; set when the broker is connected (never retained, at most once). */
  controlLink: { publish?: (topic: string, payload: string) => void };
  /** Where its commands are published; set when the broker is connected (never retained, at most once). */
  alarmLink: { publish?: (topic: string, payload: string) => void };
  /** Signs the zone messages and gives each panel its key. */
  zoneFeedSigner: ZoneFeedSigner;
  /** Signs the copy of each alarm state the server publishes while server.alarm_state_signature is on, and recognises its own copy when it hears it again. */
  alarmStateSigner: AlarmStateSigner;
  /** The security options an administrator turns on and off from Studio (see security_settings.ts). */
  securitySettings: SecuritySettings;
  /** The sounds an administrator uploaded for the origins of an alarm, and the spoken sentences already made. */
  alarmSounds: SoundLibrary;
  /** How the summary of a day and the heat map run their Python command (a test stands in for it). */
  runReport: RunReport;
  fetchVision: FetchVision;
  /** The readings and the power the summary of a day uses (daily_log.ts); records only while summary.daily is on. */
  dailyLog: DailyLog;
  spokenAlarms: SpokenCache;
  /** The Zigbee sensors linked to the zones of the alarm panels, told to the panel while this server holds the radio. */
  alarmZoneFeed: AlarmZoneFeed;
  /** The photos and the video taken by themselves when a camera sees something while the perimeter is armed. */
  captureOnDetect: CaptureOnDetect;
  /** The notices of the console channel: something changed (see live_events.ts). */
  live: LiveNotices;
  visionTimeline: VisionTimeline;
  /** The parts of each camera's picture that the observation service does not look at. */
  ignoreZones: IgnoreZones;
  /** The areas to ignore that the observation service proposes while the setting ai.learn is on, waiting for an administrator. */
  ignoreProposals: IgnoreProposals;
  /** The counting lines drawn on each camera's picture. */
  countLines: CountLines;
  detectionZones: DetectionZones;
  /** The Android phones that asked for push through Firebase; empty and unused unless ARMOR_FCM_SERVICE_ACCOUNT is set. */
  fcmDevices: FcmDevices;
  /** The country of an address, from the database the owner put on this machine (ARMOR_GEOIP_DB); null when there is none or it could not be read. */
  geoip: GeoIpDatabase | null;
  /** The countries each person has signed in from outside the house. */
  loginCountries: LoginCountries;
  /** The electrical nodes, alarm panels and network watchers that have ever spoken, and when: a restart does not make a node that is dead at that moment disappear. */
  knownNodes: KnownNodes;
  /** Reports as silent the known nodes that have said nothing since the server started (called now and then). */
  reportSilentNodes: () => void;
  /** Whether push through Firebase is on. */
  fcmEnabled: boolean;
  /** The way to the admin agent, or null when there is none (see admin.ts). */
  admin: AdminAgent | null;
  /** The maintenance agent: updates from GitHub, the system's updates and the root console (see routes/maintenance.ts). */
  maintenance: AdminAgent | null;
  /** Updating the firmware of field nodes from Studio (see firmware.ts). */
  firmware: FirmwareService;
  /** What the observation service may ask (see ai.ts). */
  ai: AiGateway;
  /** The token of the observation service, and only that (an operator session or token does not open the /api/v1/ai routes). */
  requireAi: RequestHandler;
  /** The solar inverters and batteries the gateway nodes report. */
  solar: SolarStore;
  /** The local reader of an inverter's Wi-Fi dongle; nothing is open while solar.wifi_dongle is off. */
  solarDongle: SolarDongle;
  /** The history of every battery module and its cells, on disk. */
  batteryHistory: BatteryHistory;
  /** What the batteries, inverters and grid meters took and gave, hour by hour, kept for years. */
  energyHistory: EnergyHistory;
  /** Whose each battery source and inverter path is (see energy_topology.ts). */
  energyTopology: TopologyStore;
  loadShedding: LoadShedding;
  /** The settings of the staged firmware rollout (the option admin.firmware_rollout turns them on). */
  firmwareRollout: RolloutStore;
  /** The solar equipment an operator declared, kept in a file. */
  solarRegistry: SolarRegistry;
  balanceWatcher: BalanceWatcher;
  /** What the broker and the ingest routes handed over: taken, refused and ignored fields per topic. */
  ingestLog: IngestLog;
  /** How many events of the vision service were taken, by kind and by what was done with each (counters of the Prometheus page). */
  visionCounters: VisionCounters;
  /** The optional copy of the node traffic (ingest_recorder.ts): writes only while the option ingest.recording is on. */
  ingestRecorder: IngestRecorder;
  /** Who speaks to the node routes: the node with its own token, or (unless nodes.ingest_strict is on) a board still holding the shared one, which is noted so Studio can list it. */
  ingestCaller: (request: Parameters<typeof ingestCallerOf>[0], nodeId: unknown) => IngestCaller;
  /** The tokens of the nodes, made from a key of this server (http/node_token.ts). */
  nodeTokens: NodeTokens;
  /** The nodes that still spoke with the shared token. */
  sharedTokenWatch: SharedTokenWatch;
  /** The MQTT side of devices: set once the broker client exists. */
  deviceLink: { publish?: (topic: string, payload: string) => void; resubscribe?: () => void };
  sendDeviceCommand(id: string, command: Command): ReturnType<typeof sendCommand>;
  /** The Studio user behind this request's session cookie, if any. */
  studioUser(request: HeaderSource): PublicUser | undefined;
  vault: CameraVault;
  evidence: EvidenceLibrary;
  relays: RelayManager;
  tickets: StreamTickets;
  discovery: DiscoveryGate;
  operatorAuthorized(request: HeaderSource): boolean;
  requireOperator: RequestHandler;
  /** A signed-in Studio user with the administrator role (bearer tokens are service credentials and do not qualify). */
  requireAdmin: RequestHandler;
  /** Answers 403 `remote_policy` (and records it); the guards and the backstop in app.ts use it. */
  refuseRemote: (request: HeaderSource & { method: string; path: string }, response: Parameters<RequestHandler>[1]) => unknown;
  publicCamera(camera: CameraConnection): ReturnType<typeof cameraPublic>;
  viewCamera(camera: CameraConnection): ReturnType<typeof cameraView>;
  /** What an account that only looks sees of a camera (no address, no port, no path). */
  glanceCamera(camera: CameraConnection): ReturnType<typeof cameraGlance>;
};

export type ContextOverrides = Partial<Pick<AppContext, "audit" | "admin" | "maintenance" | "firmware" | "ai" | "runReport" | "fetchVision">> & { broadcast?: (state: SystemState) => void; now?: () => number };

/** The power of the house for the daily log: the main meter. A channel called main or grid if there is one; otherwise the largest AC channel (the meter that sees all the others). Undefined when no channel says. */
export function housePower(channels: Array<{ id: string; domain: string; power_w?: number }>): number | undefined {
  const main = channels.find(channel => (channel.id === "main" || channel.id === "grid") && typeof channel.power_w === "number");
  if (main) return Math.max(0, main.power_w!);
  const watts = channels.filter(channel => channel.domain === "ac" && typeof channel.power_w === "number").map(channel => channel.power_w!);
  return watts.length ? Math.max(0, Math.max(...watts)) : undefined;
}

export function createContext(config: ArmorConfig, overrides: ContextOverrides = {}): AppContext {
  const baseAudit = overrides.audit ?? createAuditLog(config.dataDir, undefined, undefined, config.auditChain);
  // What the audit trail says is also told to the history, in its own vocabulary (see systemFromAudit): the audit entry is recorded first and a failure of the history never reaches the caller.
  const audit: AuditLog = { record(event) { baseAudit.record(event); try { const input = systemFromAudit(event); if (input) recordSystem(input); } catch { /* the history never breaks what it records */ } } };
  const ended: { tell?: (info: EndedSession, reason: "expired" | "logout" | "revoked") => void } = {};
  const warn = (message: string) => console.warn(message);
  // The name of a session cookie depends on whether the server speaks HTTPS: a browser that once met this server over HTTPS keeps its Secure cookie for the
  // host, and a page over plain HTTP is not allowed to replace a Secure cookie of the same name - the login seemed to work and then nothing stuck (found for real
  // after the HTTPS trial was undone). Different names for the two cases cannot shadow each other.
  const studioSessions = new SessionStore({ cookieName: config.cookieSecure ? "__Host-armor_studio_sid" : "armor_studio_sid", cookiePath: "/", ttlMs: config.studioSessionTtlMs, secure: config.cookieSecure, file: path.join(config.dataDir, "sessions.json"), remoteIdleMs: config.remoteIdleMs, maxAgeMs: config.studioSessionMaxAgeMs, rotateIds: () => securitySettings.get("session.rotate_id") === true, onEnd: (info, reason) => ended.tell?.(info, reason) });
  const operatorSessions = new SessionStore({ cookieName: config.cookieSecure ? "__Secure-armor_operator_sid" : "armor_operator_sid", cookiePath: "/api/v1", ttlMs: config.operatorSessionTtlMs, secure: config.cookieSecure });
  if (config.cameraKeyIsFallback) warn("ARMOR_CAMERA_CONFIG_KEY is not set; using the migration fallback derived from ARMOR_CONTROL_TOKEN");
  const vault = new CameraVault({
    file: path.join(config.dataDir, "cameras.json"),
    secret: config.cameraConfigKey,
    // Earlier releases encrypted with the control token: migrate once when a dedicated key is introduced.
    legacySecret: config.cameraKeyIsFallback ? undefined : config.controlToken,
    warn,
  });
  const securityChanged: { tell?: (changes: Record<string, unknown>) => void } = {};
  const securitySettings = new SecuritySettings(path.join(config.dataDir, "security-settings.json"), {
    environment: () => ({ "alarm.disarm_pin": config.disarmPinEnv, "panel.voice": config.panelVoiceEnv, "panel.silence": config.panelSilenceEnv, ...(config.visionServiceToken !== "" ? { "vision.service_token_set": true } : {}) }),
    initial: { "nodes.maintenance_max_s": config.nodeMaintenanceMaxS, "nodes.ingest_strict": config.ingestStrict, "solar.battery_write": config.batteryWrite, "admin.cm5_update": config.cm5Update, "admin.update_bundle": config.updateBundle, "admin.app_updates": config.appUpdates, "admin.firmware_store": config.firmwareStore.enabled, "admin.firmware_screen_push": config.firmwareScreenPush.enabled, "admin.firmware_unsigned_bench": config.firmwareUnsignedUploads, "voice.turn_max_bytes": config.voiceTurnMaxBytes, "voice.reply_audio_max_bytes": config.voiceReplyAudioMaxBytes, "summary.log_days": config.dailyLogDays, "summary.reading_every_s": config.dailyLogReadingEveryS, "summary.power_every_s": config.dailyLogPowerEveryS, "summary.false_alarm_s": config.dailyFalseAlarmS, "reports.timeout_s": config.reportTimeoutS, "reports.queue_max": config.reportQueueMax, "reports.requests_per_minute": config.reportRequestsPerMinute, "vision.service_url": config.visionServiceUrl, "media.retention_snapshot_days": Math.round(config.mediaRetentionSnapshotMs / 86_400_000), "media.retention_recording_days": Math.round(config.mediaRetentionRecordingMs / 86_400_000) },
    onChange: changes => securityChanged.tell?.(changes),
  });
  setCameraHostPolicy(() => securitySettings.get("cameras.allow_public_hosts"), () => securitySettings.get("devices.allow_loopback"));
  const sharedTokenWatch = new SharedTokenWatch(node => warn(`ingest: ${node} still speaks with the shared token; give it its own token (Studio, Security) before turning nodes.ingest_strict on`));
  const nodeTokens = new NodeTokens(path.join(config.dataDir, "node-token.key"));
  const ingestCaller: AppContext["ingestCaller"] = (request, nodeId) => {
    const caller = ingestCallerOf(request, config.ingestToken, securitySettings.get("nodes.ingest_strict"), nodeId, nodeTokens);
    sharedTokenWatch.note(nodeId, caller, (overrides.now ?? Date.now)());
    return caller;
  };
  const dailyLog = new DailyLog({
    file: path.join(config.dataDir, "daily-log.json"), warn, now: overrides.now,
    enabled: () => securitySettings.get("summary.daily"), days: () => securitySettings.get("summary.log_days"), readingEveryS: () => securitySettings.get("summary.reading_every_s"),
    powerEveryS: () => securitySettings.get("summary.power_every_s"), maxEventsPerDay: config.dailyLogMaxEvents, maxBytes: config.dailyLogMaxBytes, sensorFields: config.dailyLogSensors,
  });
  const alarmSounds = new SoundLibrary(path.join(config.dataDir, "alarm-sounds"));
  const spokenAlarms = new SpokenCache();
  const rtspProxy = () => securitySettings.get("media.rtsp_proxy");
  const evidence = new EvidenceLibrary({ root: path.join(config.dataDir, "media"), proxy: rtspProxy, ffmpegPath: config.ffmpegPath, stallMs: config.recordingStallS * 1000, maxBytes: config.maxMediaBytes, retentionMs: config.mediaRetentionMs, retentionByKind: () => ({ snapshot: securitySettings.get("media.retention_snapshot_days") * 86_400_000, recording: securitySettings.get("media.retention_recording_days") * 86_400_000 }), warn });
  const relays = new RelayManager({ proxy: rtspProxy, ffmpegPath: config.ffmpegPath, maxRelays: config.maxMjpegRelays, stallMs: config.liveStallS * 1000, fps: config.liveFps, width: config.liveWidth, lowFps: config.liveLowFps, lowWidth: config.liveLowWidth });
  const events = new EventLog({ file: path.join(config.dataDir, "events.log") });
  const clients = new ClientRegistry({ file: path.join(config.dataDir, "connections.json"), now: overrides.now });
  const connections = new ConnectionTracker(clients, body => events.append(body));
  const recordSystem = (input: SystemInput): void => { events.append(systemBody(input)); };
  const nodeLife = new NodeLife(path.join(config.dataDir, "node-life.json"), recordSystem);
  const sightingOf = (request: HeaderSource & { ip?: string }, user?: string): Sighting => ({ ...identify(request), ...(request.ip ? { ip: request.ip } : {}), ...(user ? { user } : {}), origin: originOfRequest(request) });
  ended.tell = (info, reason) => {
    const user = info.userId ? users.get(info.userId)?.username : undefined;
    connections.ended({ ...identify({ header: name => (name.toLowerCase() === "user-agent" ? info.agent : undefined) }), ...(info.agent ? { agent: info.agent } : {}), ...(info.ip ? { ip: info.ip } : {}), ...(user ? { user } : {}), ...(info.origin ? { origin: info.origin } : {}) },
      reason === "expired" ? "session_expired" : reason === "logout" ? "logout" : "session_ended");
  };
  const knownNodes = new KnownNodes({ file: path.join(config.dataDir, "known-nodes.json"), now: overrides.now, warn });
  const alarmCaptureHolder: { capture?: AlarmCapture } = {};
  const rules = new RulesFile(path.join(config.dataDir, "rules.json"), config.alertDwellMs, warn);
  const backup = new BackupService({ dataDir: config.dataDir, stateDir: config.dataDir, now: overrides.now ? () => new Date(overrides.now!()) : undefined, onEvent: (action, outcome, detail) => { recordSystem({ category: "backup", action, outcome, subject: detail.slice(0, 60) }); } });
  // The other places the alarms go. The address of Telegram can only be changed by the environment, for the tests that stand in for it.
  const channels: NotifyChannel[] = [];
  if (config.telegram) channels.push(telegramChannel({ token: config.telegram.token, chatIds: config.telegram.chatIds, api: process.env.ARMOR_TELEGRAM_API || undefined }));
  if (config.ntfy) channels.push(ntfyChannel({ url: config.ntfy.url, token: config.ntfy.token || undefined }));
  const fcmDevices = new FcmDevices(path.join(config.dataDir, "fcm-devices.json"));
  let geoip: GeoIpDatabase | null = null;
  if (config.geoipDb) {
    try { geoip = GeoIpDatabase.open(config.geoipDb); } catch (error) { warn(`The country database named by ARMOR_GEOIP_DB cannot be used (${error instanceof Error ? error.message : "unreadable"}); sign-ins are not told by country.`); }
  }
  const notices = new NoticeStore(path.join(config.dataDir, "notice-settings.json"));
  const loginCountries = new LoginCountries(path.join(config.dataDir, "login-countries.json"));
  if (config.fcmServiceAccount) channels.push(fcmChannel({ account: parseServiceAccount(fs.readFileSync(config.fcmServiceAccount, "utf8")), devices: fcmDevices, dataOnly: config.fcmDataOnly, appleNotice: config.fcmAppleNotice, wants: (user, message) => notices.always(message) || message.level === undefined || message.level >= notices.effectiveMin(user) }));
  if (config.homeAssistant) channels.push(homeAssistantChannel({ url: config.homeAssistant.url, webhookId: config.homeAssistant.webhookId }));
  const notifier = new AlertNotifier({ webhookUrl: config.alertWebhookUrl ?? undefined, webhookSecret: config.alertWebhookSecret || undefined, audit, channels, language: config.alertLanguage, silentPush: () => securitySettings.get("alarm.duress_hide_trail") === true, notices, pendingFile: path.join(config.dataDir, "notify-pending.json") });
  const deviceLink: AppContext["deviceLink"] = {};
  const controlHolder: { service?: NodeControlService } = {};
  // Everything that happens goes through one place: written to the history, announced, checked for alarms, offered to the automations.
  const arming: { modes?: ArmingModes } = {};
  const live = new LiveNotices({ enabled: () => securitySettings.get("live.events") });
  /** The people whose phones must not be told of the duress alarm being raised right now (it is raised in one synchronous call, so this is only ever set during it). */
  let duressSkip: ReadonlySet<string> | undefined;
  // A line of the history that could be told carries its level; a repeated lesser alarm waits in the gate and is told as one summary (see notices.ts).
  const noticeGate: NoticeGate = new NoticeGate({
    store: notices,
    muted: source => { const device = source.split("/")[1]; return device !== undefined && networkNotes.get(device)?.mute_ports === true; },
    tell: summary => {
      const event = events.append(summary.body), mode = store.snapshot().mode;
      if (event.type === "alarm") live.notify("alarm", event.alarm_id, event.id);
      notifier.send(withPushData(summary.message, event, mode));
    },
  });
  const appendEvent = (body: ArmorEventBody) => {
    const mark = noticeGate.mark(body, alertMessageFor({ ...body, id: 0, at: new Date().toISOString() }, store.snapshot().mode));
    return events.append(mark ? { ...body, ...mark } : body);
  };
  const tell = (event: ReturnType<typeof appendEvent>): void => {
    if (event.held === "muted") return;
    // A radar intrusion at an entry: nothing goes out until the delay is over. The alarm the centre raises then is what is told; a disarm in time tells nobody.
    if (event.type === "alert" && event.to === "high" && (arming.modes?.entryDelayMs("node", event.node_id) ?? 0) > 0) return;
    if (event.type === "alarm" && event.held === "grouped") {
      const message = alertMessageFor(event, store.snapshot().mode);
      if (message) noticeGate.hold(event, message);
    } else notifier.notify(event, store.snapshot().mode);
  };
  const record = (body: ArmorEventBody): void => {
    // A silent alarm (a duress disarm) is told to the places nobody at the panel can see and is NOT written in the history that every console reads.
    // With alarm.duress_hide_trail on it also reaches the phones of everybody but the person who disarmed, and the other consoles are told that an alarm changed (what they may then read is decided per session).
    if (body.type === "alarm" && body.silent) {
      notifier.notify({ ...body, id: 0, at: new Date().toISOString() }, store.snapshot().mode, duressSkip ? { skipUsers: duressSkip } : {});
      if (securitySettings.get("alarm.duress_hide_trail") === true) live.notify("alarm", body.alarm_id);
      return;
    }
    const event = appendEvent(body);
    if (event.type === "alarm") live.notify("alarm", event.alarm_id, event.id);
    else if (event.type === "device") live.notify("device", event.device_id, event.id);
    if (event.type === "node") { if (event.to === "online") nodeLife.report(event.node_id); else nodeLife.gone(event.node_id); }
    // A node that is being restarted on purpose, or is in maintenance, is not news to wake anybody for (it stays in the history).
    // Outside what the mode in force defends, a node or a camera going quiet is not news (the same question the alarm centre asks).
    const undefended = (event.type === "node" && event.to !== "online" && arming.modes?.guards("node", event.node_id) === false) || (event.type === "camera" && event.to === "offline" && arming.modes?.guards("camera", event.camera_id) === false);
    if (!undefended && !(event.type === "node" && event.to !== "online" && controlHolder.service?.isHeld(event.node_id))) tell(event);
    if (event.type === "mode") arming.modes?.storeChanged(event.mode === "armed");
    alarmRules.handleEvent(event);
    alarmCaptureHolder.capture?.handle(event);
    if (event.type === "mode") automations.handleMode(event.mode);
  };
  const batteryNotices = new BatteryNotices(path.join(config.dataDir, "battery-notices.json"), overrides.now);
  const alarms = new AlarmCentre({ file: path.join(config.dataDir, "alarms.json"), onEvent: record, judge: alarm => { batteryNotices.raised(alarm); return batteryNotices.unannounced(alarm); }, onRaised: alarm => automations.handleAlarm(alarm), onCleared: alarm => batteryNotices.cleared(alarm), level: (code, severity) => notices.levelOfCode(code, severity), warn });
  // `balancing-alarm.json` gives the minutes while nobody has saved the levels from Studio, and always the pause of the balancer
  const balancing = parseBalancingAlarmSettings(new JsonFile<unknown>(path.join(config.dataDir, "balancing-alarm.json")).read());
  const energyAlarms = new EnergyAlarmStore(path.join(config.dataDir, "energy-alarms.json"), { balancing_minutes: balancing.minutes });
  const cellJudge = parseCellJudgeSettings(new JsonFile<unknown>(path.join(config.dataDir, "cell-judge.json")).read());
  const fullCharges = new FullCharges(path.join(config.dataDir, "full-charges.json"), cellJudge);
  const alarmRules = new AlarmRules(alarms, () => store.snapshot().mode, () => energyAlarms.get());
  alarmRules.dnsDwellMs = config.networkDnsDwellMin * 60_000;
  const devices: DeviceRegistry = new DeviceRegistry({
    file: path.join(config.dataDir, "devices.json"), warn, refuseLocalCommandUrl: () => securitySettings.get("devices.refuse_local_command_url"), allowLoopback: () => securitySettings.get("devices.allow_loopback"), onTopics: () => deviceLink.resubscribe?.(),
    onChange: (change: DeviceChange) => {
      if (change.onlineChanged) record({ type: "device", device_id: change.device.id, kind: change.device.kind, field: "online", from: !change.device.online, to: change.device.online });
      for (const item of change.changes) if (typeof item.to === "boolean") record({ type: "device", device_id: change.device.id, kind: change.device.kind, field: item.field, from: item.from, to: item.to });
      for (const [field, value] of Object.entries(change.device.state)) if (typeof value === "number") dailyLog.reading(change.device.id, field, value);
      alarmRules.handleDevice(change);
      automations.handleDevice(change);
      alarmZoneFeed.handleDevice(change.device);
    },
  });
  const sendDeviceCommand = (id: string, command: Command) => sendCommand(devices, id, command, { refuseLocalCommandUrl: () => securitySettings.get("devices.refuse_local_command_url"), allowLoopback: () => securitySettings.get("devices.allow_loopback"), publish: (topic, payload) => { if (!deviceLink.publish) throw new Error("the MQTT broker is not connected"); deviceLink.publish(topic, payload); } });
  const automations: AutomationEngine = new AutomationEngine({
    file: path.join(config.dataDir, "automations.json"), warn, mode: () => store.snapshot().mode, scheduling: () => securitySettings.get("vacation.mode") && arming.modes?.current() === "away",
    run: async (action: Action, automation) => {
      if (action.type === "device") {
        // An automation never switches a critical circuit: that is a person, an administrator, with a confirmation (see routes/devices.ts).
        if (devices.get(action.device_id)?.risk === "critical") throw new Error("an automation does not switch a critical circuit");
        await sendDeviceCommand(action.device_id, action.command);
        return;
      }
      notifier.send({ service: "armor-server", event: "automation.notify", at: new Date().toISOString(), mode: store.snapshot().mode, automation: automation.id });
    },
    onResult: (automation, action, ok, detail) => audit.record({ action: "automation.run", outcome: ok ? "allowed" : "failed", target: `${automation.id}:${action.type === "device" ? `${action.device_id}=${action.command}` : "notify"}`, detail }),
  });
  const site = new SiteStore(path.join(config.dataDir, "site.json"));
  const electricalEnergy = new ElectricalEnergy();
  const energyTopology = new TopologyStore(path.join(config.dataDir, "energy-topology.json"), overrides.now, message => console.warn("ARMOR_ENERGY_TOPOLOGY=NOT_READ", message));
  const energyHistory = new EnergyHistory({ topology: energyTopology, dir: path.join(config.dataDir, "energy-history"), years: config.energyHistoryYears, maxGapMs: config.energyMaxGapS * 1000, idleBelowA: config.energyIdleBelowMa / 1000, maxBytes: config.energyHistoryMaxBytes, now: overrides.now, warn: message => console.warn("ARMOR_ENERGY_HISTORY=NOT_SAVED", message) });
  const electricalNodes = new ElectricalStore({ now: overrides.now, setAsideOldReadings: () => securitySettings.get("electrical.set_aside_old_readings"), onMessage: message => { knownNodes.seen("electrical", message.node_id); alarmRules.handleElectrical(message); const at = (overrides.now ?? Date.now)(); for (const channel of message.channels) electricalEnergy.add(message.node_id, channel.id, channel.energy_kwh, at); dailyLog.power(housePower(message.channels), at); energyHistory.recordElectrical(message, channel => securitySettings.get("electrical.set_aside_old_readings") && (channel.reading_age_ms ?? 0) > STALE_READING_MS); }, onStale: (node, stale) => { alarmRules.handleElectricalStale(node, stale); if (stale) nodeLife.gone(node); else nodeLife.report(node); } });
  const electrical = new SiteStore(path.join(config.dataDir, "electrical.json"), () => new Date(), "electrical design");
  const networkNotes = new DeviceNotes(path.join(config.dataDir, "network-devices.json"));
  const systemMonitor = new SystemMonitor();
  const heartbeat = new Heartbeat({ url: config.heartbeatUrl, everyS: config.heartbeatIntervalS, enabled: () => securitySettings.get("heartbeat.enabled"), now: overrides.now });
  const deviceCredentials = new DeviceCredentials({ file: path.join(config.dataDir, "network-logins.json"), secret: config.cameraConfigKey });
  const networkCommands = new NetworkCommands(overrides.now ? () => new Date(overrides.now!()) : undefined);
  // What a person needs to know about the device an alarm is about: the name they gave it (or the one it announces), where it is and who made it.
  const describeNetworkDevice = (node: string, id: string): Record<string, unknown> => {
    const device = networkNodes.device(node, id), note = networkNotes.get(id);
    return {
      device: note?.name ?? device?.hostname ?? device?.vendor ?? id, ip: device?.ip, mac: device?.mac ?? id, vendor: device?.vendor, hostname: device?.hostname,
      kind: note?.kind ?? device?.kind, os: device?.os, online: device?.online,
      open_ports: (device?.ports ?? []).slice(0, 16).map(port => `${port.port}/${port.proto}${port.service ? ` ${port.service}` : ""}`).join(", "),
    };
  };
  const networkNodes = new NetworkStore({
    now: overrides.now, notes: networkNotes, outagesFile: path.join(config.dataDir, "network-outages.json"),
    onMessage: message => { knownNodes.seen("network", message.node_id); alarmRules.handleNetwork(message); live.notify("network", message.node_id); },
    onEvent: (node, event) => {
      alarmRules.handleNetworkEvent(node, event, id => networkNotes.isTrusted(id), id => describeNetworkDevice(node, id));
      // A device somebody asked to be told about came onto the network: say so once.
      if (event.kind === "device_online" && event.device_id && networkNotes.isWatched(event.device_id)) {
        alarmRules.handleNetworkWatched(node, event, id => describeNetworkDevice(node, id));
        networkNotes.spendWatch(event.device_id);
      }
    },
    onStale: (node, stale) => { alarmRules.handleNetworkStale(node, stale); if (stale) nodeLife.gone(node); else nodeLife.report(node); },
  });
  const network = new SiteStore(path.join(config.dataDir, "network.json"), () => new Date(), "network design");
  const alarmDesign = new SiteStore(path.join(config.dataDir, "alarm_design.json"), () => new Date(), "alarm design");
  const solarDesign = new SiteStore(path.join(config.dataDir, "solar_design.json"), () => new Date(), "solar design");
  const switchLink: AppContext["switchLink"] = {};
  const commandSigner = new CommandSigner(path.join(config.dataDir, "command-signature.key"));
  // The orders to the nodes themselves, to the batteries and the policy of the panels: signed with the key of the node while commands.sign_node_orders is on (a signature that cannot be made stops the order).
  const signNodeOrder = (command: Record<string, unknown>): string => (securitySettings.get("commands.sign_node_orders") ? commandSigner.sign(command) : JSON.stringify(command));
  const signPolicy = (node: string, message: Record<string, unknown>): string => (securitySettings.get("commands.sign_node_orders") ? commandSigner.signFor(node, message) : JSON.stringify(message));
  const signCommand = (command: Record<string, unknown>): string => (securitySettings.get("commands.require_sig") ? commandSigner.sign(command) : JSON.stringify(command));
  const electricalSwitching = new SwitchingService({
    enabled: config.electricalSwitching, nodes: electricalNodes, audit, now: overrides.now, sign: signCommand,
    publish: (topic, payload) => { if (!switchLink.publish) throw new Error("the MQTT broker is not connected"); switchLink.publish(topic, payload); },
  });
  const alarmStateSigner = new AlarmStateSigner(config.alarmStateKeyFile, overrides.now);
  const alarmLink: AppContext["alarmLink"] = {};
  // While server.alarm_state_signature is on, a state heard from a panel is published again, signed, on the same topic (a copy that is already signed is never copied again). A broker that is not connected only costs the copy.
  // With server.alarm_state_signature_node_only on, only a state that reached the server over MQTT or with the token of its own node is signed: a state said over HTTP with the shared ingest token could come from anyone who holds it.
  const relaySignedAlarmState = (message: AlarmMessage, origin: AlarmOrigin): void => {
    if (message.sig !== undefined || !securitySettings.get("server.alarm_state_signature")) return;
    if (origin === "http-shared" && securitySettings.get("server.alarm_state_signature_node_only")) return;
    try {
      if (!alarmLink.publish) throw new Error("the MQTT broker is not connected");
      alarmLink.publish(`armor/alarm/${message.node_id}/state`, JSON.stringify(alarmStateSigner.sign(message)));
    } catch (error) { warn(`alarm state signature: ${error instanceof Error ? error.message : String(error)}`); }
  };
  const alarmNodes = new AlarmStore({ now: overrides.now, onMessage: (message, previous, origin) => { knownNodes.seen("alarm", message.node_id, message.phase); alarmRules.handleAlarmNode(message, previous); relaySignedAlarmState(message, origin); }, onStale: (node, stale, phase) => { alarmRules.handleAlarmNodeStale(node, stale, phase); if (stale) nodeLife.gone(node); else nodeLife.report(node); } });
  const armProfiles = new ArmProfileStore(path.join(config.dataDir, "arm-profiles.json"), overrides.now ? () => new Date(overrides.now!()) : undefined, warn);
  alarmRules.batteryProfileOf = id => { const registration = solarRegistry.list().find(item => `${item.node_id}/${item.device}` === id); return registration ? batteryProfile(registration.model) : undefined; };
  alarmRules.batteryWorse = (key, openId, subjects) => {
    const worse = batteryNotices.observe(key, openId, subjects);
    if (!worse || !openId || batteryNotices.settings().mode !== "once") return;
    alarms.waitAgain(openId);
    // an open battery problem that got worse is told once more to the places that notify (not the automations: the alarm is the same)
    const alarm = worse === "worse" ? alarms.active().find(item => item.id === openId) : undefined;
    if (!alarm || batteryNotices.unannounced(alarm)) return;
    const event = appendEvent({ type: "alarm", alarm_id: alarm.id, state: "raised", severity: alarm.severity, source: alarm.source.id, source_type: alarm.source.type, code: alarm.code });
    live.notify("alarm", alarm.id, event.id);
    tell(event);
  };
  alarmRules.cellRange = () => batteryNotices.settings();
  alarmRules.cellJudge = cellJudge;
  alarmRules.balancingPauseMinutes = balancing.pause_minutes;
  alarmRules.sirenNotice = () => securitySettings.get("alarm.siren_fault_notice");
  alarmRules.profileNotify = id => armProfiles.find(id)?.notify ?? (armProfiles.find(id) ? "urgent" : undefined);
  const diagnosticTokens = new DiagnosticTokens({ file: path.join(config.dataDir, "diagnostic_tokens.json"), now: overrides.now, audit });
  const nodeDiagnostics = new NodeDiagnosticsStore({ now: overrides.now });
  // What the History says of an event of a radar node: the sensors' Bluetooth and the events that matter to the guard of the house by name; the zones taken and left only stay in the node's list.
  const recordRadarEvent = (event: RadarEvent): void => {
    if (event.event === "zone_occupied" || event.event === "zone_clear") return;
    if (event.event === "sensor_bluetooth_open" || event.event === "sensor_bluetooth_closed") {
      recordSystem({ category: "node", action: event.event, subject: `${event.node_id}:${event.sensor_id}`, ...(event.name ? { profile: event.name } : {}) });
      return;
    }
    recordSystem({ category: "node", action: "radar_event", subject: event.node_id, profile: event.event });
  };
  const radarEvents = new RadarEventStore({ now: overrides.now, onNew: recordRadarEvent });
  const nodeHealth = new NodeHealthStore({
    now: overrides.now, onReport: view => { controlHolder.service?.handleReport(view.report); alarmRules.handleNodeHealth(view); nodeLife.report(view.node_id, view.firmware); },
    onForget: node => { alarmRules.forgetNodeHealth(node); nodeDiagnostics.forget(node); diagnosticTokens.forgetNode(node); radarEvents.remove(node); },
    onDirtyBoot: (node, _family, firmware, boot) => recordSystem({ category: "node", action: "dirty_boot", subject: node, profile: boot.cause, version: firmware }),
    remembered: node => controlHolder.service?.memoryOf(node),
  });
  const controlLink: AppContext["controlLink"] = {};
  // A node that is restarted on purpose or put in maintenance does not raise the alarms about its silence; when that ends and it is still silent they are raised after all.
  const recheckSilence = (node: string): void => {
    const view = nodeHealth.get(node);
    if (!view?.stale) return;
    if (view.family === "electrical") alarmRules.handleElectricalStale(node, true);
    else if (view.family === "alarm") alarmRules.handleAlarmNodeStale(node, true, alarmNodes.list().find(item => item.node_id === node)?.state.phase);
    else if (view.family === "solar") for (const item of solar.list()) { if (item.node_id === node) alarmRules.handleSolarStale(node, item.device, true); }
    else if (store.snapshot().nodes[node] || store.wallPanels().some(panel => panel.id === node)) alarmRules.handleEvent({ type: "node", node_id: node, from: "online", to: "offline" });
  };
  // The service mode (a group of batteries in maintenance) is built a little below; what it says is read when something happens, never before.
  const serviceHolder: { service?: BatteryService } = {};
  const inService = (node: string, device: string): boolean => serviceHolder.service?.openSession(node, device) !== undefined && serviceHolder.service.enabled;
  /** The console ports of the modules of the battery groups of a node that have a service session open: with one open, nothing is written to those batteries. */
  const serviceBlocksPort = (node: string, port: number): boolean => (serviceHolder.service?.openDevices(node) ?? []).some(device => {
    const view = solar.list().find(item => item.node_id === node && item.device === device && item.kind === "battery");
    const ports = view?.reading.kind === "battery" ? (view.reading.stack ?? []).flatMap(module => (module.console_port === undefined ? [] : [module.console_port])) : [];
    return ports.length > 0 ? ports.includes(port) : new RegExp(`(^|[^0-9])${port}$`).test(device);
  });
  const portSettings = new PortSettingsService({
    blocked: inService,
    enabled: () => securitySettings.get("solar.port_settings"), sign: signNodeOrder, audit, now: overrides.now,
    known: (node, device) => solar.list().some(item => item.node_id === node && item.device === device && item.kind === "battery" && !item.example),
    publish: (topic, payload) => { if (!controlLink.publish) throw new Error("the MQTT broker is not connected"); controlLink.publish(topic, payload); },
  });
  const batteryService = new BatteryService({
    maxVoltageDeltaMv: config.serviceMaxVoltageDeltaMv,
    enabled: () => securitySettings.get("solar.service"), sign: signNodeOrder, audit, now: overrides.now, store: fileBookStore(path.join(config.dataDir, "battery-book.json")),
    known: (node, device) => solar.list().some(item => item.node_id === node && item.device === device && item.kind === "battery" && !item.example),
    publish: (topic, payload) => { if (!controlLink.publish) throw new Error("the MQTT broker is not connected"); controlLink.publish(topic, payload); },
  });
  serviceHolder.service = batteryService;
  alarmRules.serviceOpen = inService;
  batteryNotices.serving = alarm => alarm.source.type === "solar" && alarm.source.id.includes("/") && inService(alarm.source.id.slice(0, alarm.source.id.indexOf("/")), alarm.source.id.slice(alarm.source.id.indexOf("/") + 1));
  const nodeControl = new NodeControlService({
    sign: signNodeOrder,
    publish: (topic, payload) => { if (!controlLink.publish) throw new Error("the MQTT broker is not connected"); controlLink.publish(topic, payload); },
    audit, history: recordSystem, health: node => nodeHealth.get(node), nodes: () => nodeHealth.list(), now: overrides.now, file: path.join(config.dataDir, "node_control.json"), maintenanceMaxS: () => securitySettings.get("nodes.maintenance_max_s"),
    onPackage: (node, delivered, requestedBy) => nodeDiagnostics.keep(node, delivered, requestedBy),
    onHold: (node, held) => { if (held) alarmRules.holdOffline(node); else recheckSilence(node); },
  });
  controlHolder.service = nodeControl;
  alarmRules.held = node => nodeControl.isHeld(node);
  alarmRules.nodeUp = id => { const node = store.snapshot().nodes[id]; return node ? node.online && !node.stale : false; };
  alarmRules.nodeIntruding = id => store.snapshot().nodes[id]?.alert_level === "high";
  const visionTimeline = new VisionTimeline({ file: path.join(config.dataDir, "vision-timeline.json"), enabled: () => securitySettings.get("vision.timeline"), days: () => securitySettings.get("vision.timeline_days"), maxEntries: config.visionTimelineMaxEntries, now: overrides.now });
  const captureOnDetect = new CaptureOnDetect({ file: path.join(config.dataDir, "capture-on-detect.json"), audit, now: overrides.now, tools: { snapshot: camera => evidence.snapshot(camera), startRecording: camera => evidence.startRecording(camera), stopRecording: id => evidence.stopRecording(id), isRecording: id => evidence.isRecording(id) } });
  alarmCaptureHolder.capture = new AlarmCapture({
    enabled: () => securitySettings.get("capture.on_alarm"), perMinute: () => securitySettings.get("capture.on_alarm_per_min"), site: () => site.get().site,
    cameras: () => vault.list().flatMap(item => { const camera = vault.get(item.id); return camera ? [camera] : []; }), trigger: camera => captureOnDetect.trigger(camera), audit, now: overrides.now,
  });
  const ignoreZones = new IgnoreZones(path.join(config.dataDir, "camera-ignore-zones.json"));
  const ignoreProposals = new IgnoreProposals(path.join(config.dataDir, "camera-ignore-proposals.json"));
  const countLines = new CountLines(path.join(config.dataDir, "camera-count-lines.json"));
  const detectionZones = new DetectionZones(path.join(config.dataDir, "camera-detection-zones.json"));
  const zoneFeedSigner = new ZoneFeedSigner(path.join(config.dataDir, "zone-feed.key"));
  const alarmZoneFeed = new AlarmZoneFeed(path.join(config.dataDir, "alarm-zone-links.json"), { publish: (topic, payload) => { if (!alarmLink.publish) throw new Error("the MQTT broker is not connected"); alarmLink.publish(topic, payload); }, devices: () => devices.list(), now: overrides.now, warn,
    signPolicy,
    enabled: () => securitySettings.get("server.zone_feed"), signer: () => (securitySettings.get("server.zone_feed_signature") ? zoneFeedSigner : undefined),
    panels: () => alarmNodes.list().map(node => node.node_id),
    policy: () => ({ config_hash: securitySettings.get("alarm.config_hash"), zone_feed: securitySettings.get("server.zone_feed"), zone_feed_signature: securitySettings.get("server.zone_feed_signature"),
      // the environment wins over the setting, as it does for the people who disarm; "if_set" is not sent so that a panel from before the option keeps reading the message it knows
      ...(((): { disarm_pin?: "never" | "always" } => { const mode = config.disarmPinEnv ?? securitySettings.get("alarm.disarm_pin"); return mode === "if_set" ? {} : { disarm_pin: mode }; })()),
      ...(securitySettings.get("nodes.nvs_encryption") === "secrets" ? { nvs_encryption: "secrets" as const } : {}) }) });
  securityChanged.tell = () => {
    try { alarmZoneFeed.publishPolicy(); alarmZoneFeed.refresh(); } catch { /* the broker is not connected: the next sweep tells it */ }
    try { modePanelSync.reconcile(); } catch { /* the report stands */ }
  };
  const panelSyncLink: { settled?: (record: import("./alarm_commands.js").AlarmRecord) => void; view?: () => unknown } = {};
  const alarmCommands = new AlarmCommands({
    enabled: config.alarmCommands, nodes: alarmNodes, audit, now: overrides.now, sign: signCommand, onSettled: record => panelSyncLink.settled?.(record),
    publish: (topic, payload) => { if (!alarmLink.publish) throw new Error("the MQTT broker is not connected"); alarmLink.publish(topic, payload); },
  });
  const loadShedding = new LoadShedding({
    file: path.join(config.dataDir, "load-shedding.json"), enabled: () => securitySettings.get("electrical.load_shedding"), gridW: () => electricalNodes.totals().grid_w,
    device: id => { const device = devices.get(id); return device ? { exists: true, critical: device.risk === "critical", ...(typeof device.state.on === "boolean" ? { on: device.state.on } : {}) } : { exists: false, critical: false }; },
    command: (id, command) => sendDeviceCommand(id, command), now: overrides.now,
    onEvent: entry => { audit.record({ action: `electrical.load_shedding.${entry.action}`, outcome: entry.action === "failed" ? "failed" : "allowed", target: entry.device, detail: `${entry.grid_w ?? "?"} W${entry.detail ? `, ${entry.detail}` : ""}` }); },
  });
  const firmwareRollout = new RolloutStore(path.join(config.dataDir, "firmware-rollout.json"), warn);
  const ingestLog = new IngestLog(overrides.now);
  const visionCounters = new VisionCounters();
  const ingestRecorder = new IngestRecorder({ dir: path.join(config.dataDir, "ingest-recording"), enabled: () => securitySettings.get("ingest.recording"), maxBytes: config.ingestRecordMaxBytes, maxFiles: config.ingestRecordFiles, now: overrides.now });
  ingestLog.tap = (topic, payload, accepted, reason) => ingestRecorder.record(topic, payload, accepted, reason);
  const solarRegistry = new SolarRegistry(path.join(config.dataDir, "solar-devices.json"), overrides.now ? () => new Date(overrides.now!()) : undefined);
  const batteryHistory = new BatteryHistory({ dir: path.join(config.dataDir, "battery-history"), days: config.batteryHistoryDays, everyS: config.batteryHistoryEveryS, maxBytes: config.batteryHistoryMaxBytes, now: overrides.now, warn: message => console.warn("ARMOR_BATTERY_HISTORY=NOT_SAVED", message) });
  const solar = new SolarStore({ now: overrides.now, cellRules: () => ({ min_v: batteryNotices.settings().cell_min_plausible_v, max_v: batteryNotices.settings().cell_max_plausible_v, gap_mv: energyAlarms.get().cell_spread_mv }), onMessage: message => { batteryHistory.record(message); energyHistory.recordSolar(message); live.notify("solar", `${message.node_id}/${message.device}`); knownNodes.seen("solar", `${message.node_id}/${message.device}`); alarmRules.handleSolar(message); if (message.kind === "battery" && message.modules > 0) fullCharges.note(`${message.node_id}/${message.device}`, message.timestamp_ms, message.soc_percent, message.cell_min_v !== undefined && message.cell_max_v !== undefined ? (message.cell_max_v - message.cell_min_v) * 1000 : undefined); }, onStale: (node, device, stale) => alarmRules.handleSolarStale(node, device, stale) });
  const solarDongle = new SolarDongle({
    file: path.join(config.dataDir, DONGLE_FILE), enabled: () => securitySettings.get("solar.wifi_dongle"), now: overrides.now,
    publish: message => solar.ingest(parseSolarInverter(message)), log: line => console.log(line), warn,
  });
  const batteryLink: AppContext["batteryLink"] = {};
  const balanceWatcher = new BalanceWatcher({
    file: path.join(config.dataDir, "energy-balance.json"), enabled: () => securitySettings.get("electrical.balance"), now: overrides.now,
    inputs: () => { const totals = solar.totals(), grid = electricalNodes.totals(); return { production_w: totals.inverters > totals.stale ? totals.pv_w : null, battery_w: totals.battery_w, grid_w: grid.grid_w, load_w: totals.inverters > totals.stale ? totals.load_w : null }; },
    history: (node, channel, minutes) => electricalNodes.history(node, channel, minutes), nodes: () => electricalNodes.list().filter(view => !view.stale).map(view => ({ node_id: view.node_id, channels: view.reading.channels })),
    report: (finding, active) => {
      if (!active) { alarms.clear(finding.key); return; }
      alarms.raise(finding.key, { source: { type: "electrical", id: finding.source }, severity: "warning", code: finding.code, detail: finding.detail });
    },
  });
  const batteryWrite = new BatteryWriteService({
    serviceBlocks: serviceBlocksPort,
    sign: signNodeOrder,
    enabled: () => securitySettings.get("solar.battery_write"), solar, audit, now: overrides.now, file: path.join(config.dataDir, "battery_ops.json"),
    publish: (topic, payload) => { if (!batteryLink.publish) throw new Error("the MQTT broker is not connected"); batteryLink.publish(topic, payload); },
  });
  const batteryCampaigns = new BatteryCampaignService({ batteryWrite, solar, audit, now: overrides.now, file: path.join(config.dataDir, "battery_campaigns.json") });
  // Reading the history a battery keeps itself: on demand only, through the same broker link as the battery orders and signed the same way; it only reads.
  const batteryHistoryReads = new BatteryHistoryReads({
    sign: signNodeOrder, audit, now: overrides.now, file: path.join(config.dataDir, "battery_history_reads.json"),
    knows: node => solar.list().some(view => view.node_id === node && view.kind === "battery" && !view.example),
    publish: (topic, payload) => { if (!batteryLink.publish) throw new Error("the MQTT broker is not connected"); batteryLink.publish(topic, payload); },
  });
  const persistence = new FileStatePersistence(path.join(config.dataDir, "state.json"), { warn });
  const store: ArmorStore = new ArmorStore(overrides.broadcast, {
    staleAfterMs: config.nodeStaleAfterS * 1000, now: overrides.now, persistence, rules: () => rules.get(), minTargets: config.alertMinTargets,
    guards: id => arming.modes?.guards("node", id) ?? true,
    armingMode: () => (arming.modes?.enabled ? arming.modes.current() : undefined),
    panelSync: () => panelSyncLink.view?.(),
    onEvent: record,
  });
  const escalator = new Escalator({ afterMin: config.escalateAfterMin, active: () => alarms.active(), send: message => notifier.send(message), mode: () => store.snapshot().mode, now: overrides.now });
  const cameraWatcher = new CameraWatcher({ list: () => vault.list(), onEvent: record, onAnswered: id => alarmRules.cameraAnswered(id) });
  alarmRules.cameraUp = id => cameraWatcher.snapshot().find(camera => camera.id === id)?.status !== "offline";
  // The nodes that were there before this run and have said nothing since: a node that is dead when the server comes up never goes stale, because it never existed in memory.
  const reportSilentNodes = (): void => {
    for (const node of knownNodes.silent(config.nodeStaleAfterS * 2000)) {
      if (node.kind === "electrical") alarmRules.handleElectricalStale(node.id, true);
      else if (node.kind === "alarm") alarmRules.handleAlarmNodeStale(node.id, true, node.phase);
      else if (node.kind === "solar") { const [gateway, device] = node.id.split("/"); if (gateway && device) alarmRules.handleSolarStale(gateway, device, true); }
      else alarmRules.handleNetworkStale(node.id, true);
    }
  };
  // Arming looks at what is already wrong (see AlarmRules.onArmed): the changes that would have raised it happened while it did not matter.
  alarmRules.onArmed = () => alarmRules.raisePresentProblems({
    nodesDown: Object.entries(store.snapshot().nodes).filter(([, node]) => !node.online || node.stale).map(([id]) => id),
    camerasDown: cameraWatcher.snapshot().filter(camera => camera.status === "offline").map(camera => camera.id),
    devicesTriggered: devices.list().filter(device => isTriggered(device.kind, device.state)).map(device => ({ id: device.id, kind: device.kind })),
  });
  const armingModes = new ArmingModes({
    file: path.join(config.dataDir, "arming-modes.json"), now: overrides.now, warn, catchUpMin: config.scheduleCatchUpMin,
    enabled: () => securitySettings.get("alarm.arming_modes"), scheduleEnabled: () => securitySettings.get("alarm.mode_schedule"), scheduleMayLower: () => securitySettings.get("alarm.mode_schedule_lowers"),
    universe: () => [...devices.list().map(device => ({ type: "device" as const, id: device.id })), ...Object.keys(store.snapshot().nodes).map(id => ({ type: "node" as const, id })), ...vault.list().map(camera => ({ type: "camera" as const, id: camera.id }))],
    locationOf: unit => (unit.type === "device" ? devices.get(unit.id)?.location : undefined),
    isArmed: () => store.armed, setArmed: armed => { store.arm(armed ? "armed" : "disarmed"); },
    afterSwitch: () => { store.reevaluate(); alarmRules.modeSwitched(); }, afterExit: () => { store.reevaluate(); alarmRules.onArmed?.(); },
    afterApplied: (to, plan, by) => { if (to === "disarmed") modePanelSync.clear(); else modePanelSync.sync(to, by, plan.kind === "noop"); },
    report: what => audit.record({ action: "control.mode_schedule", outcome: what.applied ? "allowed" : "denied", actor: "schedule", detail: `${what.mode}${what.reason ? `: ${what.reason}` : ""}` }),
  });
  arming.modes = armingModes;
  const modePanelSync = new ModePanelSync({
    enabled: () => securitySettings.get("alarm.arming_modes") && securitySettings.get("alarm.mode_panel_sync"), now: overrides.now, audit, changed: () => { store.reevaluate(); },
    panels: () => alarmNodes.list().map(node => node.node_id), profile: id => armProfiles.find(id),
    profileFor: mode => armingModes.panelSync().profiles?.[mode], only: () => armingModes.panelSync().only,
    arm: (node, base, actor, profile) => alarmCommands.request(node, "arm", base, false, actor, profile),
    // A panel that did not confirm is an alarm while the report says so; the alarm centre keeps one per key, and the detail is plain facts.
    raise: state => alarms.raise(MODE_PANEL_ALARM, {
      source: { type: "alarm", id: "mode_panel" }, severity: "high", code: "mode_panel_sync_failed",
      detail: { arming_mode: state.mode, panel_profile: state.profile, panels: state.nodes.filter(node => node.status !== "confirmed").length, panel_answers: state.nodes.filter(node => node.status !== "confirmed").map(node => `${node.node_id} ${node.status}${node.reason ? ` (${node.reason})` : ""}`).join("; "), by: state.by },
    }),
    end: () => alarms.clear(MODE_PANEL_ALARM),
  });
  // The report is in memory and starts empty, so an alarm a stopped server left open has nothing behind it any more.
  alarms.clear(MODE_PANEL_ALARM);
  const armAway = (by: string): SystemState => {
    if (!armingModes.enabled) return store.arm("armed");
    armingModes.apply("away", { by });
    return store.snapshot();
  };
  const disarmAll = (by: string): SystemState => {
    if (!armingModes.enabled) return store.arm("disarmed");
    armingModes.apply("disarmed", { by });
    return store.snapshot();
  };
  panelSyncLink.settled = record => modePanelSync.settled(record);
  panelSyncLink.view = () => modePanelSync.view();
  alarmRules.arming = { guards: (type, id) => armingModes.guards(type, id), entryDelayMs: (type, id) => armingModes.entryDelayMs(type, id), later: (key, ms, run) => armingModes.later(key, ms, run), cancelLater: () => armingModes.cancelLater(), waiting: key => armingModes.waiting(key) };
  alarmRules.deviceTriggered = id => { const device = devices.get(id); return device ? isTriggered(device.kind, device.state) : false; };
  // A restart in the middle of an entry delay does not forget who came in.
  for (const { key, due } of armingModes.interrupted) {
    const device = devices.get(key.slice("device:".length, key.lastIndexOf(":")));
    if (device && store.armed) alarmRules.resumeEntry(device.id, device.kind, due - (overrides.now ?? Date.now)());
  }
  const users = new UserStore({
    file: path.join(config.dataDir, "users.json"), seed: { username: config.studioUsername, password: config.studioPassword },
    minPasswordLength: config.passwordMinLength, resetSeedPassword: config.resetStudioPassword, warn,
  });
  const preferences = new PreferencesStore(path.join(config.dataDir, "preferences.json"));
  const presence = new PresenceStore(path.join(config.dataDir, "presence.json"), Date.now, config.presenceHomeExpiryH * 3_600_000);
  const studioUser = (request: HeaderSource): PublicUser | undefined => { const id = studioSessions.userId(request); return id ? users.get(id) : undefined; };
  const duressLog = new DuressLog(path.join(config.dataDir, "duress-log.json"), overrides.now ? () => new Date(overrides.now!()) : undefined, warn);
  const raiseDuress = (request: HeaderSource, actor: string, via: DuressVia): void => {
    const hide = securitySettings.get("alarm.duress_hide_trail") === true, who = studioUser(request);
    duressSkip = hide ? new Set([who?.username ?? actor]) : undefined;
    let alarm: ReturnType<typeof alarms.raiseDuress>;
    try { alarm = alarms.raiseDuress(actor, { shown: hide }); } finally { duressSkip = undefined; }
    duressLog.add(actor, via, alarm?.id);
    if (hide && alarm) studioSessions.hideAlarm(request, alarm.id);
  };
  const alarmQuery = (request: HeaderSource): AlarmQuery => ({ silent: studioUser(request)?.role === "admin", shown: true, hidden: studioSessions.hiddenAlarms(request) });
  // A wall panel's account is of the `panel` role: it is not an operator. It may only do what a wall panel does: read the summary, change the mode and acknowledge the alarms.
  const panelRoutes = new Set(["GET /api/v1/panel/summary", "POST /api/v1/mode", "POST /api/v1/alarms/acknowledge", "GET /api/v1/alarm-audio/spoken"]);
  // and the sound uploaded for an origin (one path per origin, so the list is closed)
  const panelSoundRoute = /^GET \/api\/v1\/alarm-audio\/sounds\/(device|solar|electrical|network|alarm|other)$/;
  // and, only while the administrator has turned the option on, the check before arming and a still picture of a camera (read only)
  const panelOptionalRoute = (key: string): boolean => (key === "GET /api/v1/preflight" && securitySettings.get("panel.preflight")) || (/^GET \/api\/v1\/cameras\/[^/]+\/snapshot$/.test(key) && securitySettings.get("panel.camera_view"))
    // the firmware of the solar screen held by the store (read only; its route asks the option and the store)
    || (/^GET \/api\/v1\/panel\/firmware(\/image)?$/.test(key) && securitySettings.get("panel.firmware"))
    // the solar equipment of a small screen (read), and its one battery operation (its route asks the PIN and everything else): both off unless an administrator turned them on
    || (/^GET \/api\/v1\/panel\/solar(\/history|\/notices|\/devices\/[^/]+\/[^/]+)?$/.test(key) && securitySettings.get("panel.solar"))
    // and the energy history, its subjects and the installation they belong to (read only, the same answers Studio reads), under the same option
    || (/^GET \/api\/v1\/energy\/(subjects|history|topology)$/.test(key) && securitySettings.get("panel.solar"))
    || (/^(POST \/api\/v1\/panel\/solar\/battery-ops(\/[^/]+\/execute)?|GET \/api\/v1\/panel\/solar\/battery-ops\/[^/]+)$/.test(key) && securitySettings.get("solar.panel_battery_ops"))
    // and the orders of the battery service mode that a screen kept while it could not reach the server (its route takes the account of a wall panel and gives an operator's rights)
    || (key === "POST /api/v1/panel/solar/service" && securitySettings.get("solar.service"))
    // and the writing down of an order said to the solar screen, only while panel.voice is on and the screen may read the solar equipment
    || (key === "POST /api/v1/panel/solar/voice" && securitySettings.get("panel.voice") && securitySettings.get("panel.solar"))
    // and the silencing of one battery notice from the solar screen (its route asks the PIN of the account), only while panel.silence is on
    || (key === "POST /api/v1/panel/solar/notices/silence" && securitySettings.get("panel.silence") && securitySettings.get("panel.solar"));
  const operatorAuthorized = (request: HeaderSource): boolean => {
    if (hasBearer(request, config.operatorToken) || operatorSessions.has(request)) return true;
    const user = studioUser(request);
    return Boolean(user) && user?.role !== "panel" && user?.role !== "viewer";
  };
  // A viewer (the family, a guard) only looks: every read, the stream tickets that let them watch a camera, and nothing that changes, deletes, switches, arms or configures. What holds secrets or
  // settings (the administration routes, the users, the console, the node tokens) is closed to them even to read.
  // The list of cameras with their login and address is closed to them as well (the views of the cameras, without either, are theirs).
  const viewerCloses = /^\/api\/v1\/(?:(?:admin|users|system\/ingest|preferences|installation|summary|vision)(?:\/|$)|cameras$)/;
  const viewerMay = (method: string, path: string): boolean => (method === "GET" || method === "HEAD" ? !viewerCloses.test(gatePath(path)) : (method === "POST" && /^\/api\/v1\/cameras\/[^/]+\/(stream|preview)-ticket$/.test(path)) || ((method === "POST" || method === "DELETE") && (path === "/api/v1/push/register" || path === "/api/v1/push/unregister")) || (method === "PUT" && path === "/api/v1/notices/me"));
  // What a session from outside the house may do is decided here, by the guards (see remote_policy.ts): a route added with requireOperator or requireAdmin is covered without a second list.
  const refuseRemote = (request: HeaderSource & { method: string; path: string }, response: Parameters<RequestHandler>[1]) => {
    audit.record({ action: "remote.policy", outcome: "denied", actor: studioUser(request)?.username, target: `${request.method} ${request.path}`, detail: config.remotePolicy });
    return response.status(403).json({ error: "this is only possible from the house or over the VPN", code: "remote_policy", needs: "vpn" });
  };
  const remoteRefuses = (request: HeaderSource & { method: string; path: string }): boolean =>
    config.remotePolicy !== "full" && studioSessions.originOf(request) === "remote" && !remoteMayRequest(config.remotePolicy, request.method, request.path);
  // Refusals of somebody who is not signed in are written within a budget (see RefusalBudget).
  const refusals = new RefusalBudget();
  const anonymousRefusal = (action: string, request: { method: string; path: string; ip?: string }): void => {
    const skipped = refusals.admit(`${action}|${request.ip ?? ""}`);
    if (skipped !== undefined) audit.record({ action, outcome: "denied", target: `${request.method} ${request.path}`, ...(skipped ? { detail: `${skipped} more refused before this one` } : {}) });
  };
  const requireOperator: RequestHandler = (request, response, next) => {
    if (remoteRefuses(request)) return refuseRemote(request, response);
    // Whoever is let in (or turned away as a viewer or a wall panel) is a client the history knows about; a request that is not signed in is not, so strangers cannot fill the list.
    if (studioUser(request) || hasBearer(request, config.operatorToken) || operatorSessions.has(request)) { try { connections.seen(sightingOf(request, studioUser(request)?.username)); } catch { /* the list of clients never stops a request */ } }
    if (operatorAuthorized(request)) return next();
    const panel = studioUser(request);
    if (panel?.role === "viewer") {
      if (viewerMay(request.method, request.path)) return next();
      audit.record({ action: "viewer.access", outcome: "denied", actor: panel.username, target: `${request.method} ${request.path}` });
      return response.status(403).json({ error: "this account can only look" });
    }
    if (panel?.role === "panel") {
      if (panelRoutes.has(`${request.method} ${request.path}`) || panelSoundRoute.test(`${request.method} ${request.path}`) || panelOptionalRoute(`${request.method} ${request.path}`)) return next();
      audit.record({ action: "panel.access", outcome: "denied", actor: panel.username, target: `${request.method} ${request.path}` });
      return response.status(403).json({ error: "this account only serves a wall panel" });
    }
    anonymousRefusal("operator.access", request);
    return response.status(401).json({ error: "operator authorization is required" });
  };
  const requireAdmin: RequestHandler = (request, response, next) => {
    if (remoteRefuses(request)) return refuseRemote(request, response);
    if (studioUser(request)?.role === "admin") {
      try { connections.seen(sightingOf(request, studioUser(request)?.username)); } catch { /* see above */ }
      // From outside the house, with the remote policy operate or view, an administrator route is closed by the route itself (remote.gate_by_route), so a route added later is closed too.
      const pattern = typeof request.route?.path === "string" ? request.route.path : "";
      if (config.remotePolicy !== "full" && securitySettings.get("remote.gate_by_route") && studioSessions.originOf(request) === "remote" && !remoteMayUseAdminRoute(config.remotePolicy, request.method, pattern)) {
        audit.record({ action: "remote.policy", outcome: "denied", actor: studioUser(request)?.username, target: `${request.method} ${request.path}`, detail: config.remotePolicy });
        return response.status(403).json({ error: "this is only possible from the house or over the VPN", code: "remote_policy", needs: "vpn" });
      }
      return next();
    }
    if (studioUser(request)) audit.record({ action: "admin.access", outcome: "denied", actor: studioUser(request)?.username, target: `${request.method} ${request.path}` });
    else anonymousRefusal("admin.access", request);
    return response.status(studioUser(request) ? 403 : 401).json({ error: "an administrator is required" });
  };
  const totp = new TotpStore({ file: path.join(config.dataDir, "totp.json"), secret: config.cameraConfigKey });
  const trustedDevices = new TrustedDevices(path.join(config.dataDir, "trusted-devices.json"), overrides.now);
  const originOfRequest = (request: { ip?: string }): Origin => classify(request.ip, config.localNetworks, config.vpnNetworks);
  // The critical actions (users, firmware, importing the installation) ask a session that came from outside the house for a new proof of identity, good for a few minutes
  // (POST /api/v1/studio/elevate). From inside the house nothing changes.
  const requireElevated: RequestHandler = (request, response, next) => {
    if (studioSessions.originOf(request) !== "remote" || studioSessions.elevated(request)) return next();
    audit.record({ action: "elevation.needed", outcome: "denied", actor: studioUser(request)?.username, target: `${request.method} ${request.path}` });
    return response.status(403).json({ error: "this needs the password or the code again", code: "elevation_required" });
  };
  const requireAi: RequestHandler = (request, response, next) => {
    if (config.aiToken && hasBearer(request, config.aiToken)) { try { connections.seen({ ...sightingOf(request), kind: "other", label: "observation-service" }); } catch { /* see above */ } return next(); }
    anonymousRefusal("ai.access", request);
    return response.status(401).json({ error: "the observation service token is required" });
  };
  return {
    ai: overrides.ai ?? new AiGateway({ ffmpegPath: config.ffmpegPath ?? "", proxy: rtspProxy }), requireAi,
    firmware: overrides.firmware ?? new FirmwareService({ allowUnsignedUploads: () => securitySettings.get("admin.firmware_unsigned_bench"), pinned: address => pinnedPanelOf(config.dataDir, address, Boolean(process.env.ARMOR_ADMIN_NODE_PORT)), nodePort: () => (process.env.ARMOR_ADMIN_NODE_PORT ? Number(process.env.ARMOR_ADMIN_NODE_PORT) : 0), releaseApi: () => process.env.ARMOR_FIRMWARE_RELEASE_API || "https://api.github.com", rollout: () => (securitySettings.get("admin.firmware_rollout") ? firmwareRollout.get() : null), refuseDowngrade: () => securitySettings.get("admin.firmware_refuse_downgrade") }),
    admin: overrides.admin ?? (config.admin ? { request: unixTransport(config.admin.socketPath, config.admin.token) } : null),
    maintenance: overrides.maintenance ?? (config.maintenance ? { request: unixTransport(config.maintenance.socketPath, config.maintenance.token, 70_000, "X-Armor-Maint-Token") } : null),
    batteryService, brokerConnected: () => false, duressLog, raiseDuress, alarmQuery, live, connections, detectionZones, recordSystem, sightingOf, nodeLife, alarmDesign, solarDesign, alarmZoneFeed, zoneFeedSigner, alarmStateSigner, securitySettings, ingestCaller, nodeTokens, sharedTokenWatch, geoip, loginCountries, visionTimeline, alarmSounds, runReport: overrides.runReport ?? runReportCommand, fetchVision: overrides.fetchVision ?? fetchVisionService, dailyLog, spokenAlarms, captureOnDetect, ignoreZones, ignoreProposals, countLines, fcmDevices, notices, noticeGate, knownNodes, reportSilentNodes, nodeControl, portSettings, controlLink, fcmEnabled: Boolean(config.fcmServiceAccount), config, store, events, rules, notifier, escalator, electricalEnergy, ingestLog, ingestRecorder, energyAlarms, fullCharges, batteryNotices, cameraWatcher, ptz: new PtzController(), audit, studioSessions, operatorSessions, totp, trustedDevices, originOfRequest, requireElevated, users, preferences, presence, studioUser, requireAdmin, refuseRemote, devices, alarms, alarmRules, electrical, electricalNodes, electricalSwitching, switchLink, batteryWrite, batteryCampaigns, batteryHistoryReads, batteryLink, alarmNodes, alarmCommands, armProfiles, armingModes, modePanelSync, armAway, disarmAll, nodeHealth, diagnosticTokens, nodeDiagnostics, radarEvents, alarmLink, networkNodes, networkNotes, networkCommands, deviceCredentials, systemMonitor, heartbeat, network, automations, site, solar, solarDongle, batteryHistory, energyHistory, energyTopology, solarRegistry, deviceLink, sendDeviceCommand, vault, evidence, relays, visionCounters,
    tickets: new StreamTickets(), discovery: new DiscoveryGate(), operatorAuthorized, requireOperator,
    balanceWatcher,
    publicCamera: camera => cameraPublic(camera, Boolean(config.ffmpegPath)),
    backup,
    viewCamera: camera => cameraView(camera, Boolean(config.ffmpegPath)),
    glanceCamera: camera => cameraGlance(camera, Boolean(config.ffmpegPath)),
    commandSigner,
    loadShedding,
    firmwareRollout,
  };
}
