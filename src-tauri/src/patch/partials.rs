use super::PatchError;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

pub(super) fn directory(parent: &Path, game: &str) -> Result<PathBuf, PatchError> {
    let dir = parent.join(format!("{game}.partial files"));
    match fs::symlink_metadata(&dir) {
        Ok(meta) => {
            #[cfg(windows)]
            let linked = {
                use std::os::windows::fs::MetadataExt;
                meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
            };
            #[cfg(not(windows))]
            let linked = meta.is_symlink();
            if linked || !meta.is_dir() {
                return Err(PatchError::PathNotAllowed(dir.display().to_string()));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    Ok(dir)
}

// Never recurse or remove unknown files from a user-selected games folder.
pub(super) fn prune(dir: &Path, keep: &HashSet<&Path>) -> std::io::Result<()> {
    if !dir.try_exists()? {
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let bytes = name.to_str().unwrap_or_default().as_bytes();
        if bytes.len() == 64
            && bytes
                .iter()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
            && entry.file_type()?.is_file()
            && !keep.contains(entry.path().as_path())
        {
            fs::remove_file(entry.path())?;
        }
    }
    Ok(())
}

pub(crate) fn discard(parent: &Path, game: &str) -> Result<(), PatchError> {
    let dir = directory(parent, game)?;
    prune(&dir, &HashSet::new())?;
    let _ = fs::remove_dir(dir);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_active_files_and_never_recurses() {
        let root = tempfile::tempdir().unwrap();
        let dir = directory(root.path(), "demo").unwrap();
        fs::create_dir(&dir).unwrap();
        let stale = dir.join("a".repeat(64));
        let active = dir.join("b".repeat(64));
        let other = dir.join("notes.txt");
        let nested = dir.join("c".repeat(64));
        fs::create_dir(&nested).unwrap();
        for path in [&stale, &active, &other] {
            fs::write(path, b"data").unwrap();
        }
        prune(&dir, &HashSet::from([active.as_path()])).unwrap();
        assert!(!stale.exists());
        assert!(active.exists());
        discard(root.path(), "demo").unwrap();
        assert!(!active.exists());
        assert!(other.exists() && nested.is_dir());
        discard(root.path(), "absent").unwrap();
    }
}
