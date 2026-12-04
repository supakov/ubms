# Marstek Venus home batteries

Marstek Venus E (v1/v2 and 3.0), Venus A and Venus D: AC coupled home batteries with a built in
inverter, a backup (EPS) socket and a smart meter input. They answer a small framed protocol over
Bluetooth LE without encryption, pairing or an account. The Venus E Mini and the CT002/CT003
meters are not covered.

Driver: `packages/bms-drivers/src/marstek/` (`marstek-ble`, experimental, `deviceType:
'powerstation'`). Section 11 lists what the driver uses.

Compiled on 2026-12-04 from public sources (no device was available); every fact carries a
reference. Nothing here is confirmed on hardware by the ubms project.

## Sources

- [P1] https://github.com/sphings79/marstek-ble-control (b285cee, Apache-2.0; fork of https://github.com/Hypfer/venuscontrol). Offsets read from the decompiled Control firmware and checked against live data, per its comments.
- [P2] https://github.com/rweijnen/marstek-venus-monitor (489b8c4; README says MIT). Includes a capture of the vendor app (`ota_sequence.txt`).
- [P3] https://github.com/jaapp/ha-marstek-ble (59ea1c3, MIT), files under `custom_components/marstek_ble/`
- [P4] https://github.com/Cappa83/marstek-ble-ha (32bcb2e), files under `custom_components/marstek_ct/` and `tests/`
- [P8] https://gist.github.com/breadcan/b59f7a45e04ed945074d199852adcb61 (Venus E Mini notes)

## 1. Discovery and models

| Item | Value | Source |
|---|---|---|
| Name prefix | `MST_` | [P1] `src/lib/transport/WebBluetoothTransport.ts#L62` |
| Venus E v1/v2 (device type `HMG-50`) | `MST_ACCP_xxxx` | [P1] `src/lib/DeviceUtils.ts#L14-L35`; [P3] `const.py#L14-L16` |
| Venus E 3.0 | `MST_VNSE3_xxxx` | same |
| Venus A | `MST_VNSA_xxxx` | [P1] `src/lib/DeviceUtils.ts` |
| Venus D | `MST_VNSD_xxxx` | same |
| CT002 meter (not a battery) | `MST-TPM` | [P2] README |
| Venus E Mini | separate app module, Bluetooth plus cloud MQTT, no public protocol | [P8] |

## 2. GATT

| Role | UUID | Source |
|---|---|---|
| Service | `0000ff00-0000-1000-8000-00805f9b34fb` | [P1] `WebBluetoothTransport.ts#L7`; [P3] `const.py#L9` |
| Write (host to device) | `0000ff01-0000-1000-8000-00805f9b34fb` | [P1] `#L8`; [P3] `#L10` |
| Notify (device to host) | `0000ff02-0000-1000-8000-00805f9b34fb` | [P1] `#L9`; [P3] `#L11` |

Write with or without response both work in [P1] (`WebBluetoothTransport.ts#L162-L164`); [P4]
writes without response (`venus_api.py#L122`). No pairing, bonding or key.

JBD, KS and BLUETTI use the same service with the two characteristics the other way round (write
FF02, notify FF01). A driver that guesses on an unnamed FF00 device writes to a characteristic the
other family only notifies on.

## 3. Frames

Normal ("HM") frame, used by every command in this spec:

| Offset | Size | Field |
|---:|---:|---|
| 0 | 1 | Magic `0x73` |
| 1 | 1 | Total frame length in bytes, magic and checksum included (at least 5) |
| 2 | 1 | Marker `0x23` |
| 3 | 1 | Command id |
| 4 | N | Payload (N = length minus 5) |
| 4 + N | 1 | XOR of all preceding bytes |

Sources: [P1] `src/lib/VenusPacket.ts#L14-L43`; [P2] `js/ble-protocol.js#L732-L743`. Answers carry
the command id of the request.

Variants a reassembler must tolerate ([P1] `src/lib/BLEConnectionManager.ts#L247-L320`):

- "Transition" frame: `73 LEN_HI LEN_LO 23 CMD payload XOR` with a two byte big endian total
  length, recognised by `0x23` at offset 3.
- OTA frames: `73 LEN_HI LEN_LO ... XOR` without the `0x23` marker. Not used here.
- One frame may span several notifications and one notification may hold several frames. Resync
  on `0x73`, accept a frame only when the XOR matches, cap the length at 4096 bytes, drop a partial
  frame after a short pause.
- Command 0x13 (Bluetooth event log) answers with a fixed 285 byte frame without a valid XOR
  ([P2] `js/ble-protocol.js#L1512-L1534`). It is never sent.

## 4. Read requests (exact bytes)

| Purpose | Command | Request | Source |
|---|---|---|---|
| Runtime info | 0x03 | `73 05 23 03 56` | [P4] `custom_components/marstek_ct/protocol.py#L7` |
| Runtime info, as the vendor app sends it | 0x03 + `01` | `73 06 23 03 01 54` | [P2] `ota_sequence.txt#L5` |
| Device info | 0x04 | `73 05 23 04 51` | computed; command id from [P1] `src/lib/VenusConst.ts#L3` |
| BMS data | 0x14 | `73 05 23 14 41` | [P4] `protocol.py#L8` |

The sources poll on a timer without a required rate.

## 5. Runtime info (answer to 0x03)

Offsets from the payload start (frame offset 4), little endian. Main source: [P1]
`src/lib/payloads/StatePayload.ts#L96-L199`.

Common block:

| Offset | Type | Scale | Unit | Field | Notes |
|---:|---|---:|---|---|---|
| 0 | i16 | 1 | W | Backup (EPS) load power | [P3] calls it grid power, see section 10 |
| 2 | i16 | 1 | W | Inverter (AC) power, negative while charging from AC | [P3] calls it solar power |
| 4 | u8 | | | Inverter state: 0 sleep, 1 standby, 2 charge, 3 discharge, 4 backup, 5 OTA, 6 bypass | [P1] `VenusConst.ts#L103-L111` |
| 7 | u8 | | | Meter (CT) connected when `1` | |
| 9 | i16 | x10 | Wh | Remaining energy | |
| 11 | u8 | 1 | % | State of charge | |
| 12 | u16 | | | 153 in the capture of section 9; [P3] calls it "product code" (`marstek_device.py#L317`). Probably the Control firmware version (unverified) | |
| 14 | u32 | x10 | Wh | Charged today | |
| 18 | u32 | 1 | Wh | Charged this month (other scale) | |
| 22 | u32 | x10 | Wh | Discharged today | |
| 26 | u32 | x10 | Wh | Discharged this month | |
| 38 | u8 | | | Work mode: 0 self-consumption, 1 manual, 5 "AI" economy (Venus E v1/v2 only) | [P1] `VenusConst.ts#L45-L51` |
| 41 | u32 | x10 | Wh | Charged in total | |
| 45 | u32 | x10 | Wh | Discharged in total | |
| 49 | u8 | | | Backup (EPS) output on when `1` | |
| 72 | u16 | 1 | W | Charge power limit | |
| 74 | u16 | 1 | W | Discharge power limit | [P3] calls it power rating |
| 76 | u8 | | | Meter type: 1 Shelly Pro 3EM, 4 Marstek CT003, 5 Shelly 3EM, 6 Shelly Pro EM 50 | [P1] `VenusConst.ts#L76-L82` |
| 77 | u8 | | | Phase: 0 scanning, 1 L1, 2 L2, 3 L3, 5 error | [P1] `VenusConst.ts#L91-L100` |
| 78 | u8 | | | Meter mode: 0 single phase, 1 three phase | |
| 81 to 92 | ASCII | | | Communication module firmware, 12 characters, for example `202409090159` | |

The payload length tells the model family ([P1] `StatePayload.ts#L80-L86`):

| Payload length | Model and firmware |
|---|---|
| 104 | Venus E v1/v2, Control 153 |
| 109 | Venus E v1/v2, Control 155 |
| 111 | Venus E v1/v2, Control 156, 158, 158.1 |
| 133, 139 | Venus E 3.0, EMS 147, EMS 150 |
| 167 | Venus A, Venus D |

Extended blocks ([P1] `StatePayload.ts#L131-L199`):

| Model | Offset | Type | Scale | Unit | Field |
|---|---:|---|---:|---|---|
| Venus E v1/v2, length 111 only | 101 | u8 | | | Local API on (`1`) |
| | 102 | u16 | 1 | | Local API port |
| | 109 | u8 | | | Bluetooth advertising on |
| | 110 | u8 | 1 | % | Depth of discharge |
| Others with length 107 or more | 101 | u8 | | | Local API on |
| | 105 | u16 | 1 | | Local API port |
| Venus A/D (length 153 or more) | 107, 110, 113, 116 | u16 | /10 | W | Solar (MPPT) input 1 to 4 power |
| | 109, 112, 115, 118 | u8 | | | Solar input 1 to 4 on |
| | 133 | u8 | | | Surplus feed-in on |
| | 140 | i16 | 1 | W | Battery power, negative while discharging |
| | 144 | i16 | 1 | W | Grid power |
| | 148 | u8 | | | Bluetooth on |
| | 149 | u8 | 1 | % | Depth of discharge |
| | 150 | i16 | 1 | W | Self-consumption power offset |
| | 152 | u8 | | | LED on |
| Venus E 3.0 (length 125 to 152) | 112 | i16 | 1 | W | Battery power, negative while discharging |
| | 116 | i16 | 1 | W | Grid power |
| | 120 | u8 | | | Bluetooth on |
| | 121 | u8 | 1 | % | Depth of discharge |
| | 122 | i16 | 1 | W | Self-consumption power offset |
| | 124 | u8 | | | LED on |

## 6. Device info (answer to 0x04)

ASCII `key=value` pairs separated by commas, for example
`type=VNSA-0,id=...,mac=682499eefdad,dev_ver=147,bms_ver=106,fc_ver=202409090159,inv_ver=113,mppt_v=0t`
([P1] `src/lib/payloads/DeviceInfoPayload.ts`). `type` names the model (section 1), `dev_ver`,
`bms_ver`, `fc_ver` and `inv_ver` are firmware versions.

## 7. BMS data (answer to 0x14)

Little endian, at least 80 bytes ([P3] `marstek_device.py#L489-L490`). Sources: [P3]
`marstek_device.py#L485-L528`; [P2] `js/protocol/payloads/BMSData.ts`; [P4] `protocol.py#L74-L130`.

| Offset | Type | Scale | Unit | Field | Notes |
|---:|---|---:|---|---|---|
| 0 | u16 | | | BMS firmware version | |
| 2 | u16 | /10 | V | Charge voltage limit | |
| 4 | u16 | /10 | A | Charge current limit | |
| 6 | i16 | /10 | A | Discharge current limit | |
| 8 | u16 | 1 | % | State of charge | |
| 10 | u16 | 1 | % | State of health | 0 on the Venus E 3.0 means no value [P4] |
| 12 | u16 | 1 | Wh | Design capacity | |
| 14 | u16 | /100 | V | Pack voltage | |
| 16 | i16 | /10 | A | Pack current | sign not documented |
| 18 | u16 | 1 | °C | Battery temperature | [P4]: in 0.1 °C on the Venus E 3.0 when above 100 |
| 20, 22, 24 | u16 | | | unknown (`b_chf`, `b_slf`, `b_cpc` in [P2]) | |
| 26 | u16 | | | Error code (bits unknown) | |
| 28 | u32 | | | Warning code (bits unknown) | |
| 32 | u32 | 1 | ms | BMS run time | |
| 36 | u16 | | | unknown (`b_ent` in [P2]) | |
| 38 | u16 | 1 | °C | MOSFET temperature | 0.1 °C in the capture of section 9 |
| 40, 42, 44, 46 | u16 | 1 | °C | Cell temperature sensors 1 to 4 | same |
| 48 + 2 i, i = 0 to 15 | u16 | 1 | mV | Cell voltage i + 1 | 0 or 5000 and above means missing [P4] |

## 8. Control commands (exact bytes)

Payloads from [P1] `src/lib/payloads/*.ts`; frames computed and XOR checked.

| Action | Command | Payload | Frame | Source |
|---|---|---|---|---|
| Backup (EPS) output on | 0x0F | `01` | `73 06 23 0F 01 58` | [P1] `BackupPowerControlPayload.ts#L15-L17`, `VenusConst.ts#L10` |
| Backup (EPS) output off | 0x0F | `00` | `73 06 23 0F 00 59` | same |
| Work mode self-consumption | 0x09 | `00` | `73 06 23 09 00 5F` | [P1] `SetWorkModePayload.ts#L16-L18` |
| Work mode manual | 0x09 | `01` | `73 06 23 09 01 5E` | same; the vendor app sends this frame too ([P2] `ota_sequence.txt#L15`) |
| Work mode "AI" (Venus E v1/v2) | 0x09 | `05` | `73 06 23 09 05 5A` | [P1] `VenusConst.ts#L45-L51` |
| Charge power limit, 1500 W | 0x16 | u16 `DC 05` | `73 07 23 16 DC 05 98` | [P1] `ChargePowerLimitControlPayload.ts#L16-L22` |
| Discharge power limit, 800 W | 0x17 | u16 `20 03` | `73 07 23 17 20 03 63` | [P1] `DischargePowerLimitControlPayload.ts#L16-L22`, `VenusConst.ts#L17-L18` (0 to 2500 W) |
| Depth of discharge, 80 % | 0x54 | `50` | `73 06 23 54 50 52` | [P1] `VenusConst.ts#L37`, `DepthOfDischargeControlPayload.ts` |
| LED on | 0x59 | `01` | `73 06 23 59 01 0E` | [P1] `LedControlPayload.ts#L15-L17` |
| LED off | 0x59 | `00` | `73 06 23 59 00 0F` | same |

Ranges of the depth of discharge in the [P1] views: 30 to 90 % on the Venus E v1/v2
(`components/views/VenusE12View.tsx#L70`), 30 to 88 % on the others (`VenusEView.tsx#L97`,
`VenusAView.tsx#L72`, `widgets/DepthOfDischargeWidget.tsx#L19`). The view writes the percentage
and waits until the runtime info shows the same value. The firmware stores 100 minus the value
(comment at `StatePayload.ts#L144`); the frame and the runtime byte carry the value itself. The
OTA code uses 0x54 inside an OTA frame (`lib/ota/OtaManager.ts#L164`), which is a different
framing.

The vendor app also writes a longer work mode frame with a schedule after the mode byte,
`73 0F 23 09 01 00 0D 00 10 00 08 30 F8 00 8A`, and the battery echoes `73 06 23 09 01 5E`
([P2] `ota_sequence.txt#L7-L8`). Echoes of the other commands are not documented. Every write is
confirmed by reading 0x03 again (backup at 49, work mode at 38, limits at 72 and 74, depth of
discharge and LED in the extended blocks).

Never sent:

- 0x06: factory reset in [P1] (`VenusConst.ts#L4`), "AC input" in [P3] (`const.py#L43`). This
  conflict alone is a reason to whitelist commands.
- 0x05: "EPS mode" in [P3] (`const.py#L42`), "URL broker config" in [P2]
  (`js/ble-protocol.js#L1512-L1534`). 0x0F switches the backup output.
- 0x15: device power class (800, 2200 or 2500 W only, [P1] `VenusConst.ts#L12-L15`); it changes
  the grid registration class of the inverter.
- 0x53: Bluetooth off, which locks every Bluetooth tool out.
- 0x28 (local API), 0x1F (OTA activation), 0x25 (reboot), 0x13 (event log, odd framing).

## 9. Example captures, decoded

Runtime info of a Venus E v1/v2: request `73 06 23 03 01 54`, answer of 109 bytes ([P2]
`ota_sequence.txt#L5-L6`):

```
736d2303000037f80201010002610013990055000000df26010000000000cc1800000000000000000000010000
7c1d0000cc18000000000100000000000000000048000000000000000000000000d007000101d5003230323430
39303930313539000002ffff03f26400307547
```

Length 0x6D = 109, XOR checks, payload 104 bytes (Control 153). Backup load 0 W; inverter power
0xF837 = -1993 W (charging); inverter state 2 (charge); meter 0; remaining energy 97 x 10 = 970 Wh;
SOC 0x13 = 19 %; u16 at 12 = 153; charged today 850 Wh; charged this month 75487 Wh; discharged
today 0; work mode 1 (manual); charged in total 75480 Wh; discharged in total 63480 Wh; backup 0;
charge limit 0; discharge limit 0x07D0 = 2000 W; meter type 0, phase 1, mode 1; communication
firmware `202409090159`.

BMS data of a Venus E with 16 cells ([P4] `tests/test_protocol.py#L70`):

```
73 55 23 14 71 00 40 02 e8 03 e8 03 2c 00 00 00 00 14 c7 14 56 00 1a 00 03 00 e5 00 00 00 00 00
00 00 00 00 00 00 00 00 67 01 52 01 08 01 f7 00 fa 00 02 01 fa 0c fd 0c fc 0c fc 0c fb 0c fe 0c
fc 0c fb 0c fb 0c fe 0c fc 0c fc 0c fb 0c fc 0c fb 0c fb 0c 56
```

Length 0x55 = 85, payload 80 bytes. BMS version 113; charge voltage limit 57.6 V; current limits
100.0 A; SOC 44 %; SOH 0 (no value); design capacity 5120 Wh; 53.19 V; 8.6 A; battery 26 °C; MOS
338 = 33.8 °C; sensors 26.4, 24.7, 25.0 and 25.8 °C; cells 3.322 to 3.326 V.

## 10. Conflicts and open points

- Offsets 0 and 2 of the runtime info: [P1] says backup load and inverter power (its comments cite
  a user confirmation and a Home Assistant cross check, `StatePayload.ts#L100-L101`); [P3] says
  grid power and solar power (`marstek_device.py#L309-L313`). The capture (charging, -1993 W at
  offset 2) fits [P1]. ubms follows [P1].
- Offset 4: inverter state in [P1], work mode in [P3]; [P1] has the work mode at 38. ubms follows
  [P1].
- [P3] also reads offsets 15, 16, 20, 28, 33 and 35 (`marstek_device.py#L299-L306`). They come from
  the older B2500 layout and overlap Venus fields. Not used.
- Sign of the BMS current: not documented. ubms takes the direction from the battery power (Venus
  A/D and E 3.0) or from the inverter and backup power.
- Temperatures after the battery temperature: whole degrees in the field list of [P3], 0.1 °C in the
  [P4] capture. ubms scales the group of five by 10 when one of them is above 100.
- Payloads of 104 and 109 bytes (Control 153 and 155) were not checked field by field in [P1]
  beyond the common block; they have no depth of discharge byte.
- Echoes: only the work mode echo is captured. ubms waits briefly for an echo and then decides by
  the read-back.
- Single connection: the Marstek app and ubms probably cannot be connected at the same time
  (typical for Bluetooth LE peripherals; not confirmed in the sources).

## 11. The ubms driver

- **Detection.** `marstek-ble` uses service FF00 with write FF01 and notify FF02. Names starting
  with `MST_` rank it first; on an unnamed FF00 device it comes after JBD, KS and BLUETTI. The probe
  sends one runtime request (`73 05 23 03 56`) and accepts an answer of at least 80 bytes with a
  state of charge of at most 100 %, so the CT meter, whose answers are shorter, is not taken.
- **Model.** From the advertised name, then from `type` of the device info (section 1).
- **Poll.** Runtime info and BMS data every 2 s. Snapshot: AC input and AC output from the sign of
  the inverter power, solar inputs 1 to 4 (Venus A/D, when on or producing), the backup output with
  its switch, SOC (BMS first, runtime as fallback), SOH (1 to 100 only), pack voltage and current,
  power (battery power when reported, otherwise voltage times current), 16 cell voltages,
  temperatures (battery, MOSFET, four cell sensors), capacities in Ah from the design and remaining
  energy at 3.2 V per cell, extras (remaining energy, design capacity, grid power, energy counters,
  meter connected) and the error and warning codes as alarms. Without a BMS answer the runtime info
  alone still gives a snapshot.
- **Settings.** Read from the runtime info. Written with the whitelisted commands of section 8:
  backup output (0x0F), work mode (0x09; mode 5 on the Venus E v1/v2 only), charge and discharge
  power limits (0x16, 0x17; 0 to 2500 W, 0 to 1500 W on the Venus A, read only on the Venus E 3.0,
  for which the sources give no command), depth of discharge (0x54, when the runtime info carries
  it) and LED (0x59, Venus A/D and E 3.0). After a write the driver waits up to 1.2 s for an echo,
  then reads the runtime info up to six times until the new value shows, and reports a failure
  otherwise. No other command id is ever sent.
