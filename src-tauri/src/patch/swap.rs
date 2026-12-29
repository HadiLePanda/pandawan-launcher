use super::{assert_path_inside, safe_join, validate_game_id, GameInstallation, PatchError};
use crate::persistence::{move_file, write_atomic};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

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
    // Separate markers keep a later update from overwriting a pending cleanup.
    let id = path.file_stem().unwrap().to_string_lossy();
    let done = path.with_file_name(format!("{id}+{}.done", journal.backups));
    move_file(path, &done)?;
    if let Err(err) = clean_retired(&done, journal) {
        eprintln!("Backup cleanup pending for {id}: {err}");
    }
    Ok(())
}

fn clean_retired(done: &Path, journal: &Journal) -> Result<(), PatchError> {
    let dir = journal.root.join(&journal.backups);
    if dir.try_exists()? {
        if !fs::symlink_metadata(&dir)?.is_dir()
            || dir.canonicalize()? != journal.root.canonicalize()?.join(&journal.backups)
        {
            return Err(PatchError::PathNotAllowed(dir.display().to_string()));
        }
        for (i, change) in journal.changes.iter().enumerate() {
            if change.existed {
                let saved = dir.join(i.to_string());
                if saved.try_exists()? {
                    fs::remove_file(saved)?;
                }
            }
        }
        // Leave unrelated files in place and retain the marker if removal fails.
        fs::remove_dir(dir)?;
    }
    fs::remove_file(done)?;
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

fn read_journal(path: &Path, root: &Path, id: &str) -> Result<Journal, PatchError> {
    let journal: Journal = serde_json::from_slice(&fs::read(path)?)?;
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
    Ok(journal)
}

pub(crate) fn recover(data: &Path, root: &Path, id: &str) -> Result<(), PatchError> {
    validate_game_id(id)?;
    let path = journal_path(data, id);
    if !path.try_exists()? {
        return Ok(());
    }
    let journal = read_journal(&path, root, id)?;
    let backups = root.join(&journal.backups);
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
        // HashMap order can change when the journal is read after a restart.
        let current = fs::read(&record)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<GameInstallation>(&bytes).ok());
        if current.as_ref() != Some(old) {
            super::save_installation(data, old)?;
        }
    } else if record.try_exists()? {
        fs::remove_file(record)?;
    }
    finish(&path, &journal)
}

fn retry_cleanup(path: &Path, games: &Path, stem: &str) -> Result<(), PatchError> {
    // Older launchers used <id>.done without the backup directory suffix.
    let (id, suffix) = stem.split_once('+').unwrap_or((stem, ""));
    validate_game_id(id)?;
    let journal = read_journal(path, &games.join(id), id)?;
    if !suffix.is_empty() && suffix != journal.backups {
        return Err(PatchError::Other(format!(
            "Invalid cleanup marker for {id}"
        )));
    }
    clean_retired(path, &journal)
}

pub(crate) fn recover_pending(data: &Path, games: &Path) -> Result<(), PatchError> {
    let dir = data.join("pending-updates");
    if !dir.try_exists()? {
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        let result = match path.extension().and_then(|s| s.to_str()) {
            Some("json") => recover(data, &games.join(stem), stem),
            Some("done") => retry_cleanup(&path, games, stem),
            _ => continue,
        };
        if let Err(err) = result {
            eprintln!("Recovery pending for {stem}: {err}");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_retries_cleanup_without_rolling_back_a_committed_update() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path();
        let root = data.join("demo");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("game"), "old").unwrap();
        let staged = data.join("staged");
        fs::write(&staged, "new").unwrap();
        let mut swap = FileSwap::new(&root).unwrap();
        swap.replace("game", Some(&staged)).unwrap();
        swap.apply(data, "demo", None).unwrap();
        let backups = root.join(&swap.journal.backups);
        let blocker = backups.join("unrelated");
        fs::write(&blocker, "keep").unwrap();
        swap.commit().unwrap();
        recover_pending(data, data).unwrap();
        assert!(blocker.exists());
        assert_eq!(fs::read(root.join("game")).unwrap(), b"new");
        fs::remove_file(blocker).unwrap();
        recover_pending(data, data).unwrap();
        assert!(!backups.exists());
        assert_eq!(
            fs::read_dir(data.join("pending-updates")).unwrap().count(),
            0
        );
        assert_eq!(fs::read(root.join("game")).unwrap(), b"new");
    }

    #[test]
    fn retired_journal_must_match_the_game_before_deleting_backups() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path();
        let root = data.join("demo");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("obsolete"), "old").unwrap();
        let mut swap = FileSwap::new(&root).unwrap();
        swap.replace("obsolete", None).unwrap();
        swap.apply(data, "demo", None).unwrap();
        let backup = root.join(&swap.journal.backups).join("0");
        let pending = journal_path(data, "demo");
        let wrong = journal_path(data, "other").with_extension("done");
        fs::rename(&pending, &wrong).unwrap();
        swap.pending = None;
        recover_pending(data, data).unwrap();
        assert!(backup.exists() && wrong.exists());
        fs::rename(wrong, pending.with_extension("done")).unwrap();
        recover_pending(data, data).unwrap();
        assert!(!backup.exists());
        assert!(!root.join("obsolete").exists());
    }
}
