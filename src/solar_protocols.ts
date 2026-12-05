/**
 * The catalogue of the equipment protocols a solar gateway node reads: the same table as ARMOR-COMMON's solar_protocols.json (a test compares them). The server serves it to Studio and
 * takes from it the protocol of each declared family.
 * Copyright (C) 2026 JuanenRac (Electro Hobby 3D). GPL-3.0-or-later.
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
   "note": "ASCII with CRC-16/XMODEM; covers the PI30 HS/MS/MSX, MAX and PIP-GK/MK variants (modes C, Y and E, and the fault code digits among the warning flags)."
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
   "note": "The questions carry no CRC; answers are taken with or without one, in the PI30, PI00 or PI16 arrangement. An answer without CRC has no integrity check."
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
   "note": "Questions without CRC, answers with it. Only phase R and the totals of a three-phase unit are told; the makers' templates and field lists do not agree everywhere."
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
   "note": "No warning list."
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
   "note": ""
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
   "note": "First phase only; the warning flags are not named (warnings_known false); QPIGS2 (second phase) is not read."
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
   "note": "A charger: the AC fields of the message are zero; no mode and no warnings."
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
   "note": "Slave address 1."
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
   "note": "Register map read from a hard to follow table; needs a capture."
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
   "note": "A charger: the AC fields are zero; the DC load is not published."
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
   "note": "Off unless the port is set to this variant. A charger: the AC fields are zero."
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
   "note": "Text mode, listen only. A charger: the AC fields are zero."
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
   "note": "Text mode, listen only. The inverter tells its apparent power only: it is given as the watts too."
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
   "note": "Text mode, listen only."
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
   "note": "The node asks for each value: its transmit line must be wired. Reading only."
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
   "note": ""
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
   "note": "Off unless the port is set to this variant (the default is the console). Read only. 9600 baud with DIP 1 on. No capture of a real battery yet."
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
   "note": ""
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
   "note": "Failure bits only raise the alarm flag."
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
   "note": ""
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
   "note": "Needs a hardware serial port."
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
    "input registers 91-93 (function 04)"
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
    "heatsink_c"
   ],
   "status": "partial",
   "note": "Read only, first group of input registers; not TL-X / TL-XH (MIN), SPA or SPF. Verified with the simulator only."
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
    "0x42"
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
    "manufacturer"
   ],
   "status": "partial",
   "note": "Telemetry of the battery at address 0; no alarms. Verified with the simulator only."
  },
  {
   "id": "pace-modbus",
   "label": "PACE BMS (Modbus RTU)",
   "message": "battery",
   "port_kind": "pace",
   "dialect": "",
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
   "note": "Registers of the maker's Modbus V1.3 document, address 1. One battery, reading only. Verified with the simulator only."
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
   "note": "The maker's Modbus protocol sheet, address 0xD2. One battery, reading only. Verified with the simulator only."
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
   "note": "The maker's Modbus V1.1 document, address 1. One battery, reading only. Verified with the simulator only."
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
   "note": "Register maps published by open projects, address 0; no alarms. One battery, reading only. Verified with the simulator only."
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
 ]
} as const;
