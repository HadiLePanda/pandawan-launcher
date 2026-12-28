use super::{assert_path_inside, safe_join, validate_game_id, GameInstallation, PatchError};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

// Windows does not support fsync on a directory handle.
#[cfg(windows)]
pub(super) fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (from, to) = (wide(from), wide(to));
    // Both buffers are NUL terminated and live until the call returns.
    if unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
pub(super) fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::rename(from, to)?;
    fs::File::open(to.parent().unwrap())?.sync_all()?;
    if from.parent() != to.parent() {
        fs::File::open(from.parent().unwrap())?.sync_all()?;
    }
    Ok(())
}

pub(super) fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let tmp = path.with_extension("json.tmp");
    let mut file = fs::File::create(&tmp)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    drop(file);
    move_file(&tmp, path)
}

#[derive(Serialize, Deserialize)]
struct Change {
    relative: String,
    existed: bool,
    #[serde(skip)]
    staged: Option<PathBuf>,
}

#[derive(Serialize, Deserialize)]
struct Journal {
    root: PathBuf,
    backups: String,
    previous: Option<GameInstallation>,
    changes: Vec<Change>,
}

pub(super) struct FileSwap {
    journal: Journal,
    pending: Option<(PathBuf, String)>,
}

fn target(root: &Path, relative: &str) -> Result<PathBuf, PatchError> {
    let path = safe_join(root, relative)?;
    let mut parent = root.to_owned();
    for part in path.strip_prefix(root).unwrap().parent().unwrap() {
        parent.push(part);
        if parent.try_exists()? {
            assert_path_inside(&parent, root)?;
        }
    }
    Ok(path)
}

fn journal_path(data: &Path, id: &str) -> PathBuf {
    data.join("pending-updates").join(format!("{id}.json"))
}

impl FileSwap {
    pub(super) fn new(root: &Path) -> Result<Self, PatchError> {
        let dir = tempfile::Builder::new()
            .prefix(".rollback-")
            .tempdir_in(root)?
            .keep();
        Ok(Self {
            journal: Journal {
                root: root.to_owned(),
                backups: dir.file_name().unwrap().to_string_lossy().into_owned(),
                changes: Vec::new(),
                previous: None,
            },
            pending: None,
        })
    }

    pub(super) fn replace(
        &mut self,
        relative: &str,
        staged: Option<&Path>,
    ) -> Result<(), PatchError> {
        let path = target(&self.journal.root, relative)?;
        let existed = match fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_file() => true,
            Ok(_) => {
                return Err(PatchError::Other(format!(
                    "Expected a file at {}",
                    path.display()
                )))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        };
        if existed || staged.is_some() {
            self.journal.changes.push(Change {
                relative: relative.into(),
                existed,
                staged: staged.map(Path::to_owned),
            });
        }
        Ok(())
    }

    pub(super) fn apply(
        &mut self,
        data: &Path,
        id: &str,
        previous: Option<GameInstallation>,
    ) -> Result<(), PatchError> {
        let path = journal_path(data, id);
        fs::create_dir_all(path.parent().unwrap())?;
        #[cfg(not(windows))]
        for dir in [data, &self.journal.root] {
            fs::File::open(dir)?.sync_all()?;
        }
        self.journal.previous = previous;
        // The full undo plan must reach disk before any installed file moves.
        write_atomic(&path, &serde_json::to_vec(&self.journal)?)?;
        self.pending = Some((data.to_owned(), id.to_owned()));
        let root = &self.journal.root;
        let backups = root.join(&self.journal.backups);
        for (i, change) in self.journal.changes.iter().enumerate() {
            let dest = target(root, &change.relative)?;
            if change.existed {
                move_file(&dest, &backups.join(i.to_string()))?;
            }
            if let Some(source) = &change.staged {
                fs::create_dir_all(dest.parent().unwrap())?;
                fs::OpenOptions::new()
                    .write(true)
                    .open(source)?
                    .sync_all()?;
                move_file(source, &dest)?;
            }
        }
        Ok(())
    }

    pub(super) fn commit(mut self) -> Result<(), PatchError> {
        let (data, id) = self.pending.as_ref().unwrap();
        finish(&journal_path(data, id), &self.journal)?;
        self.pending = None;
        Ok(())
    }
}

fn finish(path: &Path, journal: &Journal) -> Result<(), PatchError> {
    // A retired journal must never be replayed after backups are discarded.
    let done = path.with_extension("done");
    move_file(path, &done)?;
    let dir = journal.root.join(&journal.backups);
    for i in 0..journal.changes.len() {
        let _ = fs::remove_file(dir.join(i.to_string()));
    }
    let _ = fs::remove_dir(dir);
    let _ = fs::remove_file(done);
    Ok(())
}

impl Drop for FileSwap {
    fn drop(&mut self) {
        if let Some((data, id)) = &self.pending {
            if let Err(err) = recover(data, &self.journal.root, id) {
                eprintln!("Recovery pending for {id}: {err}");
            }
        } else {
            let _ = fs::remove_dir(self.journal.root.join(&self.journal.backups));
        }
    }
}

pub(crate) fn recover(data: &Path, root: &Path, id: &str) -> Result<(), PatchError> {
    validate_game_id(id)?;
    let path = journal_path(data, id);
    if !path.try_exists()? {
        return Ok(());
    }
    let journal: Journal = serde_json::from_slice(&fs::read(&path)?)?;
    if journal.root != root
        || !journal.backups.starts_with(".rollback-")
        || journal.backups.contains(['/', '\\', ':'])
        || journal
            .previous
            .as_ref()
            .is_some_and(|old| old.game_id != id)
    {
        return Err(PatchError::Other(format!(
            "Invalid recovery journal for {id}"
        )));
    }
    assert_path_inside(
        root,
        root.parent()
            .ok_or_else(|| PatchError::PathNotAllowed(root.display().to_string()))?,
    )?;
    let backups = root.join(&journal.backups);
    assert_path_inside(&backups, root)?;
    for (i, change) in journal.changes.iter().enumerate().rev() {
        let dest = target(root, &change.relative)?;
        let saved = backups.join(i.to_string());
        if change.existed {
            // Missing backup means either the move never happened or recovery already restored it.
            if saved.try_exists()? {
                move_file(&saved, &dest)?;
            } else if !dest.try_exists()? {
                return Err(PatchError::Other(format!(
                    "Missing backup for {}",
                    dest.display()
                )));
            }
        } else if dest.try_exists()? {
            fs::remove_file(dest)?;
        }
    }
    let record = data.join("installations").join(format!("{id}.json"));
    if let Some(old) = &journal.previous {
        let bytes = serde_json::to_vec_pretty(old)?;
        if fs::read(&record).ok().as_deref() != Some(&bytes) {
            super::save_installation(data, old)?;
        }
    } else if record.try_exists()? {
        fs::remove_file(record)?;
    }
    finish(&path, &journal)
}

pub(crate) fn recover_pending(data: &Path, games: &Path) -> Result<(), PatchError> {
    let dir = data.join("pending-updates");
    if !dir.try_exists()? {
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if path.extension().is_some_and(|ext| ext == "json") {
            if let Some(id) = path.file_stem().and_then(|s| s.to_str()) {
                if let Err(err) = recover(data, &games.join(id), id) {
                    eprintln!("Recovery pending for {id}: {err}");
                }
            }
        }
    }
    Ok(())
}
