// Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
// GPL-3.0-or-later - see LICENSE
/**
 * The security options an administrator can turn on or off from Studio, kept in `security-settings.json` with the rest of the server's data. Each has a default that is the way the
 * server always behaved (or the more careful way when the option is new and nothing depends on it), a closed list of values, and a rule about who may change it (an administrator,
 * through `/api/v1/security/settings`). Lowering one is written in the audit trail.
 *
 *   alarm.disarm_pin             never | if_set | always   the PIN typed to disarm or silence a siren (the duress PIN is never changed by this)
 *   alarm.arming_modes           on | off                  the arming modes home and night besides away (off, the default: the system only arms and disarms, as it always did)
 *   alarm.duress_hide_trail      on | off                  a disarm with the duress PIN leaves exactly the trace of a normal disarm in the history and the audit trail, and the session that disarmed sees a normal disarmed system and no alarm; the silent alarm is shown on the wall panels and to every other session, goes to the phones of everybody else and to the places the alarms go to, and what tells it from a normal disarm is kept in a record only an administrator with a recent proof of identity reads (GET /api/v1/alarm/duress-log); off, the default: the duress disarm is recorded as it always was
 *   alarm.mode_downgrade_pin     required | not_required   going to a mode that defends LESS than the current one asks for the PIN like a disarm (required, the default)
 *   alarm.mode_schedule          on | off                  the timetable of the arming modes changes the mode by itself (off, the default; it needs alarm.arming_modes)
 *   alarm.mode_schedule_lowers   on | off                  the timetable may go to a mode that defends less (off, the default: it only keeps or raises the defence, it can never disarm)
 *   alarm.mode_panel_sync        on | off                  choosing away, home or night also arms the alarm panels with the profile that goes with it (off, the default: the modes decide only what the server defends; it needs alarm.arming_modes)
 *   voice.silence_confirmation   off | pin | double_turn | challenge   what the voice assistant asks before silencing the alarm (sent to the voice service with every turn). challenge = a number the voice service draws, shown on the screen of the panel and never said aloud: only a panel that shows it can silence by voice, every other client (Studio, the phone) fails closed
 *   alarm.config_hash            on | off                  the panel binds its saved armed state to its zones and PIN and does not restore it if they changed (panel side)
 *   nodes.ingest_strict          on | off                  the shared ingest token is no longer taken by the routes the nodes speak to: each node has to hold its own token (derived from the shared one; an administrator reads it to provision a board). Off, the default, so the boards already in the field keep working; the settings answer lists the nodes that still spoke with the shared token (ARMOR_INGEST_STRICT=1 is where it starts)
 *   solar.port_settings          on | off                  this server may order a solar node to change the settings it keeps for a battery port (chemistry, nominal voltage, cell limits; nothing reaches the battery); off, the default: the route answers 403 port_settings_disabled (the node and the broker have to allow it too)
 *   solar.service                on | off                  this server may order a solar node to put a group of batteries in service (a module is taken away, replaced or added; nothing reaches the battery) and keeps the book of batteries by serial number; off, the default: the route answers 403 service_disabled (the node and the broker have to allow it too)
 *   solar.battery_write          on | off                  this server may order a gateway node to write to a Pylontech battery (clock, counters, limits, outputs, serial number, firmware); off, the default: the routes answer 403 battery_write_disabled (ARMOR_BATTERY_WRITE=1 is where it starts; the node and the broker have to allow it too)
 *   admin.update_bundle          on | off                  an administrator may upload one signed file that updates this machine's programs without GitHub (it is checked first and nothing is installed until asked; a service that is not well afterwards takes everything back); off, the default: the routes answer 403 update_bundle_disabled (ARMOR_UPDATE_BUNDLE=1 is where it starts; the maintenance agent has its own switch)
 *   admin.app_updates            on | off                  this server offers the Android apps it holds (phone and watch) to the apps on the local network, and an administrator may upload an APK; off, the default: no app is offered and the routes answer 403 app_updates_disabled (ARMOR_APP_UPDATES=1 is where it starts)
 *   admin.firmware_store        on | off                  this server keeps signed firmware packages (nodes, solar screen and its radio chip), the last versions of each, and tells the nodes when asked whether a newer one is held; a firmware job can send a kept version without GitHub; off, the default: the routes answer 403 firmware_store_disabled (ARMOR_FIRMWARE_STORE=1 is where it starts)
 *   admin.firmware_screen_push  on | off                 an administrator may order this server to send a firmware package of the store to the solar screen over HTTPS pinned to the certificate trusted for its panel (POST /api/v1/admin/firmware/screen-push, with the screen's own account and password for that job only); the screen has to allow it too; needs admin.firmware_store (off, the default: the route answers 403 firmware_screen_push_disabled; ARMOR_FIRMWARE_SCREEN_PUSH=1 is where it starts)
 *   admin.firmware_unsigned_bench  on | off               BENCH MODE: a firmware file uploaded to the server may go to the nodes without the signature of a release (off, the default: an upload needs the signature; ARMOR_FIRMWARE_UNSIGNED_UPLOADS=1 is where it starts)
 *   admin.cm5_update             on | off                  Studio and the phone may ask the maintenance agent to update this machine's programs (a preview, then the project typed again and a signed release); off, the default: the routes answer 403 machine_update_disabled (ARMOR_CM5_UPDATE=1 is where it starts)
 *   commands.sign_node_orders   on | off                 the orders to the node itself (node_control_command), the battery orders (solar_battery_command) and the policy of the alarm panels (alarm_policy) are published with a nonce and an HMAC-SHA256 signature made with the key of the node, like the critical commands; a node that holds its key and has its own switch on reads only those. Off by default: a node without a key reads them unsigned, as before
 *   commands.require_sig        on | off                 the critical commands (alarm_command, electrical_command) are published with a nonce and an HMAC-SHA256 signature of this installation, so that neither the broker nor another identity on it can forge or replay one (off, the default: unsigned, as before; the nodes verify it once their firmware holds the key)
 *   alarm.siren_fault_notice     on | off                  a warning in the alarm centre while a panel reports that the wiring of its siren is open, shorted or unreadable (on, the default; off: nothing is raised)
 *   server.zone_feed             on | off                  the server tells the panels the state of their Zigbee zones
 *   server.zone_feed_signature   on | off                  every zone message is signed, so a panel can tell it came from this server
 *   server.alarm_state_signature on | off                  the server publishes a signed copy of each alarm state it hears, so a reader on the broker (the safety zones of a HYDRA-UMC cell) can tell who sent it (off, the default)
 *   devices.refuse_local_command_url  on | off          a device command URL that points at a link-local address is refused (the server itself is devices.allow_loopback) when a device is made or changed (on, the default; URLs already saved are kept). 
 *   devices.allow_loopback       on | off                  a camera or a device may be made or changed with an address of the server itself (localhost, 127.x, ::1 and their other forms): for simulators and tests on the same machine (off, the default: refused; what is already saved is kept)
 *   nodes.admin_only_changes     on | off                  forgetting a node (DELETE /api/v1/nodes/:id) and replacing the rules of the zones (PUT /api/v1/rules) ask for an administrator signed in to Studio, as the cameras do: an operator account and a service token are refused (off, the default: an operator may, as it always was)
 *   cameras.allow_public_hosts   on | off                  the server may open connections for a camera at any address (on; the audit trail notes a camera saved at an address outside the house). Off, the default: only an address of the house (10/8, 172.16/12, 192.168/16, a unique local IPv6 address) is accepted for a camera and connected to, the host name checked on the address it resolves to; the loopback, the link-local range and public addresses are refused
 *   admin.firmware_refuse_downgrade  on | off              a firmware job from GitHub refuses to put on a node a version older than the one it runs, unless the job says it may (allow_downgrade, written in the audit trail); on, the default
 *   server.alarm_state_signature_node_only  on | off      with the signed copy on, only a state that reached the server over MQTT or over HTTP with the token of its own node is signed; a state said over HTTP with the shared ingest token (anyone who holds it could say it for any node) is kept and acted on but not signed (off, the default: every state is signed)
 *   media.rtsp_proxy             on | off                  FFmpeg reads the cameras through the local tunnel (off: the camera login goes in its command line, visible to every user of the machine)
 *   voice.disarm_pin_required    on | off                  disarming by voice asks for a PIN on the screen (off, the default: a spoken disarm with its spoken yes is enough, on the wall panel, the phone and Studio; on: the panel says to use the screen and a written or spoken command needs the signed-in user's PIN). alarm.disarm_pin `always` and ARMOR_DISARM_PIN=required keep asking whatever this says
 *   voice.panic_phrase           on | off                  a user's secret panic phrase, said to the voice assistant, raises the silent duress alarm (off, the default: nobody's phrase is looked for)
 *   electrical.balance         on | off                 the server works out the balance of the house from the solar plant and the grid (self-consumption, export, unexpected export, consumption anomalies; informing only; off, the default: the balance route answers 404 and nothing is watched)
 *   client.panic_gesture        on | off                 the hidden gesture of the apps (a long press on the logo, or five quick touches) raises the silent duress alarm of the signed-in person (POST /api/v1/alarm/panic-gesture; off, the default: the route answers 404 and the apps do not offer the gesture)
 *   client.enrolment_code       on | off                 an administrator may ask for a code of one use and five minutes for the QR that sets up an app on a phone (POST /api/v1/admin/enrolment-code), and a phone reads the address and the fingerprint of the local authority with it (GET /api/v1/enrolment/{code}); the code carries no secret and opens no session (off, the default: both routes answer 404)
 *   ai.spatial                  on | off                 the observation service judges where each radar track falls in a camera's picture, from the places the site design gives the radars and cameras (off, the default: a radar track anywhere in the area a camera covers counts for that camera); it is told in the context (options.spatial)
 *   ai.learn                    on | off                 the observation service may study the pictures of the cameras while the system is disarmed and propose parts of the picture to ignore (POST /api/v1/ai/ignore-proposals); nothing is applied until an administrator accepts a proposal (off, the default: proposals are not kept)
 *   presence.by_user            on | off                 a signed-in person's phone may tell the server only the word home or away (PUT /api/v1/presence/me; the position never leaves the phone), and the automations with a presence trigger follow the sum (off, the default: the routes answer 404 and the trigger never fires)
 *   voice.panic_cooldown_s      10 to 3600               after a panic phrase, the seconds in which the same user's phrase raises nothing more (60)
 *   voice.multipart_turn         on | off                  the wall panel may send a spoken turn as multipart/form-data with the audio as raw bytes (off: only the older raw request is taken, a multipart one is answered 415)
 *   voice.mobile_turn           on | off                  a phone of a signed-in operator or administrator may speak to the voice gateway through POST /api/v1/voice/mobile-turn (the microphone of the phone; off, the default, answers 403 mobile_voice_disabled; the spoken orders keep the same confirmations as the typed ones)
 *   vacation.mode               on | off                 the presence simulation: the automations with a schedule trigger (a time of day with a random, repeatable jitter) run, only while the system is armed away (off, the default: no schedule ever runs)
 *   voice.wake_word             on | off                  the wall panel may send short chunks of audio to the voice gateway to hear its wake word (openWakeWord, on this machine, no cloud); off, the default: the route answers 403 and no audio is passed on
 *   admin.acl_relays             on | off                  Studio may ask the admin agent to open or close the two switches of the broker rules that no install turns on (the writing to the batteries of one solar node, and the signed copy of the alarm states); off, the default: the routes answer 403, and each change also needs the code of the authenticator and two confirmations
 *   admin.require_masked_agent   on | off                  the file routes refuse (409 agent_not_masking) an environment file from a maintenance agent that does not say it hides the secrets itself (off, the default: an older agent is accepted and this server hides them)
 *   admin.field_http             on | off                  Studio may ask the admin agent to let the field network also reach the server's port over HTTP (the firewall switch field-http); off, the default: the routes answer 403, and each change also needs the code of the authenticator and a confirmation
 *   panel.live_events            on | off                  the wall panel may listen to the live channel (a WebSocket that carries the same small summary it can ask for; off: it asks every few seconds)
 *   panel.preflight              on | off                  the account of a wall panel may read the check before arming (GET /api/v1/preflight) to show what is wrong when the person presses Arm (off, the default: it answers 403 and the panel arms as before)
 *   panel.firmware               on | off                  the account of a wall panel may ask the firmware store for a newer version of the solar screen and download it, read only (GET /api/v1/panel/firmware and /image; the store has to be on too; off, the default: 403)
 *   panel.solar                  on | off                  the account of a wall panel may read the solar equipment cut down for a small screen (GET /api/v1/panel/solar and below; off, the default: 403)
 *   panel.voice                  on | off                  the solar wall screen may have the voice gateway write down an order said to it, out of the list of phrases the screen sends (POST /api/v1/panel/solar/voice; nothing is carried out by the server; panel.solar has to be on too; off, the default: 403). ARMOR_PANEL_VOICE, when set, fixes it
 *   panel.silence                on | off                  the solar wall screen may silence a battery notice, or make it alert again, with the PIN of its account typed each time (POST /api/v1/panel/solar/notices/silence; panel.solar has to be on too; off, the default: 403). ARMOR_PANEL_SILENCE, when set, fixes it
 *   solar.panel_battery_ops      on | off                  the account of a wall panel may reset the statistics counters of a battery or clear its errors (and nothing else), with its PIN at every step, while solar.battery_write is on too (POST /api/v1/panel/solar/battery-ops; off, the default: 403)
 *   solar.wifi_dongle            on | off                  the server listens for the Wi-Fi dongle of an inverter (SmartESS, WatchPower Wi-Fi ...) and reads it, only the addresses of solar-wifi-dongle.json (off, the default: no port is open); the protocol has no authentication, and this server only reads (see solar_dongle.ts)
 *   panel.camera_view            on | off                  the account of a wall panel may read a still picture of a camera (GET /api/v1/cameras/:id/snapshot), at most one every two seconds for each camera (off, the default: it answers 403)
 *   live.events                 on | off                 besides the whole state, the console channel (/api/v1/events) tells the consoles that an alarm, a device, the solar plant, the network or a design changed ({type, id, version} and nothing more; on, the default; off: the state only, as before)
 *   client.device_lock           user | sensitive | always   what the phone app asks of the person with the lock of the phone itself (fingerprint, face or the phone's PIN): user = the phone's own switches decide, sensitive = also before arming, disarming and unlocking, always = also to open the app (it can only raise what a person chose, never lower it, and a phone with no lock at all is never shut out)
 *   client.trusted_devices       on | off                  a phone may be registered as a trusted device (a key pair that stays in the phone) and renew its session by signing a one-time challenge instead of typing the password and the code again (off, the default: nothing is registered or accepted)
 *   admin.firmware_rollout      on | off                 a firmware job from GitHub follows the staged rollout of the settings (/api/v1/admin/firmware/rollout): the channel stable or beta, a percent of the nodes at a time, and the way back for a node that does not come back (off, the default: a job updates every node it was given with the latest release)
 *   admin.backup                on | off                 an administrator may set up encrypted, scheduled backups of the data directory and make or prove one (the /api/v1/admin/backup routes; off, the default: they answer 403 backup_disabled and nothing is scheduled)
 *   client.trusted_session_h     1 to 720                 how long the session handed to a trusted phone lasts, in hours (72)
 *   nodes.nvs_encryption         off | secrets            the alarm nodes keep only the secrets they store (passwords, token, keys) encrypted in their flash (told in the policy message; off, the default, tells nothing)
 *   electrical.load_shedding    on | off                 when the grid draw is over the limit of the settings, the devices an administrator listed as not critical are switched off one at a time, and on again once the draw is well under it (off, the default: nothing is ever shed; see load_shedding.ts)
 *   voice.turn_max_bytes         3200 to 1920000          the most audio one spoken turn of the wall panel may carry (the environment's ARMOR_VOICE_TURN_MAX_BYTES is where it starts)
 *   voice.reply_audio_max_bytes  3200 to 1000000          the most spoken answer handed on to the panel in the binary form (ARMOR_VOICE_REPLY_AUDIO_MAX_BYTES is where it starts)
 *   alarm_audio.spoken           on | off                  the wall panel may ask for an alarm to be said out loud (origin, severity and what it is, made by the voice gateway; off, the default, answers 404)
 *   alarm_audio.custom_sounds    on | off                  administrators may upload a short sound for an alarm origin and the wall panel may ask for it (off, the default: nothing is accepted or served)
 *   electrical.set_aside_old_readings  on | off   a channel of an electrical node whose own reading is old (its meter stopped answering and the node repeats the last good numbers) is left out of the grid figure and the graphs and marked as having no data (on, the default; off: the numbers are taken as the node sends them)
 *   login.country_alert          on | off                 a sign-in from outside the house from a country that person never signed in from before is told to the places the alarms go to (on, the default; it only acts when the server has a country database, ARMOR_GEOIP_DB)
 *   summary.daily                on | off                 administrators and operators may ask for the summary of a day (GET /api/v1/summary/daily, made by ARMOR-SERVER-AI from the alarms the server kept; off, the default, answers 404)
 *   vision.heatmap               on | off                 administrators and operators may ask for the activity heat map of a camera (GET /api/v1/vision/heatmap, made by ARMOR-VISION; positions only, never a picture; off, the default, answers 404)
 *   vision.activity_events       on | off                 the server takes the activity events of ARMOR-VISION (POST /api/v1/ai/activity-events: every event is recorded, and an alert zone may raise an alarm unless the profile of the mode says not to tell; on by default; off answers { raised: false, reason: feature_off } and records nothing, and turning it off is a loss of protection)
 *   vision.service_url           an http address            where the live ARMOR-VISION service listens (http://127.0.0.1:8765): the heat map is asked of it (ARMOR_VISION_SERVICE_URL is where it starts; empty: not set up)
 *   vision.service_token_set     on | off (read only)     whether the server holds a token for the vision service (ARMOR_VISION_SERVICE_TOKEN or ARMOR_VISION_SERVICE_TOKEN_FILE); the token itself is never shown or stored here
 *   vision.service_remote        on | off                   the service may be on another machine (off, the default: only a loopback address is used)
 *   media.retention_snapshot_days / media.retention_recording_days   0 to 3650   how many days snapshots and recordings are kept, each kind on its own (0: the general limit ARMOR_MEDIA_RETENTION_DAYS applies; the environment variables ARMOR_MEDIA_RETENTION_SNAPSHOT_DAYS and _RECORDING_DAYS are where they start)
 *   summary.log_days             1 to 90                  the days the daily log keeps (the readings and the power the summary of a day uses; ARMOR_DAILY_LOG_DAYS is where it starts; 14)
 *   summary.reading_every_s      10 to 3600               the most often a reading of one sensor is logged (ARMOR_DAILY_LOG_READING_EVERY_S; 300)
 *   summary.power_every_s        5 to 3600                the most often the power of the house is logged (ARMOR_DAILY_LOG_POWER_EVERY_S; 60)
 *   summary.false_alarm_s        0 to 600                 an intrusion alarm that a disarm ends within this many seconds counts as a false alarm in the summary (0: none is inferred; ARMOR_DAILY_FALSE_ALARM_S; 60)
 *   reports.timeout_s            5 to 120                 the most seconds one summary or heat map may run (ARMOR_REPORT_TIMEOUT_S is where it starts; 20)
 *   reports.queue_max            1 to 10                  how many reports may wait for their turn before the answer is "busy" (ARMOR_REPORT_QUEUE_MAX; 3)
 *   reports.requests_per_minute  1 to 300                 how many requests a minute the two report routes answer (ARMOR_REPORT_REQUESTS_PER_MINUTE; 30)
 *   metrics.prometheus           on | off                 GET /metrics answers the numbers of the server in the Prometheus text form to the bearer token ARMOR_METRICS_TOKEN (off, the default, answers 404; with no token set it answers 404 too)
 *   heartbeat.enabled            on | off                 the server asks the address ARMOR_HEARTBEAT_URL every ARMOR_HEARTBEAT_INTERVAL_S seconds, so a service outside the house can tell the owner when the pings stop (off, the default)
 *   ingest.recording             on | off                 the server keeps a copy of what the nodes send (and why a message was refused) in a JSON-lines file the simulator can play again, with a size limit and rotation from ARMOR_INGEST_RECORD_MAX_BYTES and ARMOR_INGEST_RECORD_FILES (off, the default: nothing is written)
 *   network.lan_ca              on | off                 an administrator may download the public certificate of the local CA that signs the HTTPS certificate of the LAN (GET /api/v1/security/lan-ca; the private key is never served; off, the default, answers 404)
 *   vision.semantic_search / vision.plates / vision.faces   on | off   the three features of the second phase of ARMOR-VISION that read personal data (search by meaning, licence plates, faces); each is off by default and cannot be turned on until its acknowledgement setting (the same name plus _ack) says the privacy notice was read
 *   session.rotate_id           on | off                 a session in use gets a new id (and cookie) each time it is renewed, and the old id keeps working for 30 seconds (off, the default: the id lasts as long as the session)
 *   network.public_access       on | off                 requests from outside the house and the VPN are taken at all, and only over TLS with strong secrets (off, the default: every one is answered 403 public_access_off; see public_access.ts)
 *   vision.timeline              on | off                 the server keeps the events of the zones of the vision service in a review timeline with their evidence (GET /api/v1/vision/timeline; off, the default: nothing is kept)
 *   vision.timeline_days         1 to 3650                the days an entry of the timeline is kept (30)
 *   capture.on_alarm            on | off                 when a node (or an alarm panel) raises a high alarm, the cameras that the site design says cover it take the photo and video of the capture settings (off, the default: only the vision service starts a capture)
 *   capture.on_alarm_per_min    1 to 60                  the most captures one minute of alarms may start in all (6)
 *   nodes.maintenance_max_s      60 to 86400              the most seconds a node's own announcement or health report of planned maintenance holds back its offline alerts; a longer one is cut to this (ARMOR_NODE_MAINTENANCE_MAX_S is where it starts; 600)
 *   nodes.maintenance_max_s      60 to 86400              the most seconds a node's own announcement or health report of planned maintenance holds back its offline alerts; a longer one is cut to this (ARMOR_NODE_MAINTENANCE_MAX_S is where it starts; 600)
 *   nodes.maintenance_max_s      60 to 86400              the most seconds a node's own announcement or health report of planned maintenance holds back its offline alerts; a longer one is cut to this (ARMOR_NODE_MAINTENANCE_MAX_S is where it starts; 600)
 *   remote.console_second_factor on | off                  from outside the house, unlocking the root console asks for a code of the second factor besides the password, and an account without a second factor cannot unlock it there (on, the default; off: the password alone)
 *   remote.gate_by_route         on | off                  from outside the house, with the remote policy operate or view, every route that asks for an administrator is closed by the route itself and not by a list of paths (on, the default: only the few routes that operate the house stay open under operate, and a secret is not read; off: only the older list of paths closes administering from outside)
 *   panel.proxy_http             on | off                  the proxy of the node panels may open a panel registered over plain http (the HTML and the scripts of the node, and anything on the way, would run in the page of the server with the session of the administrator who opens it); off, the default: only an https panel with the fingerprint of its certificate trusted is opened, and a panel over plain http answers 403 panel_http_disabled
 *   panel.separate_origin        on | off                  the panels of the nodes are served from a second origin (another port, ARMOR_PANEL_PORT, or another name, ARMOR_PANEL_ORIGIN) and not from the origin of the API, entered with a ticket of one use that lasts seconds (POST /api/v1/admin/node-panels/{id}/ticket); the scripts of a node then run without the session of the administrator, and the route /api/v1/nodes/{id}/panel/ of the API answers 403 panel_origin_required (on, the default); off: the panels are served from the origin of the API, where a script of a node runs with the session of the administrator who opens it
 *   network.login_secure_only    on | off                 a stored device login is handed to a network node only when its request came over TLS or from this machine (off, the default: any request of the node)
 *
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D). GPL-3.0-or-later.
 */
import fs from "node:fs";
import path from "node:path";
import { durableRename, readKept } from "./durable.js";

export const DISARM_PIN_VALUES = ["never", "if_set", "always"] as const;
export const MODE_DOWNGRADE_VALUES = ["required", "not_required"] as const;
export type ModeDowngradePin = typeof MODE_DOWNGRADE_VALUES[number];
export const SILENCE_VALUES = ["off", "pin", "double_turn", "challenge"] as const;   // from the loosest to the strictest: the loosening check reads the order
export const DEVICE_LOCK_VALUES = ["user", "sensitive", "always"] as const;
export const NVS_ENCRYPTION_VALUES = ["off", "secrets"] as const;
export type NvsEncryption = typeof NVS_ENCRYPTION_VALUES[number];
/** The ceilings of the two sizes of a spoken turn: no value above them is taken, whatever the environment or Studio say. */
export const VOICE_TURN_BYTES = { min: 3_200, max: 1_920_000, default: 480_000 } as const;
/** The quiet time after a panic phrase: the same user's phrase raises nothing more inside it, so a repeated or looped phrase cannot flood the people it warns. */
export const VOICE_PANIC_COOLDOWN_S = { min: 10, max: 3600, default: 60 } as const;
export const VOICE_REPLY_AUDIO_BYTES = { min: 3_200, max: 1_000_000, default: 200_000 } as const;
/** The limits of the two reports (the summary of a day and the heat map): how long one may run, how many may wait for their turn, and how many requests a minute are answered. */
/** The address of the live service of ARMOR-VISION: an origin (scheme, host, optional port) and nothing else, at most 100 characters, no sign-in in it. "" is "not set up". */
export const VISION_SERVICE_URL_MAX = 100;
export function parseVisionServiceUrl(value: unknown): { origin: string; host: string } | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > VISION_SERVICE_URL_MAX || /\s/.test(value)) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "") || !url.hostname) return undefined;
  if (/[?#]$/.test(value)) return undefined;
  return { origin: url.origin, host: url.hostname.replace(/^\[|\]$/g, "") };
}
/** Whether a host is this machine: localhost or a loopback address. */
export const isLoopbackHost = (host: string): boolean => host === "localhost" || /^127(\.\d{1,3}){3}$/.test(host) || host === "::1";
/** A token that would go in clear to another machine: the service is allowed to be remote, the server holds a token for it and the address is plain http on a host that is not this machine. */
export function visionTokenInClear(remote: boolean, tokenHeld: boolean, url: string): boolean {
  if (!remote || !tokenHeld) return false;
  const service = parseVisionServiceUrl(url);
  return service !== undefined && service.origin.startsWith("http:") && !isLoopbackHost(service.host);
}
/** How long the session of a trusted phone lasts, in hours. */
export const TRUSTED_SESSION_H = { min: 1, max: 720, default: 72 } as const;
/** How many days a snapshot and a recording are kept; 0 means the general limit (ARMOR_MEDIA_RETENTION_DAYS) applies. */
export const MEDIA_RETENTION_DAYS = { min: 0, max: 3650, default: 0 } as const;
export const CAPTURE_ON_ALARM_PER_MIN = { min: 1, max: 60, default: 6 } as const;
export const VISION_TIMELINE_DAYS = { min: 1, max: 3650, default: 30 } as const;
/** The most seconds a node may hold back its own offline alerts by announcing maintenance: what a node reports beyond it is cut to it. */
export const NODE_MAINTENANCE_MAX_S = { min: 60, max: 86_400, default: 600 } as const;
export const SUMMARY_LOG_DAYS = { min: 1, max: 90, default: 14 } as const;
export const SUMMARY_READING_EVERY_S = { min: 10, max: 3600, default: 300 } as const;
export const SUMMARY_POWER_EVERY_S = { min: 5, max: 3600, default: 60 } as const;
export const SUMMARY_FALSE_ALARM_S = { min: 0, max: 600, default: 60 } as const;
export const REPORT_TIMEOUT_S = { min: 5, max: 120, default: 20 } as const;
export const REPORT_QUEUE_MAX = { min: 1, max: 10, default: 3 } as const;
export const REPORT_REQUESTS_PER_MINUTE = { min: 1, max: 300, default: 30 } as const;
export type DeviceLockPolicy = typeof DEVICE_LOCK_VALUES[number];
export type DisarmPinMode = typeof DISARM_PIN_VALUES[number];
export type SilenceConfirmation = typeof SILENCE_VALUES[number];

export type SecuritySettingsValues = {
  "alarm.disarm_pin": DisarmPinMode;
  "voice.silence_confirmation": SilenceConfirmation;
  "alarm.arming_modes": boolean;
  "alarm.duress_hide_trail": boolean;
  "alarm.mode_downgrade_pin": ModeDowngradePin;
  "alarm.mode_schedule": boolean;
  "alarm.mode_schedule_lowers": boolean;
  "alarm.mode_panel_sync": boolean;
  "alarm.config_hash": boolean;
  "commands.require_sig": boolean;
  "commands.sign_node_orders": boolean;
  "nodes.ingest_strict": boolean;
  "solar.battery_write": boolean;
  "solar.port_settings": boolean;
  "solar.service": boolean;
  "admin.cm5_update": boolean;
  "admin.update_bundle": boolean;
  "admin.app_updates": boolean;
  "admin.firmware_store": boolean;
  "admin.firmware_screen_push": boolean;
  "admin.firmware_unsigned_bench": boolean;
  "alarm.siren_fault_notice": boolean;
  "server.zone_feed": boolean;
  "server.zone_feed_signature": boolean;
  "server.alarm_state_signature": boolean;
  "server.alarm_state_signature_node_only": boolean;
  "media.rtsp_proxy": boolean;
  "cameras.allow_public_hosts": boolean;
  "devices.refuse_local_command_url": boolean;
  "devices.allow_loopback": boolean;
  "nodes.admin_only_changes": boolean;
  "network.login_secure_only": boolean;
  "remote.console_second_factor": boolean;
  "remote.gate_by_route": boolean;
  "panel.proxy_http": boolean;
  "panel.separate_origin": boolean;
  "network.lan_ca": boolean;
  "session.rotate_id": boolean;
  "network.public_access": boolean;
  "media.retention_snapshot_days": number;
  "media.retention_recording_days": number;
  "vision.semantic_search": boolean;
  "vision.plates": boolean;
  "vision.faces": boolean;
  "vision.semantic_search_ack": boolean;
  "vision.plates_ack": boolean;
  "vision.faces_ack": boolean;
  "metrics.prometheus": boolean;
  "heartbeat.enabled": boolean;
  "ingest.recording": boolean;
  "login.country_alert": boolean;
  "electrical.set_aside_old_readings": boolean;
  "voice.multipart_turn": boolean;
  "voice.wake_word": boolean;
  "voice.mobile_turn": boolean;
  "vacation.mode": boolean;
  "voice.panic_phrase": boolean;
  "voice.disarm_pin_required": boolean;
  "client.panic_gesture": boolean;
  "electrical.balance": boolean;
  "client.enrolment_code": boolean;
  "presence.by_user": boolean;
  "ai.spatial": boolean;
  "ai.learn": boolean;
  "voice.panic_cooldown_s": number;
  "admin.acl_relays": boolean;
  "admin.field_http": boolean;
  "admin.require_masked_agent": boolean;
  "panel.live_events": boolean;
  "panel.preflight": boolean;
  "panel.camera_view": boolean;
  "panel.firmware": boolean;
  "panel.solar": boolean;
  "panel.voice": boolean;
  "panel.silence": boolean;
  "solar.panel_battery_ops": boolean;
  "solar.wifi_dongle": boolean;
  "live.events": boolean;
  "client.device_lock": DeviceLockPolicy;
  "client.trusted_devices": boolean;
  "admin.backup": boolean;
  "admin.firmware_rollout": boolean;
  "admin.firmware_refuse_downgrade": boolean;
  "client.trusted_session_h": number;
  "nodes.nvs_encryption": NvsEncryption;
  "electrical.load_shedding": boolean;
  "voice.turn_max_bytes": number;
  "voice.reply_audio_max_bytes": number;
  "alarm_audio.spoken": boolean;
  "alarm_audio.custom_sounds": boolean;
  "summary.daily": boolean;
  "vision.heatmap": boolean;
  "vision.activity_events": boolean;
  "vision.service_url": string;
  "vision.service_remote": boolean;
  "vision.service_token_set": boolean;
  "summary.log_days": number;
  "nodes.maintenance_max_s": number;
  "vision.timeline": boolean;
  "vision.timeline_days": number;
  "capture.on_alarm": boolean;
  "capture.on_alarm_per_min": number;
  "summary.reading_every_s": number;
  "summary.power_every_s": number;
  "summary.false_alarm_s": number;
  "reports.timeout_s": number;
  "reports.queue_max": number;
  "reports.requests_per_minute": number;
};
export type SecuritySettingKey = keyof SecuritySettingsValues;

export const SECURITY_DEFAULTS: Readonly<SecuritySettingsValues> = Object.freeze({
  "alarm.disarm_pin": "if_set",
  "voice.silence_confirmation": "off",
  "alarm.arming_modes": false,
  "alarm.duress_hide_trail": false,
  "alarm.mode_downgrade_pin": "required",
  "alarm.mode_schedule": false,
  "alarm.mode_schedule_lowers": false,
  "alarm.mode_panel_sync": false,
  "alarm.config_hash": true,
  "commands.require_sig": false,
  "commands.sign_node_orders": false,
  "nodes.ingest_strict": false,
  "solar.battery_write": false,
  "solar.port_settings": false,
  "solar.service": false,
  "admin.cm5_update": false,
  "admin.update_bundle": false,
  "admin.app_updates": false,
  "admin.firmware_store": false,
  "admin.firmware_screen_push": false,
  "admin.firmware_unsigned_bench": false,
  "alarm.siren_fault_notice": true,
  "server.zone_feed": true,
  "server.zone_feed_signature": true,
  "server.alarm_state_signature": false,
  "server.alarm_state_signature_node_only": false,
  "media.rtsp_proxy": true,
  "cameras.allow_public_hosts": false,
  "devices.refuse_local_command_url": true,
  "devices.allow_loopback": false,
  "nodes.admin_only_changes": false,
  "network.login_secure_only": false,
  "remote.console_second_factor": true,
  "remote.gate_by_route": true,
  "panel.proxy_http": false,
  "panel.separate_origin": true,
  "network.lan_ca": false,
  "session.rotate_id": false,
  "network.public_access": false,
  "media.retention_snapshot_days": MEDIA_RETENTION_DAYS.default,
  "media.retention_recording_days": MEDIA_RETENTION_DAYS.default,
  "vision.semantic_search": false,
  "vision.plates": false,
  "vision.faces": false,
  "vision.semantic_search_ack": false,
  "vision.plates_ack": false,
  "vision.faces_ack": false,
  "metrics.prometheus": false,
  "heartbeat.enabled": false,
  "ingest.recording": false,
  "login.country_alert": true,
  "electrical.set_aside_old_readings": true,
  "voice.multipart_turn": true,
  "voice.wake_word": false,
  "voice.mobile_turn": false,
  "vacation.mode": false,
  "voice.panic_phrase": false,
  "voice.disarm_pin_required": false,
  "client.panic_gesture": false,
  "electrical.balance": false,
  "client.enrolment_code": false,
  "presence.by_user": false,
  "ai.spatial": false,
  "ai.learn": false,
  "voice.panic_cooldown_s": VOICE_PANIC_COOLDOWN_S.default,
  "admin.acl_relays": false,
  "admin.field_http": false,
  "admin.require_masked_agent": false,
  "panel.live_events": true,
  "panel.preflight": false,
  "panel.camera_view": false,
  "panel.firmware": false,
  "panel.solar": false,
  "panel.voice": false,
  "panel.silence": false,
  "solar.panel_battery_ops": false,
  "solar.wifi_dongle": false,
  "live.events": true,
  "client.device_lock": "user",
  "client.trusted_devices": false,
  "admin.backup": false,
  "admin.firmware_rollout": false,
  "admin.firmware_refuse_downgrade": true,
  "client.trusted_session_h": TRUSTED_SESSION_H.default,
  "nodes.nvs_encryption": "off",
  "electrical.load_shedding": false,
  "voice.turn_max_bytes": VOICE_TURN_BYTES.default,
  "voice.reply_audio_max_bytes": VOICE_REPLY_AUDIO_BYTES.default,
  "alarm_audio.spoken": false,
  "alarm_audio.custom_sounds": false,
  "summary.daily": false,
  "vision.heatmap": false,
  "vision.activity_events": true,
  "vision.service_url": "",
  "vision.service_remote": false,
  "vision.service_token_set": false,
  "summary.log_days": SUMMARY_LOG_DAYS.default,
  "nodes.maintenance_max_s": NODE_MAINTENANCE_MAX_S.default,
  "vision.timeline": false,
  "vision.timeline_days": VISION_TIMELINE_DAYS.default,
  "capture.on_alarm": false,
  "capture.on_alarm_per_min": CAPTURE_ON_ALARM_PER_MIN.default,
  "summary.reading_every_s": SUMMARY_READING_EVERY_S.default,
  "summary.power_every_s": SUMMARY_POWER_EVERY_S.default,
  "summary.false_alarm_s": SUMMARY_FALSE_ALARM_S.default,
  "reports.timeout_s": REPORT_TIMEOUT_S.default,
  "reports.queue_max": REPORT_QUEUE_MAX.default,
  "reports.requests_per_minute": REPORT_REQUESTS_PER_MINUTE.default,
});

/** The settings that are whole numbers, with the range each may take. */
const NUMBER_RANGES: Partial<Record<keyof SecuritySettingsValues, { min: number; max: number }>> = { "voice.turn_max_bytes": VOICE_TURN_BYTES, "voice.reply_audio_max_bytes": VOICE_REPLY_AUDIO_BYTES, "voice.panic_cooldown_s": VOICE_PANIC_COOLDOWN_S, "client.trusted_session_h": TRUSTED_SESSION_H,
  "vision.timeline_days": VISION_TIMELINE_DAYS, "capture.on_alarm_per_min": CAPTURE_ON_ALARM_PER_MIN, "summary.log_days": SUMMARY_LOG_DAYS, "nodes.maintenance_max_s": NODE_MAINTENANCE_MAX_S, "summary.reading_every_s": SUMMARY_READING_EVERY_S, "summary.power_every_s": SUMMARY_POWER_EVERY_S, "summary.false_alarm_s": SUMMARY_FALSE_ALARM_S,
  "media.retention_snapshot_days": MEDIA_RETENTION_DAYS, "media.retention_recording_days": MEDIA_RETENTION_DAYS, "reports.timeout_s": REPORT_TIMEOUT_S, "reports.queue_max": REPORT_QUEUE_MAX, "reports.requests_per_minute": REPORT_REQUESTS_PER_MINUTE };

/** The options that start from the environment of the server (where they start) and are written to the file only once someone sets them in Studio, so the environment still decides the others. */
const ENVIRONMENT_START_KEYS: readonly string[] = ["nodes.ingest_strict", "solar.battery_write", "admin.cm5_update", "admin.update_bundle", "admin.app_updates", "admin.firmware_store", "admin.firmware_screen_push", "admin.firmware_unsigned_bench"];

/** The features of the second phase of the vision service that read personal data: each has a switch and an acknowledgement of its privacy notice. */
export const VISION_PERSONAL_FEATURES = ["semantic_search", "plates", "faces"] as const;

export class SecuritySettingsInvalid extends Error {
  constructor(message: string, readonly key?: string) { super(message); }
}

const KEYS = Object.keys(SECURITY_DEFAULTS) as SecuritySettingKey[];
const isKey = (value: string): value is SecuritySettingKey => (KEYS as string[]).includes(value);

/** The value if it is a valid one for that setting; undefined otherwise. */
function clean(key: SecuritySettingKey, value: unknown): SecuritySettingsValues[SecuritySettingKey] | undefined {
  if (key === "alarm.disarm_pin") return (DISARM_PIN_VALUES as readonly unknown[]).includes(value) ? value as DisarmPinMode : undefined;
  if (key === "alarm.mode_downgrade_pin") return (MODE_DOWNGRADE_VALUES as readonly unknown[]).includes(value) ? value as ModeDowngradePin : undefined;
  if (key === "voice.silence_confirmation") return (SILENCE_VALUES as readonly unknown[]).includes(value) ? value as SilenceConfirmation : undefined;
  if (key === "nodes.nvs_encryption") return (NVS_ENCRYPTION_VALUES as readonly unknown[]).includes(value) ? value as NvsEncryption : undefined;
  if (key === "client.device_lock") return (DEVICE_LOCK_VALUES as readonly unknown[]).includes(value) ? value as DeviceLockPolicy : undefined;
  if (key === "vision.service_url") return value === "" || parseVisionServiceUrl(value) !== undefined ? value as string : undefined;
  const range = NUMBER_RANGES[key];
  if (range) return typeof value === "number" && Number.isInteger(value) && value >= range.min && value <= range.max ? value : undefined;
  return typeof value === "boolean" ? value : undefined;
}

export class SecuritySettings {
  #values: SecuritySettingsValues = { ...SECURITY_DEFAULTS };
  /** The sizes that were set in Studio: the others follow the environment (where they start) until someone sets them. */
  readonly #explicit = new Set<string>();
  readonly #file: string;
  readonly #lockedByEnvironment: () => Partial<Record<SecuritySettingKey, unknown>>;
  readonly #onChange: (changes: Partial<SecuritySettingsValues>) => void;

  /** `environment` gives the values the environment fixes (they win over the stored ones); `onChange` is told after every change. */
  constructor(file: string, options: { environment?: () => Partial<Record<SecuritySettingKey, unknown>>; onChange?: (changes: Partial<SecuritySettingsValues>) => void; initial?: Partial<SecuritySettingsValues> } = {}) {
    this.#file = file;
    // where the sizes start when nobody has set them: the environment of the server (checked like a value from Studio, so one out of range keeps the default)
    for (const [key, value] of Object.entries(options.initial ?? {})) if (isKey(key) && clean(key, value) !== undefined) (this.#values as Record<string, unknown>)[key] = value;
    this.#lockedByEnvironment = options.environment ?? (() => ({}));
    this.#onChange = options.onChange ?? (() => undefined);
    try {
      const raw = (readKept(file) ?? {}) as { settings?: Record<string, unknown> };
      for (const [key, value] of Object.entries(raw?.settings ?? {})) {
        if (!isKey(key)) continue;
        const ok = clean(key, value);
        if (ok !== undefined) { (this.#values as Record<string, unknown>)[key] = ok; this.#explicit.add(key); }   // a value that is not valid keeps the default
      }
    } catch { /* no file, or one that cannot be read: the defaults */ }
  }

  /** What is in force: the stored values, except those the environment fixes. */
  get effective(): SecuritySettingsValues {
    const out = { ...this.#values } as Record<string, unknown>;
    for (const [key, value] of Object.entries(this.#lockedByEnvironment())) if (isKey(key) && value !== undefined) out[key] = value;
    return out as SecuritySettingsValues;
  }

  get stored(): SecuritySettingsValues { return { ...this.#values }; }

  /** The settings the environment fixes: Studio shows them and cannot change them. */
  get lockedKeys(): SecuritySettingKey[] { return Object.entries(this.#lockedByEnvironment()).filter(([, value]) => value !== undefined).map(([key]) => key as SecuritySettingKey); }

  get<K extends SecuritySettingKey>(key: K): SecuritySettingsValues[K] { return this.effective[key]; }

  /** Applies the given settings (a partial object); throws SecuritySettingsInvalid on an unknown name or a bad value, changing nothing. Returns the ones that changed. */
  update(patch: unknown): Partial<SecuritySettingsValues> {
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw new SecuritySettingsInvalid("the settings are an object");
    const next = { ...this.#values } as Record<string, unknown>;
    const changes: Record<string, unknown> = {};
    const locked = new Set(this.lockedKeys as string[]);
    for (const [key, value] of Object.entries(patch)) {
      if (!isKey(key)) throw new SecuritySettingsInvalid(`unknown setting ${key.slice(0, 60)}`, key.slice(0, 60));
      const ok = clean(key, value);
      if (ok === undefined) throw new SecuritySettingsInvalid(`invalid value for ${key}`, key);
      if (key === "vision.service_token_set" && ok !== this.effective[key]) throw new SecuritySettingsInvalid(`${key} is read only: the token is given in the environment of the server`, key);
      if (locked.has(key) && ok !== this.effective[key]) throw new SecuritySettingsInvalid(`${key} is fixed by the environment of the server`, key);
      if (next[key] !== ok) { next[key] = ok; changes[key] = ok; }
    }
    if (!Object.keys(changes).length) return {};
    // a token travels with every request to the vision service: away from this machine it must not go in clear
    const after = { ...next } as Record<string, unknown>;
    for (const [key, value] of Object.entries(this.#lockedByEnvironment())) if (isKey(key) && value !== undefined) after[key] = value;
    if (visionTokenInClear(after["vision.service_remote"] === true, after["vision.service_token_set"] === true, String(after["vision.service_url"] ?? ""))) {
      throw new SecuritySettingsInvalid("vision.service_url must be https when vision.service_remote is on and the server holds a token for the service: the token would travel in clear", "vision.service_url");
    }
    // a feature that reads personal data cannot be on unless the privacy notice was acknowledged
    for (const feature of VISION_PERSONAL_FEATURES) {
      if (after[`vision.${feature}`] === true && after[`vision.${feature}_ack`] !== true) throw new SecuritySettingsInvalid(`vision.${feature} needs vision.${feature}_ack: read the privacy notice first`, `vision.${feature}`);
    }
    for (const key of Object.keys(changes)) this.#explicit.add(key);
    this.#save(next as SecuritySettingsValues);
    this.#values = next as SecuritySettingsValues;
    this.#onChange(changes as Partial<SecuritySettingsValues>);
    return changes as Partial<SecuritySettingsValues>;
  }

  #save(values: SecuritySettingsValues): void {
    fs.mkdirSync(path.dirname(this.#file), { recursive: true });
    const temporary = `${this.#file}.tmp`;
    const written = Object.fromEntries(Object.entries(values).filter(([key]) => !(key in NUMBER_RANGES || key === "vision.service_url" || ENVIRONMENT_START_KEYS.includes(key)) || this.#explicit.has(key)));   // a size nobody set stays out, so the environment still decides it
    fs.writeFileSync(temporary, JSON.stringify({ schema: 1, settings: written }, null, 2), { encoding: "utf8", mode: 0o600 });
    durableRename(temporary, this.#file);
  }
}

/** True when the new value lowers security compared with the old one (the audit trail and Studio say so). */
export function lowers(key: SecuritySettingKey, from: unknown, to: unknown): boolean {
  if (key === "client.enrolment_code") return false;   // a code only shows the public facts of the server and is asked for by an administrator who proved themselves again
  if (key === "ai.spatial") return false;   // it only weighs better what the radars and the cameras already say
  if (key === "ai.learn") return from === false && to === true;   // a service that studies the pictures of the cameras is a use of them: turning it on is the loss
  if (key === "presence.by_user") return false;   // the phone says one word; turning it on adds no way in
  if (key === "client.panic_gesture") return false;   // one more way to ask for help: no way in
  if (key === "voice.multipart_turn" || key === "panel.live_events" || key === "live.events" || key === "alarm_audio.spoken" || key === "alarm_audio.custom_sounds") return false;   // a way in that is turned off is not a loss of protection; turning it on is the default way
  if (key === "nodes.maintenance_max_s") return typeof from === "number" && typeof to === "number" && to > from;   // a longer window of silence a node may announce is the loss
  if (key === "vision.timeline_days") return typeof from === "number" && typeof to === "number" && to > from;   // keeping what happened for longer is the loss
  if (key === "summary.log_days" || key === "summary.reading_every_s" || key === "summary.power_every_s" || key === "summary.false_alarm_s") return false;   // what the summary of a day is made from: tuning, not a protection
  if (key === "media.retention_snapshot_days" || key === "media.retention_recording_days") return false;   // how long evidence is kept: tuning, not a protection
  if (key === "voice.panic_cooldown_s") return false;   // how long one trigger keeps quiet: tuning, not a protection
  if (key === "reports.timeout_s" || key === "reports.queue_max" || key === "reports.requests_per_minute") return false;   // tuning of how much work the reports may cause, not a protection
  if (key === "vacation.mode") return false;   // lights that switch by themselves when nobody is home: a convenience that adds no way in
  if (key === "voice.wake_word" || key === "voice.mobile_turn") return from === false && to === true;   // a panel that listens for its word all the time is the loss, even if the audio never leaves the house
  if (key === "panel.preflight" || key === "panel.camera_view") return from === false && to === true;   // letting the account of a wall panel read more than the summary is the loss
  if (key === "client.trusted_devices") return from === false && to === true;   // a phone that renews its session with its key alone is one more way in
  if (key === "client.trusted_session_h") return typeof from === "number" && typeof to === "number" && to > from;   // a longer time without the password
  if (key === "panel.firmware") return from === false && to === true;   // images of the screen handed to the account of a wall panel
  if (key === "panel.voice" || key === "panel.silence") return from === false && to === true;   // one more thing the account of a wall panel may ask of the server: a spoken order taken down, or a battery notice silenced
  if (key === "panel.solar" || key === "solar.panel_battery_ops") return from === false && to === true;   // more for the account of a wall panel to read, or a way for it to write to a battery
  if (key === "solar.wifi_dongle") return from === false && to === true;   // a port opened for a device whose protocol has no authentication: turning it on is the loss
  if (key === "admin.firmware_rollout") return false;   // it only makes an update gentler: fewer nodes at a time, and a way back
  if (key === "admin.backup") return from === false && to === true;   // a copy of everything the server keeps, written where it is asked: turning it on is the loss
  if (key === "admin.field_http") return from === false && to === true;   // letting Studio open the server's port to the field network is the loss
  if (key === "admin.acl_relays") return from === false && to === true;   // letting Studio open the broker for the batteries or the alarm copy is the loss
  if (key === "alarm.duress_hide_trail") return from === true && to === false;   // the person who is forced is no longer protected from what the screen would show: turning it off is the loss
  if (key === "session.rotate_id") return from === true && to === false;   // a session id that no longer changes is a weaker one: turning it off is the loss
  if (key === "cameras.allow_public_hosts") return from === false && to === true;   // letting the server connect to any address for a camera is the loss
  if (key === "nodes.admin_only_changes") return from === true && to === false;   // letting an operator forget nodes and rewrite the zone rules again is the loss
  if (key === "devices.refuse_local_command_url") return from === true && to === false;   // letting a device order point at the server itself again is the loss
  if (key === "devices.allow_loopback") return from === false && to === true;   // letting a camera or a device point at the server itself is the loss
  if (key === "electrical.balance") return false;   // it only reads and informs
  if (key === "vision.service_remote") return from === false && to === true;   // a service on another machine: the positions of the house travel over a network
  if (key === "vision.service_url") { const host = parseVisionServiceUrl(to)?.host; return host !== undefined && !isLoopbackHost(host) && to !== from; }   // pointing at another machine is the loss
  if (key === "capture.on_alarm_per_min") return false;   // tuning of how much evidence an alarm may start, not a protection
  if (key === "capture.on_alarm") return from === false && to === true;   // cameras that record by themselves when an alarm sounds: more is kept about the house
  if (key === "vision.timeline" || key === "network.lan_ca" || key === "network.public_access" || key === "panel.proxy_http" || key === "vision.semantic_search" || key === "vision.plates" || key === "vision.faces") return from === false && to === true;   // a CA to trust on the phones, or a feature that reads personal data: turning it on is the loss
  if (key === "vision.semantic_search_ack" || key === "vision.plates_ack" || key === "vision.faces_ack") return false;   // reading a notice is not a loss of protection
  if (key === "summary.daily" || key === "vision.heatmap" || key === "metrics.prometheus" || key === "ingest.recording") return from === false && to === true;   // a report about what happens in the house is a way in for whoever may ask: turning it on is the loss
  if (key === "vision.activity_events") return from === true && to === false;   // on by default: a source of alarms that is taken away defends less
  if (key === "admin.app_updates") return from === false && to === true;   // a way to hand an app to the phones of the house: turning it on is the loss
  if (key === "admin.firmware_unsigned_bench") return from === false && to === true;   // BENCH MODE: an image without the signature of a release may be sent to the nodes: turning it on is the loss
  if (key === "admin.firmware_screen_push") return from === false && to === true;   // a way to put a program on the solar screen from Studio: turning it on is the loss
  if (key === "admin.firmware_store") return from === false && to === true;   // a store of the images the nodes may be offered: turning it on is the loss
  if (key === "admin.update_bundle") return from === false && to === true;   // a way to put programs on this machine from Studio: turning it on is the loss
  if (key === "solar.service") return from === false && to === true;   // a way to silence the alarms of a group of batteries from Studio: turning it on is the loss
  if (key === "solar.port_settings") return from === false && to === true;   // a way to change what a node judges its batteries by: turning it on is the loss
  if (key === "solar.battery_write" || key === "admin.cm5_update") return from === false && to === true;   // a way to write to batteries or to update the machine from Studio: turning it on is the loss
  if (key === "nodes.ingest_strict") return from === true && to === false;   // the shared token taken again: the loss
  if (key === "commands.require_sig" || key === "commands.sign_node_orders") return from === true && to === false;   // signed commands that are given up defend less
  if (key === "alarm.arming_modes" || key === "alarm.mode_schedule" || key === "alarm.mode_panel_sync") return false;   // a way of arming that is added or taken away: the protection of what is armed does not drop by it
  if (key === "alarm.mode_schedule_lowers") return from === false && to === true;   // letting a timetable defend less is the loss
  if (key === "alarm.mode_downgrade_pin") return from === "required" && to === "not_required";
  if (key === "voice.turn_max_bytes" || key === "voice.reply_audio_max_bytes") return typeof from === "number" && typeof to === "number" && to > from;   // a larger turn costs the server more memory and time
  if (key === "electrical.load_shedding") return false;   // a convenience that only switches off what the administrator listed, and switches it back on: no way in
  if (key === "alarm.disarm_pin") return DISARM_PIN_VALUES.indexOf(to as DisarmPinMode) < DISARM_PIN_VALUES.indexOf(from as DisarmPinMode);
  if (key === "voice.silence_confirmation") return SILENCE_VALUES.indexOf(to as SilenceConfirmation) < SILENCE_VALUES.indexOf(from as SilenceConfirmation);
  if (key === "nodes.nvs_encryption") return from === "secrets" && to === "off";
  if (key === "client.device_lock") return DEVICE_LOCK_VALUES.indexOf(to as DeviceLockPolicy) < DEVICE_LOCK_VALUES.indexOf(from as DeviceLockPolicy);
  return from === true && to === false;
}
