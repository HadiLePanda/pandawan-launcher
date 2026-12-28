use super::{assert_path_inside, safe_join, PatchError};
use std::fs;
use std::path::{Path, PathBuf};

// Keep backups on the game volume so each move is a rename.
pub(super) struct FileSwap {
    backups: Option<tempfile::TempDir>,
    undo: Vec<(PathBuf, Option<PathBuf>)>,
}

impl FileSwap {
    pub(super) fn new(root: &Path) -> Result<Self, PatchError> {
        Ok(Self {
            backups: Some(
                tempfile::Builder::new()
                    .prefix(".rollback-")
                    .tempdir_in(root)?,
            ),
            undo: Vec::new(),
        })
    }

    pub(super) fn replace(
        &mut self,
        root: &Path,
        relative: &str,
        staged: Option<&Path>,
    ) -> Result<(), PatchError> {
        let target = safe_join(root, relative)?;
        let mut parent = root.to_owned();
        for part in target.strip_prefix(root).unwrap().parent().unwrap() {
            parent.push(part);
            if !parent.try_exists()? {
                if staged.is_none() {
                    return Ok(());
                }
                fs::create_dir(&parent)?;
            }
            assert_path_inside(&parent, root)?;
        }
        let backup = match fs::symlink_metadata(&target) {
            Ok(info) if info.is_file() => {
                let backup = self
                    .backups
                    .as_ref()
                    .unwrap()
                    .path()
                    .join(target.strip_prefix(root).unwrap());
                fs::create_dir_all(backup.parent().unwrap())?;
                fs::rename(&target, &backup)?;
                Some(backup)
            }
            Ok(_) => {
                return Err(PatchError::Other(format!(
                    "Expected a file at {}",
                    target.display()
                )))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        self.undo.push((target.clone(), backup));
        if let Some(source) = staged {
            fs::rename(source, target)?;
        }
        Ok(())
    }

    pub(super) fn commit(mut self) {
        self.undo.clear();
    }
}

impl Drop for FileSwap {
    fn drop(&mut self) {
        for (target, backup) in self.undo.drain(..).rev() {
            let result = match backup {
                Some(saved) => fs::rename(saved, &target),
                None => fs::remove_file(&target),
            };
            if let Err(e) = result {
                if let Some(dir) = self.backups.take() {
                    eprintln!(
                        "Could not restore {}: {e}. Backups at {}",
                        target.display(),
                        dir.keep().display()
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_swap_restores_replacements_and_removals() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in ["old", "obsolete", "save"] {
            fs::write(root.join(name), "original").unwrap();
        }
        {
            let mut swap = FileSwap::new(root).unwrap();
            for name in ["old", "added"] {
                let staged = root.join("incoming");
                fs::write(&staged, "updated").unwrap();
                swap.replace(root, name, Some(&staged)).unwrap();
            }
            swap.replace(root, "obsolete", None).unwrap();
            assert!(swap
                .replace(root, "save", Some(&root.join("missing")))
                .is_err());
        }
        for name in ["old", "obsolete", "save"] {
            assert_eq!(fs::read(root.join(name)).unwrap(), b"original");
        }
        assert!(!root.join("added").exists());
    }
}
