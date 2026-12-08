# @ubms/bms-drivers

Protocol drivers, one folder per brand family:

| Folder | Definitions | Specification |
| --- | --- | --- |
| `jk/` | `jk-ble` (JK02 24S/32S, JK04), `jk-pb-rs485` (JK-PB, Modbus trigger), `jk-uart` (JK-B, "4E 57") | [docs/protocols/jk.md](../../docs/protocols/jk.md) |
| `ant/` | `ant` (2021+ protocol), `ant-legacy` (legacy protocol) | [docs/protocols/ant.md](../../docs/protocols/ant.md) |
| `daly/` | `daly-modbus` (D2 and 0x81 flavours), `daly` (classic A5) | [docs/protocols/daly.md](../../docs/protocols/daly.md) |

Each family folder follows the same layout:

- `protocol.js`: pure framing, encoders, parsers and log descriptions;
- `settings.js`: settings schema and value conversion;
- `driver.js`: driver classes and definitions;
- `simulator.js`: device side of the protocol for demo mode and tests;
- `index.js`: exported definitions in detection order.

Families never import each other. What two of them need lives in `common/`:

- `channel-driver.js`: `ChannelDriver`, the base class of the built in drivers (a `BaseDriver`
  with the settings schema in `this.schema`, `writableField()`, `logWarn()`, and a `dispose()`
  that unsubscribes `this.offFrame` and stops `this.channel`); plugins keep extending
  `BaseDriver`;
- `util.js`: numbers and texts (`clamp`, `h2`, `asciiField`, `mostSevere`, the 0.1 K
  temperatures, ...), alarm bit mapping, request errors (`isTimeout`, `orNoAnswer`,
  `codedError`), the bus address option, request pacing (`paced`), log names of a frame
  (`logNames`) and the read-back after a write (`confirmWrite`);
- `modbus.js`: plain Modbus RTU framing (CRC in either byte order, encoders, frame lengths,
  assemblers), without device knowledge;
- `links.js`: `gattProfile()` and `serialProfile()` for the definitions;
- `validators.js`: cross-field checks of the settings schemas;
- `labels.js`: the numbered temperature labels;
- `sim.js`, `sim-battery.js`: simulator plumbing (`send`, `replier`, `serve`) and the battery
  model;
- `crypto.js`, `ecc.js`, `key-files.js`: ciphers, elliptic curves and the key files of the
  desktop app.

Test vectors (real captured frames with sources and expected values) are in `test/vectors/`;
`test/helpers.js` holds what the tests share (fake Bluetooth and serial handles, a session on a
memory link, `waitFor`, comparisons with a tolerance).
