# Key files

Some devices protect their Bluetooth session with static key material that lives in the vendor's
app. The drivers carry the material they need in their source (for example the EcoFlow session key
table, [protocols/ecoflow.md](protocols/ecoflow.md), section 3.3), so the browser and the desktop
app work without extra files. The desktop app can also read key files that the user puts into a
folder named `keys` next to the app; a key file replaces the built-in copy, for example after a
vendor app changes it. `ubms.html` in a browser reads no key files.

## Where the folder is

The same rule as for plugins ([plugins.md](plugins.md), "Where the folder is"), with `keys`
instead of `plugins`:

| System | Folder |
| --- | --- |
| Windows, installed per user (setup exe) | `%LOCALAPPDATA%\ubms\keys` (the folder of `ubms-desktop.exe`) |
| Windows, installed per machine (MSI or setup) | `C:\Program Files\ubms\keys`, needs administrator rights to write |
| Windows, portable exe | `keys` next to the exe |
| Linux, AppImage | `keys` next to the `.AppImage` file |
| Linux, `.deb` and `.rpm` | `keys` in the folder of the executable (`/usr/bin/keys`), needs root rights |
| macOS | `keys` next to `ubms.app`, and `ubms.app/Contents/MacOS/keys` inside the bundle |

The app reads the folder once at the start; restart it after adding, changing or removing a file.
More, Plugins lists the folders, the files that were loaded, and the files that were refused and
why.

## Which files are read

- every file whose name ends in `.bin` or `.json`, in any case, that is a regular file or a link
  to one; subfolders are not read;
- at most 1 MiB per file;
- a file name that was already read from an earlier folder (macOS) is skipped.

The drivers accept these files and check each one before use:

| File | Size | Check | Replaces |
| --- | --- | --- | --- |
| `ecoflow-key-table.bin` | 65,280 bytes | size only, so that a changed table can be used | the session key table of `ecoflow-ble` ([protocols/ecoflow.md](protocols/ecoflow.md), section 3.3) |
| `bluetti-local-aes-key.bin` | 16 bytes | size only | `LOCAL_AES_KEY` of `bluetti-ble` ([protocols/bluetti.md](protocols/bluetti.md), section 4.2) |
| `bluetti-signing-key-l1.bin` | 32 bytes | size only | `PRIVATE_KEY_L1`, the P-256 scalar, big-endian |
| `bluetti-device-key-k2.bin` | 64 bytes | size only | `PUBLIC_KEY_K2` as the raw point X‖Y; a 91-byte DER key is refused |

File names are compared case-insensitively. A file of the wrong size, or of the wrong content where
a digest is known, is refused with the reason; other files are listed as not used by any driver.
The content of a key file is never written to the protocol log.

## How it works

1. `keys_list` in `apps/desktop/src-tauri/src/keys.rs` reads the files and returns them as hex
   ([tauri.md](tauri.md), "Key files"). The Rust side knows nothing about devices.
2. `apps/web/src/keys.js` passes them to `installKeyFiles` in
   `packages/bms-drivers/src/common/key-files.js`, which checks name, size and, when the entry
   names one, the MD5 against `KEY_FILES`, and keeps the accepted ones in memory.
3. A driver takes the material with `keyMaterial(id)` when a session starts and falls back to its
   built-in copy. Connection options can still pass it directly and win over both (the EcoFlow
   demo and the tests use a synthetic table this way).

## Built-in key material

Key material from vendor apps is kept in the driver's source in a representation of its own (not
as a copied file), and the protocol spec records its size and SHA-256 (MD5 where the protocol uses
it); a test checks the source copy against the spec:

| Material | Source | Test |
| --- | --- | --- |
| EcoFlow session key table | `packages/bms-drivers/src/ecoflow/key-table.js` | `test/ecoflow-key-table.test.js` |
| BLUETTI encryption constants | `packages/bms-drivers/src/bluetti/keys.js` | `test/bluetti-keys.test.js` |

To let a key file replace new built-in material, add an entry to `KEY_FILES` (id, file name,
label, size, and an MD5 only if the content must never change) and read it with `keyMaterial(id)`
before the built-in copy.
