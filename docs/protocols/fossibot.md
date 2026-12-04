# Fossibot, AFERIY and Sydpower power stations ("V0")

Portable power stations built on the Sydpower platform and sold as Fossibot (F2400, F3600 Pro),
AFERIY (P210, P280, P310) and Sydpower (N052, N066). They speak a Modbus-like protocol over
Bluetooth LE without encryption. Newer models of the same brands (the 2026 F1800, F7200, FBP1200,
AFERIY PS240) use other services or register maps and are not covered.

Driver: `packages/bms-drivers/src/fossibot/` (`fossibot-ble`, experimental, `deviceType:
'powerstation'`). Section 11 lists what the driver uses.

Compiled on 2026-12-04 from public sources (no device was available); every fact carries a
reference. Nothing here is confirmed on hardware by the ubms project.

## Sources

- [P10] https://github.com/Ylianst/ESP-FBot (742fbb9)
- [P11] https://github.com/sudo-tiz/WattLibre (674eb58, GPL-3.0); `BatteryProtocol.kt` and `BatteryBleClient.kt` under `app/src/main/java/fr/sudotiz/wattlibre/`, test under `app/src/test/java/fr/sudotiz/wattlibre/`
- [P12] https://github.com/dandwhelan/fossibot-bluetooth (main, read 2026-12-03): `PROTOCOL.md`, `index.html`, `test/protocol.test.mjs`
- [P13] https://github.com/schauveau/sydpower-mqtt (`MQTT-MODBUS.md`)
- [P14] ESP-FBot issues: https://github.com/Ylianst/ESP-FBot/issues/25, /27, /33, /34, /35

## 1. Discovery and scope

| Item | Value | Source |
|---|---|---|
| Advertised name | starts with `FOSSIBOT`, `POWER` or `AFERIY` | [P10] `README.md#L31`; [P12] `index.html#L5088` |
| Supported (V0) | Fossibot F2400, F3600 Pro; Sydpower N052, N066; AFERIY P210, P310 | [P10] `README.md#L7-L9` |
| Also V0 | AFERIY AF-P280 (tested) | [P11] README |
| Probably V0, untested | ABOK Power Ark3600 | [P10] `README.md#L10` |
| Not V0, refuse | Fossibot F1800 2026 revision (name `FOSS_F180V...`, service `ffff`, chars `ff01`/`ff02`) | [P14] issue 27 |
| Not V0, refuse | Fossibot F7200 (different map), FBP1200 (different map), AFERIY PS240 (service `00ff`, AEC Cloud app) | [P14] issues 33, 35, 25 |
| Unknown | Fossibot F3000, F1200, FB3840, AFERIY Nomad1800 | not covered by any source |
| Model hint | input register 52: 180 on AFERIY, 0 on Fossibot; holding register 11: region id `0x0600` US, `0x0200` EU type A, `0x0D00` EU type B | [P12] `PROTOCOL.md#L88`, `#L132` |

A "V1" platform (`protocol_version >= 1`, newer stations and balcony storage) uses a different
register set and an opcode 0x05 for a system state bitmask ([P12] `PROTOCOL.md#L399-L456`). Treat
it as unsupported.

## 2. GATT

| Role | UUID | Source |
|---|---|---|
| Service | `0000a002-0000-1000-8000-00805f9b34fb` | [P10] `components/fbot/fbot.h#L26`; [P11] `BatteryBleClient.kt#L744-L746`; [P12] `index.html#L4097-L4099` |
| Write | `0000c304-0000-1000-8000-00805f9b34fb` | [P10] `fbot.h#L27` |
| Notify | `0000c305-0000-1000-8000-00805f9b34fb` | [P10] `fbot.h#L28` |

The header of [P12] `PROTOCOL.md#L9-L11` lists `fff0`/`fff2`/`fff1`. All three code bases use
`a002`/`c304`/`c305`; ignore the header. The same service has characteristic `c301`, which per
[P12] (`PROTOCOL.md#L338-L352`) contains a Tuya device secret and local key: the driver must never
read or log it.

Writes are "write without response" in [P10] (`fbot.cpp#L227-L229`). No pairing, no key.

## 3. Frames

Requests (8 bytes):

| Offset | Size | Field |
|---:|---:|---|
| 0 | 1 | Address `0x11` (always over BLE) |
| 1 | 1 | Function: `0x04` read input (status), `0x03` read holding (settings), `0x06` write single holding register |
| 2 | 2 | Start register (read) or register (write), BE |
| 4 | 2 | Register count (read) or value (write), BE |
| 6 | 2 | CRC-16/MODBUS over bytes 0 to 5, **high byte first** |

Read response (size `8 + 2 * count`, so 168 bytes for 80 registers):

| Offset | Size | Field |
|---:|---:|---|
| 0 | 1 | `0x11` |
| 1 | 1 | Function (`0x03` or `0x04`) |
| 2 | 2 | Start register echo, BE |
| 4 | 2 | Register count echo, BE |
| 6 | 2 * count | Registers, each u16 BE; register n at offset `6 + 2 * n` when start = 0 |
| end - 2 | 2 | CRC-16/MODBUS over all preceding bytes, high byte first |

This is not standard Modbus RTU: there is no byte-count field and the CRC byte order is reversed.
Sources: [P10] `internals/README.md#L362-L392`, `fbot.cpp#L282-L289`; [P11]
`BatteryProtocol.kt#L162-L168`.

Write response: the device echoes the 8-byte write frame, also when it does not act on it
([P12] `PROTOCOL.md#L205-L211`, register 64 note).

Error response: function code `| 0x80` ([P12] `PROTOCOL.md#L252-L275`); its length is not
documented. Resync by searching for `0x11` and validating the CRC.

CRC: poly `0xA001` reflected, init `0xFFFF`, no final XOR (CRC-16/MODBUS; check value for
`123456789` is `0x4B37`) ([P10] `fbot.cpp#L183-L197`; [P11] `BatteryProtocol.kt#L170-L177`;
[P12] `test/protocol.test.mjs`). Append `crc >> 8`, then `crc & 0xFF`
([P10] `fbot.cpp#L199-L212`).

Reassembly for ubms `FrameAssembler`: start byte `0x11`; length is 8 for function `0x06`, and
`8 + 2 * u16be(b[4..5])` for `0x03`/`0x04`; validate CRC. A 168-byte frame arrives in several
notifications unless the MTU is large; [P11] asks for MTU 247 and reassembles
(`BatteryBleClient.kt#L182`, `#L486-L520`). Web Bluetooth cannot request an MTU, so reassembly is
mandatory.

## 4. Read requests (exact bytes)

| Purpose | Bytes | Source |
|---|---|---|
| Read 80 input registers from 0 | `11 04 00 00 00 50 A6 F2` | [P10] `internals/README.md#L369` |
| Read 80 holding registers from 0 | `11 03 00 00 00 50 66 47` | [P10] `internals/README.md#L121` |
| Read input registers 58 to 60 | `11 04 00 3A 00 03 96 92` | [P11] `BatteryProtocolTest.kt#L12` |

Status refreshes about every 2 s ([P12] `PROTOCOL.md#L34`). Poll input registers every 2 to 5 s;
read holding registers at connect and after each write.

## 5. Input registers (function 0x04), u16 BE

Sources: E = [P10] `fbot.cpp#L322-L365` and `fbot.h#L31-L51`; W = [P11]
`BatteryProtocol.kt#L110-L152`; D = [P12] `PROTOCOL.md#L32-L114`. C = value in the capture of section 9.

| Reg | Scale | Unit | Field | Agreement / notes | C |
|---:|---:|---|---|---|---:|
| 2 | | | AC charge level 1 to 5 (E maps to 300, 500, 700, 900, 1100 W on EU units) | E, D | 2 |
| 3 | 1 | W | AC input power | E, W, D | 0 |
| 4 | 1 | W | DC (solar, car) input power | E, W, D | 0 |
| 6 | 1 | W | Total input power | E, W, D | 0 |
| 7 | 1 | W | AC grid power, signed i16 | D only, unverified | 0 |
| 8 | | | Error code, 0 = normal; 78 inverter fault, 79 AC charge interrupted | D only | 0 |
| 15 | /10 | W | LED (light) power | W only | 0 |
| 18 | /10 | V | AC output voltage | E, W, D | 0 |
| 19 | /10 | Hz | AC output frequency | E, W, D | 600 |
| 20 | 1 | W | AC output power (W); E and D call it total output | conflict on meaning | 0 |
| 21 | /10 | V | AC input voltage; small state codes 9, 15, 18, 21 when no AC is connected | W, D; E calls it "system watts" | 0 |
| 22 | /100 | Hz | AC input frequency (E, W); D: battery voltage /10 V on some models | conflict | 0 |
| 24 to 27 | | | USB, DC, AC output state (0/1), light mode (0 to 3) | D only | 0 |
| 30, 31 | /10 | W | USB-A1, USB-A2 output power | E, W, D | 0 |
| 34 to 37 | /10 | W | USB-C1 to USB-C4 output power | E, W, D | 0 |
| 39 | 1 | W | Total output power (the app's main output figure) | E, W, D | 0 |
| 41 | | bits | Output flags: `0x0200` USB on, `0x0400` DC on, `0x0800` AC on, `0x1000` light on; W adds `0x0080` DC converter active | E, W agree; D lists other bit meanings (unverified) | 0 |
| 42 | | bits | Protection flags, 0 = OK, `0xE000` = critical hardware fault | D only | 0 |
| 47 | | | Constant `0x3000` | D; C agrees | 12288 |
| 48 | | bits | Status: `0x8000` AC charging, `0x4000` inverter standby, `0x0008` error pending | D; C shows `0x4000` idle | 16384 |
| 52 | | | Model constant: 180 AFERIY, 0 Fossibot | W, D | 0 |
| 53, 55 | | % | Extension battery 1, 2 SOC: 0 = absent, else `(v - 10) / 10` | E, W, D (W accepts 10 to 1010) | 0 |
| 54 | /10 | Ah | Battery full capacity | D | 788 |
| 56 | /10 | % | Main SOC | E, W, D | 933 |
| 57 | 1 | min | Scheduled charge countdown | D | 0 |
| 58 | 1 | min | Time to full | E, W, D | 0 |
| 59 | 1 | min | Time to empty | E, W, D (very large when idle) | 44017 |
| 60, 61 | 1 | min | AC, DC standby countdown | D | 0 |
| 62, 63 | | | Sentinels 255 and 65535 | D; C agrees | 255, 65535 |
| 66, 67 | | % | Extension battery 3, 4 SOC, same formula as 53 | D only | 0 |
| 68 | | | Machine shutdown countdown | D only | 0 |
| 69 | | | Fan level 0 to 5 | D only | 0 |

## 6. Holding registers (function 0x03, written with 0x06), u16 BE

Sources: D = [P12] `PROTOCOL.md#L118-L202`; E = [P10] `fbot.h#L31-L45`. C = capture of section 9 (US
unit).

| Reg | Unit | Field | Allowed writes | C |
|---:|---|---|---|---:|
| 0 | | Factory reset / unbind on write 1 | never | 0 |
| 5 | | Master enable (forced to 0 on critical faults) | read only | 1 |
| 11 | | Region / hardware id | read only | 1536 (`0x0600`, US) |
| 13 | level | AC charge level 1 to 5 | 1 to 5 | 2 |
| 14 | W | Max charge power for level 5 (1500 US, 1100 EU) | read only | 1500 |
| 16 | | D says output frequency x10; C shows 2000, so the meaning is doubtful | read only | 2000 |
| 17 | A | Max charge current capability | read only | 20 |
| 19 | 0.1 A | Max AC input current | read only | 1600 |
| 20 | A | Charge current setting | 1 to reg 17 | 20 |
| 24 | | USB outputs on | 0, 1 | 0 |
| 25 | | DC (12 V) outputs on | 0, 1 | 0 |
| 26 | | AC inverter on | 0, 1 | 0 |
| 27 | | Light: 0 off, 1 on, 2 flash, 3 SOS | 0 to 3 | 0 |
| 32 | | Firmware version (raw) | read only | 515 |
| 47 to 50 | | AC, BMS, PV, panel module firmware versions | read only | 38, 24, 27, 36 |
| 56 | | Key sound | 0, 1 | 0 |
| 57 | | Silent (quiet) AC charging | 0, 1 | 0 |
| 59 | | USB standby time; D gives seconds (0, 180, 300, 600, 1800) in one table and 0, 3, 5, 10, 30 in its whitelist; C shows 3 (so minutes is more likely) | whitelist only | 3 |
| 60 | | AC standby time | 0, 480, 960, 1440 | 480 |
| 61 | | DC standby time | 0, 480, 960, 1440 | 480 |
| 62 | s | Screen timeout | 0, 180, 300, 600, 1800 | 300 |
| 63 | min | Stop charging after (schedule) | 0 to 1440 | 0 |
| 64 | | Power off the whole unit on write 1 (may be ignored while charging) | 1, behind a confirmation | 0 |
| 66 | 0.1 % | Discharge limit (minimum SOC) | 0 to 1000 | 0 |
| 67 | 0.1 % | Charge limit (maximum SOC) | 0 to 1000 | 1000 |
| 68 | min | Machine auto shutdown | 5, 10, 30, 60, 480; **never 0** | 5 |

## 7. Control commands (exact bytes)

| Action | Frame | Source |
|---|---|---|
| USB on | `11 06 00 18 00 01 9D CA` | [P11] `BatteryProtocolTest.kt#L20` |
| USB off | `11 06 00 18 00 00 5D 0B` | [P12] `test/protocol.test.mjs` |
| DC on | `11 06 00 19 00 01 5D 9B` | computed |
| DC off | `11 06 00 19 00 00 9D 5A` | computed |
| AC on | `11 06 00 1A 00 01 5D 6B` | computed |
| AC off | `11 06 00 1A 00 00 9D AA` | computed |
| Light off / on / flash / SOS | `11 06 00 1B 00 00 5D FB` / `11 06 00 1B 00 01 9D 3A` / `11 06 00 1B 00 02 9C 7A` / `11 06 00 1B 00 03 5C BB` | SOS matches [P12] `test/protocol.test.mjs` |
| Silent charging on / off | `11 06 00 39 00 01 97 9A` / `11 06 00 39 00 00 57 5B` | [P10] `internals/README.md#L167-L176`; [P12] tests |
| Key sound on / off | `11 06 00 38 00 01 57 CB` / `11 06 00 38 00 00 97 0A` | computed |
| AC charge level 1 / 5 | `11 06 00 0D 00 01 59 DB` / `11 06 00 0D 00 05 9A DA` | level 5 matches [P12] tests |
| Charge limit 90 % / 100 % | `11 06 00 43 03 84 1D 7A` / `11 06 00 43 03 E8 30 7A` | computed |
| Discharge limit 10 % | `11 06 00 42 00 64 A5 2A` | computed |
| Power off unit | `11 06 00 40 00 01 4E 4B` | [P12] tests |
| Auto shutdown 5 min | `11 06 00 44 00 05 4C 0B` | [P12] tests |

"Computed" frames use the CRC of section 3, which reproduces every golden vector in [P10], [P11] and
[P12]. After a write, expect the 8-byte echo, then re-read holding registers to confirm.

## 8. Safety rules for the driver

- Writing 0 to holding register 68 permanently bricked an F2400W in the field ([P12]
  `PROTOCOL.md#L177`, `#L184`; also [P13] `MQTT-MODBUS.md`). Firmware does not validate values
  ([P12] `PROTOCOL.md#L182`).
- Never write register 0 (factory reset). Never send function `0x07` (WiFi configuration,
  [P12] `PROTOCOL.md#L215-L233`).
- Accept writes only for the registers and values in the "Allowed writes" column of section 6.
- Refuse to connect when the `a002` service is missing (F1800 2026 revision and others).

## 9. Example captures, decoded

Captured on the ESP32 serial line of a US unit ([P10] `internals/README.md#L127-L137` and
`#L149-L159`); both CRCs verified (`CD 09` and `98 33`, high byte first).

Input registers (168 bytes):

```
11 04 00 00 00 50 00 00 00 00 00 02 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 00 00 00 00 00 00 00 00 02 58 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 30 00 40 00 00 00 00 00 00 00 00 00 00 00 03 14 00 00 03 A5 00 00 00 00 AB F1 00 00
00 00 00 FF FF FF 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 00 00 98 33
```

Non-zero registers: 2 = 2 (charge level), 19 = 600 (60.0 Hz output setting on a US unit), 47 =
`0x3000`, 48 = `0x4000` (standby), 54 = 788 (78.8 Ah), 56 = 933 (SOC 93.3 %), 59 = 44017 (time to
empty, idle), 62 = 255, 63 = 65535. All outputs off, no input.

Holding registers (168 bytes):

```
11 03 00 00 00 50 00 00 00 00 00 FF FF FF 00 00 00 01 00 00 00 00 00 00 00 00 00 00 06 00 00 09
00 02 05 DC 00 00 07 D0 00 14 00 73 06 40 00 14 03 00 00 E9 00 00 00 00 00 00 00 00 00 00 00 00
00 00 01 19 01 0A 02 03 00 00 00 00 00 00 00 00 00 03 00 00 00 00 02 50 0F 04 00 00 00 00 00 00
00 00 00 00 00 26 00 18 00 1B 00 24 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 03 01 E0
01 E0 01 2C 00 00 00 00 00 00 00 00 03 E8 00 05 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
00 00 00 00 00 00 CD 09
```

Non-zero registers: 2 = 255, 3 = 65535, 5 = 1, 11 = `0x0600` (US), 12 = 9, 13 = 2, 14 = 1500,
16 = 2000, 17 = 20, 18 = 115, 19 = 1600, 20 = 20, 21 = 768, 22 = 233, 30 = 281, 31 = 266, 32 = 515,
37 = 3, 40 = 592, 41 = 3844, 47 = 38, 48 = 24, 49 = 27, 50 = 36, 59 = 3, 60 = 480, 61 = 480,
62 = 300, 67 = 1000, 68 = 5. Holding 2, 3, 12, 18, 21, 22, 30, 31, 37, 40, 41 are undocumented
here; D's labels for them describe input readings and should not be trusted for holding reads.

## 10. Conflicts and open points

- Input 20: AC output power (W) versus total output (E, D). Use 39 for total output, show 20 as
  "AC output" only after a hardware check.
- Input 21: AC input voltage (W, D) versus "system watts" (E). Two sources and the state-code
  behaviour support voltage.
- Input 22: AC input frequency /100 (E, W) versus battery voltage /10 (D, some models).
- Input 41 bit meanings differ between E/W (bits 9 to 12 for outputs) and D (bit 2 AC out, bit 7 DC
  out, and so on). E and W are independent implementations tested on F2400/F3600 Pro and AFERIY
  P280; prefer them, or read output states from holding 24 to 27.
- Holding 59 unit (seconds or minutes) is inconsistent inside D.
- [P12]'s web tool assumes one notification is one frame; do not copy that shortcut.

## 11. The ubms driver

- **Detection.** `fossibot-ble` is the only driver on service `A002`. The probe reads the 80
  input registers (`11 04 00 00 00 50 A6 F2`) and accepts an answer with a valid CRC, the echoed
  start and count, and a state of charge (input 56) of at most 100.0 %. Input 52 = 180 names an
  AFERIY unit, otherwise Fossibot.
- **Poll.** The 80 input registers every 2 s. Snapshot: AC input (3, voltage from 21 above 50 V),
  solar or DC input (4), USB output (30, 31, 34 to 37 in 0.1 W), the output switches from the
  flags of input 41 (section 10: the two independent implementations agree), SOC (56), battery
  capacity (54), time to full and to empty (58, 59, only below 7 days and in the matching
  direction), AC output voltage and frequency (18, 19, only while AC is on), extension batteries
  (53, 55, 66, 67) and the error code (8, one source) as a warning.
- **Output power.** Input 20 is disputed (section 10), so the AC and 12 V power is the total output
  (39) minus USB. With AC and 12 V both on it cannot be split and is shown as "AC and 12 V
  outputs".
- **Settings.** The 80 holding registers. Written, within the whitelist of section 6: AC (26),
  12 V (25) and USB (24) outputs, light (27, 0 to 3), AC charging level (13, 1 to 5), silent
  charging (57), key sound (56), charge limit (67) and discharge limit (66) in 0.1 %. Read only:
  maximum AC charging power (14), screen timeout (62), AC and DC standby (60, 61), automatic
  shutdown (68). Registers 0, 64 and 68 are never written (section 8). Every write is followed by
  holding reads until the register shows the new value, because the station echoes writes it
  ignores.
