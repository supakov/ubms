# Key files

Some devices protect their Bluetooth session with static key material that lives in the vendor's
app. ubms does not include such material. The desktop app can read it from key files that the
user puts into a folder named `keys` next to the app; `ubms.html` in a browser reads no key files.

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

| File | Size | Check | Used by |
| --- | --- | --- | --- |
| `ecoflow-key-table.bin` | 65,280 bytes | MD5 `7b670dee9677ca6dff5285656484dfa9` | `ecoflow-ble`: the session key table ([protocols/ecoflow.md](protocols/ecoflow.md), section 3.3) |

File names are compared case-insensitively. A file of the wrong size or content is refused with
the reason; other files are listed as not used by any driver. The content of a key file is never
written to the protocol log.

## How it works

1. `keys_list` in `apps/desktop/src-tauri/src/keys.rs` reads the files and returns them as hex
   ([tauri.md](tauri.md), "Key files"). The Rust side knows nothing about devices.
2. `apps/web/src/keys.js` passes them to `installKeyFiles` in
   `packages/bms-drivers/src/common/key-files.js`, which checks name, size and MD5 against
   `KEY_FILES` and keeps the accepted ones in memory.
3. A driver takes its material with `keyMaterial(id)` when a session starts. Connection options
   can still pass it directly (the EcoFlow demo and the tests use a synthetic table this way).

To support another file, add an entry to `KEY_FILES` (id, file name, label, size, MD5) and read it
with `keyMaterial(id)` in the driver.
