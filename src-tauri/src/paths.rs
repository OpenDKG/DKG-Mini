// SPDX-License-Identifier: GPL-3.0-or-later
//! One data directory for the shell and its daemon.
//!
//! Resolved once at startup: `DKG_MINI_DATA_DIR` if set (development), otherwise the OS
//! app-local-data directory (`%LOCALAPPDATA%\org.opendkg.sidekick`,
//! `~/Library/Application Support/org.opendkg.sidekick`,
//! `$XDG_DATA_HOME/org.opendkg.sidekick`). On first use, data from the old locations
//! (`org.origintrail.dkgmini`, `~/.dkg-mini`, and `H:\DKG-Mini-Runtime\data` on Windows)
//! is moved or copied in once.
//! Nothing is deleted, except the old plaintext vault key in a copied-from directory once
//! its copy is verified (#20).

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use tauri::Manager;

/// SQLite file the daemon creates; its presence marks a directory as holding user data.
const DB_FILE: &str = "dkg-mini.sqlite";
/// The daemon's pre-#20 plaintext vault key. The daemon moves the new dir's copy into the
/// OS key store; a copy left in the old dir would keep the key in plaintext for good.
const VAULT_KEY_FILE: &str = "local-vault.key";
/// Written into the new directory after a migration, so it never runs twice.
const MIGRATION_MARKER: &str = "migrated-from.txt";

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// The data directory. Resolves (and migrates) on first call; later calls are a lookup.
pub(crate) fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    DATA_DIR.get_or_init(|| resolve(app)).clone()
}

/// `<data_dir>/Captures`, the same folder the daemon uses for captures.
pub(crate) fn captures_dir(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("Captures")
}

/// Resolves a caller-supplied path to an existing entry inside `captures`, or refuses it.
///
/// `raw` is a name relative to `captures` or an absolute path under it. `..`, other roots,
/// UNC shares and symlinks that leave the folder are refused. The lexical check runs first,
/// so a path outside the folder is never touched on disk (no SMB connection for
/// `\\host\share`). Returns the joined, non-canonical path, which file managers accept
/// (Windows Explorer does not take `\\?\` paths).
pub(crate) fn capture_target(captures: &Path, raw: &str) -> Result<PathBuf, String> {
    use std::path::Component;
    let outside = || format!("Not inside the Captures folder: {raw}");
    if raw.starts_with("\\\\") || raw.starts_with("//") {
        return Err(outside());
    }
    let candidate = Path::new(raw);
    let rest = if candidate.is_absolute() {
        candidate.strip_prefix(captures).map_err(|_| outside())?
    } else {
        candidate
    };
    if !rest.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(outside());
    }
    let joined = captures.join(rest);
    let root = captures
        .canonicalize()
        .map_err(|e| format!("Captures folder is not available: {e}"))?;
    let real = joined.canonicalize().map_err(|_| outside())?;
    if !real.starts_with(&root) {
        return Err(outside());
    }
    Ok(joined)
}

/// The data directory if it was already resolved (code paths without an `AppHandle`).
pub(crate) fn resolved() -> Option<PathBuf> {
    DATA_DIR.get().cloned()
}

fn resolve(app: &tauri::AppHandle) -> PathBuf {
    if let Some(dir) = env_override() {
        ensure_dir(&dir);
        return dir;
    }
    let target = match app.path().app_local_data_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("[dkg-mini] no app-local-data dir ({err}); using the temp dir");
            std::env::temp_dir().join("org.opendkg.sidekick")
        }
    };
    let mut legacy = Vec::new();
    // Pre-#234 identifier sibling (org.origintrail.dkgmini -> org.opendkg.sidekick), highest priority.
    if let Some(parent) = target.parent() {
        let prev = parent.join("org.origintrail.dkgmini");
        if prev != target {
            legacy.push(prev);
        }
    }
    legacy.extend(legacy_dirs(home_dir().as_deref()));
    match migrate(&legacy, &target) {
        Ok(Migration::None) => {}
        Ok(m) => eprintln!("[dkg-mini] data migrated into {}: {m:?}", target.display()),
        Err(err) => {
            // Keep the user on their existing data rather than an empty directory.
            if let Some(src) = legacy.iter().find(|d| d.join(DB_FILE).is_file()) {
                eprintln!(
                    "[dkg-mini] migration into {} failed ({err}); using {} for now",
                    target.display(),
                    src.display()
                );
                return src.clone();
            }
        }
    }
    ensure_dir(&target);
    target
}

pub(crate) fn env_override() -> Option<PathBuf> {
    let raw = std::env::var("DKG_MINI_DATA_DIR").ok()?;
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
}

fn home_dir() -> Option<PathBuf> {
    let var = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn ensure_dir(dir: &Path) {
    if let Err(err) = std::fs::create_dir_all(dir) {
        eprintln!("[dkg-mini] cannot create data dir {}: {err}", dir.display());
    }
}

/// Old data locations, most specific first.
fn legacy_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if cfg!(windows) {
        // README-era layout (env.ps1 set DKG_MINI_DATA_DIR to this).
        dirs.push(PathBuf::from(r"H:\DKG-Mini-Runtime\data"));
    }
    if let Some(home) = home {
        // The daemon's old default.
        dirs.push(home.join(".dkg-mini"));
    }
    dirs
}

#[derive(Debug, PartialEq, Eq)]
enum Migration {
    /// Nothing to do: the target already has data, was migrated before, or there is no old data.
    None,
    /// The old directory was renamed into place (same volume).
    Moved(PathBuf),
    /// The old directory was copied; it stays as a backup, minus the plaintext vault key.
    Copied(PathBuf),
}

/// Moves (or, across volumes, copies) the first legacy directory holding a database into
/// `target`, unless `target` already holds data or a marker. After a copy, only the old
/// vault key is removed from the source, and only if the target holds the same bytes.
fn migrate(legacy: &[PathBuf], target: &Path) -> std::io::Result<Migration> {
    if target.join(DB_FILE).exists() || target.join(MIGRATION_MARKER).exists() {
        return Ok(Migration::None);
    }
    let Some(src) = legacy.iter().find(|d| d.join(DB_FILE).is_file()) else {
        return Ok(Migration::None);
    };
    if same_dir(src, target) {
        return Ok(Migration::None);
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // An empty target (e.g. created by an earlier run of this build) may be replaced.
    if target.is_dir() && dir_is_empty(target)? {
        std::fs::remove_dir(target)?;
    }
    let outcome = if !target.exists() && std::fs::rename(src, target).is_ok() {
        Migration::Moved(src.clone())
    } else {
        let staging = target.with_extension("migrating");
        if staging.exists() {
            std::fs::remove_dir_all(&staging)?;
        }
        copy_tree(src, &staging)?;
        if target.exists() {
            // Target holds unrelated non-database files: merge without overwriting.
            merge_tree(&staging, target)?;
            std::fs::remove_dir_all(&staging)?;
        } else {
            std::fs::rename(&staging, target)?;
        }
        if let Err(err) = drop_copied_vault_key(src, target) {
            eprintln!("[dkg-mini] could not remove the old vault key from {}: {err}", src.display());
        }
        Migration::Copied(src.clone())
    };
    std::fs::write(
        target.join(MIGRATION_MARKER),
        format!("{}\n", src.display()),
    )?;
    Ok(outcome)
}

/// Removes `src/local-vault.key` when `target` has a byte-identical copy. A missing or
/// different target key keeps the source key, so no key is ever lost.
fn drop_copied_vault_key(src: &Path, target: &Path) -> std::io::Result<()> {
    let old = src.join(VAULT_KEY_FILE);
    let Ok(old_bytes) = std::fs::read(&old) else {
        return Ok(());
    };
    match std::fs::read(target.join(VAULT_KEY_FILE)) {
        Ok(new_bytes) if new_bytes == old_bytes => std::fs::remove_file(old),
        _ => Ok(()),
    }
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

fn dir_is_empty(dir: &Path) -> std::io::Result<bool> {
    Ok(std::fs::read_dir(dir)?.next().is_none())
}

fn copy_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let to = dst.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &to)?;
        } else if kind.is_file() {
            std::fs::copy(entry.path(), &to)?;
        }
        // Symlinks are skipped: they could point anywhere.
    }
    Ok(())
}

fn merge_tree(src: &Path, dst: &Path) -> std::io::Result<()> {
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            std::fs::create_dir_all(&to)?;
            merge_tree(&entry.path(), &to)?;
        } else if !to.exists() {
            std::fs::rename(entry.path(), &to)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "dkg-mini-paths-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn seed(dir: &Path) {
        std::fs::create_dir_all(dir.join("Captures")).unwrap();
        std::fs::write(dir.join(DB_FILE), b"db").unwrap();
        std::fs::write(dir.join("Captures").join("a.png"), b"png").unwrap();
    }

    #[test]
    fn moves_legacy_dir_into_empty_target() {
        let root = tmp("move");
        let legacy = root.join(".dkg-mini");
        let target = root.join("app").join("org.origintrail.dkgmini");
        seed(&legacy);
        let out = migrate(std::slice::from_ref(&legacy), &target).unwrap();
        assert_eq!(out, Migration::Moved(legacy.clone()));
        assert_eq!(std::fs::read(target.join(DB_FILE)).unwrap(), b"db");
        assert!(target.join("Captures").join("a.png").is_file());
        assert!(target.join(MIGRATION_MARKER).is_file());
        assert!(!legacy.exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replaces_an_empty_target_dir() {
        let root = tmp("empty");
        let legacy = root.join(".dkg-mini");
        let target = root.join("target");
        seed(&legacy);
        std::fs::create_dir_all(&target).unwrap();
        let out = migrate(std::slice::from_ref(&legacy), &target).unwrap();
        assert_eq!(out, Migration::Moved(legacy));
        assert!(target.join(DB_FILE).is_file());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn copies_and_merges_when_target_has_other_files() {
        let root = tmp("merge");
        let legacy = root.join(".dkg-mini");
        let target = root.join("target");
        seed(&legacy);
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("window-state.json"), b"new").unwrap();
        let out = migrate(std::slice::from_ref(&legacy), &target).unwrap();
        assert_eq!(out, Migration::Copied(legacy.clone()));
        assert!(target.join(DB_FILE).is_file());
        assert_eq!(std::fs::read(target.join("window-state.json")).unwrap(), b"new");
        assert!(legacy.join(DB_FILE).is_file(), "copy must leave the source intact");
        assert!(!target.with_extension("migrating").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn copy_removes_the_old_vault_key_only_when_the_copy_matches() {
        let root = tmp("vault-key");
        let legacy = root.join(".dkg-mini");
        let target = root.join("target");
        seed(&legacy);
        std::fs::write(legacy.join(VAULT_KEY_FILE), b"k1").unwrap();
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("window-state.json"), b"new").unwrap();
        assert_eq!(
            migrate(std::slice::from_ref(&legacy), &target).unwrap(),
            Migration::Copied(legacy.clone())
        );
        assert_eq!(std::fs::read(target.join(VAULT_KEY_FILE)).unwrap(), b"k1");
        assert!(!legacy.join(VAULT_KEY_FILE).exists(), "plaintext key must not stay behind");
        assert!(legacy.join(DB_FILE).is_file(), "the rest of the backup stays");

        // The target already had a different key (merge never overwrites): keep both.
        let legacy2 = root.join("old2");
        let target2 = root.join("target2");
        seed(&legacy2);
        std::fs::write(legacy2.join(VAULT_KEY_FILE), b"k-old").unwrap();
        std::fs::create_dir_all(&target2).unwrap();
        std::fs::write(target2.join(VAULT_KEY_FILE), b"k-new").unwrap();
        migrate(std::slice::from_ref(&legacy2), &target2).unwrap();
        assert_eq!(std::fs::read(legacy2.join(VAULT_KEY_FILE)).unwrap(), b"k-old");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn never_touches_a_target_that_already_has_data() {
        let root = tmp("has-data");
        let legacy = root.join(".dkg-mini");
        let target = root.join("target");
        seed(&legacy);
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join(DB_FILE), b"current").unwrap();
        assert_eq!(
            migrate(std::slice::from_ref(&legacy), &target).unwrap(),
            Migration::None
        );
        assert_eq!(std::fs::read(target.join(DB_FILE)).unwrap(), b"current");
        assert!(legacy.join(DB_FILE).is_file());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn runs_once_and_skips_dirs_without_a_database() {
        let root = tmp("once");
        let empty_legacy = root.join("H");
        let legacy = root.join(".dkg-mini");
        let target = root.join("target");
        std::fs::create_dir_all(&empty_legacy).unwrap();
        seed(&legacy);
        let dirs = [empty_legacy, legacy.clone()];
        assert_eq!(
            migrate(&dirs, &target).unwrap(),
            Migration::Moved(legacy.clone())
        );
        // A new legacy dir appearing later is ignored: the marker is there.
        seed(&legacy);
        assert_eq!(migrate(&dirs, &target).unwrap(), Migration::None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn nothing_to_migrate() {
        let root = tmp("none");
        let target = root.join("target");
        assert_eq!(
            migrate(&[root.join("missing")], &target).unwrap(),
            Migration::None
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn capture_target_accepts_only_entries_inside_captures() {
        let root = tmp("capture-target");
        let captures = root.join("Captures");
        std::fs::create_dir_all(captures.join("sub")).unwrap();
        std::fs::write(captures.join("a.png"), b"png").unwrap();
        std::fs::write(root.join("secret.txt"), b"x").unwrap();

        assert_eq!(capture_target(&captures, "a.png").unwrap(), captures.join("a.png"));
        let abs = captures.join("a.png");
        assert_eq!(capture_target(&captures, abs.to_str().unwrap()).unwrap(), abs);
        assert!(capture_target(&captures, "sub").is_ok());

        for bad in [
            "../secret.txt",
            "sub/../../secret.txt",
            "missing.png",
            "/etc/passwd",
            "\\\\host\\share\\x.exe",
            "//host/share/x",
        ] {
            assert!(capture_target(&captures, bad).is_err(), "{bad} must be refused");
        }
        let outside = root.join("secret.txt");
        assert!(capture_target(&captures, outside.to_str().unwrap()).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("secret.txt"), captures.join("link")).unwrap();
            assert!(capture_target(&captures, "link").is_err(), "symlink out must be refused");
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn legacy_dirs_include_home_default() {
        let dirs = legacy_dirs(Some(Path::new("/home/u")));
        assert_eq!(dirs.last().unwrap(), &PathBuf::from("/home/u/.dkg-mini"));
        assert_eq!(dirs.len(), if cfg!(windows) { 2 } else { 1 });
    }
}
