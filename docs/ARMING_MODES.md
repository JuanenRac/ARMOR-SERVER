# Arming modes

The server arms in three ways: **away** (everything is defended: the `armed` of always), **home** and **night** (only what the owner marked for that mode). All of it is behind the setting `alarm.arming_modes`, **off by default**: off, the server arms and disarms exactly as it always did and a client sees no new field. The contract is in ARMOR-COMMON (`arming_modes.schema.json`, `docs/CONTRACTS.md`, the routes in `openapi/armor-server.yaml`); the code is `src/arming_modes.ts`, `src/routes/alarm_modes.ts` and the `POST /api/v1/mode` route in `src/routes/alarms.ts`.

## The model

* **What a mode defends** is a list of references: `zone:<location>` (every device whose location is that text, case ignored), `device:<id>`, `node:<id>` and `camera:<id>`. Away defends every device, node and camera. Home and night **start with nothing assigned**; the owner assigns zones and sensors in the alarm designer (`PUT /api/v1/alarm/modes`).
* **What "defended" means** is what the armed system already did, now per thing: an intrusion sensor (door, window, motion, glass break, vibration) raises its alarm, a radar node raises the intrusion alert, and a node or camera that goes silent raises its warning, **only if the mode in force defends it**. Smoke, gas, flood, panic and tamper (the `always` alarms), batteries, energy, network and the rest never depend on the mode.
* **Delays per mode:** `exit_delay_s` (after arming from disarmed, or changing to a mode, what the new mode defends and the old one did not is not yet guarded; when the delay ends, what is still wrong sounds) and `entry_delay_s` (the sensors listed in `entry` wait that long before they sound; a disarm in time stops them; a sensor that is back to normal when its delay ends still leaves its alarm in the record, already ended). The entry delay applies to devices, nodes and cameras alike: a node listed in `entry` waits for its intrusion (a radar) and for its silence, a camera for its silence; Studio offers the box "Waits for the entry delay" for every marked device, node and camera of Home and Night, and for every device, node and camera in Away (which defends them all, so there it only names what waits). When the delay ends the alarm sounds if the system is still armed and the mode still defends the thing, **also if it is back to normal** (it is kept in the record already ended, as for a device); a disarm in time, or a change to a mode that does not defend the thing, stops the wait (a change to a mode that still defends it leaves it running), the notice of a radar intrusion is not sent out before the delay ends, and a node held for maintenance when the delay ends raises nothing. If the server cannot tell whether the node or the camera is still down, it sounds as a live alarm (fail closed). A thing not listed in `entry`, or a delay of 0, sounds at once, as it always did; with the modes off nothing waits. Nodes and cameras that are already wrong at the moment of arming sound at once (the same as a door left open).
* **The timetable** (`schedule`, up to 16 entries: mode, days 1 to 7, `HH:MM` in the time zone of the server, `ARMOR_TZ`) runs only while `alarm.mode_schedule` is on. It **never disarms**; it skips a change to a mode that defends less than the current one unless `alarm.mode_schedule_lowers` is on; it never arms a mode with nothing assigned. What it did or skipped is in the audit trail (`control.mode_schedule`, actor `schedule`).
* **The state:** `mode` stays `armed` or `disarmed` (an older client reads it), and `arming_mode` (`disarmed`, `away`, `home`, `night`) is added while the modes are on. A system that is armed by a client that knows no modes (`armed`, the control API, the voice assistant) is **away**: the most it can defend, and it goes through the mode away like a choice of that mode.

## Who may change the mode, and what is checked

`POST /api/v1/mode` takes `armed` (= away), `disarmed`, `away`, `home` and `night`, with `pin` and `confirm_unassigned`. Access is the one of arming and disarming: an operator or an administrator (a viewer cannot), the PIN with its lockout and the duress PIN, and the audit trail (`control.arm`, `control.disarm`, `control.mode`).

| Case | Answer |
| --- | --- |
| `home` or `night` while the modes are off | `400 modes_disabled` |
| a mode that defends nothing (no reference matches any device, node or camera) | `409 no_zones_assigned`; with `confirm_unassigned: true` it is armed and the audit says "nothing assigned, confirmed" |
| a change to a mode that defends **less** than the current one (some thing defended now is not defended by the target) | needs the PIN of a disarm (`403 wrong_pin`, `429 pin_locked`, `403 pin_not_set` as for a disarm); the duress PIN lets it through and raises the silent alarm; off with `alarm.mode_downgrade_pin: not_required` (default `required`) |
| a change to a mode that defends the same or more, or arming from disarmed | no PIN, as arming has always been |
| `disarmed` | always works with the PIN rules of a disarm (`alarm.disarm_pin`); it stops the exit and entry delays and ends the intrusion alarms |

When the mode changes between two armed modes, what the new mode does not defend stops being an alarm (it goes to the record, settled by "mode", as a disarm does) and what it defends and is wrong sounds.

## Modes and profiles

They are two different things that can be tied together:

| | Mode (`/api/v1/alarm/modes`) | Profile (`/api/v1/alarm/profiles`) |
| --- | --- | --- |
| Decides | what **the server** defends: which sensors, nodes and cameras raise an alarm, and the exit and entry delays of the server | what **an alarm panel** does when it is armed: which of its zones guard, which sound at once, its delays, siren and how loudly people are told |
| Lives in | the server (`arming-modes.json`) | the server, and travels inside the arm command to the panel, which enforces it |
| Names | `away`, `home`, `night` | `away`, `stay`, `night` and the ones the owner makes (at most eight) |

With the setting `alarm.mode_panel_sync` on (off by default; it needs `alarm.arming_modes`), choosing a mode on the server also asks every known alarm panel to arm with the matching profile, through the command that already exists:

| Mode chosen | Profile asked of the panel | Base of the command |
| --- | --- | --- |
| `away` (or `armed`) | `away` | `away` |
| `home` | `stay` | `stay` |
| `night` | `night` | `stay` |

The map above is the default (`MODE_PROFILE` in `src/mode_panel_sync.ts`). The owner can change it in the alarm designer of Studio, in the document of the modes (`panel_map`, saved with `PUT /api/v1/alarm/modes` by an administrator): `profiles` says which profile each mode arms (for example `{"home": "away"}`; a mode without an entry keeps its own) and `only` lists the panels that are asked (absent: every known panel, also the ones that appear later; a list, even an empty one, is exactly those, and an empty one asks nobody). All of it acts only behind `alarm.mode_panel_sync`. Fail closed: a profile that does not exist is a failed panel with the reason `unknown_profile`, and a panel in `only` that the server does not know is a failed panel with the reason `unknown_panel` (never a silent skip); the mode of the server is never held back. The profiles themselves are edited as always, so what the panel does for "home" is whatever the profile `stay` says. It runs for every way of choosing a mode: a person in Studio or a client, a wall-panel account, and the timetable (then the actor in the audit is `schedule`).

**Fail closed.** The mode of the server applies the moment it is chosen: a silent or refusing panel never holds the server's defence back, and never makes the request fail. What is told apart is the panel, in `panel_sync` (in `GET /api/v1/status`, in the answer of `POST /api/v1/mode` and in `GET /api/v1/alarm/modes`):

* `pending`: the panels were asked and at least one answer is missing (the wait is five seconds per command);
* `confirmed`: every panel answered **accepted**; nothing else counts as a confirmation (a command that was sent, or a node that is merely online, is pending);
* `failed`: a panel refused (`not_disarmed`, `zones_open`, `locked_out`...), was silent (`timeout`) or could not be asked (`commands_disabled`, `node_unavailable`, `node_commands_off`, `profiles_unsupported`, `unknown_profile`, `busy`, `mqtt_unavailable`), with the reason of each panel;
* `none`: no alarm panel is known, so none was asked (not a failure).

Choosing the same mode again after a failure asks the panels again; after a confirmation or while waiting it asks nothing. A new mode replaces the report; an answer that arrives for an older command is dropped. Studio shows the report (a failure as an alert); the Android and iOS clients show it too.

**Who may, and the audit.** It adds no way of acting: whoever may change the mode (an operator or an administrator, a wall-panel account, the timetable) may, and an arm needs no PIN, as arming never did. The commands to the panel stay behind their own gates (`ARMOR_ALARM_COMMANDS=1`, the `server.commands` setting of the node, the broker list), so a panel behind a closed gate is a `failed` panel with its reason, never a bypass. A mode that is refused (no zones assigned, wrong PIN on a downgrade, a viewer) asks no panel. Each choice leaves `control.mode_panel` in the audit trail when the panels are asked and again when they all answered (outcome `allowed` for confirmed or none, `denied` for a refusal or a panel that could not be asked, `failed` for silence), next to the `alarm.command` lines of each command.

**What it does not do.** A disarm is not sent to the panels (that needs a PIN and is a separate decision): disarming the server clears the report and the panel keeps its state. A panel that is already armed may refuse a different profile (`not_disarmed`) until its firmware accepts a change of profile while armed; that shows as `failed`. The report is kept in memory: after a restart of the server it starts empty.

**The alarm.** A report that says `failed` is also an alarm in the alarm centre: code `mode_panel_sync_failed`, severity `high` (it is not escalated as a critical one is: the server defends all the same, it is the panel that may not), source `alarm` / `mode_panel`, with the mode, the profile, the number of panels that did not confirm and which (`panel_answers`, for example `alarm-1 refused (zones_open)`; the other facts are `arming_mode`, `panel_profile`, `panels` and `by`) in its detail. Only one is open at a time; it is raised the moment the last answer is in (not while the panels are only asked), and it ends by itself when the same mode is chosen again (a new try), when the panels confirm, when the system is disarmed, when `alarm.mode_panel_sync` or `alarm.arming_modes` is turned off, or when the server restarts (the report starts empty, so nothing is left behind it). It reaches the channels, the pushes and the automations like any alarm of the centre; a person acknowledges it as usual. The wall panels and the nodes show nothing of it yet (pending on their firmware).

**Arming by the control API and by voice.** While the arming modes are on, `POST /api/v1/control/arm` and the arm said to the voice assistant are arming the mode **away** (the actor is `control` or the person who spoke): the same exit delay of away, the same panel sync and alarm, the same access (the control token, an operator with the confirmation of the gateway). From the home or night mode it raises the defence, so it asks for no PIN. Disarming by either of them clears the report like any disarm and sends nothing to a panel. With the modes off, nothing changes: they arm and disarm as they always did.

## Settings (Studio, Security)

| Setting | Default | Lowers the security when |
| --- | --- | --- |
| `alarm.arming_modes` | off | never (it adds ways of arming) |
| `alarm.mode_downgrade_pin` | `required` | set to `not_required` |
| `alarm.mode_schedule` | off | never |
| `alarm.mode_schedule_lowers` | off | turned on |
| `alarm.mode_panel_sync` | off | never (it only asks panels to arm, and a disarm is never sent) |

## Assumptions and what it does NOT do

* The alarm panel of an ARMOR-NODE-ALARM node keeps its own zones, delays, PIN and lockout, and `POST /api/v1/alarm/command` and the arming profiles (`/api/v1/alarm/profiles`) are untouched. Unless `alarm.mode_panel_sync` is on (see "Modes and profiles" below), choosing a mode does not arm a panel.
* It does **not** touch firmware, `firmware_base`, the HMI or any node display: a wall panel or a node shows `armed` or `disarmed` as before. What a real panel does with the arm command, and the HMI showing the mode, are pending on hardware.
* The notifier still words "offline while the system is armed" for a node or a camera outside the mode; only the alarm centre and the intrusion level of a radar node follow the mode.
* The exit delay of away applies to arming by the control API and by the voice assistant while the modes are on (with them off they arm at once); both are covered by tests (`tests/mode_panel_alarm.test.ts`), and a disarm by either ends the delay. An intrusion that comes and goes inside the exit delay is not remembered.
* The timetable runs in the clock of the server; if the server is off at the minute, that change is lost (it is not replayed).
* The mode in force is kept in `arming-modes.json` with the definitions; a file that cannot be read means home and night defend nothing (so asking for one is refused) and the mode follows the stored armed state as away.
* Not tried on a real installation yet: the tests play the sensors, nodes and timers on the host.
