# EcoFlow power stations

Portable power stations of EcoFlow: RIVER 2 and RIVER 3, DELTA 2, DELTA 2 Max, DELTA 3 and DELTA
Pro 3 families. They talk to the EcoFlow app over Bluetooth LE through an encrypted session that
needs the user id of the EcoFlow account the station is bound to.

Driver: `packages/bms-drivers/src/ecoflow/` (`ecoflow-ble`, experimental, `deviceType:
'powerstation'`). Section 11 lists what the driver uses and what it leaves out.

Compiled on 2026-12-04 from public sources (no device was available); every fact is cited. Where
sources disagree or a fact is not verified on hardware, the text says so. Nothing here is
confirmed on hardware by the ubms project.

## 0. Answers in short

* **Account user id.** Every encrypted model (type 7 and type 1) authenticates with
  `MD5(user_id + serial)` rendered as 32 ASCII hex characters. The device stores this secret
  when it is bound. A device that is already bound and "verified" (normal case after setup in the
  EcoFlow app) accepts only the secret of the account that bound it, so the client needs the
  numeric EcoFlow account `userId`. The device never sees the user id itself, only the MD5.
* **Getting the user id without the cloud.** Only from an existing app installation: the
  `user_id` key in the Android app's MMKV store (`/data/data/com.ecoflow/files/mmkv/mmkv.default`,
  root needed), per REV connect.py#L28-L36. Every other documented way is a cloud login
  (`POST https://api*.ecoflow.com/auth/login`, response `data.user.userId`), which is what
  ha-ef-ble does (section 3.8).
* **No account at all.** Possible only when the device holds no verified binding: the
  "refresh binding" command `0x35/0x85` writes a new secret built from any string, after which
  `0x35/0x86` with the same string succeeds (ARS notes, verified on a River 3 Plus; ha-ef-ble
  PR #509, verified on a Delta 3 Plus after the binding was cleared; not merged into ha-ef-ble).
  A device bound to an app account refuses the refresh. The Rapid Pro 320 charger is configured
  in ha-ef-ble with the fixed id `"homeassistant"`, which also only works if that is the secret
  the charger holds (issue #535 shows `WrongKey` for app-bound units). Read-only, no connection:
  byte 17 of the advertisement may carry the state of charge (npike, River 2 only; unverified).
* **Crypto needed in pure JS.** ECDH on **secp160r1** (not in WebCrypto), **MD5** (not in
  WebCrypto), **AES-128-CBC** (WebCrypto has it, but only with PKCS#7 padding; type 1 needs zero
  padding, and the driver must not touch browser APIs anyway, so a small pure AES is simplest),
  CRC-8/SMBUS, CRC-16/ARC, and a 65,280-byte embedded key table. Section 7.
* **Coverage.** Well covered by ha-ef-ble (code plus real captures in tests): River 3 / 3 Plus,
  Delta 3 family, Delta Pro 3, Delta Pro Ultra, Delta 2, Delta 2 Max, Delta Pro (gen 1),
  PowerStream, Smart Generator, Alternator Charger. River 2 family is implemented but has no
  capture in the tests. Trail series: no support anywhere.
* **Protobuf schema needed.** Small. All newer stations use one `DisplayPropertyUpload` /
  `ConfigWrite` schema family with identical field numbers across files; a driver needs about 40
  status fields and about 15 command fields (tables in sections 5.1 and 6.1), plus a generic
  wire-format decoder. Delta Pro Ultra and PowerStream use their own messages (sections 5.3, 5.4).
  Gen 2 stations (River 2, Delta 2, Delta Pro) use fixed little-endian structs (section 5.5).

## 1. Sources and conventions

| Alias | Source | Revision read |
| --- | --- | --- |
| HA | https://github.com/rabits/ha-ef-ble (Apache-2.0), main reference | `fb709a6` (2026-12-01), release 1.3.2 |
| HA eflib/ | short for `HA custom_components/ef_ble/eflib/` | same |
| REV | https://github.com/rabits/ef-ble-reverse (Apache-2.0), the original reverse engineering | `9fdc356` (2024-12-14) |
| ARS | https://github.com/arselzer/ecoflow-bluetooth (MIT), Web Bluetooth app in TypeScript, River 3 Plus | `0091725` (2026-04-06) |
| KO | https://github.com/kernelorg/esphome-ecoflow-ble (Apache-2.0), ESPHome port of HA | `fec74cc` (2026-11-22) |
| NS | https://github.com/nielsole/ecoflow-bt-reverse-engineering (MIT), Delta 2 snoop logs | `4fca10d` (2023-01-02) |
| NP | https://github.com/npike/ha-ecoflow-ble (Apache-2.0), advertisement-only battery level | `0726ed4` (2025-02-21) |
| XK | https://github.com/xKhronoz/Ecoflow-BLE-NUTd, Go port | `f05681d` (2026-11-17) |
| LK | https://github.com/lollokara/ESP32-Ecoflow-BLE, ESP32 port | `de3fc47` (2026-07-07) |
| PE | https://github.com/tlsfuzzer/python-ecdsa, the EC library HA uses (for exact encodings) | `71e3fc7` |
| HA#n | https://github.com/rabits/ha-ef-ble/issues/n or `/pull/n` | read 2026-12-04 |

Citations are `ALIAS path#Lline`. Byte values are hex. "LE" is little-endian. Offsets start at 0.
`u8/u16/u32/i32/f32` are unsigned / signed integers and IEEE-754 float32, all LE unless stated.
"Verified" means: confirmed by code and by real captures or hardware reports in the cited source;
"computed" means: produced in this research by two independent implementations (section 8.2).

## 2. GATT, advertisement, model identification

### 2.1 Services and characteristics

Two variants exist; HA tries both and uses whichever the device exposes
(HA eflib/connection.py#L66-L75, #L1489-L1496):

| Variant | Service | Write (app to device) | Notify (device to app) | Seen on |
| --- | --- | --- | --- | --- |
| "rfcomm" (EcoFlow) | `00000001-0000-1000-8000-00805f9b34fb` (ARS docs/reverse-engineering-notes.md#L176) | `00000002-0000-1000-8000-00805f9b34fb` | `00000003-0000-1000-8000-00805f9b34fb` | gen 2 and gen 3 devices |
| Nordic UART | `6e400001-b5a3-f393-e0a9-e50e24dcca9e` | `6e400002-b5a3-f393-e0a9-e50e24dcca9e` | `6e400003-b5a3-f393-e0a9-e50e24dcca9e` | Delta Pro gen 1 (HA#206, HA#139 GATT dump), Delta 3 per KO README.md#L413 |

KO falls back to "any characteristic with WRITE plus any with NOTIFY" when neither UUID set is
present (KO components/ecoflow_ble/ecoflow_ble.cpp#L368-L383); ARS does the same
(ARS src/protocol/connection.ts#L548-L556). Subscribe to notifications (CCCD `01 00`) before the
first write (HA eflib/connection.py#L482-L497).

### 2.2 Write type, MTU, chunking

* Type 7 (encrypted `5A5A` frames, including the plaintext handshake frames): **write with
  response**; HA retries a failed write up to 4 times with 1, 2, 3, 4 s pauses
  (HA eflib/frame_assembler.py#L34-L36, eflib/connection.py#L1414-L1415, #L1423-L1487).
  Exception: packets sent with `wait_for_response=False` (Delta Pro heartbeat polls, Delta 3 Plus
  station report request) go as write without response (HA eflib/connection.py#L1416-L1419).
* Type 0 and type 1: **write without response** (HA eflib/frame_assembler.py#L118-L119,
  #L171-L172). PR HA#185 notes write-with-response caused a 20 s hang on PowerStream.
* No source splits outgoing frames. Each frame is one GATT write; long writes are left to the BLE
  stack (KO ecoflow_ble.cpp#L795-L799 comment: "the stack then splits long writes").
  The longest handshake frame is 50 bytes (section 8.2), so with an ATT MTU of 23 a write with
  response becomes a prepared (long) write and a write without response would be truncated.
  Observed maximum write-without-response sizes are 20 (MTU 23) and 244 (MTU 247) on the same
  Delta Pro (HA#139 logs). **Unverified:** whether devices accept long writes; HA and BlueZ always
  negotiate MTU 517 (HA eflib/early_att.py#L41-L42). Request a large MTU where the platform allows.
* The Delta Pro gen 1 sends an ATT Exchange MTU request as the link comes up and sends no
  notification until it is answered (HA eflib/early_att.py#L1-L8). Normal stacks answer it.
* Notifications carry arbitrary slices of the byte stream: one frame can span several
  notifications (20-byte notifications at MTU 23) and one notification can hold several frames.
  Reassembly is mandatory (section 4.9).
* Connection tips: the first GATT connect often fails, retry after 1 s; the device drops the link
  about 10 s after connect if authentication does not succeed (ARS notes#L183-L184).

### 2.3 Advertisement

* Manufacturer-specific data with company id **`0xB5B5`** (46517)
  (HA eflib/devicebase.py#L69, REV connect.py#L73). HA's discovery matchers require the payload
  to start with `0x13` followed by the ASCII serial prefix, for example `13 52 36 35 31` for R651
  (HA custom_components/ef_ble/manifest.json, `"bluetooth"` list, 37 matchers).
* Payload layout after the company id (HA eflib/devicebase.py#L580-L616, eflib/__init__.py#L19-L27):

| Offset | Size | Meaning | Notes |
| --- | --- | --- | --- |
| 0 | 1 | `proto_version` | `0x13` in every sample seen |
| 1 | 16 | serial number, ASCII, NUL padded | HA strips `00` (eflib/__init__.py#L27). A 15-character Delta Pro serial ends with `00` |
| 17 | 1 | `status`; bit 7 = `active_flag` in HA | NP reads the whole byte as battery percent (NP custom_components/ecoflow-ble/ecoflow_ble/protocol.py#L8-L15). See below |
| 18 | 1 | `product_type` | `00` in all samples |
| 19..21 | 3 | unknown | |
| 22 | 1 | capability flags | read only if length > 19 (HA bug: should be > 22); default `0b0111000` (type 7) |
| 23 | 1 | unknown | varies |

Capability flags byte 22 (HA eflib/devicebase.py#L597-L604):

| Bits | Name | Use |
| --- | --- | --- |
| 0 | `encrypt` | not used by HA; `0` on devices that do use type 7 encryption |
| 1 | `support_verified` | device reports binding verification state |
| 2 | `verified` | device holds a verified binding (selects `0x86` vs `0x85`, section 3.7) |
| 3..5 | `encrypt_type` | 0 = plain, 1 = MD5(serial) AES, 7 = ECDH. HA treats any value other than 0 and 1 as 7 (eflib/connection.py#L744-L750) |
| 6 | `support_5g` | HA computes `((flags >> 6) & 0x40)`, always 0 (bug) |

Real samples (serials masked by the reporters or by me):

| Device | Bytes | Decoded |
| --- | --- | --- |
| River 3, HA#5 | `13` `R651ZAB44G88XXXX` `4E 00 01 00 00 3E DA` | status `4E`, flags `3E`: type 7, support_verified 1, verified 1 |
| Delta Pro, HA#139 | `13` `DCxxxxxxxxxxxxx` `00` `D9 00 00 00 00 3E D1` | flags `3E`: type 7 |
| Delta Pro / Delta 3 Plus, HA#500 | 24 bytes, byte 17 = `AC` / `63` | stable across samples |
| unnamed, HA#500 comment | byte 22 = `BE` | type 7, verified |

Byte 17: HA#500 shows it is stable per unit; values `4E`, `D9`, `AC`, `63` are consistent with
"bit 7 = active flag, bits 0..6 = SOC percent" (78, 89, 44, 99), and NP uses it as battery level
on a River 2, but no source verifies the SOC meaning. Treat as **unverified**. The `active_flag`
is consulted by the EcoFlow app only for the Delta Pro (HA#500 discussion, unverified).

Local name: `EF-` plus a model prefix plus the last serial characters, for example `EF-R3P50256`
for serial `R631...0256` (ARS notes#L5-L6), but HA does not trust it: "prone to change to
Ecoflow-dev" (HA eflib/devicebase.py#L90); the Delta Pro advertised `ECOFLOW_BLE` (HA#139).
Identify devices by company id `B5B5` and the serial prefix. The full 16-character serial is
required for authentication; the BLE name is truncated (ARS notes#L167).

### 2.4 Serial prefix to model

From the device classes (HA eflib/devices/*.py, `SN_PREFIX`). "Family" selects the decoder.
"Auth dst" is the destination of the auth packets. "XOR" is HA's `xor_payload` flag (section 4.5).

| Prefix | Model | Family / schema | Inner version | Auth dst | XOR | Source |
| --- | --- | --- | --- | --- | --- | --- |
| R601 R603 | River 2 | V2 structs | 0x02 | 0x35 | no | river2.py#L40 |
| R611 R613 / R621 R623 | River 2 Max / Pro | V2 structs | 0x02 | 0x35 | no | river2_max.py#L11, river2_pro.py#L10 |
| R651 R653 R654 R655 | River 3 (230/245 Wh, UPS) | pr705 | 0x13 | 0x35 | yes | river3.py#L52 |
| R631 R634 R635 | River 3 Plus | pr705 | 0x13 | 0x35 | yes | river3_plus.py#L21 |
| R331 R335 | Delta 2 | V2 structs | 0x02 | 0x35 | yes | delta2.py#L19, #L40-L41 |
| R701 | Delta 2 Black | as Delta 2 | 0x02 | 0x35 | yes | delta2_black.py#L7 |
| R351 R354 | Delta 2 Max | V2 structs | 0x02 | 0x35 | no | delta2_max.py#L15 |
| D361 D365 | Delta 3 1500 (Delta 2 protocol) | V2 structs | 0x02 | 0x35 | yes | delta2_plus.py#L5-L9 |
| P231 | Delta 3 | pd335_sys | 0x13 | 0x35 | yes | delta3.py#L14 |
| P321 P322 | Delta 3 Classic | pd335_sys | 0x13 | 0x35 | yes | delta3_classic.py#L12 |
| P351 | Delta 3 Plus | pd335_sys | 0x13 | 0x35 | yes | delta3_plus.py#L29 |
| D3N1 / D3M1 / D751 / D511 | Delta 3 Max / Max Plus / Ultra / Ultra Plus | pd335_sys | 0x13 | 0x35 | yes | delta3_max.py#L9 etc. |
| PR11 PR12 PR21 | Delta 3 Air | pd335_sys | 0x13 | 0x35 | yes | delta3_air.py#L8 |
| MR51 MR54 | Delta Pro 3 | mr521 | 0x13 | 0x35 | yes | delta_pro_3.py#L39 |
| DCA DCK DCE DCC DCU DCT DCG DCS DCF DCJ Z1 R511 | Delta Pro (gen 1) | V2 structs | 0x02 | **0x32** | yes | delta_pro.py#L96-L118 |
| Y711 | Delta Pro Ultra | yj751_sys | 0x13 | 0x35 | yes | dpu.py#L83 |
| P101 | Delta Pro Ultra X (type 0) | pd100 | 0x13 | 0x35 | yes | dpu_x.py#L52 |
| HW51 | PowerStream (type 1) | wn511_sys | 0x13 | 0x35 | yes | powerstream.py#L26 |
| G371 / G351 | Smart Generator 3000 / 4000 Dual Fuel | ge305_sys | 0x13 | 0x35 | yes | smart_generator.py#L79 |
| F371 F372 DC01 | Alternator Charger | dc009_apl_comm | 0x13 | 0x35 | yes | alternator_charger.py#L52 |
| BK51 BK31 BK41 BK12 BK11 ES11 BK61 BK01 BK02 N011 | STREAM family | bk_series | 0x13 | 0x35 | yes | stream_*.py |
| P521 | Rapid Pro 320 W charger | dev_apl_comm | 0x13 | 0x35 | yes | rapid_pro_320.py#L28 |
| PR51 PR61 PR71 PR81 | Trail 200/300 DC | unknown | unknown | | | listed only in device_mappings.py#L226-L229 |

HA's fallback for unknown serials: packet version 0x02 for "v1"/"v2" entries of
`ECOFLOW_DEVICE_LIST`, else 0x03; auth dst 0x32 for serials starting `DC`, `R511`, `Z0`
(HA eflib/devices/unsupported.py#L39-L61, eflib/device_mappings.py#L93-L240).

Note (legal/ecosystem): ha-ef-ble states that by agreement with EcoFlow it adds no new devices
after v1.3.0 (HA README.md#L38-L40).

## 3. Session establishment and authentication

### 3.1 Overview

```
connect -> subscribe notify ->
  encrypt_type 7:  [A] pubkey exchange (plain 5A5A) -> [B] key info (plain 5A5A, encrypted body)
                   -> session key -> [C] 0x35/0x89 auth status (encrypted) -> [D] 0x35/0x86 auth
  encrypt_type 1:  keys from serial -> [C] -> [D]   (no 5A5A envelope, section 4.2)
  encrypt_type 0:  no keys -> [C] -> [D]            (plain inner packets)
-> authenticated (on the 0x86 reply, or on the first non-auth data packet)
-> answer the device's time request, model-specific wake-up / polling (section 3.9)
```

Sources: HA eflib/connection.py#L740-L801 (`_run_auth`, `_type_0_session`, `_type_1_session`,
`_init_ble_session_key`), #L1190-L1244 (authenticated on 0x86 reply or first data packet).

### 3.2 Type 7 handshake, step by step

All step A/B frames use the outer `5A5A` envelope with frame type `0x00` (command, plaintext
header) described in section 4.1. The "payload" below is the envelope payload.

**[A] App to device: public key.** Payload = `01 00` + app public key, 40 bytes raw `X || Y`,
each coordinate 20 bytes big-endian, no `04` prefix (HA eflib/connection.py#L808-L815;
encoding: PE src/ecdsa/keys.py#L524-L545 "raw", PE src/ecdsa/curves.py#L69-L73
`verifying_key_length = 2 * orderlen(p)` = 40). Frame length 50 bytes.

**[A] Device to app.** Payload (HA eflib/connection.py#L816-L828):

| Offset | Size | Meaning |
| --- | --- | --- |
| 0 | 1 | `01` (type; HA waits for a frame whose payload starts with `01` and is at least 43 bytes) |
| 1 | 1 | status (ignored by HA, no semantics known) |
| 2 | 1 | curve type: size table 1 -> 52, 2 -> 56, 3 or 4 -> 64, otherwise 40 bytes |
| 3 | 40 | device public key `X || Y` (secp160r1) |

HA always parses the key as secp160r1 regardless of byte 2. Its size table has a Python bug:
`case 3, 4:` is a sequence pattern, so types 3 and 4 also map to 40 (HA eflib/connection.py#L1627-L1637;
the original REV connect.py#L56-L69 has the same code). Only the 40-byte secp160r1 case is seen
in practice (all clients hard-code secp160r1). **Unverified:** which curves types 1..4 denote.

**Shared secret and initial key** (HA eflib/connection.py#L834-L840, REV connect.py#L571-L576):

```
shared  = X coordinate of (app_private * device_public), 20 bytes big-endian
          (PE src/ecdsa/ecdh.py#L302-L317: number_to_string(x, p))
iv      = MD5(shared)               16 bytes, used for the whole session
key0    = shared[0..15]             AES-128 key for step B only
```

**[B] App to device: key info request.** Payload = `02` (1 byte). Frame: `5a5a000103000286c2`
(HA eflib/connection.py#L849; computed, section 8.2).

**[B] Device to app.** Payload = `02` + AES-128-CBC ciphertext (HA requires at least 33 bytes,
eflib/connection.py#L850). Decrypt `payload[1..]` with `key0`, `iv`; plaintext (after PKCS#7
removal) is `srand[16] || seed[2]` (HA eflib/connection.py#L852-L858).

**Session key** (HA eflib/connection.py#L955-L985; REV connect.py#L347-L377):

```
pos         = seed[0] * 0x10 + ((seed[1] - 1) & 0xFF) * 0x100
session_key = MD5( KEYDATA[pos .. pos+15] || srand[0..15] )     (32-byte input)
iv          = unchanged MD5(shared)
```

`KEYDATA` is the embedded 65,280-byte table (section 3.3). Every frame after step B is encrypted
with `session_key` and the same `iv` (HA eflib/connection.py#L859-L860).
`pos + 16 <= 65280` holds only for `seed[0] <= 0x0F` and `seed[1] >= 1`; behaviour for other
seeds is undefined in the sources (**unverified**; reject such seeds).

Then steps [C] and [D] (section 3.7) are sent as encrypted inner packets in `5A5A` frames of
frame type `0x10`.

### 3.3 Embedded key table (KEYDATA)

* Location: HA eflib/keydata.py#L10-L892 (base64 literal, `get8bytes(pos)` at #L6-L7);
  identical copy as `login_key.bin` generator in REV util/login_key_gen.py; TypeScript copy in
  ARS src/protocol/keydata.ts; C copies in KO components/ecoflow_ble/keydata.cpp and LK src/keydata.cpp.
* Size: 65,280 bytes (= 255 rows x 256 bytes). SHA-256
  `3d1ba59b40c46bc86ba35fa231a3db196b448bbdfb1635c88ddd42f24abd4b2a`, MD5
  `7b670dee9677ca6dff5285656484dfa9` (computed from HA and REV copies, identical).
* The bytes are not repeated here (section 11); the hashes identify a copy.
* Origin: extracted from the EcoFlow Android app (REV README.md#L779-L789). It is the same for
  every device. Licence of the containing files: Apache-2.0 (HA, REV).

### 3.4 Cipher

* AES-128-CBC with the session key and the fixed `iv` for every frame; each frame starts from
  the same IV (a new cipher object per frame: HA eflib/encryption.py#L29-L45; REV
  connect.py#L333-L345 "must create AES object every time").
* Encrypt: PKCS#7 padding (HA eflib/encryption.py#L30-L32, eflib/encpacket.py#L32-L37).
* Decrypt: only whole 16-byte blocks; trailing partial bytes are discarded; if PKCS#7 removal
  fails, the raw plaintext is used (HA eflib/encryption.py#L34-L45, comment "native firmware
  decrypts only full AES blocks"). The inner packet carries its own length, so padding garbage
  is harmless.

### 3.5 Type 1 (PowerStream and others advertising encrypt_type 1)

* `key = MD5(serial ASCII)`, `iv = MD5(reversed serial ASCII)` (HA eflib/connection.py#L790-L795).
* No `5A5A` envelope and no handshake. Each inner packet is sent as its first 5 bytes in clear
  (`AA`, version, length LE, CRC8) followed by the rest of the packet (from offset 5 through the
  CRC16) encrypted with AES-128-CBC and **zero padding** to a multiple of 16
  (HA eflib/encryption.py#L48-L57, eflib/frame_assembler.py#L167-L232).
* Receive: find `AA`, check CRC8 of bytes 0..3, compute
  `inner_len = payload_length + 13` (version 2) or `+ 15` (version 3 and 0x13) or `+ 5` (version 4),
  `frame_len = 5 + ceil16(inner_len)`, decrypt `frame[5..frame_len)`, keep the first `inner_len`
  bytes, prepend the clear header, then parse as a normal inner packet
  (HA eflib/frame_assembler.py#L181-L232).
* Verified on PowerStream (PR HA#185). Which other models use type 1 is not documented.

### 3.6 Type 0 (no encryption)

Plain inner packets, no envelope (HA eflib/frame_assembler.py#L111-L164). Added for the Delta Pro
Ultra X, which also starts streaming heartbeats before authentication (PR HA#326). Delta 2 traffic
captured in 2022 by NS was plaintext V2 (NS README.md, commands/README.md); River 2 Pro firmware
without encryption was reported in HA#169. Auth packets [C] and [D] are still sent.

### 3.7 Authentication packets

All are inner packets (section 4.3) from `0x21` to the auth endpoint (`0x35`; `0x32` on Delta Pro
gen 1), `cmd_set 0x35`, `dsrc 01`, `ddst 01`, version = the device's packet version
(0x03, or 0x02 for V2 devices; HA eflib/connection.py#L881-L933, eflib/devicebase.py#L162-L168).

| Step | cmd_id | Payload | Meaning |
| --- | --- | --- | --- |
| [C] | `0x89` | empty | "auth status" query. HA waits for any reply with `src = auth dst`, `cmd_set 0x35` (HA eflib/connection.py#L865-L879, #L1110-L1111). A captured reply payload is `01 00` (HA tests/eflib/test_connection_cleanup.py#L276); meaning unknown |
| [D] | `0x86` | 32 ASCII bytes: uppercase hex of `MD5(user_id + serial)` | "check binding". Rapid Pro 320 (P521) needs lowercase hex (HA eflib/connection.py#L888-L892, eflib/devices/rapid_pro_320.py#L30-L31, PR HA#529) |
| alt [D] | `0x85` | same token | "refresh binding" / "bind". Proposed in PR HA#509 (open) for devices advertising `support_verified=1, verified=0`, or after a `0x04` reply to `0x86`. ARS sends `0x85` before `0x89` and `0x86` (ARS notes#L9-L33, #L48-L59) |
| | `0x84` | empty | "Unbind?" returned `00` on a River 3 Plus (ARS notes#L108). **Unverified, do not use** |

`user_id + serial` is plain string concatenation, encoded as ASCII, serial = full 16 characters.

Reply to `0x86` (and `0x85`), first payload byte (HA eflib/exceptions.py#L89-L98):

| Code | HA name | Meaning |
| --- | --- | --- |
| 00 | (success) | authenticated |
| 01 | NeedRefreshToken | |
| 02 | DeviceInternalError | |
| 03 | DeviceAlreadyBound | |
| 04 | NeedBindInstallFirst | device has no (verified) binding |
| 05 | AppSendDataError | |
| 06 | WrongKey | token does not match the stored binding (wrong user id or serial) |
| 07 | MaximumDevicesError | |

Contradiction: ARS reports `0x85` with empty payload returning `03` = "not bound" and a rejected
re-bind returning `04` (ARS notes#L28-L31), the opposite reading of `03`/`04`. Treat 03 and 04 as
"binding problem" without relying on the names.

HA also accepts the **first non-auth data packet** received while waiting for the `0x86` reply as
proof of authentication (HA eflib/connection.py#L1226-L1232; needed for Delta Pro Ultra X).

### 3.8 The user id: requirement, sources, how ha-ef-ble asks for it

* Requirement: section 0. The secret depends on the account (`userId`) and the serial only, not
  on the phone or app instance. Several devices on the same account share the user id
  (HA#279: the same id works on a Delta 2 Max).
* Format: a decimal string, for example 19 digits `1234567890123456789` (REV connect.py#L36);
  HA rejects non-digits for user-entered ids (HA custom_components/ef_ble/config_flow.py#L438-L444),
  but the device only sees the MD5, so any string works for a freshly written binding
  (Rapid Pro `"homeassistant"`, ARS `"0000000000000000"`).
* ha-ef-ble config flow: the user either types "EcoFlow User ID", or fills an optional login
  section (email or phone, password, API host) and HA calls the cloud once
  (HA config_flow.py#L446-L507, eflib/login.py#L56-L121, translations/en.json#L34-L51):

```
POST https://{api|api-e|api-a|api-j|api-r|api-cn}.ecoflow.com/auth/login
Content-Type: application/json
{"scene":"IOT_APP","appVersion":"1.0.0","password":"<base64 of password>",
 "oauth":{"bundleId":"com.ef.EcoFlow"},"userType":"ECOFLOW","email":"<email>"}
   (or "phone":"<number without +86>" for api-cn)
response: {"code":"0", "data":{"user":{"userId":"<id>"}}}
```

  Default host: `api.ecoflow.com` for email, `api-cn` for phone numbers (login.py#L70-L71).
  The id is stored in the config entry; the password is not (config_flow.py#L427-L429). Devices with
  a class attribute `AUTH_USER_ID` (only Rapid Pro 320) skip the question (config_flow.py#L456-L476).
* Without the cloud: MMKV key `user_id` in the rooted Android app data (REV connect.py#L28-L33),
  or the `ef_uid` cookie of a logged-in web session (ARS src/protocol/connection.ts#L229;
  this is a cloud session). KO, XK and HA all use the same login call (KO README.md#L16-L22,
  #L104-L107; XK docs/ble-authentication.md).
* Binding persists across reconnects and power cycles (ARS notes#L168). Bindings can become
  "unverified" (device fails every few days with `04`, HA#471, HA#279; fixed by re-adding the
  device in the app, or by `0x85` per PR HA#509).
* Risk notes for a driver offering "connect without account": writing a binding with `0x85`
  changes device state; its effect on the official app afterwards is **unverified**. PR HA#509
  says a device bound to another account refuses `0x85` and keeps its binding.

### 3.9 Duties after authentication

* **Time request.** Devices send `src 0x35, cmd_set 0x01, cmd_id 0x52` with an empty payload;
  without an answer some data (predictions, config) is not sent (HA eflib/devices/river3.py#L176-L186).
  HA answers with three packets, at most once per 30 s (HA eflib/commands.py#L24-L115):
  1. `0x21 -> 0x0B`, `cmd_set 0x01`, `cmd_id 0x55`, version 0x13, payload protobuf `SysUTCSync`
     `{ field 1 uint32 sys_utc_time = unix seconds }` (HA proto/utc_sys.proto#L27-L29),
     for example `08 80 e2 cf aa 06` for 1700000000.
  2. `0x21 -> 0x35`, `0x01/0x52`, version 0x03, payload `u32 unix seconds, i8 tz_hours,
     i8 tz_fraction` where `tz_fraction = int((offset_hours - int(offset_hours)) * 100)`
     (so +5:30 gives `05 32`, a decimal fraction, not minutes).
  3. same payload with `cmd_id 0x53`.
* **Device ping** `src 0x35, 0x35/0x20`, payload e.g. `01 02 00 00 00 00 00 00`: HA ignores it
  (HA eflib/devices/_delta2_base.py#L186-L188; ARS notes#L106).
* **Echo replies.** HA echoes packets back (src/dst swapped, `dsrc=ddst=1`, same seq and
  payload) only for Smart Home Panel 2/3 (HA eflib/connection.py#L1246-L1264,
  eflib/devices/shp2.py#L238-L244). ARS claims every device disconnects unless every packet is
  echoed (ARS notes#L171); HA works with River 3 / Delta 3 without echoes. **Contradictory**;
  do not echo by default.
* **Delta Pro gen 1:** dormant until woken. After `AllKitDetailData` (`0x03 03/0E`) HA sends
  `0x21 -> 0x03, 0x32/0x05, payload 01` once; on receiving `0x03 32/05` while dormant it sends
  `0x21 -> 0x32, 0x33/0x01, payload 01` (without response) and starts polling every 0.35 s in
  rotation `0x21->0x02 20/02`, `0x21->0x05 20/02`, `0x21->0x04 20/02`, `0x21->0x03 20/02`,
  `0x21->0x03 20/32`, each with payload `00`, version 0x02, without response
  (HA eflib/devices/delta_pro.py#L253-L372). A unit that never speaks first stays silent forever
  (HA#500, open); the reporter's fix sends the `32/05` wake-up every 30 s while dormant.
* **PowerStream:** HA resends the `0x89` auth status packet every 30 s to trigger the
  `0x14/0x01` heartbeat, and acknowledges `0x35 14/88` (`inv_power_pack`) with
  `inv_power_pack_ack{sys_seq}` (HA eflib/devices/powerstream.py#L65-L101).
* **Delta 3 Plus:** polls a 132-byte "station report" every 5 s with `0x21 -> 0x03, 0x03/0x2F`,
  empty payload, version 0x03 (HA eflib/devices/delta3_plus.py#L64-L72), section 5.2.

## 4. Framing

### 4.1 Outer envelope `5A5A` (type 7)

| Offset | Size | Value | Source |
| --- | --- | --- | --- |
| 0 | 2 | `5A 5A` | HA eflib/encpacket.py#L23 |
| 2 | 1 | `frame_type << 4`: `00` = command (handshake, plaintext payload), `10` = protocol (encrypted inner packet) | encpacket.py#L25-L27, #L44 |
| 3 | 1 | `01` ("unknown byte", constant) | encpacket.py#L44-L45 |
| 4 | 2 | LE length = payload length + 2 | encpacket.py#L46 |
| 6 | n | payload (plaintext for type 00, AES ciphertext for type 10) | |
| 6+n | 2 | CRC-16/ARC LE over bytes `0 .. 6+n-1` (header and payload) | encpacket.py#L47-L48 |

Rules from HA eflib/frame_assembler.py#L49-L108: reject length values > 10,000; after the session
key exists, silently drop frame type `00` frames (devices repeat handshake replies); one envelope
carries one inner packet. Payload type constants `00` (VX protocol) and `04` (ODM) exist but are
not encoded in the header (encpacket.py#L29-L30, #L39-L50).

### 4.2 Type 1 frame

`AA ver len_lo len_hi crc8` in clear + `AES-CBC-zeropad(rest of inner packet)`. Section 3.5.

### 4.3 Inner packet `AA` (versions 0x02, 0x03, 0x13)

| Offset V3/0x13 | Offset V2 | Size | Field | Notes |
| --- | --- | --- | --- | --- |
| 0 | 0 | 1 | `AA` | HA eflib/packet.py#L30 |
| 1 | 1 | 1 | version: `02`, `03`, `13` (`04` is a different format, 4.7) | packet.py#L47-L53 |
| 2 | 2 | 2 | payload length LE (payload only) | packet.py#L60 |
| 4 | 4 | 1 | CRC-8/SMBUS of bytes 0..3 | packet.py#L71, #L122-L123 |
| 5 | 5 | 1 | flags ("product byte" in HA). HA always sends `0D` | packet.py#L142-L146; 4.4 |
| 6 | 6 | 4 | seq. HA sends `00 00 00 00`; devices send a LE counter | packet.py#L80 |
| 10 | 10 | 2 | unknown; HA sends `00 00`; devices send varying values (`01 45` River 3, `02 4E` Delta 2) | packet.py#L81, #L126 |
| 12 | 12 | 1 | src | |
| 13 | 13 | 1 | dst | |
| 14 | - | 1 | dsrc (HA sends `01`) | packet.py#L131-L132 |
| 15 | - | 1 | ddst (HA sends `01`) | |
| 16 | 14 | 1 | cmd_set | |
| 17 | 15 | 1 | cmd_id | |
| 18 | 16 | n | payload | |
| 18+n | 16+n | 2 | CRC-16/ARC LE over bytes `0 .. end of payload` | packet.py#L138-L139 |

Minimum lengths: 18 (V2), 20 (V3) (packet.py#L55-L58). Receiving rules (packet.py#L39-L115):
verify CRC8 always; verify CRC16 for version 2 and 3 unless the frame ends with `BB BB`; do **not**
require CRC16 for version 0x13 (bit 4 of the version byte set, "sentinel format"): captured
Wave 3 frames have no CRC at all and some SHP2 frames carry an invalid one (computed check of the
test captures, section 8.1). After XOR (4.5), strip a trailing `BB BB` from 0x13 payloads.

Byte-exact example (NS commands/README.md#L8, Delta 2 12 V off, verified CRCs):
`aa 02 0100 a0 0d 00000000 0000 21 05 20 51 00 f302`.

### 4.4 The flags byte (offset 5)

NS labels it "Flags (incl. encr, chk, ack)" (NS commands/README.md#L6). For V4 HA decodes the
analogous byte as `enc_type[7:5] | check_type[4:2] | is_rw_cmd[1] | is_ack[0]`
(HA eflib/packet.py#L177-L182). Values in captured device frames: `0C 0D 0E 2C 2D 2F 01`.
`01` (check_type 0) coincides with frames whose CRC16 does not verify (SHP2), consistent with
check_type = "CRC16 present". `enc_type` does **not** predict XOR (Delta 3 Max Plus and PowerStream
frames with `0D` are XOR-obfuscated; Delta 2 Max frames with `0C` are not). Send `0D`.

### 4.5 XOR obfuscation of the payload

Some devices XOR every payload byte with `seq[0]` (byte 6 of the inner packet); `seq[0] = 0`
means no change (HA eflib/packet.py#L96-L100). HA enables the reversal per device class (table in
2.4). Observations from the test captures (section 8.1): needed for River 3, Delta 3 family,
Delta Pro 3, Delta Pro Ultra, PowerStream, PowerPulse, Delta 2 (V2 frames with flags `2C`/`2F`);
not used for Delta 2 Max, Wave 2, Smart Home Panel 2. Originally only the Delta Pro Ultra was
XOR-ed (REV connect.py#L437).

ARS found that auth replies (`cmd_set 0x35`, version 3) are **not** XOR-ed and that XOR-ing them
turned `04` into `00` or `06` (ARS notes#L82-L91); ARS XORs only version 0x13 packets
(ARS src/protocol/connection.ts#L688-L691). Observed auth replies in HA logs have
`seq = 00000000` (HA#535), where the question does not arise.

Recommended receive rule (an interpretation, not a source rule): never XOR `cmd_set 0x35`
packets; XOR version 0x13 packets; for version 2 use a per-model flag (Delta 2 and Delta Pro: yes;
River 2 family and Delta 2 Max: no). Outgoing packets use `seq = 0`, so no XOR is needed.

### 4.6 Sentinel `BB BB`

Version 0x13 payloads may end with `BB BB` inside `payload_length`; strip after XOR
(HA eflib/packet.py#L102-L103, ARS notes#L131).

### 4.7 Version 4 (Smart Home Panel 3, Delta Pro Ultra X routing)

Different layout: `AA 04 len(2) crc8 type_byte v4_type_a v4_type_b`, then 8-byte inner command
header `cmd_flags frame_type payload_type time_snap src dst cmd_set cmd_id` and payload, all
XOR-ed with the CRC8 byte, payload additionally XOR-ed with `v4_type_b` when non-zero, then CRC16
(HA eflib/packet.py#L172-L353). Not needed for power stations in scope.

### 4.8 CRC algorithms

| CRC | Parameters | Check value of ASCII `123456789` |
| --- | --- | --- |
| CRC-8 (header) | width 8, poly `0x07`, init `0x00`, no reflection, xorout `0x00` (CRC-8/SMBUS) | `F4` |
| CRC-16 (frame) | width 16, poly `0x8005` reflected (`0xA001` in the shift loop), init `0x0000`, refin/refout true, xorout `0x0000` (CRC-16/ARC) | `BB3D` |

Sources: HA eflib/crc.py#L13-L52; REV connect.py uses `fastcrc` `crc8.smbus` and `crc16.arc`.
Check values computed (section 8.2). Both are stored LE where 16-bit.

### 4.9 Reassembly from notifications

Keep a byte buffer per connection (HA eflib/frame_assembler.py):

1. Append the notification.
2. Find the prefix (`5A 5A` for type 7, `AA` for types 0 and 1). If not found, keep the last
   byte if it is `5A` (otherwise a prefix split across notifications is lost: HA#569 case 2),
   drop the rest.
3. Need the full header (8 bytes for `5A5A`, 5 for `AA`). For `AA` check CRC8; on mismatch skip
   one byte and rescan.
4. Compute the frame length (6 + length field for `5A5A`; section 3.5 or 4.3 for `AA`). If the
   buffer is shorter, **wait** for more data. HA instead jumps to a later prefix inside the
   partial frame, which loses about 0.06 % of frames at MTU 23 (HA#569 case 1, measured on a
   River 2 Pro capture). Bound the wait with a timeout or a maximum length.
5. Verify CRC16 (for `5A5A` over header and ciphertext). On mismatch drop 2 bytes and rescan.
6. Decrypt (type 7: session key; frame type `00` after session setup: drop), parse the inner
   packet (4.3), un-XOR (4.5), dispatch.

During steps [A] and [B] HA reads with a separate assembler and only accepts a frame whose payload
starts with the expected type byte and has the minimum length, passing anything else to the data
path (HA eflib/connection.py#L1064-L1091). Encrypted data that arrives before the session key is
dropped (eflib/connection.py#L1293-L1306). Ten consecutive undecodable frames mean a lost
session: reconnect and redo the handshake (eflib/connection.py#L226-L229, #L1376-L1393).

### 4.10 Addresses and command sets

| Address | Role (names from captures and code) |
| --- | --- |
| 0x20, 0x21 | app. HA uses 0x21; 0x20 for protobuf ConfigWrite and Delta 2 Max / Delta Pro AC charge commands |
| 0x35 | BLE/IoT module: auth endpoint, time requests, PowerStream inverter |
| 0x32 | auth endpoint of Delta Pro gen 1 |
| 0x02 | PD (main controller): protobuf status source, V2 PD heartbeat, usb/AC-always-on/backup commands |
| 0x03 | EMS / BMS (V2), kit info, SOC limit commands |
| 0x04 | inverter (V2); AC commands on Delta 2 Max and Delta Pro |
| 0x05 | MPPT (V2); AC/12 V/charge commands on River 2 and Delta 2 (0x07 on Delta Pro R511) |
| 0x06 | extra battery BMS (V2) |
| 0x08 | Smart Generator controller; 0x14: Alternator Charger, PowerStream display; 0x0B: time sync target |

| cmd_set / cmd_id | Meaning |
| --- | --- |
| 35/84, 35/85, 35/86, 35/89, 35/20 | unbind (unverified), bind/refresh, auth, auth status, device ping |
| 01/52, 01/53, 01/55 | RTC set / RTC check / UTC sync (time) |
| FE/11, FE/15, FE/16 | protobuf ConfigWrite (app to device), DisplayPropertyUpload (status), RuntimePropertyUpload (Wave 3) |
| 20/02, 20/32, 03/0E, 20/58 | V2 heartbeats (PD, EMS, INV, MPPT by src), BMS heartbeat, kit info, module info |
| 20/xx | V2 commands (section 6.3) |
| 02/xx | Delta Pro Ultra heartbeats and commands (section 5.3) |
| 14/xx | PowerStream heartbeats and commands (section 5.4) |

## 5. Status payloads

### 5.1 Protobuf family: `DisplayPropertyUpload`

* Packet: `src 0x02, cmd_set 0xFE, cmd_id 0x15`, version 0x13, payload XOR-ed (4.5)
  (HA eflib/devices/river3.py#L174-L175, _delta3_base.py#L158-L159, delta_pro_3.py#L125;
  Smart Generator: `src 0x08` smart_generator.py#L132; Alternator Charger: `src 0x14`
  alternator_charger.py#L107).
* The device sends it roughly once per second after authentication (KO README.md#L419), split
  into several messages, each with **only the changed or grouped fields**. Apply as a merge:
  a field absent from a message keeps its previous value (HA eflib/props/protobuf_field.py#L117-L133,
  presence via `HasField`). The River 3 capture splits one cycle into a power/battery message
  (300 bytes), an error list (95 bytes) and a flow/plug message (101 bytes) (section 8.1).
* Field numbers are identical across `pr705.proto` (River 3), `pd335_sys.proto` (Delta 3),
  `mr521.proto` (Delta Pro 3), `ge305_sys.proto`, `dc009_apl_comm.proto`, `pd100.proto`,
  `bk_series.proto` and the superset `dev_apl_comm.proto` (computed comparison of all files,
  HA proto/*.proto; message starts: pr705.proto#L521, pd335_sys.proto#L328, mr521.proto#L540,
  dev_apl_comm.proto#L2116). All fields are `optional` (explicit presence); pr705, pd335, dev_apl_comm
  are proto3, mr521 is proto2: the wire format is the same.

Status fields a driver needs (type, HA transform). Power fields are float32 watts; "out" fields are
**negative** for output and HA negates them (`out_power`, HA eflib/props/transforms.py#L4-L6).

| # | Name | Type | Meaning, transform (HA source) |
| --- | --- | --- | --- |
| 1 | errcode | uint32 | error code; non-zero = error (river3.py#L108-L113) |
| 3 | pow_in_sum_w | float | total input W |
| 4 | pow_out_sum_w | float | total output W |
| 7 | energy_backup_en | bool | backup reserve enabled |
| 8 | energy_backup_start_soc | uint32 | backup reserve % |
| 9, 10 | pow_get_qcusb1, pow_get_qcusb2 | float | USB-A W (negative = out) |
| 11, 12 | pow_get_typec1, pow_get_typec2 | float | USB-C W (negative = out) |
| 13, 14, 15, 16 | flow_info_qcusb1, _qcusb2, _typec1, _typec2 | uint32 | port state, see flow rule |
| 25 | xboost_en | bool | X-Boost state |
| 30 | pcs_fan_level | uint32 | fan level, > 0 = running |
| 33 | flow_info_12v | uint32 | 12 V output state |
| 35, 36 | pow_get_pv_h, pow_get_pv_l | float | Delta Pro 3 HV / LV solar W |
| 37 | pow_get_12v | float | 12 V output W (negative) |
| 40, 43 | plug_in_info_pv_h_type, plug_in_info_pv_l_type | uint32 | DP3 DC input kind: 0 off, 1 car, 2 solar |
| 47 | flow_info_ac_in | uint32 | AC input state |
| 48, 49 | flow_info_ac_hv_out, flow_info_ac_lv_out | uint32 | DP3 AC bank states |
| 53 | pow_get_ac | float | AC W (Smart Generator output) |
| 54 | pow_get_ac_in | float | AC input W |
| 55, 56, 57 | pow_get_ac_hv_out, pow_get_ac_lv_out, pow_get_ac_lv_tt30_out | float | DP3 AC outputs W (negative) |
| 58 | pow_get_5p8 | float | DP3 5P8 port, + in / - out |
| 70 | pow_get_pv2 | float | second DC/solar input W (Delta 3 Plus) |
| 146 | bypass_out_disable | bool | grid bypass disabled |
| 148 | pv_chg_type | uint32 | River 3 DC charge type 0 auto, 1 car, 2 solar |
| 158 | pow_get_bms | float | battery W, + charging / - discharging (river3.py#L88-L89) |
| 202 | plug_in_info_ac_charger_flag | bool | AC charger plugged in |
| 209 | plug_in_info_ac_in_chg_pow_max | uint32 | AC charge power setting W |
| 211 | ac_out_freq | uint32 | AC output Hz |
| 242 | bms_batt_soc | float | main pack SOC % |
| 243, 263 | bms_batt_soh, cms_batt_soh | float | SOH % |
| 258, 259 | bms_min_cell_temp, bms_max_cell_temp | int32 | cell temperature degC (HA uses max) |
| 260, 261 | bms_min_mos_temp, bms_max_mos_temp | int32 | MOSFET temperature degC |
| 262 | cms_batt_soc | float | **system SOC %** (the displayed battery level) |
| 268 | cms_dsg_rem_time | uint32 | remaining discharge minutes (sensor.py#L257-L265) |
| 269 | cms_chg_rem_time | uint32 | remaining charge minutes |
| 270 | cms_max_chg_soc | uint32 | charge limit % |
| 271 | cms_min_dsg_soc | uint32 | discharge limit % |
| 275 | cms_bms_run_state | uint32 | non-zero = BMS running |
| 281, 282 | bms_chg_dsg_state, cms_chg_dsg_state | uint32 | charge/discharge state; values not documented (use sign of field 158) |
| 356 | plug_in_info_pv_dc_amp_max | uint32 | River 3 DC charge current limit A |
| 357 | led_mode | uint32 | River 3 Plus light 0 off 1 dim 2 bright 3 SOS |
| 361 | pow_get_pv | float | DC/solar input W |
| 363, 422 | plug_in_info_pv_type, plug_in_info_pv2_type | uint32 | DC input kind: 0 off, 1 car, 2 solar |
| 367 | flow_info_ac_out | uint32 | AC output state |
| 368 | pow_get_ac_out | float | AC output W (negative) |
| 393 | energy_strategy_operate_mode | message | Delta 3: `{1 self_powered, 2 scheduled, 3 tou, 4 intelligent}` bools |
| 433 | plug_in_info_dcp_sn | string | extra battery serial |
| 458 | plug_in_info_ac_in_chg_hal_pow_max | uint32 | maximum AC charge power W |
| 461 | backup_reverse_soc | uint32 | Delta 3 backup reserve % |
| 463 | display_statistics_sum | message | lifetime energy, below |
| 971 | flow_info_ac2_out | uint32 | second AC bank (Delta 3 Max Plus / Ultra Plus) |
| 972 | pow_get_ac_out_list | message | per-bank AC W (Max Plus / Ultra Plus) |

**Flow rule** for `flow_info_*`: output is on when `(value & 0b11)` is `0b10` or `0b11`; `0` off,
other values unknown (HA eflib/props/transforms.py#L9-L12; KO README.md#L419).

**Statistics** (field 463): repeated `list_info` (field 1) of `StatisticsRecordItem
{1 statistics_object enum, 2 statistics_content uint32}`; objects 2 AC out, 3 DC12V out,
4 Type-C out, 5 USB-A out, 6 AC in, 7 PV in, values in Wh (HA proto/pr705.proto#L34-L42,
#L285-L292; eflib/devices/river3.py#L36-L77; sensor.py#L126-L131).

Contradiction: ARS lists different meanings for many of these numbers "from live capture"
(e.g. 262 = inverter temperature, 8 = SOC; ARS notes#L137-L160). HA's numbers come from the
app's decompiled protobuf descriptors (REV README.md#L779-L789) and match decoded captures with
asserted values (section 8.1). Use HA's.

### 5.2 Family specifics

* **Delta 3 Plus station report**: reply `src 0x03, 03/2F`, 132-byte binary, accepted only if
  `payload[1] == 132, payload[2] == 0, payload[19] == 79, payload[21] == 2`; `payload[56]` SOC,
  `u32 payload[57..60]` pack voltage mV, `i32 payload[61..64]` current mA (HA
  eflib/devices/delta3_plus.py#L16-L102). Only verified on a Delta 3 Plus.
* **River 3 Plus**: extra battery in `plug_in_info_dcp_*`, light `led_mode` (HA river3_plus.py).
* **Smart Generator** (ge305): `pow_out_sum_w` 4, `pow_get_ac` 53, `generator_engine_open` 311,
  `generator_perf_mode` 310, `cms_oil_self_start` 274, `generator_fuels_type` 299,
  `generator_sub_battery_soc` 316, `pow_get_dc` 297, `ac_out_open` 298 bool,
  `generator_abnormal_state` 303 (HA proto/ge305_sys.proto#L220, smart_generator.py#L82-L113).
* **Alternator Charger** (dc009): `cms_batt_soc` 262, `cms_batt_temp` 102, `pow_get_dc_bidi` 105,
  `sp_charger_car_batt_vol` 139, `sp_charger_chg_mode` 581 (0 idle, 1 driving charge,
  2 battery maintenance, 3 parking/reverse charge), `sp_charger_chg_open` 597,
  `sp_charger_chg_pow_limit` 598, `sp_charger_chg_pow_max` 603
  (HA proto/dc009_apl_comm.proto#L126, alternator_charger.py#L20-L76).

### 5.3 Delta Pro Ultra (Y711, yj751_sys)

Routing `src 0x02` (HA eflib/devices/dpu.py#L314-L363): `02/01` AppShowHeartbeatReport,
`02/02` BackendRecordHeartbeatReport, `02/03` APPParaHeartbeatReport, `02/04` BpInfoReport,
`0A/20` CurrentNode, `FE/15` DisplayPropertyUpload, `02/17` DevRequest.

AppShowHeartbeatReport (HA proto/yj751_sys.proto#L147): `show_flag` 2 (bit 0 charging,
bit 1 DC ports on, bit 2 AC on, bit 4 slow charging, bit 9 AC not allowed; dpu.py#L87-L93),
`soc` 21, `remain_time` 26, `sys_err_code` 27, `watts_in_sum` 41, `watts_out_sum` 42,
`out_usb1_pwr` 43, `out_usb2_pwr` 44, `out_typec1_pwr` 45, `out_typec2_pwr` 46, `out_ads_pwr` 47,
`out_ac_l1_1_pwr` 48 .. `out_ac_5p8_pwr` 54, `in_ac_5p8_pwr` 55, `in_ac_c20_pwr` 56,
`in_lv_mppt_pwr` 57, `in_hv_mppt_pwr` 58 (floats W except flags/soc/time).
BackendRecordHeartbeatReport: `bat_vol` 61, `bat_amp` 62 (float), `ac_in_freq` 43,
`ac_out_freq` 48, `pcs_dc_err_code` 49, `pcs_ac_err_code` 50, `pd_temp` 101.
HA also requests reports with `SystemParamGet{1 get_param_type}` at `02/67`.

### 5.4 PowerStream (HW51, wn511_sys, type 1)

`src 0x35, 0x14/0x01` `inverter_heartbeat` (HA proto/wn511_sys.proto#L29): `pv1_input_volt` 16,
`pv1_input_cur` 18, `pv1_input_watts` 19, `pv2_input_watts` 24, `bat_input_watts` 29, `bat_temp` 30,
`bat_soc` 31, `inv_op_volt` 36, `inv_output_cur` 37 (/1000 A), `inv_output_watts` 38, `inv_temp` 39,
`inv_freq` 40, `permanent_watts` 48, `supply_priority` 50, `lower_limit` 51, `upper_limit` 52,
`feed_protect` 61; tenths (divide by 10) unless noted (HA powerstream.py#L28-L52).
`0x14/0x04` `inv_heartbeat_type2{65 new_psdr_heartbeat{25 f32_show_soc, 43 f32_lcd_show_soc}}`.
`0x14/0x88` `inv_power_pack{1 sys_seq}` must be acknowledged (3.9).

### 5.5 Gen 2 binary structs (River 2, Delta 2, Delta 2 Max, Delta 3 1500, Delta Pro)

Little-endian, packed, no alignment (`<` struct format, HA eflib/model/base.py#L47-L71). Payloads
may be shorter (older firmware) or longer (extensions) than the struct: decode the fields that fit
(base.py#L106-L112). Routing (HA river2.py#L107-L143, _delta2_base.py#L158-L192,
delta_pro.py#L272-L327):

| src | cmd_set/id | Struct (River 2 / Delta 2 / Delta 2 Max / Delta Pro) |
| --- | --- | --- |
| 0x02 | 20/02 | PD: DirectPdHeartbeatPack / Mr330PdHeartDelta2 / Mr350PdHeartbeatDelta2Max / DirectPdHeartbeatPack |
| 0x03 | 20/02 | EMS: DirectEmsDeltaHeartbeatPack (all) |
| any (0x03 main, 0x06 extra) | 20/32 | BMS: DirectBmsMDeltaHeartbeatPack, slot = payload[0] (0 main, 1, 2 extra) |
| 0x04 | any/02 | INV: DirectInvDeltaHeartbeatPack (all) |
| 0x05 (0x07 on R511) | 20/02 | MPPT: Mr330MpptHeart / Mr330MpptHeart / Mr350MpptHeart / DirectMpptHeartbeatPack |
| 0x03 | 03/0E | AllKitDetailData (extra batteries) |

Offsets below were computed from the struct definitions (HA eflib/model/*.py) and spot-checked
against a captured Delta 2 EMS frame (section 8.1).

**DirectEmsDeltaHeartbeatPack** (46 bytes, model/direct_ems_heartbeat_pack.py#L6):
0 u8 chg_state, 1 u8 chg_cmd, 2 u8 dsg_cmd, 3 u32 chg_vol (mV), 7 u32 chg_amp (mA), 11 u8 fan_level,
12 u8 max_charge_soc (%), 13 u8 bms_model, 14 u8 lcd_show_soc, 15 u8 open_ups_flag,
16 u8 bms_warning_state, 17 u32 chg_remain_time (min), 21 u32 dsg_remain_time (min),
25 u8 ems_is_normal_flag, 26 f32 f32_lcd_show_soc (**SOC %**), 30 3 bytes bms_is_connt,
33 u8 max_available_num, 34 u8 open_bms_idx, 35 u32 para_vol_min, 39 u32 para_vol_max,
43 u8 min_dsg_soc (%), 44 u8 open_oil_eb_soc, 45 u8 close_oil_eb_soc.

**DirectBmsMDeltaHeartbeatPack** (69 bytes, model/direct_bms_heartbeat_pack.py#L6):
0 u8 num (slot), 1 u8 type, 2 u8 cell_id, 3 u32 err_code, 7 u32 sys_ver, 11 u8 soc, 12 u32 vol (mV),
16 u32 amp (mA; signed i32 on Delta Pro, delta_pro.py#L60-L64), 20 u8 temp (degC), 21 u8 open_bms_idx,
22 u32 design_cap, 26 u32 remain_cap, 30 u32 full_cap (mAh), 34 u32 cycles, 38 u8 soh,
39 u16 max_cell_vol (mV), 41 u16 min_cell_vol, 43 u8 max_cell_temp, 44 u8 min_cell_temp,
45 u8 max_mos_temp, 46 u8 min_mos_temp, 47 u8 bms_fault, 48 u8 bq_sys_stat_reg, 49 u32 tag_chg_amp,
53 f32 f32_show_soc (%), 57 u32 input_watts, 61 u32 output_watts, 65 u32 remain_time.

**DirectInvDeltaHeartbeatPack** (67 bytes, model/direct_inv_heartbeat_pack.py#L18):
0 u32 err_code, 4 u32 sys_ver, 8 u8 charger_type, 9 u16 input_watts (AC in W), 11 u16 output_watts
(AC out W), 13 u8 inv_type, 14 u32 inv_out_vol (mV), 18 u32 inv_out_amp (mA), 22 u8 inv_out_freq,
23 u32 ac_in_vol (mV), 27 u32 ac_in_amp (mA), 31 u8 ac_in_freq, 32 u16 out_temp, 34 u32 dc_in_vol,
38 u32 dc_in_amp, 42 u16 dc_in_temp, 44 u8 fan_state, 45 u8 cfg_ac_enabled (1 = AC on),
46 u8 cfg_ac_xboost, 47 u32 cfg_ac_out_voltage, 51 u8 cfg_ac_out_freq, 52 u8 cfg_ac_work_mode,
53 u8 cfg_pause_flag (0 = AC charging enabled), 54 u8 ac_dip_switch, 55 u16 cfg_fast_chg_watts,
57 u16 cfg_slow_chg_watts (AC charge W setting on Delta 2 Max / Delta Pro), 59 u16 standby_mins,
61 u8 discharge_type, 62 u8 ac_passby_auto_en, 63 u8 pr_balance_mode, 64 u16 ac_chg_rated_power,
66 u8 cfg_gfci_enable.

**DirectPdHeartbeatPack** (121 bytes, River 2 and Delta Pro, model/direct_pd_heartbeat_pack.py#L6):
0 u8 model, 1 4 bytes err_code, 5 4 bytes sys_ver, 9 4 bytes wifi_ver, 13 u8 wifi_auto_rcvy, 14 u8 soc,
15 u16 watts_out_sum, 17 u16 watts_in_sum, 19 i32 remain_time, 23 u8 beep_mode, 24 u8 dc_out_state
(USB on = 1), 25 u8 usb1_watts, 26 u8 usb2_watts, 27 u8 qc_usb1_watts, 28 u8 qc_usb2_watts,
29 u8 typec1_watts, 30 u8 typec2_watts, 31 u8 typec1_temp, 32 u8 typec2_temp, 33 u8 car_state
(12 V on = 1), 34 u8 car_watts, 35 u8 car_temp, 36 u16 standby_min, 38 u16 lcd_off_sec,
40 u8 lcd_brightness, 41 u32 chg_power_dc, 45 u32 chg_sun_power, 49 u32 chg_power_ac,
53 u32 dsg_power_dc, 57 u32 dsg_power_ac (lifetime Wh), 61..88 seven u32 usage timers,
89 2 bytes reserved, 91 u8 ext_rj45_port, 92 u8 ext_3p8_port, 93 u8 ext_4p8_port,
94 u8 sys_chg_dsg_state, 95 u8 wifi_rssi, 96 u8 wireless_watts, 97 14 bytes screen_state,
111 u8 ac_auto_config, 112 u8 min_ac_out_soc, 113 u8 ac_out_pause, 114 u8 watth_is_config
(backup on), 115 u8 backup_soc, 116 u8 hysteresis_add, 117 u32 relay_switch_count.

**Mr330PdHeartDelta2** (147 bytes, Delta 2, model/pd_heart.py#L6-L88): bytes 0..88 as above
(same order; names `quiet_mode` at 23, `usb1_watt` 25 .. `typec2_watts` 30, `car_state` 33,
`car_watts` 34, then 41..85 power counters and timers), 89 u16 reverser (bits 8..15 = 1: grid
bypass disabled, delta2.py#L29), 91 14 bytes screen_state, 105 u8 ext_rj45_port, 106 ext_3p8,
107 ext_4p8, 108 u8 syc_chg_dsg_state, 109 u8 wifi_rssi, 110 u8 wireless_watts, 111 u8 charge_type,
112 u16 ac_input_watts, 114 u16 ac_output_watts, 116 u16 dc_pv_input_watts, 118 u16
dc_pv_output_watts, 120 u8 cfg_ac_enabled, 121 u8 pv_priority, 122 u8 ac_auto_on, 123 u8
watthis_config (backup on), 124 u8 bp_power_soc (backup %), 125 u8 hysteresis_soc,
126 u32 reply_switchcnt, 130 u8 ac_auto_out_config, 131 u8 min_auto_soc, 132 u8 ac_auto_out_pause,
133 u32 schedule_id, 137 u32 heartbeat_duration, 141 u16 bkw_watts_in_power,
143 u8 input_power_limit_flag, 144 u8 ac_charge_flag, 145 u8 cloud_ctrl_en, 146 u8 redun_charge_flag.

**Mr350PdHeartbeatDelta2Max** (137 bytes, model/pd_heart.py#L91-L120): 0..88 as BasePdHeart,
89 u16 bms_kit_state, 91 u8 other_kit_state, 92 u16 reversed, 94 u8 sys_chg_flag, 95 u8 wifi_rssi,
96 u8 wireless_watts, 97 14 bytes screen_state, 111 u16 first_xt150_watts, 113 u16
second_xt150_watts, 115 u16 inv_in_watts, 117 u16 inv_out_watts, 119 u8 pv1_charge_type,
120 u16 pv1_charge_watts, 122 u8 pv2_charge_type, 123 u16 pv2_charge_watts, 125 u8
pv_charge_prio_set, 126 u8 ac_auto_on_cfg_set, 127 u8 ac_auto_out_config, 128 u8 main_ac_out_soc,
129 u8 ac_auto_out_pause, 130 u8 watthisconfig, 131 u8 bp_power_soc, 132 u8 hysteresis_add,
133 u32 relayswitchcnt.

**Mr330MpptHeart** (94 bytes, River 2 and Delta 2, model/mppt_heart.py#L6-L47): 0 u32 fault_code,
4 4 bytes sw_ver, 8 u32 in_vol (mV), 12 u32 in_amp (mA), 16 u16 in_watts (DC/solar in W), 18 u32
out_vol, 22 u32 out_amp, 26 u16 out_watts, 28 i16 mppt_temp, 30 u8 xt60_chg_type, 31 u8 cfg_chg_type
(River 2: 0 auto, 1 solar, 2 car), 32 u8 chg_type, 33 u8 chg_state, 34 u32 dcdc_12v_vol, 38 u32
dcdc_12v_amp, 42 u16 dcdc_12v_watts, 44 u32 car_out_vol (mV), 48 u32 car_out_amp, 52 u16
car_out_watts, 54 i16 car_temp, 56 u8 car_state (12 V on), 57 i16 dc24v_temp, 59 u8 dc24v_state,
60 u8 chg_pause_flag (0 = AC charging enabled, Delta 2), 61 u32 cfg_dc_chg_current (mA),
65 u8 beep_state, 66 u8 cfg_ac_enabled (River 2 AC on), 67 u8 cfg_ac_xboost, 68 u32
cfg_ac_out_voltage, 72 u8 cfg_ac_out_freq, 73 u16 cfg_chg_watts (AC charge W setting),
75 u16 ac_standby_mins, 77 u8 discharge_type, 78 u16 car_standby_mins, 80 u16 power_standby_mins,
82 u16 screen_standby_mins, 84 u16 pay_flag, 86 8 bytes reserved.

**Mr350MpptHeart** (93 bytes, Delta 2 Max): 0..64 as Mr330MpptHeart, then 65 u32 pv2_in_vol,
69 u32 pv2_in_amp, 73 u16 pv2_in_watts, 75 u16 pv2_mppt_temp, 77..81 u8 pv2 type/state/pause
flags, 82 u16 car_standby_mins, 84 8 bytes res, 92 1 byte padding (mppt_heart.py#L50-L62).

**DirectMpptHeartbeatPack** (84 bytes, Delta Pro, model/direct_mppt_heartbeat_pack.py#L6):
same as Mr330MpptHeart for 0..64 (`mppt_temp` u16), then 65 u8 beep_mode, 66 u8 cfg_ac_enable,
67 u8 cfg_ac_xboost, 68 u32 cfg_ac_out_vol, 72 u8 cfg_ac_out_freq, 73 u16 cfg_chg_watt,
75 u16 ac_standby_mins, 77 u8 discharge_type, 78 u16 car_standby_min, 80 u16 power_standby_min,
82 u16 screen_standby_min. Delta Pro scales: in_watts, in_vol, out_watts, out_vol, car_out_watts
in tenths; in_amp in hundredths (HA delta_pro.py#L192-L223).

**AllKitDetailData** (model/kit_info.py#L7-L35): 0 u8 protocol_version, 1 u16 available_data_len,
3 u16 support_kit_max_num, then that many 39-byte KitBaseInfo: 0 u8 avai_flag, 1 16 bytes sn,
17 u16 product_type, 19 u16 product_detail, 21 u8 procedure_state, 22 u32 app_version,
26 u32 loader_version, 30 u32 cur_real_power, 34 f32 f32_soc, 38 u8 soc.

Per-model field choice in HA: River 2 SOC = BMS `f32_show_soc`; Delta 2 / Delta Pro SOC = EMS
`f32_lcd_show_soc`; input/output = PD `watts_in_sum`/`watts_out_sum`; AC in/out = INV
`input_watts`/`output_watts` (Delta 2: PD `ac_input_watts`); AC switch = INV `cfg_ac_enabled`
(River 2: MPPT `cfg_ac_enabled`); USB switch = PD `dc_out_state`; 12 V switch = PD `car_state`
(River 2 and Delta Pro: MPPT `car_state`); charge limits = EMS `max_charge_soc` / `min_dsg_soc`;
remaining time = EMS `chg_remain_time` / `dsg_remain_time` (HA river2.py#L42-L78,
_delta2_base.py#L54-L123, delta2.py#L22-L38, delta2_max.py#L18-L27, delta_pro.py#L120-L246).
Voltages /1000, currents /1000 (V, A).

### 5.6 Device info

* Model and serial: from the advertisement serial (2.3, 2.4). Extra battery serials: V2
  KitBaseInfo `sn`; protobuf `plug_in_info_*_sn`.
* Firmware: **not decoded anywhere**. V2 PD heartbeat bytes 5..8 `sys_ver` and 9..12 `wifi_ver`
  (4 bytes each) are the only candidates; protobuf status has firmware only for attached modules
  (`plug_in_info_*_firm_ver`); HA reports no `sw_version` (HA#500 comment).

## 6. Commands

### 6.1 Protobuf `ConfigWrite`

Envelope: inner packet `src 0x20, dst 0x02, cmd_set 0xFE, cmd_id 0x11, dsrc 01, ddst 01,
version 0x13`, seq 0, no XOR, payload = serialized `ConfigWrite` with only the fields to change
(HA river3.py#L192-L195, _delta3_base.py#L175-L178, delta_pro_3.py#L167-L170). Destination
differs: Smart Generator `dst 0x08` (smart_generator.py#L152), Alternator Charger `dst 0x14`
(alternator_charger.py#L129), STREAM `dst 0x02` (stream_ac.py#L273). Write the field even when
the value is `false` or `0` (explicit presence). Field numbers are identical in all schema files
(computed comparison; message starts pr705.proto#L316, pd335_sys.proto#L197, mr521.proto#L329,
dev_apl_comm.proto#L1123).

| Field | # | Type | Payload bytes (computed) | Used by HA for |
| --- | --- | --- | --- | --- |
| cfg_power_off | 3 | bool | `18 01` | power off (disabled by default) |
| cfg_ac_out_open | 76 | bool | on `e0 04 01`, off `e0 04 00` | AC output, River 3, Delta 3 (ARS: confirmed working on a River 3 Plus, notes#L113-L123) |
| cfg_dc_12v_out_open | 18 | bool | `90 01 01` | 12 V output |
| cfg_usb_open | 19 | bool | `98 01 01` | USB outputs (Delta 3, DP3) |
| cfg_dc_out_open | 20 | bool | `a0 01 01` | DC output (pr705/mr521 only; not used by HA) |
| cfg_hv_ac_out_open / cfg_lv_ac_out_open | 15 / 16 | bool | `78 01` / `80 01 01` | Delta Pro 3 AC banks |
| cfg_ac2_out_open | 377 | bool | `c8 17 01` | second AC bank, Delta 3 Max Plus / Ultra Plus (KO) |
| cfg_xboost_en | 25 | bool | `c8 01 01` | X-Boost: present in schema, **not used by HA** (unverified) |
| cfg_max_chg_soc | 33 | uint32 | 80 % = `88 02 50` | charge limit |
| cfg_min_dsg_soc | 34 | uint32 | 10 % = `90 02 0a` | discharge limit |
| cfg_plug_in_info_ac_in_chg_pow_max | 54 | uint32 | 500 W = `b0 03 f4 03` | AC charge power (River 3, DP3) |
| cfg_ac_in_chg_mode | 125 | enum | `e8 07 00` (0 = SELF_DEF_POW) | Delta 3 sends it together with field 54: `b0 03 f4 03 e8 07 00` (_delta3_base.py#L209-L216) |
| cfg_energy_backup | 43 | message `{1 energy_backup_en bool, 2 energy_backup_start_soc uint32}` | on, 30 % = `da 02 04 08 01 10 1e` | backup reserve |
| cfg_backup_reverse_soc | 102 | uint32 | | Delta 3 backup reserve |
| cfg_energy_strategy_operate_mode | 106 | message `{1 self_powered, 2 scheduled, 3 tou}` bools | | Delta 3 Classic family |
| cfg_bypass_out_disable | 26 | bool | | grid bypass |
| cfg_pv_chg_type | 90 | uint32 | | River 3 DC charge type |
| cfg_plug_in_info_pv_dc_amp_max | 87 | uint32 | | River 3 DC current limit A |
| cfg_pv_dc_chg_setting | 126 | message `{1 pv_plug_index (1, 2), 2 pv_chg_vol_spec (1 = 12 V), 3 pv_chg_amp_limit}` | plug 1, 12 V, 8 A = `f2 07 06 08 01 10 01 18 08` | Delta 3 DC current limit |
| cfg_led_mode | 89 | uint32 | | River 3 Plus light |
| cfg_utc_time / cfg_utc_timezone | 6 / 7 | uint32 / int32 | | not used by HA |

Field 17 (`cfg_ac_out_freq`), 9 (`cfg_beep_en`), 10..13 standby timers also exist
(dev_apl_comm.proto). Smart Generator ConfigWrite: `cfg_ac_out_open` 76, `cfg_generator_perf_mode`
77, `cfg_generator_engine_open` 78, `cfg_generator_self_on` 82 (ge305_sys.proto#L134).
Alternator Charger: `cfg_sp_charger_chg_mode` 116, `cfg_sp_charger_chg_open` 122,
`cfg_sp_charger_chg_pow_limit` 123 float (dc009_apl_comm.proto#L65).

### 6.2 Delta Pro Ultra and PowerStream commands

* Delta Pro Ultra: `Packet(0x21, dst, cmd_set, cmd_id, protobuf, 01, 01, 0x13)`
  (HA dpu.py#L381-L391): DC ports `02 -> 02/44 DCSwitchSet{1 enable}`; AC `02/48
  ACDsgSet{1 enable}` (`08 01`); X-Boost `02/48 ACDsgSet{2 xboost}` (`10 01`); AC charge power
  `02/49 ACChgSet{1 chg_5p8_watts, 2 chg_c20_watts}`; charge limit `02/57 ChgSocMaxSet{1}`;
  discharge limit `02/58 DsgSocMinSet{1}`; backup reserve `FE/11 ConfigWrite{cfg_backup_reverse_soc}`
  (HA dpu.py#L408-L580; yj751_sys.proto).
* PowerStream: `Packet(0x21, 0x35, 0x14, cmd_id, protobuf, version 0x13)`; load power `0x81
  permanent_watts_pack{1 = watts x 10}`, supply priority `0x82`, lower limit `0x84
  bat_lower_pack{1}`, upper limit `0x85 bat_upper_pack{1}`, brightness `0x87`, feed protect `0x8F`,
  AC max watts `0x92` to `dst 0x14` (HA powerstream.py#L118-L193).

### 6.3 Gen 2 commands (version 0x02 inner packets, no dsrc/ddst)

Built as `Packet(src, dst, 0x20, cmd_id, payload, version=2)`; `FF` bytes mean "leave unchanged".

| Function | River 2 family | Delta 2, Delta 3 1500 | Delta 2 Max | Delta Pro gen 1 |
| --- | --- | --- | --- | --- |
| AC output on/off | `21->05 42 [on 1/0, FF x6]` (river2.py#L146-L149) | `21->05 42` same (_delta2_base.py#L215-L219) | `21->04 42` same (delta2_max.py#L41-L43) | `21->04 42` same (delta_pro.py#L417-L420) |
| X-Boost | `21->05 42 [FF, on, FF x5]` (river2.py#L157-L160) | not in HA | not in HA | `21->04 42 [FF, on, FF x5]` |
| 12 V (car) output | `21->05 51 [on]` | `21->05 51 [on]` | `21->05 51 [on]` | `21->05 51` (R511: `->07`) |
| USB outputs | not in HA | `21->02 22 [on]` (_delta2_base.py#L198-L201) | same | not in HA |
| AC charge power W | `21->05 45 [W u16 LE, FF]` (river2.py#L236-L240), range 100..940 | `21->05 45 [W u16 LE, FF]` (delta2.py#L99-L103) | `20->04 45 [FF FF, W u16 LE, FF]` (delta2_max.py#L81-L87) | `20->04 45 [FF FF, W u16 LE, FF]` (delta_pro.py#L465-L471) |
| AC charging pause | | `21->05 45 [FF FF, pause 1/0]` | `20->04 45 [FF FF FF FF, pause]` | |
| Charge limit % | `21->03 31 [u8]` | `21->03 31 [u8]` | same | same |
| Discharge limit % | `21->03 33 [u8]` (River 2 clamps 0..30) | `21->03 33 [u8]` | same | same |
| Backup reserve | `21->02 5E [en, soc, 00, 00]` | same | same | same |
| AC always on | `21->02 5F [en, 05]` (river2.py#L162-L165) | | | `21->02 5F [en, min_ac_out_soc]` |
| DC charge current | `21->05 47 [mA u32 LE]` | | | `21->05 47 [mA u32 LE]` |
| DC charge type | `21->05 52 [0 auto,1 solar,2 car]` | | | `21->05 52 [type]` |

Byte-exact captured Delta 2 frames (NS commands/README.md#L6-L22, CRCs verified):

```
12 V off      aa 02 0100 a0 0d 00000000 0000 21 05 20 51 00                    f302
12 V on       aa 02 0100 a0 0d 00000000 0000 21 05 20 51 01                    32c2
AC off        aa 02 0700 de 0d 00000000 0000 21 05 20 42 00 ff ff ff ff ff ff  7bd1
AC on         aa 02 0700 de 0d 00000000 0000 21 05 20 42 01 ff ff ff ff ff ff  6b11
USB off       aa 02 0100 a0 0d 00000000 0000 21 02 20 22 00                    d746
USB on        aa 02 0100 a0 0d 00000000 0000 21 02 20 22 01                    1686
AC chg 400 W  aa 02 0300 8a 0d 00000000 0000 21 05 20 45 90 01 ff              8a43
AC chg 800 W  aa 02 0300 8a 0d 00000000 0000 21 05 20 45 20 03 ff              8ac4
AC chg 1000 W aa 02 0300 8a 0d 00000000 0000 21 05 20 45 e8 03 ff              0b3a
```

These were captured in plaintext (no encryption) in 2022; on current firmware the same inner
packets are wrapped according to the advertised encrypt type.

### 6.4 Confirmation

No source parses a command acknowledgement. HA treats a completed GATT write as delivery
(HA eflib/devicebase.py#L203-L242) and observes the effect in the next status message
(e.g. `flow_info_ac_out`, `cfg_ac_enabled`); PR HA#529 confirms port switches this way.
`ConfigWriteAck` exists in the schemas (pr705.proto#L412) but no `cmd_id` for it is documented;
`SetCmdResultAck{1 result}` exists for Delta Pro Ultra (yj751_sys.proto). Recommended: after a
command, wait up to a few seconds for the matching status field to change; treat "no change" as
failure.

## 7. Crypto primitives for a pure JavaScript driver

| Primitive | Where | WebCrypto | Notes |
| --- | --- | --- | --- |
| ECDH secp160r1 | handshake [A] | no (only P-256/384/521, X25519) | BigInt implementation, about 60 lines |
| MD5 | IV, session key, type 1 keys, auth token | no | small pure implementation (ARS src/protocol/crypto.ts#L137-L217 is one) |
| AES-128-CBC, PKCS#7 | type 7 frames | yes, but async and PKCS#7 only | decrypt must tolerate bad padding (3.4) |
| AES-128-CBC, no padding / zero padding | type 1 frames | not directly | pure AES (about 150 lines) is simplest |
| CRC-8/SMBUS, CRC-16/ARC | framing | no | trivial |
| Protobuf varint / length-delimited / fixed32 | status, commands | no | small generic codec; float32 via DataView |
| KEYDATA table | session key | | 65,280 bytes embedded (3.3) |

secp160r1 domain parameters (SEC 2 v1; PE src/ecdsa/ecdsa.py#L397-L418; also ARS crypto.ts#L17-L26):

```
p  = FFFFFFFF FFFFFFFF FFFFFFFF FFFFFFFF 7FFFFFFF
a  = FFFFFFFF FFFFFFFF FFFFFFFF FFFFFFFF 7FFFFFFC   (= p - 3)
b  = 1C97BEFC 54BD7A8B 65ACF89F 81D4D4AD C565FA45
Gx = 4A96B568 8EF57328 46646989 68C38BB9 13CBFC82
Gy = 23A62855 3168947D 59DCC912 04235137 7AC5FB32
n  = 01 00000000 00000000 0001F4C8 F927AED3 CA752257   (161 bits)
h  = 1
```

Private key: random integer in `[1, n-1]` (HA uses python-ecdsa `SigningKey.generate`;
ARS draws 20 random bytes mod n). Public key encoding: `X || Y`, 20 bytes each, big-endian.
Shared secret: X coordinate of `d * Q`, 20 bytes big-endian (keep leading zeros). Validate that
the device point is on the curve. Node's `crypto.createECDH('secp160r1')` (OpenSSL) works for
tests and for a Node/Tauri sidecar, but not in browsers.

If WebCrypto is injected for AES (outside the driver): to decrypt without padding, append the
block `AES-CBC-encrypt(key, iv = last ciphertext block, plaintext = empty)` (this yields a valid
PKCS#7 pad block) and decrypt; to encrypt with zero padding, zero-pad, encrypt, drop the last
16 bytes. (Standard CBC identities; not from the sources.)

## 8. Test vectors

### 8.1 From the sources (real captures)

**Advertisement** (2.3): River 3 manufacturer data `13 52363531 5a414234 34473838 58585858 4e 00 01 00 00 3e da`
(`13`, `R651ZAB44G88XXXX`, status `4E`, flags `3E` = type 7, HA#5; serial masked by the reporter).

**Delta 2 command frames**: section 6.3 (NS).

**River 3 decrypted inner packets** (HA tests/eflib/test_river3.py#L16-L20, River 3 UPS; the test
asserts the decoded values at #L186-L225). Frame 3 in full (121 bytes):

```
aa136500c82c8a37e009014502210101fe15e28afa8af28a0a8b8a02888a62888a7a888a72888862898a7a898a7a
8e8a728e8a4a83944283945a868b0287b87a8426882a9c8c4a9c8a5a9c8a529c8b6a9c8a629c8a7a9c8a729c8832
908a4a908a5a908a52908a6a908a72908a00918a12918a5a963b881f06
```

Header: version `13`, length `0065` = 101, CRC8 `c8`, flags `2c`, seq `8a 37 e0 09`
(XOR key `8a`), `01 45`, src `02`, dst `21`, dsrc `01`, ddst `01`, cmd `fe 15`, CRC16 `061f`
(stored `1f 06`). After XOR with `8a`, DisplayPropertyUpload contains (computed with an
independent decoder): 13, 14, 15, 16 flow_info_qcusb1/2, typec1/2 = 0; 33 flow_info_12v = 0
(12 V off); 47 flow_info_ac_in = 2; 202 plug_in_info_ac_charger_flag = true; 209
plug_in_info_ac_in_chg_pow_max = 50; 356 plug_in_info_pv_dc_amp_max = 6; 363 plug_in_info_pv_type
= 1; 367 flow_info_ac_out = 2 (AC on); 458 plug_in_info_ac_in_chg_hal_pow_max = 305.
Frame 1 (#L16, 300-byte payload, XOR key `75`) decodes to cms_batt_soc 75.0, pow_in_sum_w 53.0,
pow_out_sum_w 53.0, pow_get_ac_in 46.3198, pow_get_ac_out -46.3198, pow_get_bms -2.0,
bms_max_cell_temp 33, cms_chg_rem_time 3827, cms_dsg_rem_time 3807, cms_max_chg_soc 90,
cms_min_dsg_soc 10, energy_backup_en true, energy_backup_start_soc 75. Frame 4 (#L19) has
pow_get_ac_in 43.7555, pow_in_sum_w 56.0; the test expects after all frames: battery 75.0,
AC in 43.76, AC out 43.76, input 56.0, output 56.0, battery output 2.0, cell temperature 33,
AC plugged in, AC on, 12 V off, statistics AC out 194805 Wh, AC in 5 Wh, Type-C out 32 Wh.

**Delta 2 EMS heartbeat, V2 with XOR** (HA tests/eflib/test_delta2.py#L25):

```
aa023700272cb8e13d00024e03212002b9b9b9656fb8b81ef9b8b8b8dcbadbb8b88bafb8b88bafb8b8b9ba937efabbbb
b8b9b99c74b8b84c6bb8b8b8b8dcbfb8b9b8b8b8b8bbb912d4
```

Version 2, length 55, flags `2c`, seq `b8 e1 3d 00` (XOR key `b8`), src `03` dst `21`, cmd `20 02`.
Payload after XOR: `010101ddd70000a6410000006402630000331700003317000001022bc642030300010124cc0000f4d30000000064070001000000000301`;
decoded (computed): chg_state 1, chg_vol 55261 mV, chg_amp 16806 mA, max_charge_soc 100,
lcd_show_soc 99, chg_remain_time 5939, dsg_remain_time 5939, f32_lcd_show_soc 99.084,
min_dsg_soc 0. (The payload is 55 bytes, longer than the 46-byte struct: an extension.)

**Auth failure reply** (HA#535 log): `Packet(src=0x35, dst=0x21, cmd_set=0x35, cmd_id=0x86,
payload=06, dsrc=01, ddst=01, version=0x03, seq=00000000)` = WrongKey.

All other captures in HA tests/eflib/test_*.py (Delta 2 Max, Delta 3 1500, Delta 3 Max Plus,
Delta Pro, Delta Pro 3, DPU, DPU X, PowerStream, PowerPulse, Wave 2/3, SHP2/3) were checked with
an independent decoder in this research: all header CRC8 values verify; CRC16 verifies for all
V2/V3 frames and for 0x13 frames except SHP2 frames with flags `01` and Wave 3 frames (no CRC).

### 8.2 Computed handshake vectors (synthetic keys)

Produced by a Node script using OpenSSL (`crypto.createECDH('secp160r1')`, MD5, AES-128-CBC) and
cross-checked with an independent pure-Python implementation (affine EC arithmetic, hashlib MD5,
`cryptography` AES). The device side is simulated. These are not captures; they check that a
driver implements the algorithms of section 3 exactly as HA does.

```
app private key            0123456789abcdef0123456789abcdef01234567
app public key X||Y        68ee4248ea1955a7028f1b596ea4dddeac2f47db
                           f18f9dff29815544e631cbc0de471eb8c8a2370d
device private (simulated) 1111111111111111111111111111111111111111
device public X||Y         e09dc3b684c721f214ee5d599f5c55bc888952a1
                           6ee13d0785b9c386c93d2b179b2ab1a926af9e3f
shared secret (X, 20 B)    424b1851a2f400855f90962b9e57922ee099db92
iv = MD5(shared)           19119d0730b43201bf6b33aaa1d1e08d
key0 = shared[0..15]       424b1851a2f400855f90962b9e57922e

[A] app frame              5a5a00012c00 0100 68ee...370d be2f
  full: 5a5a00012c00010068ee4248ea1955a7028f1b596ea4dddeac2f47dbf18f9dff29815544e631cbc0de471eb8c8a2370dbe2f
[A] device frame (sim.)    5a5a00012d00010000e09dc3b684c721f214ee5d599f5c55bc888952a16ee13d0785b9c386c93d2b179b2ab1a926af9e3fbad1
[B] app frame              5a5a000103000286c2
srand || seed (plain)      000102030405060708090a0b0c0d0e0f 0501
ciphertext (key0, iv)      d876836fd9165a60fe13c684b49e574cf57d3d089978c18d40c9a9776510cb81
[B] device frame (sim.)    5a5a0001230002d876836fd9165a60fe13c684b49e574cf57d3d089978c18d40c9a9776510cb8147de
pos = 5*0x10 + 0*0x100     80
KEYDATA[80..95]            (16 bytes of the table, not repeated here)
session key                f18802e66add2c83f2de17ae87688120
  (seed 0f ff -> pos 65264, the last 16 bytes of the table)

[C] inner 0x89             aa030000de0d00000000000021350101358930e4
[C] frame                  5a5a10012200999a72a575e43c9dd9eca5b3823cf9c3d62d1c9600a262670f785f78ad3fa9059f6b
[D] user id / serial       "1234567890123456789" / "R651ZZZZZZZZ0000"
[D] token                  BF7CEA51F6F095622B5FAC4138443F9A
[D] inner 0x86             aa032000700d00000000000021350101358642463743454135314636463039353632324235464143343133383434334639411e61
[D] frame                  5a5a100142003058764b8b7e95017316452ff24ef7604b3abd2804cb6127ccbba5c33e1563ce1a093535d6f7ac4362682c6dcb2dfe2ba01c8fd050b8aa5867b42e38a3a118721c94

ConfigWrite AC on inner    aa130300430d00000000000020020101fe11e004013242
ConfigWrite AC on frame    5a5a100122001a4f5c9e0082c60836905e9a7089160d1141184755e12d5f8ebd918ae9e51f83d0d7
V2 AC on inner (dst 05)    aa020700de0d0000000000002105204201ffffffffffff6b11   (equals the NS capture)

Type 1, serial "HW51ZZZZZZZZ0000"
key = MD5(serial)          fc6e5e1f374b85774b7e11181a623d73
iv = MD5(reversed serial)  43c96ddd86526e382f9dc195c7e25f32
0x89 frame                 aa030000de b09b4e0741fe9eec0718c982d1dafa41
  (decrypted body: 0d00000000000021350101358930e4 00)

CRC-8/SMBUS("123456789") = f4    CRC-16/ARC("123456789") = bb3d    MD5("") = d41d8cd98f00b204e9800998ecf8427e
```

## 9. Verification status, contradictions, open questions

### 9.1 Model coverage

| Model | Status in sources |
| --- | --- |
| River 3, River 3 Plus | verified: HA code + River 3 UPS capture with asserted values; ARS hardware test on River 3 Plus (bind, auth, AC), KO hardware test on two River 3 Plus (auth, DC, light) |
| Delta 3, 3 Plus, 3 Classic, 3 Max, 3 Max Plus, 3 Ultra, 3 Ultra Plus, 3 Air | Delta 3 Plus and Max Plus captures in HA tests; KO authenticated a Delta 3 Plus; PR HA#509 tested on Delta 3 Plus. Others by schema only |
| Delta Pro 3 | HA code + captures |
| Delta Pro Ultra, Ultra X | HA code + captures; REV original target (DPU) |
| Delta 2, Delta 3 1500 | HA code + captures; NS plaintext command captures (2022 firmware) |
| Delta 2 Max | HA code + captures |
| River 2, Max, Pro | HA code, no capture in tests; HA#169 (unencrypted firmware), HA#380, HA#471 (auth problems), HA#569 (River 2 Pro capture used for assembler test) |
| Delta Pro gen 1 | HA code + captures; dormancy issue open (HA#500) |
| PowerStream | HA code + captures; type 1 |
| Smart Generator, Alternator Charger | HA code only (no capture in tests) |
| Trail, Delta Max, River gen 1, Delta gen 1 | **no protocol data**; HA lists them as unsupported (`packets: "v1"` or `"?"`) |

### 9.2 Contradictions found

1. Meaning of auth/bind reply codes `03` and `04` (HA exceptions.py vs ARS notes#L28-L31), 3.7.
2. Whether echo replies are needed to keep the link (ARS notes#L171 vs HA behaviour), 3.9.
3. Protobuf field meanings: ARS "live capture" table vs HA schema, 5.1. HA is backed by the app
   descriptors and asserted test values.
4. Which frames are XOR-ed: HA per class (including some V2 devices) vs ARS "only version 0x13"
   (and REV originally only Y711), 4.5.
5. LK docs/Protocol.md describes `AA AA` prefix, CRC32, zero padding and cmd_ids `01/41..44`;
   LK's own code uses the HA framing (CRC8 poly 0x07, CRC16 0xA001, PKCS#7; LK src/EcoflowProtocol.cpp#L22-L60,
   #L176-L180). The document is wrong; ignore it.
6. HA advertisement parsing bugs: capability byte read when length > 19 (should be > 22),
   `support_5g` always false, ECDH size table `case 3, 4` (2.3, 3.2).
7. HA `_ScanRecordV2` calls byte 17 "status"; NP calls it battery level (2.3).
8. ARS sends `0x85` (bind) before `0x89`/`0x86` on every connect; HA sends `0x85` never (main)
   or only for unverified bindings (PR #509).

### 9.3 Open questions (need hardware or app reverse engineering)

* Does byte 17 of the advertisement carry SOC (bits 0..6) on all models? Would allow
  account-free read-only monitoring.
* Semantics of the `0x01` reply status byte, the curve type values 1..4, the `0x89` reply
  (`01 00`), inner header bytes 10..11 and the flags byte.
* Does a device accept long (prepared) GATT writes when MTU is 23? Which minimum MTU is safe?
* Effect of `0x85` on the official app binding; behaviour of `0x84`.
* `ConfigWrite` acknowledgement `cmd_id` (if any) and how a device reports a rejected value.
* X-Boost via `cfg_xboost_en` (25) on River 3 / Delta 3: in schema, untested.
* Which models advertise encrypt type 1 or 0 besides PowerStream and Delta Pro Ultra X; whether
  current River 2 / Delta 2 firmware is type 7 (HA's generic path implies yes, no capture shows it).
* Exact XOR rule for version 2 devices (Delta 2 yes, Delta 2 Max no).
* Firmware version source for the main unit.
* Trail series protocol.

## 10. Driver checklist (derived from the above)

1. Scan: company id `B5B5`, byte 0 `13`, serial = bytes 1..16 trimmed of `00`; model from prefix
   (2.4); encrypt type = `(byte22 >> 3) & 7` (treat 2..7 as 7); verified = bit 2,
   support_verified = bit 1.
2. Connect, find characteristics (2.1), subscribe, request a large MTU if the platform allows.
3. By encrypt type: run 3.2 (type 7), 3.5 (type 1) or 3.6 (type 0). Use write with response for
   type 7, without response for types 0 and 1.
4. Send `0x89`, then `0x86` with `hex(MD5(user_id + serial))` (uppercase; lowercase for P521).
   Optionally `0x85` when the device advertises `support_verified=1, verified=0` or replies `04`
   (user consent: this writes a binding).
5. Accept the `0x86` reply `00` or the first non-auth data packet as success; map error codes.
6. Answer `35 01/52` time requests (3.9); per-model wake-up/polling (Delta Pro, PowerStream,
   Delta 3 Plus).
7. Reassemble robustly (4.9), decrypt, verify CRCs per version, un-XOR per 4.5, strip `BB BB`.
8. Decode: protobuf DisplayPropertyUpload with merge semantics (5.1), or V2 structs by
   `(src, cmd_set, cmd_id)` (5.5).
9. Commands: ConfigWrite (6.1) or V2 commands (6.3); confirm through the next status (6.4).
10. On 10 undecodable frames in a row, reconnect and redo the handshake.

## 11. The ubms driver

`packages/bms-drivers/src/ecoflow/` (`ecoflow-ble`, experimental, `deviceType: 'powerstation'`).
Nothing in it is confirmed on hardware by the ubms project; the tests run the captures of section
8.1, the computed vectors of section 8.2 and a device simulator.

| Part | File | Spec |
| --- | --- | --- |
| Envelope, inner packet, CRCs, XOR, `BB BB`, reassembly | `protocol.js` | 4 |
| secp160r1 ECDH (BigInt, affine coordinates) | `../common/ecc.js` | 7 |
| MD5, AES-128-CBC | `../common/crypto.js` | 7 |
| Type 7 key exchange, session key, login token | `crypto.js` | 3.2 to 3.4, 3.7 |
| Protobuf wire format | `protobuf.js` | 5.1, 6.1 |
| Models by serial prefix | `models.js` | 2.4 |
| Status: DisplayPropertyUpload merge, V2 heartbeats, snapshot | `status.js` | 5.1, 5.5 |
| Session, settings, commands | `driver.js` | 3, 6 |
| Device side for the demo and the tests | `simulator.js` | 3, 5.1, 6.1 |

What the driver does:

- **Detection.** Service `0001` (or the Nordic UART service), names `EF-...` and `ECOFLOW...`,
  company id `B5B5` in the chooser filter. The probe is step [A] of the key exchange: an EcoFlow
  device answers it with its public key, and nothing on the device changes. Step [B] follows when
  the key table is available.
- **Login data.** The transport does not hand advertisement data to drivers, so the serial
  number (section 2.4) is entered by the user, together with the user id of the account the
  station is bound to (section 3.8). Both are local setting fields with `remember: true`: the app
  keeps them for this device and passes them to the driver in the connection options. The settings
  notice asks for whichever is missing. The user id is never read back, exported or logged; the
  login sends only the MD5 token. The driver does not send `0x85` (refresh binding): it would
  change the binding of the station.
- **Session.** `0x89`, then `0x86` with the token; a `0x86` reply `00` or the first status packet
  counts as success, codes 1 to 7 are shown with their meaning (section 3.7). Time requests
  (`01/52` from `35`) are answered at most every 30 s (section 3.9). The device may drop the link
  about 10 s after the key exchange when no login follows; the session then reconnects.
- **Status.** Protobuf models (RIVER 3, DELTA 3, DELTA Pro 3) merge every `DisplayPropertyUpload`
  field by field; RIVER 2, DELTA 2 and DELTA 2 Max keep the last EMS, BMS (slot 0), inverter, PD
  and MPPT heartbeat. Ports: AC in, solar in (and the second input of the DELTA 2 Max), AC out,
  12 V out, USB out; state of charge, state of health, battery power, cell temperatures, remaining
  time, error code. Twelve seconds without a status packet end the session.
- **Settings and commands.** AC, 12 V and (except RIVER 2 and 3) USB output switches, charge
  limit (50 to 100 %), discharge limit (0 to 30 %) and AC charging power (range per family; the
  protobuf models report their maximum). A command counts as applied when a later status shows
  the new value (section 6.4); otherwise the write fails after 6 s. The AC switch of the DELTA Pro
  3 is shown read only: its two AC banks need separate commands (section 6.1).
- **Not supported.** Encrypt types 0 and 1 (PowerStream, Delta Pro Ultra X and others), Delta
  Pro (first generation), Delta Pro Ultra, Smart Generator, extra batteries, X-Boost, energy
  backup and the statistics counters. A serial number of such a device gives its own message.

**Key table.** ubms does not ship the key table of section 3.3: it was extracted from the vendor
app. The desktop app reads it from the key file `ecoflow-key-table.bin` in its `keys` folder
([key-files.md](../key-files.md)), checked by size and MD5. Without it the driver recognises
EcoFlow stations, explains why it cannot read them and offers no login form; `ubms.html` in a
browser never has the table. The demo mode and the tests pass a synthetic table to both the driver
(connection option `ecoflowKeyTable`) and the simulator, which shows the whole session without
the real table.
