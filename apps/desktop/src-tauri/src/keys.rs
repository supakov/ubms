//! Key files: binary data that some encrypted device sessions need and that ubms does not ship
//! (`docs/key-files.md`).
//!
//! Users put the files into a `keys` folder next to the app, found by the same rule as the plugin
//! folder (`plugins::current_app_dirs`). This module only finds and reads them; the web app
//! (`apps/web/src/keys.js`) hands them to the drivers, which check names, sizes and contents. Like
//! the rest of the crate it knows nothing about batteries.
//!
//! - Every file whose name ends in `.bin` or `.json` (the extension in any case) that is a regular
//!   file, or a link to one, in those folders, not in subfolders. Files are sorted by name,
//!   case-insensitively. A file larger than 1 MiB is skipped with an error entry, and so is a file
//!   whose name was already read from an earlier folder. A missing folder is not an error.
//! - The bytes travel as lower case hex, which keeps the answer plain JSON.
//! - Read only, on the blocking thread pool, once per call (the web app calls it at start).

use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::err;
use crate::plugins::{compare_names, current_app_dirs, TOO_LARGE};

/// Name of the key folder.
const KEY_DIR: &str = "keys";
/// Largest key file that is read (1 MiB).
const MAX_KEY_BYTES: u64 = 1024 * 1024;
/// Error text the web app also knows (apps/web/src/keys.js marks it for translation).
const SAME_NAME: &str = "A key file with this name was already read from an earlier folder";

/// Result of `keys_list`.
#[derive(Serialize, Debug, Default, PartialEq, Eq)]
pub struct Listing {
    /// Every folder that is looked at, also missing ones, so the app can tell where keys go.
    dirs: Vec<String>,
    files: Vec<KeyFile>,
    errors: Vec<KeyError>,
}

/// One key file: its name and its bytes as lower case hex.
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct KeyFile {
    file: String,
    hex: String,
}

/// A file that was not read, or a folder that could not be listed (then `file` is its path).
#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct KeyError {
    file: String,
    error: String,
}

/// True for names with the extension `.bin` or `.json` in any case.
fn is_key_name(name: &str) -> bool {
    Path::new(name).extension().is_some_and(|ext| ext.eq_ignore_ascii_case("bin") || ext.eq_ignore_ascii_case("json"))
}

/// Lower case hex of `bytes`.
fn to_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(char::from(DIGITS[usize::from(b >> 4)]));
        out.push(char::from(DIGITS[usize::from(b & 0x0f)]));
    }
    out
}

/// The bytes of one key file; None when the path is not a regular file (a folder named `x.bin`,
/// a device or pipe, which would block a read).
fn read_key(path: &Path) -> Result<Option<Vec<u8>>, String> {
    let meta = fs::metadata(path).map_err(err)?;
    if !meta.is_file() {
        return Ok(None);
    }
    if meta.len() > MAX_KEY_BYTES {
        return Err(TOO_LARGE.to_string());
    }
    let mut bytes = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    // The file may grow between the size check and the read.
    File::open(path).map_err(err)?.take(MAX_KEY_BYTES + 1).read_to_end(&mut bytes).map_err(err)?;
    if bytes.len() as u64 > MAX_KEY_BYTES {
        return Err(TOO_LARGE.to_string());
    }
    Ok(Some(bytes))
}

/// Reads the key files of one folder into `listing`; `seen` holds the names read so far.
fn read_dir_into(dir: &Path, listing: &mut Listing, seen: &mut BTreeSet<String>) {
    let folder_error = |e: io::Error| KeyError {
        file: dir.display().to_string(),
        error: format!("Could not read the key folder: {e}"),
    };
    // Checked first: listing a file fails with a different error on every system.
    match fs::metadata(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return,
        Ok(meta) if !meta.is_dir() => {
            listing.errors.push(folder_error(io::Error::other("it is a file, not a folder")));
            return;
        }
        _ => {}
    }
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return,
        Err(e) => {
            listing.errors.push(folder_error(e));
            return;
        }
    };
    let mut files: Vec<(String, PathBuf)> = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry) => {
                let name = entry.file_name().to_string_lossy().into_owned();
                if is_key_name(&name) {
                    files.push((name, entry.path()));
                }
            }
            Err(e) => listing.errors.push(folder_error(e)),
        }
    }
    files.sort_by(|a, b| compare_names(&a.0, &b.0));
    for (name, path) in files {
        if seen.contains(&name) {
            listing.errors.push(KeyError { file: name, error: SAME_NAME.to_string() });
            continue;
        }
        match read_key(&path) {
            Ok(Some(bytes)) => {
                seen.insert(name.clone());
                listing.files.push(KeyFile { file: name, hex: to_hex(&bytes) });
            }
            Ok(None) => {}
            Err(error) => {
                seen.insert(name.clone());
                listing.errors.push(KeyError { file: name, error });
            }
        }
    }
}

/// Reads the key files of every folder, earlier folders first; the files end up sorted by name.
fn read_keys(dirs: &[PathBuf]) -> Listing {
    let mut listing = Listing { dirs: dirs.iter().map(|dir| dir.display().to_string()).collect(), ..Listing::default() };
    let mut seen = BTreeSet::new();
    for dir in dirs {
        read_dir_into(dir, &mut listing, &mut seen);
    }
    listing.files.sort_by(|a, b| compare_names(&a.file, &b.file));
    listing
}

/// Lists the key folders and reads every key file in them.
#[tauri::command]
pub async fn keys_list() -> Result<Listing, String> {
    tauri::async_runtime::spawn_blocking(|| current_app_dirs(KEY_DIR).map(|dirs| read_keys(&dirs)))
        .await
        .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder in the system temp folder, unique per test and process.
    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ubms-keys-test-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names(listing: &Listing) -> Vec<&str> {
        listing.files.iter().map(|f| f.file.as_str()).collect()
    }

    #[test]
    fn key_names_need_the_bin_or_json_extension() {
        for name in ["a.bin", "B.BIN", "table.Bin", "keys.json", "K.JSON"] {
            assert!(is_key_name(name), "{name}");
        }
        for name in [".bin", "a.txt", "a.bin.txt", "bin", "README", "a.js"] {
            assert!(!is_key_name(name), "{name}");
        }
    }

    #[test]
    fn bytes_become_lower_case_hex() {
        assert_eq!(to_hex(&[]), "");
        assert_eq!(to_hex(&[0x00, 0x0f, 0xa5, 0xff, 0x10]), "000fa5ff10");
    }

    #[test]
    fn a_missing_folder_gives_empty_lists() {
        let dir = temp_dir("missing").join("keys");
        let listing = read_keys(&[dir.clone()]);
        assert_eq!(listing.dirs, vec![dir.display().to_string()]);
        assert!(listing.files.is_empty());
        assert!(listing.errors.is_empty());
    }

    #[test]
    fn reads_key_files_sorted_and_reports_bad_ones() {
        let dir = temp_dir("read");
        fs::write(dir.join("b.bin"), [0x01u8, 0xfe]).unwrap();
        fs::write(dir.join("A.json"), "{}").unwrap();
        fs::write(dir.join("notes.txt"), "not a key").unwrap();
        let limit = usize::try_from(MAX_KEY_BYTES).unwrap();
        fs::write(dir.join("exact.bin"), vec![0u8; limit]).unwrap();
        fs::write(dir.join("big.bin"), vec![0u8; limit + 1]).unwrap();
        fs::create_dir_all(dir.join("folder.bin")).unwrap();
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub").join("inner.bin"), [1u8]).unwrap();

        let listing = read_keys(&[dir.clone()]);
        assert_eq!(names(&listing), vec!["A.json", "b.bin", "exact.bin"]);
        assert_eq!(listing.files[0].hex, "7b7d");
        assert_eq!(listing.files[1].hex, "01fe");
        assert_eq!(listing.files[2].hex.len(), limit * 2, "exactly 1 MiB is fine");
        assert_eq!(listing.errors, vec![KeyError { file: "big.bin".to_string(), error: TOO_LARGE.to_string() }]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_earlier_folder_wins_for_the_same_name() {
        let root = temp_dir("two");
        let inner = root.join("ubms.app").join("Contents").join("MacOS").join("keys");
        let outer = root.join("keys");
        fs::create_dir_all(&inner).unwrap();
        fs::create_dir_all(&outer).unwrap();
        fs::write(inner.join("same.bin"), [1u8]).unwrap();
        fs::write(outer.join("same.bin"), [2u8]).unwrap();
        fs::write(outer.join("a.bin"), [3u8]).unwrap();

        let listing = read_keys(&[inner.clone(), outer.clone()]);
        assert_eq!(names(&listing), vec!["a.bin", "same.bin"], "sorted over both folders");
        assert_eq!(listing.files[1].hex, "01");
        assert_eq!(listing.errors, vec![KeyError { file: "same.bin".to_string(), error: SAME_NAME.to_string() }]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_file_instead_of_the_folder_is_reported() {
        let root = temp_dir("file");
        let not_a_folder = root.join("keys");
        fs::write(&not_a_folder, "oops").unwrap();
        let listing = read_keys(&[not_a_folder.clone()]);
        assert!(listing.files.is_empty());
        assert_eq!(listing.errors.len(), 1);
        assert_eq!(listing.errors[0].file, not_a_folder.display().to_string());
        assert!(listing.errors[0].error.starts_with("Could not read the key folder: "), "{}", listing.errors[0].error);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn the_listing_serializes_as_the_web_app_expects() {
        let listing = Listing {
            dirs: vec!["/a/keys".to_string()],
            files: vec![KeyFile { file: "x.bin".to_string(), hex: "0102".to_string() }],
            errors: vec![KeyError { file: "y.bin".to_string(), error: TOO_LARGE.to_string() }],
        };
        assert_eq!(
            serde_json::to_string(&listing).unwrap(),
            r#"{"dirs":["/a/keys"],"files":[{"file":"x.bin","hex":"0102"}],"errors":[{"file":"y.bin","error":"The file is larger than 1 MiB"}]}"#
        );
    }
}
