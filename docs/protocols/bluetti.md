# BLUETTI power stations

Portable power stations of BLUETTI (AC200PL, AC200L, AC200M, AC300, AC500, EB3A, EP500 and the
newer AC180, AC70, AC2A, Elite and EP series). They speak Modbus RTU over Bluetooth LE; the newer
IoT modules wrap it in an encrypted layer.

Driver: `packages/bms-drivers/src/bluetti/` (`bluetti-ble`, experimental, `deviceType:
'powerstation'`). Only the Bluetooth path is implemented. Section 9 lists what the driver uses and
what it leaves out.

Specification compiled on 2026-12-04 from public sources only (no device was available). Every
fact carries a reference `owner/repo/path#Lline`; the commit of each repository is listed in
section 0.2. Anything marked **UNVERIFIED** is single source, inferred, or contradicted; section 7
collects all of them.

## 0. Summary and sources

### 0.1 Summary

- Transport: one GATT service `FF00` with notify characteristic `FF01` and write characteristic
  `FF02`. The payload is Modbus RTU: slave address 1, functions 0x03 (read holding registers), 0x06
  (write single register), 0x10 (write multiple registers), CRC-16/MODBUS (section 1, 2).
- Two register layouts share the same framing: **V1** (AC200PL, AC200L, AC200M, AC300, AC500, EB3A,
  EP500, EP500P) and **V2** (AC180, AC180P, AC180T, AC2A, AC2P, AC50B, AC60, AC60P, AC70, AC70P,
  AP300, EL10, EL100V2, EL30V2, EP600, EP760, EP800, EP2000, Handsfree 1/2, PR30V2, PR100V2)
  (section 3).
- **Encryption** is an optional layer under Modbus, used by units with the newer IoT module. It is
  not tied to V1 or V2 and must be detected at runtime. The AC200PL is plaintext in every report
  (section 3.3).
- The encrypted layer can be implemented **without the vendor cloud**: all keys are static
  constants from the BLUETTI Android app, the session key comes from an ECDH exchange. The official
  vendor module adds a per-device licence file check on the client side; community implementations
  work on hardware without it (section 4.9).
- AC200PL register map: 8 registers confirmed on real AC200PL hardware (36, 37, 38, 39, 43, 70,
  3007, 3008); about 35 more are documented for the AC200PL or for its V1 siblings (AC200M, AC200L,
  AC300) and are unverified on the AC200PL (section 5).

### 0.2 Sources

| Repository | Commit (date) | What it gives | Hardware evidence |
|---|---|---|---|
| `boglab33/bluetti-mac` | `3caf9ff` (2026-12-03) | Swift: protocol, AC200PL profile, tests with byte frames, docs | real AC200PL (`docs/DEVELOPMENT.md#L13-L17`) |
| `boglab33/bluetti-gnome` | `faa3142` (2026-12-03) | GJS: same protocol, BlueZ notes | real AC200PL (README) |
| `Patrick762/bluetti-bt-lib` | `0e11a80` (2026-08-30) | Python: 30 models, V1/V2 maps, encryption, field types | contributor reports (README) |
| `Patrick762/hassio-bluetti-bt` | `a181c1d` (2026-11-08) | Home Assistant integration, issue tracker (#112, #120, #194) | user reports |
| `warhammerkid/bluetti_mqtt` | `ffe9b96` (2023-05-13) | Python: original V1 maps (AC200M, AC300, AC500, EB3A, EP500) | years of field use |
| `nhurman/bluetti_mqtt` | `b746f17` (2025-06-21) | first working encryption, V2 block layout | AC180 (issue #120) |
| `j4m3z0r/bluetti-monitor` | `72a46f1` (2026-06-05) | PROTOCOL.md from app v3.0.9 decompile, tests | AC180P plaintext |
| `boromisp/bluetti-ble-web` | `4b67aca` (2026-11-11) | **Web Bluetooth + WebCrypto** implementation incl. encryption | EL30V2 encrypted, read + write |
| `Aeymko/bluetti-cell-voltage` | `76fe54f` (2026-10-31) | TypeScript Web Bluetooth, WebCrypto AES no-padding trick | AC70P |
| `LaurentPointCa/bluetti-ac200l-autorestart` | `b6724a3` (2026-07-01) | AC200L read + write on hardware | real AC200L |
| `x3ccd4828/bluetti-encryption` | `54316cd` (2026-02-08) | Rust `no_std` port of the encryption | none stated |
| `bluetti-official/bluetti-bluetooth-lib` | `85e71d3` (2025-09-17) | vendor binary crypto module (closed), example readers | vendor |
| `bluetti-official/bluetti-modbus-tcp-slave` | `cee4c98` (2026-09-03) | Modbus TCP doc for SMeter/EBOX (not portable stations) | vendor |

Issue threads: <https://github.com/Patrick762/hassio-bluetti-bt/issues/112>,
<https://github.com/Patrick762/hassio-bluetti-bt/issues/120>,
<https://github.com/Patrick762/hassio-bluetti-bt/issues/194>,
<https://github.com/warhammerkid/bluetti_mqtt/pull/106>.

## 1. GATT, advertising and connection

### 1.1 Service and characteristics

| Item | UUID | Use |
|---|---|---|
| Service | `0000ff00-0000-1000-8000-00805f9b34fb` | the only vendor service |
| Notify | `0000ff01-0000-1000-8000-00805f9b34fb` | responses; enable notifications (CCCD 0x2902) before the first request |
| Write | `0000ff02-0000-1000-8000-00805f9b34fb` | requests |
| Device Name | `00002a00-0000-1000-8000-00805f9b34fb` | optional, read the name after connect |

Sources: `boglab33/bluetti-mac/Sources/BluettiCore/Protocol.swift#L13-L15`,
`boglab33/bluetti-mac/docs/DEVELOPMENT.md#L48-L50`,
`Patrick762/bluetti-bt-lib/bluetti_bt_lib/const.py#L1-L2`,
`warhammerkid/bluetti_mqtt/bluetti_mqtt/bluetooth/client.py#L22-L25` (also uses 0x2A00),
`bluetti-official/bluetti-bluetooth-lib/examples/hassio-bluetti-bt/custom_components/bluetti_bt/bluetti_bt_lib/const.py#L3-L6`.

One source names the service `FFF0` (`LaurentPointCa/bluetti-ac200l-autorestart/TODO.md#L54`); its
own ESP32 firmware searches for `ff01`/`ff02` in any service "robust to ff00 vs fff0"
(`TODO.md#L84-L85`). All other sources say `FF00`. A driver should look up `ff01`/`ff02` and not
fail if the service is not `ff00` (**UNVERIFIED** that `FFF0` ever occurs).

### 1.2 Write type

- bluetti-mac: write with response if the characteristic has the `write` property, otherwise
  without response (`boglab33/bluetti-mac/Sources/BluettiMonitor/Bluetooth.swift#L229`).
- boromisp (Web Bluetooth, hardware confirmed incl. encrypted): every write uses
  `writeValueWithResponse` (`boromisp/bluetti-ble-web/README.md#L20`,
  `boromisp/bluetti-ble-web/index.html#L493`).
- Aeymko (Web Bluetooth): with response when `properties.write` is set
  (`Aeymko/bluetti-cell-voltage/src/shared/api/bluetti/connect.ts#L152-L157`).
- j4m3z0r: `response=False` (`j4m3z0r/bluetti-monitor/bluetti_monitor/client.py#L157-L161`).

Recommendation: `writeValueWithResponse` when `properties.write` is true, else
`writeValueWithoutResponse` with chunking (1.3).

### 1.3 MTU and chunking

- No source documents the negotiated MTU of the station.
- j4m3z0r splits every write into chunks of `max(mtu - 3, 20)` bytes, 10 ms apart
  (`j4m3z0r/bluetti-monitor/bluetti_monitor/client.py#L157-L161`).
- boromisp sends the 146-byte handshake frame (section 4.5) in one `writeValueWithResponse`
  (`boromisp/bluetti-ble-web/src/proto.js#L249`), which the browser turns into a long write if
  needed; confirmed on an EL30V2 (`boromisp/bluetti-ble-web/README.md#L7`).
- Plain Modbus requests are 8 bytes (0x03, 0x06), so chunking only matters for 0x10 writes and the
  encrypted layer.
- Responses can arrive split over several notifications
  (`boglab33/bluetti-mac/docs/DEVELOPMENT.md#L49`); boromisp's simulator splits device data into
  20-byte notifications (`boromisp/bluetti-ble-web/test/protocol.test.js`). Treat notifications as a
  byte stream (2.4, 4.7).

### 1.4 Advertising: name and manufacturer data

**Local name** = model + serial digits, for example `AC200PL2425000061395`
(`boglab33/bluetti-mac/docs/DEVELOPMENT.md#L100`) and `AC200L2439001209551` (LaurentPointCa
README). Model from name, regex from bluetti-bt-lib
(`Patrick762/bluetti-bt-lib/bluetti_bt_lib/devices/__init__.py#L69-L71`):

```
^(AC2A|AC2P|AC50B|AC60|AC60P|AC70|AC70P|AC180|AC180T|AC180P|AC200L|AC200M|AC200PL|AC300|AC500|AP300|EB3A|EL10|EL100V2|EL30V2|EP500|EP500P|EP600|EP760|EP800|EP2000|Handsfree\s[12]|PR30V2|PR100V2)(\d+)$
```

Order matters for prefixes (`AC200PL` vs `AC200L`): the regex is anchored and requires only digits
after the model, so `AC200PL2425...` cannot match `AC200L`. The name alone without digits does not
match (`boglab33/bluetti-mac/Tests/BluettiCoreTests/ProtocolTests.swift#L89-L93`).

Name prefixes used for scanning in Home Assistant: `AC1* AC2* AC3* AC5* AC6* AC7* AC8* AP3* EB3A*
EBOX* EL1* EL2* EL3* EP2* EP5* EP6* EP7* EP8* Handsfree* PBOX* PR1* PR3*`
(`Patrick762/hassio-bluetti-bt/custom_components/bluetti_bt/manifest.json#L5-L26`). boromisp uses
`AC2A AC2P AC50B AC60 AC70 AC180 AC200 AC300 AC500 AP300 EB3A EL10 EL30 EP500 EP600 EP760 EP800
EP2000 Handsfree PR30 PR100 PBOX` (`boromisp/bluetti-ble-web/src/proto.js#L99-L100`).

**Manufacturer data**: key (company id) `0x4C42` (the bytes `42 4C` = "BL"), value begins with the
rest of an ASCII marker (`j4m3z0r/bluetti-monitor/CLAUDE.md#L37-L39`, bluetti-mac
`Protocol.swift#L131-L145`). Full markers:

| Marker (hex) | ASCII | Meaning | Sources |
|---|---|---|---|
| `424c5545545449` | `BLUETTI` | plaintext | bluetti-mac `Protocol.swift#L131-L145`, bluetti-gnome `lib/protocol.js#L74-L84`, nhurman |
| `424c5545545446` | `BLUETTF` | encrypted (ESP32 IoT module) | same; real AC180 in issue #120 |
| `424c5545545445` | `BLUETTE` | encrypted per bluetti-mac/gnome; nhurman labels it "encrypted" but does **not** treat it as encrypted (`is_device_using_encryption` checks only `BLUETTF`) | contradiction, section 7 |

bluetti-mac searches the raw bytes for `BLUETT` and looks at the next byte: `I` plain, `E` or `F`
encrypted (`boglab33/bluetti-mac/Sources/BluettiCore/Protocol.swift#L133-L145`, tests
`ProtocolTests.swift#L94-L96`). Use the marker only as a hint; the decisive test is the 2A2A
challenge (3.4).

### 1.5 Web Bluetooth device picker

`navigator.bluetooth.requestDevice({ filters: [{ namePrefix: 'AC200PL' }, ...], optionalServices:
[0xff00] })` as done by boromisp (`boromisp/bluetti-ble-web/README.md#L20`) and Aeymko
(`Aeymko/bluetti-cell-voltage/src/shared/api/bluetti/connect.ts#L71-L72`). The service UUID is not
reliably in the advertisement, so filter by name prefix and list `0xff00` in `optionalServices`.

### 1.6 Connection rules

- One BLE central at a time. While the phone app (or another host) is connected, the station is not
  available (`boglab33/bluetti-mac/README.md#L112`, `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L89`,
  `LaurentPointCa/bluetti-ac200l-autorestart/TODO.md#L47`).
- bluetti-bt-lib connects per poll and disconnects after each reading
  (`Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/device_reader.py#L178-L193`), to leave room for
  the app; bluetti-mac keeps the connection by default ("Stay connected")
  (`boglab33/bluetti-mac/docs/DEVELOPMENT.md#L200`).
- Timeouts used in practice: connect 20 s, service discovery 15 s
  (`boglab33/bluetti-mac/Sources/BluettiMonitor/Bluetooth.swift#L131`, `#L213`); Aeymko GATT
  connect 20 s (`connect.ts`, `GATT_CONNECT_TIMEOUT_MS`).
- A bad link sometimes returns the ASCII strings `AT+NAME?\r` or `AT+ADV?\r` as notifications;
  treat them as a broken connection
  (`warhammerkid/bluetti_mqtt/bluetti_mqtt/bluetooth/client.py#L169-L191`,
  `bluetti-official/bluetti-bluetooth-lib/examples/hassio-bluetti-bt/custom_components/bluetti_bt/bluetti_bt_lib/bluetooth/device_reader.py#L314-L318`).
- No pairing or bonding for plaintext units (`LaurentPointCa/bluetti-ac200l-autorestart/TODO.md#L54`).

## 2. Framing (Modbus RTU over BLE)

### 2.1 Frames

All multi-byte header fields are big endian; the CRC is little endian (low byte first).

| Frame | Layout | Length |
|---|---|---|
| Read request (0x03) | `01 03 AH AL NH NL CL CH` (A = start register, N = count) | 8 |
| Read response | `01 03 BC D0 ... D(BC-1) CL CH`, `BC = 2*N` | `2*N + 5` |
| Write single (0x06) | `01 06 AH AL VH VL CL CH` | 8 |
| Write single response | echo of the request | 8 |
| Write multiple (0x10) | `01 10 AH AL QH QL BC D... CL CH`, `BC = 2*Q` | `9 + 2*Q` |
| Write multiple response | `01 10 AH AL QH QL CL CH` | 8 |
| Exception | `01 (fn OR 0x80) code CL CH` | 5 |

Sources: `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L58`,
`boglab33/bluetti-mac/Sources/BluettiCore/Protocol.swift#L67-L88`,
`warhammerkid/bluetti_mqtt/bluetti_mqtt/core/commands.py#L5-L105` (0x10 packs `!HHB`),
`Patrick762/bluetti-bt-lib/bluetti_bt_lib/registers/DeviceRegister.py#L17-L45`,
`boromisp/bluetti-ble-web/src/proto.js#L34-L47`. Slave address is always `0x01`.

Observed exception code: 2 (illegal data address) when reading an unsupported register (test text
"device refused the request (code 2)", `boglab33/bluetti-mac/Tests/BluettiCoreTests/ProtocolTests.swift#L69-L76`).
Some V2 units reject a read that starts in the middle of a block: the AC70P rejects register 24
alone but accepts the block 20..29 (`Aeymko/bluetti-cell-voltage/src/shared/api/bluetti/models.ts#L63`).

Only 0x06 is used for writes by every source that writes (bluetti-mac, bluetti-bt-lib,
LaurentPointCa, boromisp). 0x10 exists in warhammerkid's command set but no device field depends on
it (**UNVERIFIED** on the AC200PL).

### 2.2 CRC

CRC-16/MODBUS: init `0xFFFF`, reflected polynomial `0xA001`, no final XOR, appended low byte first.
Check value: CRC of ASCII `123456789` = `0x4B37`, on the wire `37 4B`
(`j4m3z0r/bluetti-monitor/tests/test_crc.py#L4-L11`). Implementations:
`boglab33/bluetti-mac/Sources/BluettiCore/Protocol.swift#L105-L114`,
`boromisp/bluetti-ble-web/src/proto.js#L22-L33`.

### 2.3 Data encoding

| Type | Encoding | Sources |
|---|---|---|
| u16 | one register, big endian | `warhammerkid/.../core/devices/struct.py#L33-L34` |
| bool | u16, `1` true, `0` false, other values: bluetti-bt-lib returns none | `Patrick762/bluetti-bt-lib/bluetti_bt_lib/fields/BoolField.py#L10-L16` |
| decimal | `u16 / 10^scale * multiplier` | `Patrick762/bluetti-bt-lib/bluetti_bt_lib/fields/DecimalField.py#L23-L25` |
| string (V1) | ASCII, N registers, bytes in natural order, trailing NUL removed | `Patrick762/.../fields/StringField.py#L8-L9` |
| swapped string (V2) | as string, but the two bytes of every register are swapped | `Patrick762/.../fields/SwapStringField.py#L4-L17` |
| version | 2 registers, `(r0 + (r1 << 16)) / 100` (low word first) | `Patrick762/.../fields/VersionField.py#L11-L16` |
| serial number | 4 registers, `r0 + (r1 << 16) + (r2 << 32) + (r3 << 48)` (low word first); needs BigInt in JS | `Patrick762/.../fields/SerialNumberField.py#L10-L15` |
| u32 (V2 blocks) | 2 registers, low word first | nhurman `core/devices/v2_device.py` struct |
| u8 (V2 blocks) | one byte inside a register | nhurman `core/devices/v2_device.py#L82-L83` |

The vendor's Modbus TCP document states the same convention in words: data stored little endian,
transmitted big endian per register (`bluetti-official/bluetti-modbus-tcp-slave`, xlsx in repo).

### 2.4 Reassembly of plaintext notifications

- Keep one request in flight. Append every notification to a buffer.
- When the buffer has 2 bytes: if `buf[1] & 0x80`, expect 5 bytes; if `buf[1]` is 3, wait for 3
  bytes and expect `buf[2] + 5`; if 6 or 0x10, expect 8.
- When complete: check the CRC, then the function code.

Sources: `boglab33/bluetti-mac/Sources/BluettiCore/Protocol.swift#L86-L102`,
`boromisp/bluetti-ble-web/src/proto.js#L39-L61`,
`warhammerkid/bluetti_mqtt/bluetti_mqtt/bluetooth/client.py#L169-L191`.

bluetti-bt-lib's plaintext path completes the request on the **first** notification without
length-based reassembly (`Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/device_reader.py#L331-L337`);
this works only if the response fits in one notification. Do not copy that.

### 2.5 Pacing, timeouts, retries, keep-alive

- One request at a time; wait for the previous write to complete (BlueZ returns `InProgress`
  otherwise) (`boglab33/bluetti-mac/docs/DEVELOPMENT.md#L137-L139`,
  `boglab33/bluetti-gnome/extension/.../lib/bluez.js#L191-L210`).
- Response timeout 5 s (`boglab33/bluetti-mac/Sources/BluettiMonitor/Bluetooth.swift#L218`,
  `Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/device_reader.py#L225`,
  `warhammerkid/bluetti_mqtt/bluetti_mqtt/bluetooth/client.py#L22`).
- Retries: warhammerkid 5 attempts, and on a parse error it waits for the full timeout before
  retrying so that late fragments do not corrupt the next response
  (`warhammerkid/bluetti_mqtt/bluetti_mqtt/bluetooth/client.py#L107-L161`); j4m3z0r 2 retries,
  0.3 s apart (`j4m3z0r/bluetti-monitor/bluetti_monitor/client.py#L286-L305`).
- Poll back-off after failures: interval times `min(1 + failures, 6)`
  (`boglab33/bluetti-mac/Sources/BluettiMonitor/StationMonitor.swift#L75`).
- Keep-alive: no source sends a keep-alive or heartbeat. Polling itself keeps the link busy.
  bluetti-mac keeps the link open indefinitely with polling only. **UNVERIFIED** whether the station
  drops an idle link.

### 2.6 Read sizes

- warhammerkid reads `(10, 40)`, `(70, 21)`, `(3001, 61)` per poll and `(91, 119)` for pack logging on
  V1 models (`warhammerkid/bluetti_mqtt/bluetti_mqtt/core/devices/ac200m.py#L76-L97`): 119
  registers = 243-byte response is accepted by V1 units in the field.
- bluetti-mac groups reads with max gap 8 and max count 32
  (`boglab33/bluetti-mac/Sources/BluettiCore/Protocol.swift#L154`).
- bluetti-bt-lib full scans use 10 registers per request
  (`Patrick762/bluetti-bt-lib/bluetti_bt_lib/base_devices/base_device_v1.py#L31-L32`).
- No source states a maximum. Reading unknown addresses can return exception 2; keep reads inside
  documented ranges.

## 3. Protocol versions and runtime detection

### 3.1 V1 ("iot version 1")

Models: AC200L, AC200M, AC200PL, AC300, AC500, EB3A, EP500, EP500P (bluetti-bt-lib classes derived
from `BaseDeviceV1`: `Patrick762/bluetti-bt-lib/bluetti_bt_lib/devices/{ac200l,ac200m,ac200pl,ac300,ac500,eb3a,ep500,ep500p}.py`;
same list in `Aeymko/bluetti-cell-voltage/src/shared/api/bluetti/models.ts#L26` and
`boromisp/bluetti-ble-web/src/proto.js#L109`). `get_iot_version()` returns 1
(`Patrick762/bluetti-bt-lib/bluetti_bt_lib/base_devices/base_device_v1.py#L44-L45`).

Hallmarks: device type at register 10 (6 registers, plain ASCII), serial number at 17 (4
registers), SOC at 43, powers 36..39, settings 3000..3066.

### 3.2 V2 ("iot version 2")

Models: AC180, AC180P, AC180T, AC2A, AC2P, AC50B, AC60, AC60P, AC70, AC70P, AP300, EL10, EL100V2,
EL30V2, EP2000, EP600, EP760, EP800, Handsfree 1, Handsfree 2, PR100V2, PR30V2 (classes derived from
`BaseDeviceV2` in `Patrick762/bluetti-bt-lib/bluetti_bt_lib/devices/`). `get_iot_version()` returns 2
(`Patrick762/bluetti-bt-lib/bluetti_bt_lib/base_devices/base_device_v2.py#L40-L41`).

Hallmarks: device type at 110 (6 registers, byte-swapped ASCII), serial number at 116, SOC at 102,
powers 140/142/144/146, switches 2011/2012, sparse map organised in blocks (5.8).

Models with no driver in any source: AC200P, AC200MAX (but see 7.17), Elite 200 V2 and other
recent models not in the regex. The "Elite" models covered are EL10, EL30V2, EL100V2 (all V2).

### 3.3 Encryption is orthogonal to V1/V2

| Model | Plaintext reports | Encrypted reports |
|---|---|---|
| AC200PL | bluetti-mac/gnome author (`boglab33/bluetti-mac/README.md#L39-L41`); two units (issue #194); issue #112 users | none |
| AC200L | real unit (`LaurentPointCa/bluetti-ac200l-autorestart/TODO.md#L51`) | none; author warns a future firmware could switch (`README.md#L63-L64`) |
| AC200M, AC300, AC500, EB3A, EP500 | `boglab33/bluetti-mac/README.md#L39-L41`, warhammerkid users | EB3A: one user comment mentions "the encryption issue" (issue #120, 2024-12-12) **UNVERIFIED** |
| AC180 | none | real capture (issue #120, jsaiko); nhurman |
| AC180P | j4m3z0r README (hardware verified plaintext) | none |
| AC70 | none | Patrick762 (issue #120) |
| AC70P | Aeymko supports both paths | **UNVERIFIED** which one the test unit used |
| EL30V2 | none | boromisp (`README.md#L7`) |

Conclusion: whether a unit encrypts depends on its IoT module and firmware, not on the model
family. Detect at runtime.

### 3.4 Runtime detection algorithm

1. Connect, find `ff01`/`ff02`, enable notifications on `ff01`.
2. Wait up to 3 s (boromisp, `boromisp/bluetti-ble-web/src/proto.js#L278-L284`) or 4 s (Aeymko,
   `CHALLENGE_WAIT_MS`) for a notification. If it starts with `2A 2A` and byte 2 is `01`, run the
   encrypted handshake (section 4). If nothing arrives, the unit is plaintext. boromisp also switches
   to encrypted mode if a challenge arrives late while no Modbus response is pending
   (`boromisp/bluetti-ble-web/src/proto.js#L186-L197`).
3. Protocol version: read 110 count 6 and decode as swapped string; if the result plus `12345678`
   matches the model regex (1.4), the unit is V2. Otherwise read 10 count 6 (plain string); if that
   matches, V1. bluetti-bt-lib tries V2 first because "Some V2 Devices populate the V1 register for
   type" (`Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/device_recognizer.py#L29-L52`,
   `#L80-L81`); Aeymko also detects V2 first
   (`Aeymko/bluetti-cell-voltage/src/shared/api/bluetti/models.ts#L129-L140`). On a V1 unit the read
   at 110 may return an exception or garbage: treat both as "not V2".
4. Fallback: model from the advertised name (1.4) and the static V1/V2 lists (3.1, 3.2).

### 3.5 Other version numbers

- No source describes a third framing or "V3". The words "iot version" in bluetti-bt-lib are just
  1 and 2 (3.1, 3.2).
- V1 home block: "protocol version" u16 at byte offset 12, that is register 16
  (`j4m3z0r/bluetti-monitor/PROTOCOL.md#L108`). **UNVERIFIED**.
- V2 base config: `cfg_modbus_version` at register 1+28 = 29 and `cfg_protocol_version` at 1+30 =
  31 (`nhurman/bluetti_mqtt/bluetti_mqtt/core/devices/v2_device.py#L87-L88`). The `+28` here is a
  register offset or a byte offset depending on nhurman's struct (see 5.8); **UNVERIFIED**.

## 4. Encryption layer

### 4.1 Overview

Used by units that advertise `BLUETTF` (and possibly `BLUETTE`). Three phases
(`nhurman/bluetti_mqtt/bluetti_mqtt/bluetooth/encryption.py#L1-L46`):

1. Challenge: the device sends 4 random bytes in plaintext; both sides derive a temporary AES-128
   key and IV from them and a static key.
2. Key exchange: signed ECDH P-256 public keys are exchanged, encrypted with the temporary key.
3. Data: every Modbus frame is wrapped in AES-256-CBC with the ECDH secret and a per-message IV.

The temporary key gives no security (all inputs are sniffable or static), and the signing private
key is public, so the scheme is open to a man in the middle (nhurman docstring, same lines). For a
driver this means: everything is computable offline.

### 4.2 Constants

Three static values take part. They come from the BLUETTI Android app, are the same for every
unit and agree in four independent implementations of the encrypted layer (section 0). ubms keeps
them in `packages/bms-drivers/src/bluetti/keys.js`, and the driver uses them for the handshake
(section 9); a key file of the desktop app may replace each of them
([../key-files.md](../key-files.md)). Their roles, and the SHA-256 of the bytes as kept there (the test
`packages/bms-drivers/test/bluetti-keys.test.js` checks them):

| Value | Bytes | Role | SHA-256 |
|---|---|---|---|
| `LOCAL_AES_KEY` | 16 | XORed with the challenge MD5 to make the temporary key (4.4) | `e09ca637194d166184c38f8fa10130af4f16c1e0e309968af42d97a5bb853046` |
| `PRIVATE_KEY_L1` | 32 | P-256 scalar, big-endian, that signs the host's ephemeral public key | `29c134e2b3d76860bc92937cd41141931361b71ee2626de3e36ad1db1d3e171f` |
| `PUBLIC_KEY_K2` | 64 | P-256 public key `X‖Y` that verifies the device's signature (the sources keep it as a 91-byte DER SubjectPublicKeyInfo, the same point) | `f850b3f8c5a513d8f85c7717f206acc2efb03eb5ba587cf23f8cb5ed830e2a26` |

### 4.3 Key exchange frames ("2A2A" frames)

```
2A 2A | T | L | data (L bytes) | S_hi S_lo
```

- `2A 2A`: magic (`**`) (`Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/encryption.py#L24`).
- `T`: message type, `L`: data length (a single byte; 0x80 = 128 for key messages).
- `S`: 16-bit sum of all body bytes `T, L, data...`, big endian
  (`Patrick762/.../encryption.py#L28-L31`, `#L130-L178`; `boromisp/bluetti-ble-web/src/proto.js#L69-L75`).
  The magic is not included in the sum. Verified on a real capture in 6.8.
- Parsers take `body = frame[2:-2]`, `type = body[0]`, `data = body[2:]`.

| T | Direction | Data | Wire form |
|---|---|---|---|
| 0x01 CHALLENGE | device -> host | 4 random bytes | plaintext |
| 0x02 challenge response | host -> device | `IV_u[8..11]` (4 bytes) | plaintext |
| 0x03 CHALLENGE_ACCEPTED | device -> host | `00` | plaintext |
| 0x04 PEER_PUBKEY | device -> host | device public key X‖Y (64) + signature r‖s (64) | encrypted with `K_u`, `IV_u` |
| 0x05 our pubkey | host -> device | host public key X‖Y (64) + signature r‖s (64) | encrypted with `K_u`, `IV_u` |
| 0x06 PUBKEY_ACCEPTED | device -> host | `00` | encrypted with `K_u`, `IV_u` |

Type names: `Patrick762/.../encryption.py#L123-L127`; handling per type:
`Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/device_reader.py#L254-L326`,
`boromisp/bluetti-ble-web/src/proto.js#L221-L264`.

### 4.4 Encrypted envelope

```
temporary phase:  LEN_hi LEN_lo | AES-128-CBC(K_u, IV_u, zero-padded plaintext)
data phase:       LEN_hi LEN_lo | SEED (4 bytes) | AES-256-CBC(K_s, MD5(SEED), zero-padded plaintext)
```

- `LEN`: plaintext length before padding, u16 big endian; the receiver decrypts and truncates to
  `LEN` (`Patrick762/.../encryption.py#L204-L222`, `nhurman/.../encryption.py#L103-L125`).
- Padding: zero bytes up to a multiple of 16, no padding block when already aligned
  (`Patrick762/.../encryption.py#L232-L233`; boromisp uses `disablePadding: true`,
  `proto.js#L84-L94`).
- Data phase IV: `MD5(SEED)` with the 4 seed bytes in wire order (not reversed); the sender picks a
  fresh random seed per message (`Patrick762/.../encryption.py#L227-L230`).
- Ciphertext length must be a multiple of 16, otherwise the message is rejected
  (`Patrick762/.../encryption.py#L213-L214`).

### 4.5 Handshake, step by step

Let `R = r0 r1 r2 r3` be the 4 challenge bytes.

1. Device sends `2A 2A 01 04 r0 r1 r2 r3 S S` in plaintext right after notifications are enabled.
   If unanswered, the device repeats it and disconnects after a few seconds (issue #120, jsaiko).
2. Host computes:
   - `IV_u = MD5(r3 r2 r1 r0)` (bytes **reversed**), 16 bytes;
   - `K_u = IV_u XOR LOCAL_AES_KEY`, 16 bytes (AES-128 key).
   Host sends plaintext `2A 2A 02 04 IV_u[8] IV_u[9] IV_u[10] IV_u[11] S_hi S_lo` where `S` is the
   sum of `02 04 IV_u[8..11]`.
   Sources: `Patrick762/.../encryption.py#L243-L258`, `boromisp/.../proto.js#L224-L230`, app
   excerpt in issue #120 (`"2A2A0204" + substring + hexStrSum("0204" + substring)`,
   `bleConnAESKey = hexStrXorOther(randomMd5, LOCAL_AES_KEY)`), j4m3z0r test
   `tests/test_crypto.py#L14-L15` (`random_md5_from_hello([1,2,3,4]) == md5([4,3,2,1])`).
3. Device sends plaintext `2A 2A 03 01 00 00 04` (challenge accepted; data must be `00`,
   `boromisp/.../proto.js#L231-L233`). bluetti-bt-lib only logs it
   (`device_reader.py#L269-L271`).
4. Device sends the envelope `00 86 | 144 bytes` = AES-128-CBC(`K_u`, `IV_u`) of the 134-byte frame
   `2A 2A 04 80 | PD (64) | SIG_D (64) | S S`.
   Host verifies `SIG_D` (ECDSA P-256, SHA-256, raw `r‖s` 32+32 bytes) over `PD ‖ IV_u` (64 + 16
   bytes) with `PUBLIC_KEY_K2`. `PD` is the raw uncompressed point without the `04` prefix.
   Sources: `Patrick762/.../encryption.py#L77-L101`, `#L260-L263`; `boromisp/.../proto.js#L234-L241`;
   app excerpt in issue #120 (`verifyForECDSA256(lotPk + randomMd5, K2)`).
5. Host generates an ephemeral P-256 key pair `(dH, PH)`, signs `PH (64) ‖ IV_u (16)` with
   `PRIVATE_KEY_L1` (ECDSA P-256, SHA-256, raw `r‖s`) and sends the envelope `00 86 | 144 bytes` =
   AES-128-CBC(`K_u`, `IV_u`) of `2A 2A 05 80 | PH | SIG_H | S S`.
   Sources: `Patrick762/.../encryption.py#L265-L278`, `boromisp/.../proto.js#L242-L249`.
6. Device sends the envelope `00 07 | 16 bytes` = AES-128-CBC(`K_u`, `IV_u`) of
   `2A 2A 06 01 00 00 07`. Data must be `00`. Host computes `K_s = ECDH(dH, PD)`: the 32-byte X
   coordinate of the shared point, used directly as an AES-256 key
   (`Patrick762/.../encryption.py#L280-L289`, `boromisp/.../proto.js#L251-L255`).
7. Handshake done. All further traffic in both directions uses the data-phase envelope (4.4) with
   `K_s`.

Timeouts in practice: whole handshake 15 s (`Aeymko/.../connect.ts`, `HANDSHAKE_TIMEOUT_MS`), 20 s
(`boromisp/.../proto.js#L278`); bluetti-bt-lib encrypted recognition timeout 15 s
(`device_recognizer.py#L42-L43`).

j4m3z0r's end-to-end test simulator builds the final message as `magic + [type, 0x00]` without data
or checksum (`j4m3z0r/bluetti-monitor/tests/test_handshake_e2e.py#L70`); that contradicts the frame
format above and is only a simulator shortcut (section 7).

### 4.6 Data phase

- Request: Modbus frame (2.1, with CRC) -> envelope. An 8-byte read becomes
  `00 08 | SEED | 16 bytes` = 22 bytes.
- Response: envelope -> decrypt -> truncate to `LEN` -> one complete Modbus frame (CRC included).
  Check the CRC as in plaintext mode.
- The same 2.5 rules apply (one request in flight, 5 s timeout).
- After disconnect the keys are invalid; a new connection repeats the handshake
  (`Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/device_reader.py#L192`).

### 4.7 Reassembly of encrypted notifications

Buffer notifications. When at least 2 bytes are present:
`need = header + ceil(LEN / 16) * 16`, `header = 6` in the data phase, `2` in the temporary phase.
Take `need` bytes, decrypt, keep the rest for the next message. A notification that starts with
`2A 2A` while the buffer is empty is a plaintext key exchange frame (types 1 and 3).
Sources: `Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/device_reader.py#L235-L314`,
`boromisp/bluetti-ble-web/src/proto.js#L199-L219`.

Rule for the phase switch: the data phase starts after processing type 6 (bluetti-bt-lib switches
on `secure_aes_key is None`, `device_reader.py#L242-L246`; boromisp on `this.secureKey`,
`proto.js#L206`).

### 4.8 WebCrypto implementation notes

- **ECDSA**: WebCrypto signs and verifies P-256/SHA-256 with raw `r‖s` (IEEE P1363) signatures,
  which is exactly the wire format; no DER conversion needed
  (`boromisp/bluetti-ble-web/src/proto.js#L237-L246`). Python sources convert DER to raw
  (`Patrick762/.../encryption.py#L41-L74`).
- **Public keys**: import the device key as `raw` with a `04` prefix added; export ours as `raw` and
  drop the first byte (`boromisp/.../proto.js#L240`, `#L244`).
- **ECDH**: `deriveBits({name:'ECDH', public}, privateKey, 256)` returns the X coordinate, same as
  Python `exchange()` (`boromisp/.../proto.js#L253`).
- **AES-CBC without padding**: WebCrypto always adds PKCS#7 padding. boromisp uses the `@noble/ciphers`
  CBC with `disablePadding` (`proto.js#L77-L95`). Pure WebCrypto workaround
  (`Aeymko/bluetti-cell-voltage/src/shared/api/bluetti/protocol.ts#L119-L133`):
  - encrypt: zero-pad to a multiple of 16, encrypt with WebCrypto, drop the last 16 bytes (the
    PKCS#7 block);
  - decrypt: compute `F = first 16 bytes of WebCrypto-encrypt(16 bytes of 0x10, iv = last
    ciphertext block)`, append `F` to the ciphertext and decrypt with WebCrypto; the forged block
    decrypts to a valid PKCS#7 padding block and is removed.
- **MD5** is not in WebCrypto; a small MD5 implementation is needed (boromisp uses
  `Noble.md5`, `proto.js#L3`, `#L81`, `#L226`).
- **Randomness**: `crypto.getRandomValues` for the 4-byte seed (`proto.js#L80`).

### 4.9 Keys, cloud, licence, Bluetooth password

- No cloud call and no per-device secret is needed: the keys in 4.2 are global constants, and three
  independent implementations work on hardware (AC180 by nhurman, AC70 and AC180 by Patrick762,
  issue #120 comment 2025-06-17; EL30V2 read and write by boromisp).
- The official route (`bluetti-official/bluetti-bluetooth-lib/README.md#L3-L80`) is a closed binary
  module (`_bluetti_crypt.so` / `.pyd`, release 1.0.0 of 2025-03-03) plus a licence file
  `bluetti_device_licence.csv` requested from BLUETTI with the "Communication Board SN" (Chinese
  README `README-zh.md#L27-L29`). Its link handler reports status 3 "Checking SN legitimacy", at
  which point the example reader sends an encrypted serial number read (`read_sn_command`: V1
  `(17, 4)`, V2 `(116, 4)`) (official example `device_reader.py#L220-L262`,
  `base_devices/ProtocolV1Device.py#L68-L72`, `ProtocolV2Device.py#L71-L75`). That check is
  performed by the vendor module on the client; community implementations skip it and still reach
  the data phase, so the device does not require it (inference from the hardware reports above;
  **UNVERIFIED** for every firmware).
- The keys were extracted from the vendor app. Whether shipping them in an application is
  acceptable is a licensing decision for the project, not a technical question.
- Bluetooth password: V2 base config has `cfg_bt_psw_enabled` (1+10) and `cfg_bt_password` (1+12,
  9 registers, swapped string) (`nhurman/bluetti_mqtt/bluetti_mqtt/core/devices/v2_device.py#L85-L86`).
  A user notes that marketing calls the encryption a Bluetooth "password" feature and that without
  a user password a default one seems to be used (issue #120 comments). How a user-set password
  changes the handshake is unknown (**UNVERIFIED**, no source handles it).

### 4.10 Writes on encrypted units

bluetti-bt-lib refuses writes on encrypted devices ("Encryption on writes is not yet supported",
`Patrick762/bluetti-bt-lib/bluetti_bt_lib/bluetooth/device_writer.py#L37-L39`) and the Home
Assistant integration disables controls there
(`Patrick762/hassio-bluetti-bt/custom_components/bluetti_bt/switch.py#L47-L48`). boromisp toggles AC
and DC on an encrypted EL30V2 with the same 0x06 frames wrapped in the data-phase envelope
(`boromisp/bluetti-ble-web/README.md#L7`, `src/proto.js#L296-L327`). So writes work; the
bluetti-bt-lib restriction is a library gap, not a device limit.

## 5. Register maps

### 5.1 Legend

- Address: Modbus register number (decimal). "Regs": number of registers.
- Type: `u16`, `bool`, `enum`, `str` (plain), `sstr` (swapped), `ver` (2 regs), `sn` (4 regs),
  `dec/N` (raw divided by N).
- Status: **HW-PL** confirmed on a real AC200PL; **HW-L** confirmed on a real AC200L; **lib** in a
  driver for this model without a hardware statement; **sib** documented only for a V1 sibling
  (AC200M, AC200L, AC300); **conflict** sources disagree (section 7).

### 5.2 AC200PL (V1): device information (read once)

| Addr | Regs | Type | Unit | Meaning | Status | Sources |
|---|---|---|---|---|---|---|
| 10 | 6 | str | | device type, for example `AC200PL` | lib | `Patrick762/bluetti-bt-lib/bluetti_bt_lib/base_devices/base_device_v1.py#L18`, `boglab33/bluetti-mac/Sources/BluettiCore/Devices.swift#L87-L88` |
| 16 | 1 | u16 | | protocol version | **UNVERIFIED** | `j4m3z0r/bluetti-monitor/PROTOCOL.md#L108` |
| 17 | 4 | sn | | serial number (decimal digits as in the BLE name) | lib | `Patrick762/.../base_device_v1.py#L19` |
| 23 | 2 | ver | | ARM firmware version | sib (AC200L, AC200M) | `Patrick762/bluetti-bt-lib/bluetti_bt_lib/devices/ac200l.py#L18`, `warhammerkid/bluetti_mqtt/bluetti_mqtt/core/devices/ac200m.py#L32` |
| 25 | 2 | ver | | DSP firmware version | sib | `Patrick762/.../devices/ac200l.py#L19`, `warhammerkid/.../ac200m.py#L33` |

### 5.3 AC200PL (V1): live data

| Addr | Regs | Type | Unit | Meaning | Status | Sources |
|---|---|---|---|---|---|---|
| 36 | 1 | u16 | W | DC input power (solar / car) | HW-PL | `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L72-L79`, `Patrick762/.../base_device_v1.py#L21` |
| 37 | 1 | u16 | W | AC input power (grid charging) | HW-PL, HW-L | same; `LaurentPointCa/.../README.md#L48` |
| 38 | 1 | u16 | W | AC output power | HW-PL, HW-L | same |
| 39 | 1 | u16 | W | DC output power (12 V + USB) | HW-PL | `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L79` |
| 40 | 1 | u16 | W | grid feedback power | **UNVERIFIED** | `j4m3z0r/bluetti-monitor/PROTOCOL.md#L103-L119` (byte offset 60) |
| 41 | 1 | dec/10 | kWh | power generation since reset | sib, conflict | `warhammerkid/.../ac200m.py#L38`, official `ProtocolV1Device.py#L27-L29`; j4m3z0r: 41..42 total PV power u32 |
| 43 | 1 | u16 | % | battery state of charge, 0 to 100 | HW-PL, HW-L | `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L80`, `Patrick762/.../base_device_v1.py#L20` |
| 48 | 1 | bool | | AC output is on (status) | HW-L, sib | `warhammerkid/.../ac200m.py#L40`, official `ProtocolV1Device.py#L35`, `LaurentPointCa/.../poc/ac200l_write.py#L42` |
| 49 | 1 | bool | | DC output is on (status) | sib | `warhammerkid/.../ac200m.py#L41`, official `ProtocolV1Device.py#L36`, `LaurentPointCa/.../poc/ac200l_read.py#L35` |
| 53 | 1 | u16 | | discharging status | **UNVERIFIED** | `j4m3z0r/bluetti-monitor/PROTOCOL.md#L103-L119` (byte offset 86) |
| 54.. | | bits | | alarm words | **UNVERIFIED** | same (byte offsets 88 and up) |
| 70 | 1 | enum | | AC output mode, `OutputMode` (5.10) | HW-PL | `Patrick762/.../devices/ac200pl.py#L16`, `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L81` |
| 71 | 1 | u16 | V | inverter AC voltage (raw value is volts) | lib | `Patrick762/.../ac200pl.py#L17` (dec scale 1, multiplier 10 = raw), `warhammerkid/.../ac200m.py#L45` (raw) |
| 72 | 1 | dec/10 | A | inverter current | sib | `warhammerkid/.../ac200m.py#L46`, official AC200L example `ac200l.py#L17` |
| 73 | 1 | u16 | W | inverter power | sib, conflict | `warhammerkid/.../ac200m.py#L47` (raw); a fork of AC200L uses dec/10 (scratch copy of ftrueck `ac200l.py`) |
| 74 | 1 | dec/10 | Hz | inverter AC frequency | lib | `Patrick762/.../ac200pl.py#L18` (scale 2, multiplier 10 = /10), `warhammerkid/.../ac200m.py#L48` (scale 1) |
| 86 | 1 | conflict | V | internal DC input voltage | lib, conflict | `Patrick762/.../ac200pl.py#L19` dec/10; `warhammerkid/.../ac200m.py#L49` raw |
| 87 | 1 | conflict | W | internal DC input power | lib, conflict | `Patrick762/.../ac200pl.py#L20` raw (scale 1 x 10); `warhammerkid/.../ac200m.py#L50` dec/10 |
| 88 | 1 | dec/100 | A | internal DC input current | lib | `Patrick762/.../ac200pl.py#L21`, `warhammerkid/.../ac200m.py#L51` |

Note on 86/87: bluetti-bt-lib (AC200PL, AC200L) and the official AC200L example
(`bluetti-official/.../devices/ac200l.py#L20-L21`) give V = raw/10 and W = raw; warhammerkid's AC200M
gives V = raw and W = raw/10. A plausibility check (V x A close to W using 88) on a real unit decides.

### 5.4 AC200PL (V1): battery packs

| Addr | Regs | Type | Unit | Meaning | Status | Sources |
|---|---|---|---|---|---|---|
| 91 | 1 | u16 | | max number of packs | sib | `warhammerkid/.../ac200m.py#L54` |
| 92 | 1 | dec/100 | V | total battery voltage | sib, conflict | `warhammerkid/.../ac200m.py#L55` (dec/100); official `ac200l.py#L26` (scale 1 x 0.1 = /100); AC300 uses /10 (`warhammerkid/.../ac300.py#L82`) |
| 96 | 1 | u16 | | pack number currently reported in 97..200 | sib | `warhammerkid/.../ac200m.py#L56` |
| 98 | 1 | dec/100 | V | selected pack voltage | sib | `warhammerkid/.../ac200m.py#L57` |
| 99 | 1 | u16 | % | selected pack SOC | sib | `warhammerkid/.../ac200m.py#L58` |
| 105 | 16 | dec/100 | V | cell voltages of the selected pack | sib | `warhammerkid/.../ac200m.py#L59`, `Aeymko/.../models.ts#L69-L76` (raw x 10 mV) |
| 201 | 2 | ver | | pack BMS version | sib | official `ac200l.py#L31`, `warhammerkid/.../ac300.py#L89` |
| 3006 | 1 | u16 | | pack selector (write the pack number, then wait) | sib | `Patrick762/.../base_device_v1.py#L47-L48`, `warhammerkid/.../ac200m.py#L62` |

Pack switching: write 3006, then wait 3 s (`Patrick762/.../device_reader.py#L136-L167`, `#L144`) or
10 s (`warhammerkid/bluetti_mqtt/bluetti_mqtt/device_handler.py#L70-L79`) before reading 91..127.
AC200M family `pack_num_max` = 3 (official `ac200l.py#L37-L39`).

### 5.5 AC200PL (V1): settings and controls

All writes use function 0x06 to the same address. warhammerkid allows writes to 3000..3061 on the
AC200M (`warhammerkid/.../ac200m.py#L101`).

| Addr | Type | Values | Meaning | Status | Sources |
|---|---|---|---|---|---|
| 3000 | bool | 0/1 | main switch | **UNVERIFIED** | `j4m3z0r/bluetti-monitor/PROTOCOL.md#L150` |
| 3001 | enum | `UpsMode` 1..4 | UPS / working mode | sib (AC200L, user tested) | `Patrick762/.../devices/ac200l.py#L26`; bt-lib README (AC200L ctrl_ups_mode works) |
| 3007 | bool | 0 off, 1 on | AC output switch (read and write) | HW-PL read; write HW-L | `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L82`, `Patrick762/.../ac200pl.py#L22`, `LaurentPointCa/.../TODO.md#L73-L75` |
| 3008 | bool | 0 off, 1 on | DC output switch (12 V and USB together; no separate USB switch) | HW-PL read; known-good write frame | `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L70`, `#L83`, `Patrick762/.../ac200pl.py#L23` |
| 3010 | bool | 0/1 | feed to grid | **UNVERIFIED** | `j4m3z0r/bluetti-monitor/PROTOCOL.md#L146-L157` |
| 3011 | bool | 0/1 | grid charging on | sib (AC300) | `warhammerkid/.../ac300.py#L98`, j4m3z0r PROTOCOL.md |
| 3013 | bool | 0/1 | time control on | sib (AC300, AC200L fork) | `warhammerkid/.../ac300.py#L99`, PR #106 |
| 3015 | u16 | 0..100 | battery SOC range start | sib, conflict | `Patrick762/.../ac200l.py#L29`; bt-lib README says soc_range not working on AC200L; PR #106 says tested |
| 3016 | u16 | 0..100 | battery SOC range end | sib, conflict | `Patrick762/.../ac200l.py#L30`, same |
| 3031..3033 | | | device date and time, no time zone | sib (AC300) | `warhammerkid/.../ac300.py#L102` (comment) |
| 3036 | bool | | Bluetooth connected | sib (AC300) | `warhammerkid/.../ac300.py#L103` |
| 3039..3056 | | | time control program | sib (AC300) | `warhammerkid/.../ac300.py#L104` (comment) |
| 3057 / 3058 | u16 | | max charge / discharge power | **UNVERIFIED** | `j4m3z0r/bluetti-monitor/PROTOCOL.md#L157` |
| 3060 | bool | write 1 | power off the station | lib | `Patrick762/.../ac200pl.py#L24`, `warhammerkid/.../ac200m.py#L66` |
| 3061 | enum | 2 30 s, 3 1 min, 4 5 min, 5 never | screen timeout (bt-lib "display timeout", warhammerkid "auto sleep mode") | lib | `Patrick762/.../ac200pl.py#L25`, `warhammerkid/.../ac200m.py#L18-L22`, `#L67` |
| 3063..3066 | | | ECO, ECO time, charging mode, power lifting on the EB3A | **UNVERIFIED** for AC200PL | `Patrick762/.../devices/eb3a.py#L24-L27`; j4m3z0r lists 3065 charging/silent and 3066 power lifting generically (`PROTOCOL.md#L155-L156`) |

Charging mode (standard/silent/turbo), grid stabilisation and power lifting exist on the AC200PL
in the vendor app, but no source maps them for the AC200PL (issue #112, A2K 2024-09-02). Do not
expose them until a capture or a test on hardware shows the register.

**Write confirmation.** The write response is an 8-byte echo of the request; compare byte for byte
(`boromisp/bluetti-ble-web/src/proto.js#L322-L327`, `j4m3z0r/bluetti-monitor/bluetti_monitor/client.py#L309-L341`).
The echo only means the frame was accepted. Confirm the effect by reading back:
- bluetti-mac: write, wait 1 s, read the switch register again and compare
  (`boglab33/bluetti-mac/docs/DEVELOPMENT.md#L128`);
- Home Assistant: wait 5 s after a write, "otherwise reading register might reset it"
  (`Patrick762/hassio-bluetti-bt/custom_components/bluetti_bt/switch.py#L223`);
- LaurentPointCa on the AC200L: read status register 48 every 1.5 s until it changes
  (`LaurentPointCa/bluetti-ac200l-autorestart/poc/ac200l_write.py#L7`, `#L100`, `#L149`).
Recommended: read 3007/3008 (set point) and 48/49 (actual state) after 1 s, retry up to about 10 s.

### 5.6 Recommended read plan for the AC200PL

Derived from the tables above (a recommendation, not a source fact):

| Request | Frame | Response bytes | Content |
|---|---|---|---|
| once: read 10, 6 | `01 03 00 0A 00 06` + CRC | 17 | device type |
| once: read 17, 4 | `01 03 00 11 00 04` + CRC | 13 | serial |
| once: read 23, 4 | `01 03 00 17 00 04` + CRC | 13 | ARM and DSP versions |
| each poll: read 36, 14 | `01 03 00 24 00 0E` + CRC | 33 | powers, SOC, output status (36..49), as LaurentPointCa does (`poc/ac200l_read.py#L52-L54`) |
| each poll: read 70, 19 | `01 03 00 46 00 13` + CRC | 43 | inverter and DC input details (70..88) |
| each poll: read 3007, 2 | `01 03 0B BF 00 02 F7 CB` | 9 | AC/DC switch set points |

bluetti-mac's minimal plan on a real AC200PL is `[36, 8]`, `[70, 1]`, `[3007, 2]`
(`boglab33/bluetti-mac/Tests/BluettiCoreTests/ProtocolTests.swift#L21-L23`).

### 5.7 Other V1 models (differences to the AC200PL)

| Model | Differences | Sources |
|---|---|---|
| AC200L | same as AC200PL plus 23, 25 versions, 3001 UPS mode, 3015/3016 SOC range; capacity 2048 Wh | `Patrick762/.../devices/ac200l.py#L18-L32`, `boglab33/bluetti-mac/Sources/BluettiCore/Station.swift` |
| AC200M | 71 raw V, 74 dec/10 Hz, 86 raw V, 87 dec/10 W, 88 dec/100 A; polling `(10,40) (70,21) (3001,61)`; same as AC200PL in bluetti-bt-lib | `warhammerkid/.../ac200m.py#L30-L101`, `Patrick762/.../devices/ac200m.py` |
| AC300 / AC500 | 71 dec/10 V, 74 dec/100 Hz, 75/76 current/power two, 77 AC input V dec/10, 78/79 current/power three, 80 AC input Hz dec/100, 86 dec/10 V, 87 raw W, 88 dec/10 A, 92 dec/10 V, 93 battery current dec/10 A, 97 pack status (0 standby, 1 charge, 2 discharge), 3004 split phase, 3005 split phase mode, 3011, 3013, 3015/3016, 3036; packs max 4 (AC300) / 6 (AC500) | `warhammerkid/.../ac300.py#L51-L139`; bt-lib `devices/ac300.py` puts POWER_GENERATION at 43, colliding with SOC (section 7) |
| EB3A | 23, 25, 77 AC input V dec/10, 86 DC input V dec/100, 3034 LED mode, 3060 power off, 3063 ECO on, 3064 ECO hours (1..4), 3065 charging mode (0 standard, 1 silent, 2 turbo), 3066 power lifting; reads `[36, 8]`, `[3007, 2]` | `Patrick762/.../devices/eb3a.py#L16-L27`, `warhammerkid/.../eb3a.py`, `boglab33/bluetti-mac/Tests/.../ProtocolTests.swift#L33-L34` |
| EP500 / EP500P | 71 AC output V dec/10, 74 AC output Hz dec/100, 92 total V dec/10, 94 pack percent | `warhammerkid/.../ep500.py`, `Patrick762/.../devices/ep500.py` |

### 5.8 V2 common map

Block bases from the app's `ProtocolAddress` (`nhurman/bluetti_mqtt/bluetti_mqtt/core/devices/v2_device.py#L9-L48`):
BASE_CONFIG 1, HOME_DATA 100, OTA_STATUS 720, INV_BASE_INFO 1100, INV_PV_INFO 1200, INV_GRID_INFO
1300, INV_LOAD_INFO 1400, INV_INVERTER_INFO 1500, INV_BASE_SETTINGS_INFO 2000, AC_SWITCH 2011,
DC_SWITCH 2012, INV_ADVANCED_SETTINGS_INFO 2200, CERT_SETTINGS_INFO 2400, FAULT_HISTORY_DATA 3000,
TOTAL_ENERGY_INFO 3500, TIME_CTRL_INFO 5000, PACK_MAIN_INFO 6000, PACK_ITEM_INFO 6100,
PACK_SUB_PACK_INFO 6300, PACK_SETTING 7000, PACK_BMU_INFO 7200, IOT_BASE_INFO 11000,
IOT_SETTINGS_INFO 12002, IOT_ENABLE_INFO 12161. Note that V2 register 3000 is fault history, not
settings as in V1.

nhurman describes HOME_DATA fields by **byte offset** from the block start; register = 100 +
offset / 2 (SOC at byte offset 4 = register 102 agrees with bluetti-bt-lib).

| Reg | Type | Unit | Meaning | Sources |
|---|---|---|---|---|
| 100 | dec/100 (conflict) | V | pack voltage | nhurman `v2_device.py#L91`; j4m3z0r says the app divides by 10 |
| 101 | dec/10 | A | pack current | nhurman `v2_device.py#L92` |
| 102 | u16 | % | SOC | `Patrick762/.../base_device_v2.py#L20`, nhurman `#L93` |
| 103 | u16 | | charging status | nhurman (byte offset 6) |
| 104 | conflict | | time remaining / time to full | bt-lib AC70 dec/10, EL10 raw/60, EL30V2 other; nhurman: time to full at 104, time to empty at 105 |
| 107 low byte | u8 | | pack count | nhurman (byte offset 15) |
| 110 | sstr, 6 regs | | device type | `Patrick762/.../base_device_v2.py#L18` |
| 116 | sn, 4 regs | | serial number | `Patrick762/.../base_device_v2.py#L19` |
| 123 | bits | | energy flow lines | nhurman (byte offset 46) |
| 124 | bits | | control status: bit 0 power, 1 AC, 2 DC, 3 inverter, 4 grid, 5 PV, 6 feedback, 7 meter, 8 LED, 9 ECO, 10 super power | `nhurman/.../v2_device.py#L51-L62` |
| 140 | u16 (low word of u32) | W | DC output power | `Patrick762/.../devices/ac180.py#L17` |
| 142 | u16 | W | AC output power | `ac180.py#L18` |
| 144 | u16 | W | DC (PV) input power | `ac180.py#L19` |
| 146 | u16 | W | AC (grid) input power | `ac180.py#L20` |
| 148 | u32 | W | inverter power | nhurman (byte offset 96) |
| 154 | dec/10 | kWh | power generation | official `ProtocolV2Device.py#L25-L27`, bt-lib `ac2a.py` |
| 1213 / 1214 | dec/10 | V / A | DC input voltage / current | `ac180.py#L21-L22` |
| 1300 | dec/10 | Hz | AC input frequency | `ac180.py#L23` |
| 1314 / 1315 | dec/10 | V / A | AC input voltage / current | `ac180.py#L24-L25` |
| 1500 / 1511 | dec/10 | Hz / V | AC output frequency / voltage | `ac180.py#L26-L27` |
| 2011 | bool | | AC output switch (write 1/0) | `ac180.py#L28`, nhurman `v2_device.py#L19` |
| 2012 | bool | | DC output switch (write 1/0) | `ac180.py#L29`, nhurman `v2_device.py#L20` |
| 2014..2019 | | | ECO DC on, ECO DC hours, ECO DC min power (read only), same for AC | `ac180.py#L30-L35` |
| 2020 | enum | | charging mode (`ChargingMode`) | `ac180.py#L36` |
| 2021 | bool | | power lifting | `ac180.py#L37` |
| 2225 | bool | | grid enhancement mode (AC180P) | official `devices/ac180p.py#L29-L30` |
| 6175 | ver | | BMS version | `ac180.py#L41` |
| 6300 / 6302.. | u16 | mV | cell count / cell voltages | `Aeymko/.../models.ts#L58-L67` |
| 7000 | u16 | | pack selector "TODO test" | `Patrick762/.../base_device_v2.py#L44` |

bluetti-mac's V2 plan for the AC180: `[102, 1]`, `[140, 7]`, `[2011, 2]`
(`boglab33/bluetti-mac/Tests/BluettiCoreTests/ProtocolTests.swift#L29-L31`).

### 5.9 V2 per-model exceptions

| Model | Exception | Sources |
|---|---|---|
| AC2A | AC output state at 1509, DC at 2012, power lifting 2021 bool | `Patrick762/.../devices/ac2a.py`, `boromisp/.../proto.js#L113` |
| AC2P | 2011 reads 1 for on and 3 for off (`BoolFieldNonZero`) | `Patrick762/.../fields/BoolFieldNonZero.py#L9-L23` |
| AC50B | no DC input power field | `boromisp/.../proto.js#L112` |
| EP600 | AC switch 2011, SOC range 2022/2023, packs 6101.., Wi-Fi 12002 | `Patrick762/.../devices/ep600.py` |
| EP760 | AC switch at 2208 | `Patrick762/.../devices/ep760.py`, `boromisp/.../proto.js#L116` |
| EL10 / EL100V2 | display timeout 2067; time remaining raw/60 | `Patrick762/.../devices/el10.py`, `el100v2.py` |

### 5.10 Enums

| Enum | Values | Sources |
|---|---|---|
| OutputMode (reg 70) | 0 STOP, 1 INVERTER_OUTPUT, 2 BYPASS_OUTPUT_C, 3 BYPASS_OUTPUT_D, 4 LOAD_MATCHING | `Patrick762/bluetti-bt-lib/bluetti_bt_lib/enums/output_mode.py#L6-L10`, `warhammerkid/.../ac200m.py#L9-L14` |
| DisplayMode / AutoSleepMode (3061) | 2 30 s, 3 1 min, 4 5 min, 5 never | `enums/display_mode.py#L6-L9`, `warhammerkid/.../ac200m.py#L18-L22` |
| UpsMode (3001) | 1 customized, 2 PV priority, 3 standard, 4 time control | `enums/ups_mode.py#L6-L9` |
| ChargingMode | 0 standard, 1 silent, 2 turbo, 4 custom | `enums/charging_mode.py#L6-L9` |
| EcoMode | 1..4 hours | `enums/eco_mode.py#L6-L9` |
| LedMode (EB3A 3034) | 1 low, 2 high, 3 SOS, 4 off | `enums/led_mode.py#L6-L9` |
| SplitPhaseMode (AC300 3005) | 0 slave, 1 master | `enums/split_phase_mode.py#L6-L7` |
| Pack status (AC300 97) | 0 standby, 1 charge, 2 discharge | `warhammerkid/.../ac300.py` (`BatteryState`) |

Unknown enum values: return "unknown" rather than failing (bluetti-bt-lib returns none,
`fields/EnumField.py#L16-L22`).

## 6. Byte-exact examples (unit test vectors)

Vectors marked "asserted" are literal in a source test or in a source document of a real device
exchange. Vectors marked "derived" follow from the rules above and must be checked by the
implementer's own code (no code was run for this document).

### 6.1 CRC

| Input | CRC | Wire bytes | Source |
|---|---|---|---|
| ASCII `123456789` | `0x4B37` | `37 4B` | asserted, `j4m3z0r/bluetti-monitor/tests/test_crc.py#L4-L11` |
| `01 02 03` | `24929` = `0x6161` | `61 61` | asserted, `boglab33/bluetti-mac/Tests/BluettiCoreTests/ProtocolTests.swift#L16` |

### 6.2 Requests (asserted, real AC200PL)

| Request | Bytes | Source |
|---|---|---|
| read 36, count 8 | `01 03 00 24 00 08 04 07` | `boglab33/bluetti-mac/docs/DEVELOPMENT.md#L68`, `ProtocolTests.swift#L13` |
| read 3007, count 2 | `01 03 0B BF 00 02 F7 CB` | `DEVELOPMENT.md#L69`, `ProtocolTests.swift#L14` |
| write 3008 = 1 (DC on) | `01 06 0B C0 00 01 4A 12` | `DEVELOPMENT.md#L70`, `ProtocolTests.swift#L15` |

The test file says these values were "checked byte for byte against bluetti-bt-lib and a real
AC200PL" (`ProtocolTests.swift#L1-L2`). Expected response length for read 36 x 8: 21 bytes
(`ProtocolTests.swift#L17`); for read 3007 x 2: 9 bytes; for the write: the 8-byte echo.

### 6.3 Response parse (asserted values, CRC derived)

From `boglab33/bluetti-mac/Tests/BluettiCoreTests/ProtocolTests.swift#L39-L64`: response to
read 36 x 8 with 36 = 240, 37 = 1100, 38 = 501, 39 = 6, 43 = 87, all other registers 0:

```
01 03 10  00 F0  04 4C  01 F5  00 06  00 00  00 00  00 00  00 57  CL CH
```

Expected: dcIn 240 W, acIn 1100 W, acOut 501 W, dcOut 6 W, SOC 87 %. `CL CH` = CRC of the first 19
bytes, low byte first (compute with the 6.1-tested function). Flipping byte 5 must fail the CRC
(`#L66-L68`).

### 6.4 Exception (asserted layout, CRC derived)

`01 83 02 CL CH` (5 bytes) for a refused read; expected size 5, error code 2
(`ProtocolTests.swift#L69-L76`). j4m3z0r has the same case (`tests/test_protocol.py#L51`).

### 6.5 Field decoding (asserted)

| Input | Field | Result | Source |
|---|---|---|---|
| `[0, 1]` at 3007 | toggle | true | `ProtocolTests.swift#L80-L81` |
| `[0, 2]` at 3007 | toggle | none (invalid) | `ProtocolTests.swift#L82` |
| `[0, 2]` at 70 | OutputMode | `BYPASS_OUTPUT_C` | `ProtocolTests.swift#L83-L84` |
| ASCII `CA02P0` | swapped string | `AC200P` | `ProtocolTests.swift#L85-L86` |
| `50 45 30 36 00 30` | swapped string | `EP600` | `Patrick762/bluetti-bt-lib/tests/fields/swap_string_field_test.py` |
| `50 45 30 32 30 30` | swapped string | `EP2000` | same |
| `91 96 00 01` | version | `1028.06` (0x9196 + 1 x 65536 = 102806, / 100) | `Patrick762/bluetti-bt-lib/tests/fields/version_field_test.py` |
| `00 01` + 6 x `00` | serial number | `1` | `Patrick762/bluetti-bt-lib/tests/fields/serial_number_field_test.py` |

### 6.6 Names and manufacturer data (asserted)

| Input | Result | Source |
|---|---|---|
| name `AC200PL2425000061395` | `AC200PL` | `ProtocolTests.swift#L90` |
| name `Handsfree 12345` | `Handsfree 1` | `ProtocolTests.swift#L91` |
| name `AC200PL` | none | `ProtocolTests.swift#L93` |
| manufacturer bytes `42 4C` + ASCII `BLUETTI123` | plaintext | `ProtocolTests.swift#L94` |
| ASCII `BLUETTF12` | encrypted | `ProtocolTests.swift#L95` |
| `01 02 03` | unknown | `ProtocolTests.swift#L96` |

### 6.7 Write single frames (asserted structure)

`write(3000, 1)` starts with `01 06 0B B8 00 01`; `write(2011, 1)` starts with `01 06 07 DB 00 01`;
`write(2012, 0)` starts with `01 06 07 DC 00 00` (`j4m3z0r/bluetti-monitor/tests/test_protocol.py#L25`,
`#L65`, `#L68`; hex addresses converted here: 3000 = 0x0BB8, 2011 = 0x07DB, 2012 = 0x07DC).

### 6.8 Encryption

**Real challenge capture** from an AC180 (issue #120, jsaiko), repeated by the device until
answered:

```
2A 2A 01 04 84 69 0F 5A 01 5B
```

Checksum check (done by hand): 0x01 + 0x04 + 0x84 + 0x69 + 0x0F + 0x5A = 0x015B, transmitted
big endian `01 5B`. This confirms the sum rule and its byte order (4.3).

Derived from this capture (compute and pin in a test with an MD5 implementation):
- `IV_u = MD5(5A 0F 69 84)` (reversed challenge bytes);
- `K_u = IV_u XOR LOCAL_AES_KEY` (4.2);
- response `2A 2A 02 04 IV_u[8] IV_u[9] IV_u[10] IV_u[11] S_hi S_lo`,
  `S = 0x06 + IV_u[8] + IV_u[9] + IV_u[10] + IV_u[11]`.

Other asserted or derived vectors:

| Vector | Value | Kind | Source |
|---|---|---|---|
| challenge MD5 order | `random_md5_from_hello(01 02 03 04) == MD5(04 03 02 01)` | asserted | `j4m3z0r/bluetti-monitor/tests/test_crypto.py#L14-L15` |
| challenge accepted | `2A 2A 03 01 00 00 04` | derived (4.3) | boromisp simulator builds it with the same function (`test/protocol.test.js`) |
| key accepted plaintext | `2A 2A 06 01 00 00 07` | derived | same |
| key accepted on the wire | `00 07` + 16 bytes | derived (4.4) | |
| key frames on the wire | `00 86` + 144 bytes (134-byte plaintext) | derived | message size check `len == 128` in `Patrick762/.../encryption.py#L80-L81` |
| read 36 x 8 in data phase | request 22 bytes (`00 08` + seed + 16), response 38 bytes (`00 15` + seed + 32) | derived | |
| challenge frame length byte | `frame[3] == 0x04` | asserted | `j4m3z0r/bluetti-monitor/tests/test_crypto.py#L73` |
| key frame length byte | `frame[3] == 0x80` | asserted | `j4m3z0r/bluetti-monitor/tests/test_crypto.py#L83` |
| AES round trips | temporary (16-byte key, fixed IV) and data phase (32-byte key, seeded IV) | asserted round trip only | `x3ccd4828/bluetti-encryption/src/lib.rs#L583-L621` |

No source publishes a complete handshake transcript with known ephemeral keys, so the ECDH and
ECDSA steps can only be tested by round trip (sign with L1 then verify with the L1 public key; ECDH
between two generated key pairs gives the same secret) and with a device simulator such as
boromisp's `test/protocol.test.js`.

## 7. Unverified and contradictory points

1. **AC200PL scaling of 86 and 87.** bluetti-bt-lib: 86 raw/10 V, 87 raw W
   (`Patrick762/.../devices/ac200pl.py#L19-L20`); warhammerkid AC200M: 86 raw V, 87 raw/10 W
   (`warhammerkid/.../ac200m.py#L49-L50`); official AC200L example agrees with bluetti-bt-lib;
   warhammerkid CHANGELOG 0.9.1 "Fix decimal conversion factors for DC inputs on the AC200Max"
   (`warhammerkid/bluetti_mqtt/CHANGELOG.md#L48`) shows the factors were already wrong once. Needs a
   check on a real AC200PL with solar input.
2. **Register 73** raw W (warhammerkid AC200M) vs raw/10 (ftrueck AC200L fork).
3. **Register 41**: power generation kWh /10 (warhammerkid, official V1 example) vs "total PV
   power" u32 over 41..42 (`j4m3z0r/bluetti-monitor/PROTOCOL.md#L103-L119`).
4. **Register 92**: /100 on the AC200M family vs /10 on AC300 and EP500.
5. **V2 pack voltage (100)**: /100 (nhurman) vs /10 (j4m3z0r, from the app).
6. **V2 register 104**: time remaining with different scales per model, or time to full (nhurman).
7. **AC200L protocol version**: V1 on hardware (LaurentPointCa, bluetti-bt-lib, official example
   `ac200l.py` derives `ProtocolV1Device`) vs "v2" in `j4m3z0r/bluetti-monitor/PROTOCOL.md#L121`.
   Trust the hardware; the runtime detection (3.4) settles it per unit.
8. **Encryption markers**: `BLUETTE` is "encrypted" in bluetti-mac/gnome and j4m3z0r, but nhurman
   treats only `BLUETTF` as encrypted (`encryption.py#L94-L97`). j4m3z0r says the marker is in the
   local name (`PROTOCOL.md#L16-L17`), every other source says manufacturer data. Detection by the
   2A2A challenge avoids the question.
9. **Encrypted models**: AC180P plaintext (j4m3z0r) while AC180 is encrypted; EB3A plaintext in
   most sources but one user mentions encryption. Firmware dependent.
10. **Service UUID** `FFF0` (LaurentPointCa TODO) vs `FF00` (all others).
11. **Write type** with response (bluetti-mac, boromisp, Aeymko) vs without response in chunks
    (j4m3z0r). Both reported to work on their hardware.
12. **Read-back delay** after a write: 1 s (bluetti-mac), 5 s (Home Assistant), up to several
    1.5 s polls (LaurentPointCa). Home Assistant's comment suggests an early read can reset the
    switch; not explained.
13. **Plaintext reassembly**: bluetti-bt-lib resolves on the first notification
    (`device_reader.py#L331-L337`); others reassemble by length. Use length.
14. **Encrypted writes**: "not yet supported" in bluetti-bt-lib vs working in boromisp (4.10).
15. **Handshake done frame**: j4m3z0r's simulator sends `2A 2A 06 00` without data and checksum
    (`tests/test_handshake_e2e.py#L70`) vs `2A 2A 06 01 00 S S` in bluetti-bt-lib and boromisp.
16. **bluetti-bt-lib response test** `01 03 04 00 64 00 00 79 84`
    (`Patrick762/bluetti-bt-lib/tests/registers/readable_registers_test.py`): the test does not
    check the CRC, so `79 84` is not a verified CRC vector.
17. **AC200MAX**: no dedicated class anywhere. warhammerkid's only candidate is `AC200M`, and its
    CHANGELOG fix for the "AC200Max" changed `ac200m.py`, which suggests the AC200MAX advertises as
    `AC200M...`. Not confirmed. **AC200P**: no driver in any source.
18. **AC300 POWER_GENERATION at 43** in bluetti-bt-lib `devices/ac300.py` collides with SOC at 43
    (V1 base). Probably a copy error; warhammerkid has 41.
19. **SOC range 3015/3016 on the AC200L**: bluetti-bt-lib README says it does not work, PR #106 says
    "Setting SOC min and Max" was tested.
20. **3061 naming**: "display timeout" (bluetti-bt-lib) vs "auto sleep mode" (warhammerkid); same
    values. Meaning on the AC200PL (screen only, or whole unit) is not confirmed.
21. **Charging mode, grid stabilisation, power lifting on the AC200PL**: registers unknown (issue
    #112). The EB3A addresses 3063..3066 may or may not apply.
22. **Keep-alive / idle timeout**: undocumented.
23. **Maximum read count**: undocumented; 119 registers worked on V1 units in warhammerkid.
24. **Bluetooth password feature**: effect on the handshake unknown (4.9).
25. **Official licence check**: inferred to be client side only, because community implementations
    without a licence work on AC180, AC70 and EL30V2. A future firmware could move the check to the
    device.
26. **JWK form of L1**: boromisp derived x and y "offline"; verify against the hex scalar in a test.
27. **48/49 output status** registers are not in bluetti-bt-lib's AC200PL class, but in
    warhammerkid's AC200M, the official V1 example, and verified on an AC200L (status 48).

## 8. Driver checklist

1. Scan with name prefixes (1.4), `optionalServices: [0xff00]`; model from name.
2. Connect (20 s), discover `ff01`/`ff02` (15 s), start notifications.
3. Wait 3 to 4 s: `2A 2A 01` -> run 4.5; nothing -> plaintext.
4. Serialize requests: one in flight, 5 s timeout, reassemble by length (2.4 or 4.7), check CRC
   and exception bit.
5. Detect V2 (110 x 6 swapped) then V1 (10 x 6); fall back to the name.
6. Read static info once (5.2), then poll (5.6); a poll interval of a few seconds is typical.
7. Writes: 0x06, compare the echo, then read back set point and status after 1 s, up to about 10 s.
8. Release the connection when idle if the user wants the phone app to connect.

## 9. The ubms driver

- **Detection.** `bluetti-ble` uses the FF00 profile of the JBD and KS modules. The advertised
  name (1.4, `namePatterns`) ranks it first for a station; without such a name it is probed after
  the BMS drivers of FF00. The probe sends only reads: register 110 x 6 (V2 type, swapped), then 10
  x 6 (V1 type). A known model must match the layout it was read from; an unknown text that looks
  like a BLUETTI type (`AC200MAX`, `AC200P`) is accepted for that layout (7.17).
- **Encrypted units** (section 4, `packages/bms-drivers/src/bluetti/encryption.js`). An encrypting
  unit ignores the probe's plain read and sends the challenge `2A 2A 01`, which ends the wait for
  that read at once. The driver answers the challenge, checks the unit's signature with `PUBLIC_KEY_K2`,
  sends its ephemeral key signed with `PRIVATE_KEY_L1`, and after type 6 reads the device type
  and polls exactly as on a plaintext unit, every request and answer in a data phase envelope with
  a fresh random seed. Writes use the same envelope (4.10). Each answer of the handshake may take
  5 s. Variants: `BLUETTI V1, encrypted` and `BLUETTI V2, encrypted`.
- **Encrypted unit that cannot be read.** When the signature does not verify, the unit refuses
  our key or does not answer, the probe still accepts the unit as variant `BLUETTI (encrypted)`
  and the poll shows the warning `bluetti.no_session`; nothing but the handshake is sent. A new
  challenge from the unit (also in the middle of a session) starts the handshake again before the
  next request. A session that opens on a unit without a known device type shows
  `bluetti.unknown_type`.
- **Writes are not split** (1.3): the profile has `chunkSize` 512, so the envelopes (22, 146
  bytes) go out in one write with response; the browser makes long writes of them.
- **Crypto in pure JavaScript** (`packages/bms-drivers/src/common/crypto.js` and `ecc.js`): MD5,
  AES-128 and AES-256 CBC without padding, P-256 ECDH, ECDSA with SHA-256 and raw `r‖s` (RFC 6979
  nonces for our signature). Drivers do not use WebCrypto (asynchronous, missing in insecure
  contexts), so 4.8 does not apply. Random seeds and the ephemeral key come from
  `crypto.getRandomValues` where the runtime has it (browsers, Node 19 and later).
- **Tests.** No published transcript has known keys (6.8), so the tests check the steps against
  the real challenge of 6.8, run the whole handshake against a unit built on Node's own crypto,
  and drive the session against the simulator. The simulated unit signs with a test key of ubms
  (the private key of `PUBLIC_KEY_K2` is not known); tests give the driver its public key as the
  option `bluettiDeviceKey`. **UNVERIFIED** on hardware: the first real AC180, AC70 or Elite unit
  will tell whether the whole envelopes in one write and the timing are right.
- **V1 poll** (5.6): `36 x 8` (powers, SOC; confirmed on an AC200PL), `48 x 2` (output state),
  `70 x 5` (output mode, inverter voltage, frequency), `86 x 3` (DC input voltage and current),
  `3007 x 2` (switches; confirmed on an AC200PL). `48`, `70` and `86` are optional: a refused
  read (exception) or three failures in a row drop it for the connection.
- **V2 poll** (5.8): `102 x 1` (SOC), `140 x 7` (powers), the switch registers of the model
  (5.9), optional `1213 x 2` and `1314 x 2` (DC and AC input voltage and current).
- **Disputed scales** (7, items 1 to 4). The driver reads 86 as 0.1 V and 88 as 0.01 A, as
  bluetti-bt-lib and the official AC200L example do, and shows an input's voltage and current only
  when their product is within 35 % (at least 20 W) of the input power. The inverter voltage is
  shown only between 90 and 260 V and the frequency between 45 and 65 Hz. Registers 73, 87 and 92
  are not used.
- **Snapshot.** `ports`: AC input (37 / 146), solar or DC input (36 / 144), AC output (38 / 142,
  state from 48 or the switch), DC output (39 / 140, 12 V and USB together). `switches.acOutput`
  and `dcOutput` from the set points. Time to empty or full is an estimate from the SOC, the net
  power and the capacity on the vendor's specification sheet (`CAPACITY_WH` in `models.js`);
  it is left out for models with expansion batteries only.
- **Settings.** `switch.ac_output` and `switch.dc_output` (V1 3007 and 3008, V2 2011 and 2012).
  A write is 0x06, the echo is compared, then the register is read back after 1 s and every
  1.5 s, four times at most (5.5, 7.12). The AC switches of the AC2A (1509), AC2P (1/3 values)
  and EP760 (2208) are read only until a test on hardware confirms the write.
- **Not used yet:** battery packs and cell voltages (5.4), UPS mode, SOC range, screen timeout,
  power off (5.5), charging mode and power lifting (7.21), alarms (54 and up, unverified).
