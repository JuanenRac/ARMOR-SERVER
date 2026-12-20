/**
 * The default notice level (1 to 10, 10 the most serious) of every alarm code and message: the same table as ARMOR-COMMON's notice_levels.json (a test compares them). An administrator may
 * change the level of any of them (see notices.ts).
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
export const DEFAULT_MIN_LEVEL = 5;
export const DEFAULT_GROUP_WINDOW_S = 60;
export const DEFAULT_GROUP_MAX_LEVEL = 6;
/** Told whatever the minimum, besides anything critical and escalations. */
export const ALWAYS_CODES: ReadonlySet<string> = new Set(["duress_disarm", "panic"]);
/** Codes that are summed up together when they repeat (every other code is summed up on its own). */
export const NOTICE_GROUPS: Readonly<Record<string, readonly string[]>> = {"ports": ["network_port_opened", "network_risky_port"]};
/** The level of a code when the alarm was raised as high (a risky port). */
export const HIGH_SEVERITY_LEVELS: Readonly<Record<string, number>> = {
  network_port_opened: 6,
};
export const MESSAGE_LEVELS: Readonly<Record<string, number>> = {
  "alert.raised": 9,
  "alert.cleared": 5,
  "node.offline": 7,
  "node.stale": 6,
  "camera.offline": 7,
  "automation.notify": 7,
  "login.remote": 8,
  "alert.test": 10,
  "alarm.escalated": 10,
};
export const CODE_LEVELS: Readonly<Record<string, number>> = {
  duress_disarm: 10,
  panic: 10,
  smoke: 10,
  co: 10,
  gas: 10,
  alarm_sounding: 10,
  intrusion: 9,
  door_open: 9,
  window_open: 9,
  motion: 9,
  glass_break: 9,
  water_leak: 9,
  alarm_tamper: 9,
  vibration: 8,
  triggered: 8,
  tamper: 8,
  node_radar_masked: 8,
  node_wifi_jam: 8,
  solar_battery_fault: 8,
  solar_battery_alarm: 8,
  solar_battery_overvoltage: 8,
  solar_fault: 7,
  solar_battery_hot: 7,
  electrical_grid_lost: 7,
  electrical_switch_fault: 7,
  network_arp_conflict: 7,
  network_rogue_dhcp: 7,
  network_lan_down: 7,
  camera_down: 7,
  node_down: 7,
  alarm_offline: 7,
  alarm_siren_fault: 7,
  alarm_locked_out: 7,
  mode_panel_sync_failed: 7,
  camera_motion: 6,
  alarm_zone_trouble: 6,
  solar_battery_cold: 6,
  solar_inverter_hot: 6,
  solar_chain_cut: 6,
  solar_module_overcurrent: 6,
  electrical_voltage: 6,
  electrical_alarm: 6,
  consumption_phase_down: 6,
  network_internet_down: 6,
  network_risky_port: 6,
  network_watched_online: 6,
  solar_battery_low: 5,
  solar_cell_soh_abnormal: 5,
  solar_offline: 5,
  electrical_offline: 5,
  network_offline: 5,
  network_new_device: 5,
  network_dns_stale: 5,
  device_offline: 5,
  grid_export_unexpected: 5,
  consumption_appliance_stopped: 5,
  solar_cells_unbalanced: 4,
  solar_cells_balancing_long: 4,
  solar_counter_rose: 4,
  low_battery: 4,
  meter_mismatch: 4,
  node_frequent_resets: 4,
  node_sensor_bluetooth_open: 4,
  solar_battery_worn: 3,
  network_port_opened: 3,
  network_degraded: 3,
  consumption_standby_high: 3,
  node_low_memory: 3,
  node_link_flapping: 3,
  node_weak_signal: 2,
};
