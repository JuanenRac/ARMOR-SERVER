/**
 * The catalogue of the equipment protocols a solar gateway node reads: the same table as ARMOR-COMMON's solar_protocols.json (a test compares them). The server serves it to Studio and
 * takes from it the protocol of each declared family.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>. GPL-3.0-or-later.
 */
export const SOLAR_PROTOCOLS = {
 "version": 1,
 "note": "The equipment protocols of the solar gateway node. The node, the server and the clients follow this table. 'decoded' means decoded from the public documents and tested on a computer: none has been tried on real equipment unless the compatibility page of the node says so.",
 "protocols": [
  {
   "id": "pi30",
   "label": "Voltronic PI30 (Axpert, PIP, MKS, MAX, EASun SMV)",
   "message": "inverter",
   "port_kind": "voltronic",
   "dialect": "pi30",
   "baud": 2400,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "QPIGS",
    "QMOD",
    "QPIWS",
    "QPIGS2",
    "QPGS",
    "QID",
    "QVFW",
    "QPIRI",
    "QET"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_v",
    "out_hz",
    "out_va",
    "out_w",
    "load_percent",
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "decoded",
   "note": "ASCII with CRC-16/XMODEM; covers the PI30 HS/MS/MSX, MAX and PIP-GK/MK variants (modes C, Y and E, and the fault code digits among the warning flags).",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "pi00",
   "label": "PI00 / PI16 (older units, InfiniSolar hybrids: questions without CRC)",
   "message": "inverter",
   "port_kind": "voltronic",
   "dialect": "pi00",
   "baud": 2400,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "QPIGS",
    "QMOD",
    "QPIWS",
    "QID",
    "QVFW",
    "QET"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_v",
    "out_hz",
    "out_va",
    "out_w",
    "load_percent",
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "decoded",
   "note": "The questions carry no CRC; answers are taken with or without one, in the PI30, PI00 or PI16 arrangement. An answer without CRC has no integrity check.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "pi17",
   "label": "PI17 (InfiniSolar 5 kW, LV 6K, WP, TWIN)",
   "message": "inverter",
   "port_kind": "voltronic",
   "dialect": "pi17",
   "baud": 2400,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "^P003GS",
    "^P003PS",
    "^P004MOD",
    "^P003WS"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_v",
    "out_hz",
    "out_va",
    "out_w",
    "load_percent",
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "partial",
   "note": "Questions without CRC, answers with it. Only phase R and the totals of a three-phase unit are told; the makers' templates and field lists do not agree everywhere.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "pi30-revo",
   "label": "PI30 REVO (checksum replies)",
   "message": "inverter",
   "port_kind": "voltronic",
   "dialect": "revo",
   "baud": 2400,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "QPIGS",
    "QMOD"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_v",
    "out_hz",
    "out_va",
    "out_w",
    "load_percent",
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "decoded",
   "note": "No warning list.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "pi18",
   "label": "Voltronic PI18 (InfiniSolar V, LV5048, SunGoldPower)",
   "message": "inverter",
   "port_kind": "voltronic",
   "dialect": "pi18",
   "baud": 2400,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "^P005GS",
    "^P006MOD",
    "^P005FWS"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_v",
    "out_hz",
    "out_va",
    "out_w",
    "load_percent",
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "decoded",
   "note": "",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "pi41",
   "label": "Voltronic PI41 (LV5048 split phase)",
   "message": "inverter",
   "port_kind": "voltronic",
   "dialect": "pi41",
   "baud": 2400,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "QPIGS",
    "QMOD",
    "QPIWS"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_v",
    "out_hz",
    "out_va",
    "out_w",
    "load_percent",
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "partial",
   "note": "First phase only; the warning flags are not named (warnings_known false); QPIGS2 (second phase) is not read.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "pi34",
   "label": "PI34 MPPT solar charge controller",
   "message": "inverter",
   "port_kind": "voltronic",
   "dialect": "pi34",
   "baud": 2400,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "QPIGS"
   ],
   "fields": [
    "battery_v",
    "battery_a",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c"
   ],
   "status": "partial",
   "note": "A charger: the AC fields of the message are zero; no mode and no warnings.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "modbus-smg2",
   "label": "EASun / ISolar SMG II (Modbus RTU)",
   "message": "inverter",
   "port_kind": "modbus",
   "dialect": "smg2",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "03 201..234",
    "03 100..101",
    "03 108..109"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_v",
    "out_hz",
    "out_va",
    "out_w",
    "load_percent",
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "decoded",
   "note": "Slave address 1.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "modbus-srne-hybrid",
   "label": "SRNE hybrid inverter (Modbus RTU)",
   "message": "inverter",
   "port_kind": "modbus",
   "dialect": "srne-hybrid",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs232 or rs485",
   "commands": [
    "03 0x0100..0x010E",
    "03 0x0210..0x0221",
    "03 0x0204..0x0207"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_v",
    "out_hz",
    "out_va",
    "out_w",
    "load_percent",
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "partial",
   "note": "Register map read from a hard to follow table; needs a capture.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "modbus-srne-mppt",
   "label": "SRNE MPPT charge controller (Modbus RTU)",
   "message": "inverter",
   "port_kind": "modbus",
   "dialect": "srne-mppt",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "03 0x0100..0x0109",
    "03 0x010B..0x010D"
   ],
   "fields": [
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w",
    "heatsink_c",
    "warnings"
   ],
   "status": "partial",
   "note": "A charger: the AC fields are zero; the DC load is not published.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "modbus-srne-mppt-table",
   "label": "SRNE MPPT charge controller, read from a register table (Modbus RTU)",
   "message": "inverter",
   "port_kind": "modbus",
   "dialect": "srne-mppt-table",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "03 over the registers of the table (0x0100..0x0109)"
   ],
   "fields": [
    "battery_v",
    "battery_a",
    "battery_percent",
    "pv_v",
    "pv_a",
    "pv_w"
   ],
   "status": "partial",
   "note": "Off unless the port is set to this variant. A charger: the AC fields are zero.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "vedirect-mppt",
   "label": "Victron VE.Direct solar charger",
   "message": "inverter",
   "port_kind": "vedirect",
   "dialect": "mppt",
   "baud": 19200,
   "framing": "8N1",
   "physical": "ttl 5 V or 3.3 V",
   "commands": [],
   "fields": [
    "mode",
    "battery_v",
    "battery_a",
    "pv_v",
    "pv_a",
    "pv_w",
    "warnings"
   ],
   "status": "decoded",
   "note": "Text mode, listen only. A charger: the AC fields are zero.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "vedirect-inverter",
   "label": "Victron VE.Direct Phoenix inverter",
   "message": "inverter",
   "port_kind": "vedirect",
   "dialect": "inverter",
   "baud": 19200,
   "framing": "8N1",
   "physical": "ttl 5 V or 3.3 V",
   "commands": [],
   "fields": [
    "mode",
    "battery_v",
    "out_v",
    "out_va",
    "out_w",
    "warnings"
   ],
   "status": "decoded",
   "note": "Text mode, listen only. The inverter tells its apparent power only: it is given as the watts too.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "vedirect-monitor",
   "label": "Victron VE.Direct battery monitor (BMV, SmartShunt)",
   "message": "battery",
   "port_kind": "vedirect",
   "dialect": "monitor",
   "baud": 19200,
   "framing": "8N1",
   "physical": "ttl 5 V or 3.3 V",
   "commands": [],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "temperatures_c"
   ],
   "status": "decoded",
   "note": "Text mode, listen only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "vedirect-monitor-hex",
   "label": "Victron VE.Direct battery monitor, hexadecimal mode",
   "message": "battery",
   "port_kind": "vedirect",
   "dialect": "monitor-hex",
   "baud": 19200,
   "framing": "8N1",
   "physical": "ttl 5 V or 3.3 V",
   "commands": [
    "Get 0xED8D",
    "Get 0xED8F",
    "Get 0x0FFF",
    "Get 0xEDEC",
    "Get 0x1000",
    "Get 0x0303"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "temperatures_c",
    "full_capacity_ah",
    "cycles"
   ],
   "status": "decoded",
   "note": "The node asks for each value: its transmit line must be wired. Reading only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "pylontech-console",
   "label": "Pylontech battery console",
   "message": "battery",
   "port_kind": "pylontech",
   "dialect": "",
   "baud": 115200,
   "framing": "8N1",
   "physical": "rs232",
   "commands": [
    "pwr",
    "bat",
    "info",
    "stat",
    "soh",
    "data event"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "cells_v",
    "temperatures_c"
   ],
   "status": "decoded",
   "note": "",
   "evidence": {
    "level": "hardware",
    "capture": "ARMOR-NODE-SOLAR tests/pylontech_us2000_real.hpp"
   }
  },
  {
   "id": "pylontech-rs485",
   "label": "Pylontech battery, RS485 protocol",
   "message": "battery",
   "port_kind": "pylontech",
   "dialect": "rs485",
   "baud": 115200,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "0x42 analogue values",
    "0x92 charge limits"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "cells_v",
    "temperatures_c"
   ],
   "status": "partial",
   "note": "Off unless the port is set to this variant (the default is the console). Read only. 9600 baud with DIP 1 on. No capture of a real battery yet.",
   "evidence": {
    "level": "published_capture",
    "capture": "ARMOR-NODE-SOLAR tests/pylontech_rs485_real.hpp"
   }
  },
  {
   "id": "pylontech-rs485-system",
   "label": "Pylontech battery system, RS485 protocol V3.5 (US5000, Force)",
   "message": "battery",
   "port_kind": "pylontech",
   "dialect": "rs485-system",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "0x61 system analogue values",
    "0x62 system alarms and protections",
    "0x63 charge and discharge management"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "cycles",
    "health_percent",
    "cells_v",
    "temperatures_c",
    "temperature_sensors",
    "flags",
    "bms_system"
   ],
   "status": "partial",
   "note": "Figures of the whole system, asked at the host address; the two cells listed are the lowest and the highest. Read only. Verified with frames made from the public layout only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "growatt-bms",
   "label": "Growatt BMS mode of a Pylontech-style battery (Dyness B4850, Turbo Energy set to Growatt SPF)",
   "message": "battery",
   "port_kind": "pylontech",
   "dialect": "growatt-bms",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "03 0x0010..0x001F readings",
    "03 0x0020..0x002F more readings"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "capacity_ah",
    "full_capacity_ah",
    "cycles",
    "health_percent",
    "max_charge_a",
    "max_discharge_a",
    "temperature_c",
    "flags"
   ],
   "status": "partial",
   "note": "A variant of Pylontech: the same battery message over the public Growatt BMS RS485 protocol (Modbus RTU, function 03 only), at a fixed 9600 baud, battery addresses 1 to 16 from the port's addresses. Read only: no write function is ever built. Verified with frames made from the public document only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "ant-bms",
   "label": "ANT-BMS",
   "message": "battery",
   "port_kind": "ant",
   "dialect": "",
   "baud": 19200,
   "framing": "8N1",
   "physical": "ttl 3.3 V",
   "commands": [
    "status frame (old and new)"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "cells_v",
    "temperatures_c"
   ],
   "status": "decoded",
   "note": "",
   "evidence": {
    "level": "published_capture",
    "capture": "ARMOR-NODE-SOLAR tests/ant_frames.hpp"
   }
  },
  {
   "id": "daly-uart",
   "label": "DALY BMS (UART / RS485)",
   "message": "battery",
   "port_kind": "daly",
   "dialect": "",
   "baud": 9600,
   "framing": "8N1",
   "physical": "ttl 3.3 V or rs485",
   "commands": [
    "0x90",
    "0x91",
    "0x92",
    "0x93",
    "0x94",
    "0x95",
    "0x96",
    "0x97",
    "0x98"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "cells_v",
    "temperatures_c"
   ],
   "status": "decoded",
   "note": "Failure bits are told by name. Verified with frames made from the maker's document only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "jbd",
   "label": "JBD / Jiabaida BMS",
   "message": "battery",
   "port_kind": "jbd",
   "dialect": "",
   "baud": 9600,
   "framing": "8N1",
   "physical": "ttl 3.3 V",
   "commands": [
    "DD A5 03",
    "DD A5 04",
    "DD A5 05"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "cells_v",
    "temperatures_c"
   ],
   "status": "decoded",
   "note": "",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "jk-rs485",
   "label": "JK BMS (RS485 / UART)",
   "message": "battery",
   "port_kind": "jk",
   "dialect": "",
   "baud": 115200,
   "framing": "8N1",
   "physical": "rs485 or ttl",
   "commands": [
    "read all (0x06)"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "cells_v",
    "temperatures_c"
   ],
   "status": "decoded",
   "note": "Needs a hardware serial port.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "modbus-growatt",
   "label": "Growatt (Modbus RTU Protocol II V1.39: TL3-X, MAX, MIX, SPH, WIT TL3)",
   "message": "inverter",
   "port_kind": "modbus",
   "dialect": "growatt",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "input registers 0-41 (function 04)",
    "input registers 42-64 (function 04)",
    "input registers 91-93 (function 04)",
    "input registers 105-107 (function 04)"
   ],
   "fields": [
    "mode",
    "grid_v",
    "grid_hz",
    "out_va",
    "out_w",
    "pv_v",
    "pv_a",
    "pv_w",
    "pv2_v",
    "pv2_a",
    "pv2_w",
    "pv_energy_total_wh",
    "heatsink_c",
    "energy",
    "phases",
    "warnings"
   ],
   "status": "partial",
   "note": "Read only, first group of input registers; not TL-X / TL-XH (MIN), SPA or SPF. Verified with the simulator only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "seplos-rs485",
   "label": "Seplos BMS (protocol 2.0)",
   "message": "battery",
   "port_kind": "seplos",
   "dialect": "",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "0x42 telemetry",
    "0x44 alarms"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "capacity_ah",
    "full_capacity_ah",
    "cycles",
    "health_percent",
    "cells_v",
    "temperatures_c",
    "temperature_sensors",
    "flags",
    "manufacturer"
   ],
   "status": "partial",
   "note": "The pack at address 0 or the packs at the addresses of the port (1 to 15). Read only. Verified with a published capture of the telemetry and frames made for the rest.",
   "evidence": {
    "level": "published_capture",
    "capture": "ARMOR-NODE-SOLAR tests/test_readonly.cpp"
   }
  },
  {
   "id": "pace-rs485",
   "label": "PACE BMS (RS485, protocol 2.5)",
   "message": "battery",
   "port_kind": "pace",
   "dialect": "",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "0x42 analogue values",
    "0x44 status and alarms",
    "0xC1 hardware version",
    "0xC2 serial number"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "capacity_ah",
    "full_capacity_ah",
    "cycles",
    "health_percent",
    "cells_v",
    "temperatures_c",
    "temperature_sensors",
    "flags",
    "manufacturer"
   ],
   "status": "partial",
   "note": "Read only. Verified with frames made from the public descriptions only; no PACE board has been read.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "pace-modbus",
   "label": "PACE BMS (Modbus RTU)",
   "message": "battery",
   "port_kind": "pace",
   "dialect": "modbus",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "03 0..36"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "capacity_ah",
    "cells_v",
    "temperatures_c",
    "manufacturer",
    "full_capacity_ah",
    "cycles",
    "health_percent"
   ],
   "status": "partial",
   "note": "Registers of the maker's Modbus V1.3 document, address 1. One battery, reading only. Verified with the simulator only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "daly-modbus",
   "label": "DALY BMS (Modbus RTU)",
   "message": "battery",
   "port_kind": "daly",
   "dialect": "modbus",
   "baud": 9600,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "03 0x0000..0x003D"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "capacity_ah",
    "cells_v",
    "temperatures_c",
    "manufacturer",
    "cycles"
   ],
   "status": "partial",
   "note": "The maker's Modbus protocol sheet, address 0xD2. One battery, reading only. Verified with the simulator only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "jk-modbus",
   "label": "JK BMS (Modbus RTU)",
   "message": "battery",
   "port_kind": "jk",
   "dialect": "modbus",
   "baud": 115200,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "03 0x1200",
    "03 0x128A"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "capacity_ah",
    "cells_v",
    "temperatures_c",
    "manufacturer",
    "full_capacity_ah",
    "cycles",
    "health_percent"
   ],
   "status": "partial",
   "note": "The maker's Modbus V1.1 document, address 1. One battery, reading only. Verified with the simulator only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  },
  {
   "id": "seplos-v3",
   "label": "Seplos BMS V3 (Modbus RTU)",
   "message": "battery",
   "port_kind": "seplos",
   "dialect": "v3",
   "baud": 19200,
   "framing": "8N1",
   "physical": "rs485",
   "commands": [
    "04 0x1000",
    "04 0x1100"
   ],
   "fields": [
    "voltage_v",
    "current_a",
    "soc_percent",
    "capacity_ah",
    "cells_v",
    "temperatures_c",
    "manufacturer",
    "full_capacity_ah",
    "cycles",
    "health_percent"
   ],
   "status": "partial",
   "note": "Register maps published by open projects, address 0; no alarms. One battery, reading only. Verified with the simulator only.",
   "evidence": {
    "level": "simulator",
    "capture": ""
   }
  }
 ],
 "not_implemented": [
  {
   "id": "daly-can",
   "reason": "CAN bus: the node has no CAN transceiver."
  },
  {
   "id": "jk-ble",
   "reason": "Bluetooth, not a serial line (JK02 / JK04 frames)."
  },
  {
   "id": "easun-smt3",
   "reason": "EASun SMT III (HOP, HBAT ...): only reverse-engineered notes with tentative fields and no documented checksum."
  }
 ],
 "evidence_levels": {
  "hardware": "Read from real equipment by this project, with the capture the tests keep. Only this level may be shown as read on real equipment.",
  "published_capture": "Decodes a capture of real equipment that somebody else published; this project has not connected that equipment.",
  "simulator": "Written from public documents and tried with frames made for the tests only."
 }
} as const;
