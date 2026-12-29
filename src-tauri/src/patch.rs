use crate::download::{DownloadError, DownloadManager, FileDownloadTask};
use crate::path_utils::{assert_path_inside, safe_join, validate_download_url, validate_game_id};
use crate::types::{
    DownloadEvent, FileCheck, FileEntry, GameInstallation, GameManifest, LauncherError,
    PatchProgress, PatchState, PatchStatus, VerifyProgress,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use specta::Type;
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::ipc::Channel;
use tokio::io::{AsyncReadExt, BufReader};
use tokio::sync::{Mutex, RwLock};
mod partials;
pub(crate) use partials::discard as discard_partials;
mod swap;
use swap::FileSwap;
pub(crate) use swap::{recover, recover_pending};

pub struct PatchManager {
    download_manager: RwLock<DownloadManager>,
    state: Arc<Mutex<PatchStatus>>,
}

impl PatchManager {
    /// Build the manager, or report why there is none: the download manager owns
    /// the HTTP client, and that is the one part of this that can fail.
    pub fn new(max_concurrent: usize, speed_limit: Option<u64>) -> Result<Self, LauncherError> {
        Ok(Self {
            download_manager: RwLock::new(DownloadManager::new(max_concurrent, speed_limit)?),
            state: Arc::new(Mutex::new(PatchStatus {
                game_id: String::new(),
                current_version: String::new(),
                target_version: String::new(),
                status: PatchState::Idle,
                progress: PatchProgress::default(),
            })),
        })
    }

    pub async fn check_for_updates(
        &self,
        manifest: &GameManifest,
        install_path: &Path,
    ) -> Result<Vec<FileEntry>, PatchError> {
        let mut files_to_update = Vec::new();
        let mut destinations = HashSet::new();

        for file_entry in &manifest.files {
            let file_path = safe_join(install_path, &file_entry.path)?;

            if !destinations.insert(file_path.clone()) {
                return Err(PatchError::Other(format!(
                    "Duplicate file {}",
                    file_entry.path
                )));
            }
            if !file_path.exists() {
                files_to_update.push(file_entry.clone());
                continue;
            }

            match compute_file_hash(&file_path).await {
                Ok(hash) => {
                    if hash != file_entry.hash {
                        files_to_update.push(file_entry.clone());
                    }
                }
                Err(_) => {
                    files_to_update.push(file_entry.clone());
                }
            }
        }

        Ok(files_to_update)
    }

    fn build_installation(
        manifest: &GameManifest,
        install_path: &Path,
        previous: Option<&GameInstallation>,
    ) -> Result<GameInstallation, PatchError> {
        // Reject traversal/absolute executable paths coming from a manifest.
        let executable = crate::path_utils::sanitize_relative_path(&manifest.executable)?
            .to_string_lossy()
            .replace('\\', "/");

        // Guard against an empty channel in a hand-edited manifest: an empty
        // string would never equal `stable` in `needs_update` and would force a
        // re-sync on every launch.
        let channel = if manifest.channel.is_empty() {
            crate::types::DEFAULT_CHANNEL.to_string()
        } else {
            manifest.channel.clone()
        };

        Ok(GameInstallation {
            game_id: manifest.game_id.clone(),
            installed_version: manifest.version.clone(),
            installed_build: manifest.build_number,
            channel,
            install_path: install_path.to_path_buf(),
            installed_files: manifest
                .files
                .iter()
                .map(|f| (f.path.replace('\\', "/"), f.hash.clone()))
                .collect(),
            installed_at: previous
                .map(|p| p.installed_at)
                .unwrap_or_else(chrono::Utc::now),
            last_played: previous.and_then(|p| p.last_played),
            total_playtime_seconds: previous.map(|p| p.total_playtime_seconds).unwrap_or(0),
            executable,
        })
    }

    pub async fn patch_game(
        &self,
        manifest: GameManifest,
        install_path: PathBuf,
        app_data_dir: &Path,
        base_url: String,
        on_event: Channel<DownloadEvent>,
    ) -> Result<GameInstallation, PatchError> {
        {
            let mut state = self.state.lock().await;
            state.game_id = manifest.game_id.clone();
            state.current_version = "none".to_string();
            state.target_version = manifest.version.clone();
            state.status = PatchState::Checking;
            state.progress = PatchProgress::default();
        }

        self.download_manager.read().await.reset_cancel();
        validate_game_id(&manifest.game_id)?;

        manifest
            .validate()
            .map_err(|e| PatchError::Other(format!("invalid manifest: {}", e)))?;

        // Ensure base_url behaves as a directory when joining file URLs
        let base_url = if base_url.ends_with('/') {
            base_url
        } else {
            format!("{}/", base_url)
        };

        fs::create_dir_all(&install_path)?;

        recover(app_data_dir, &install_path, &manifest.game_id)?;
        let files_to_update = self.check_for_updates(&manifest, &install_path).await?;

        let previous = load_installation(app_data_dir, &manifest.game_id)?;
        let mut installation =
            Self::build_installation(&manifest, &install_path, previous.as_ref())?;
        let parent = install_path
            .parent()
            .ok_or_else(|| PatchError::PathNotAllowed(install_path.display().to_string()))?;
        let staging = partials::directory(parent, &manifest.game_id)?;
        fs::create_dir_all(&staging)?;
        assert_path_inside(&staging, parent)?;
        let mut replacements = Vec::new();

        let base = reqwest::Url::parse(&base_url)
            .map_err(|e| PatchError::Other(format!("Invalid base URL '{}': {}", base_url, e)))?;
        let mut download_tasks = Vec::new();
        let mut required = 0_u64;
        let mut total = 0_u64;
        for file in &files_to_update {
            let relative_url = validate_download_url(&base_url, &file.url)?;
            let url = base
                .join(&relative_url)
                .map_err(|e| PatchError::Other(format!("Invalid file URL '{}': {}", file.url, e)))?
                .to_string();

            // A partial belongs to one target and one expected payload.
            let key = Sha256::digest(format!("{}:{}", file.hash, file.path).as_bytes());
            let dest_path = staging.join(format!("{key:x}"));
            replacements.push((&file.path, dest_path.clone()));
            let existing = match fs::symlink_metadata(&dest_path) {
                Ok(meta) if !meta.is_file() => {
                    return Err(PatchError::PathNotAllowed(dest_path.display().to_string()))
                }
                Ok(meta) if meta.len() < file.size => meta.len(),
                Ok(meta) => {
                    if meta.len() == file.size && compute_file_hash(&dest_path).await? == file.hash
                    {
                        continue;
                    }
                    fs::remove_file(&dest_path)?;
                    0
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => 0,
                Err(e) => return Err(e.into()),
            };
            total = total
                .checked_add(file.size)
                .ok_or_else(|| PatchError::Other("Download size overflow".into()))?;
            required += file.size.saturating_sub(existing);
            download_tasks.push(FileDownloadTask {
                url,
                dest_path,
                expected_hash: Some(file.hash.clone()),
                size: file.size,
            });
        }

        let keep = replacements
            .iter()
            .map(|(_, path)| path.as_path())
            .collect();
        partials::prune(&staging, &keep)?;
        if required > 0 {
            let available = fs4::available_space(&staging)?;
            if required > available {
                self.state.lock().await.status = PatchState::Error;
                return Err(PatchError::Other(format!(
                    "Insufficient disk space in {}. Need {required} bytes, {available} available.",
                    parent.display()
                )));
            }
        }
        {
            let mut state = self.state.lock().await;
            state.status = PatchState::Downloading;
            state.progress.total_files = download_tasks.len();
            state.progress.total_bytes = total;
        }
        let total_files = download_tasks.len();
        let dm = self.download_manager.read().await;
        dm.download_files(download_tasks, on_event.clone()).await?;
        let mut state = self.state.lock().await;
        if dm.is_cancelled() {
            return Err(DownloadError::Cancelled.into());
        }
        state.status = PatchState::Installing;
        // No await between the first rename and the record write.
        let mut swap = FileSwap::new(&install_path)?;
        let previous_files = previous
            .as_ref()
            .filter(|old| old.install_path == install_path)
            .map(|old| old.installed_files.keys().cloned().collect());
        Self::cleanup_orphaned_files(&manifest, previous_files.as_ref(), &mut swap)?;
        for (relative, staged) in replacements {
            swap.replace(relative, Some(&staged))?;
        }
        swap.apply(app_data_dir, &manifest.game_id, previous)?;
        save_installation_keeping_playtime(app_data_dir, &mut installation)?;
        swap.commit()?;
        let _ = fs::remove_dir(staging);
        state.progress.completed_files = total_files;
        state.progress.downloaded_bytes = state.progress.total_bytes;
        state.status = PatchState::Complete;
        let _ = on_event.send(DownloadEvent::Complete {
            completed_files: total_files,
            total_files,
        });
        Ok(installation)
    }

    pub async fn verify_installation(
        &self,
        manifest: &GameManifest,
        install_path: &Path,
        on_event: Option<&Channel<VerifyProgress>>,
    ) -> Result<VerificationResult, PatchError> {
        let mut valid_files = 0;
        let mut invalid_files = Vec::new();
        let mut missing_files = Vec::new();
        let total = manifest.files.len();

        for (index, file_entry) in manifest.files.iter().enumerate() {
            let file_path = safe_join(install_path, &file_entry.path)?;

            let (state, _) = if !file_path.exists() {
                missing_files.push(file_entry.path.clone());
                (FileCheck::Missing, false)
            } else {
                match compute_file_hash(&file_path).await {
                    Ok(hash) if hash == file_entry.hash => {
                        valid_files += 1;
                        (FileCheck::Valid, true)
                    }
                    Ok(_) => {
                        invalid_files.push(file_entry.path.clone());
                        (FileCheck::Invalid, false)
                    }
                    Err(_) => {
                        invalid_files.push(file_entry.path.clone());
                        (FileCheck::Invalid, false)
                    }
                }
            };

            if let Some(channel) = on_event {
                let _ = channel.send(VerifyProgress {
                    path: file_entry.path.clone(),
                    state,
                    checked: index + 1,
                    total,
                    valid: valid_files,
                    invalid: invalid_files.len(),
                    missing: missing_files.len(),
                });
            }
        }

        let is_valid = invalid_files.is_empty() && missing_files.is_empty();

        Ok(VerificationResult {
            valid_files,
            invalid_files,
            missing_files,
            is_valid,
        })
    }

    /// Remove files from the previous manifest that are no longer in the new manifest.
    /// If no previous manifest is provided, cleanup is skipped to avoid deleting user files.
    fn cleanup_orphaned_files(
        manifest: &GameManifest,
        previous_files: Option<&HashSet<String>>,
        swap: &mut FileSwap,
    ) -> Result<(), PatchError> {
        let Some(previous_files) = previous_files else {
            return Ok(());
        };

        let manifest_paths: HashSet<String> = manifest
            .files
            .iter()
            .map(|f| f.path.replace('\\', "/"))
            .collect();

        for relative_path in previous_files {
            let normalized_path = relative_path.replace('\\', "/");
            if manifest_paths.contains(&normalized_path) {
                continue;
            }
            swap.replace(&normalized_path, None)?;
        }
        Ok(())
    }

    pub async fn cancel(&self) {
        self.download_manager.read().await.cancel();
    }

    /// Apply new download limits without disturbing work in flight.
    ///
    /// The limits live on the download manager rather than being passed per
    /// call so a saved setting has exactly one place to take effect. A download
    /// already running keeps the limits it started with: its batch has taken
    /// the permits and swapping the limiter mid-transfer would report a rate
    /// that is not the one being applied.
    pub async fn reconfigure(&self, max_concurrent: usize, speed_limit: Option<u64>) {
        self.download_manager
            .write()
            .await
            .set_limits(max_concurrent, speed_limit);
    }

    pub async fn get_status(&self) -> PatchStatus {
        self.state.lock().await.clone()
    }
}

pub async fn compute_file_hash(path: &Path) -> Result<String, PatchError> {
    let file = tokio::fs::File::open(path).await?;
    let mut reader = BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 8192];

    loop {
        let n = reader.read(&mut buffer).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }

    Ok(hex::encode(hasher.finalize()))
}

pub fn compute_file_hash_sync(path: &Path) -> Result<String, PatchError> {
    let file = fs::File::open(path)?;
    let mut reader = std::io::BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 8192];

    loop {
        let n = reader.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        hasher.update(&buffer[..n]);
    }

    Ok(hex::encode(hasher.finalize()))
}

#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct VerificationResult {
    #[specta(type = u32)]
    pub valid_files: usize,
    pub invalid_files: Vec<String>,
    pub missing_files: Vec<String>,
    pub is_valid: bool,
}

impl VerificationResult {
    pub fn total_files(&self) -> usize {
        self.valid_files + self.invalid_files.len() + self.missing_files.len()
    }

    pub fn problematic_count(&self) -> usize {
        self.invalid_files.len() + self.missing_files.len()
    }

    pub fn summary(&self) -> String {
        if self.is_valid {
            format!("All {} files verified successfully", self.valid_files)
        } else {
            format!(
                "Verification failed: {} valid, {} invalid, {} missing",
                self.valid_files,
                self.invalid_files.len(),
                self.missing_files.len()
            )
        }
    }

    pub fn is_file_problematic(&self, file_path: &str) -> bool {
        self.invalid_files.contains(&file_path.to_string())
            || self.missing_files.contains(&file_path.to_string())
    }
}

#[derive(Debug, thiserror::Error)]
pub enum PatchError {
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),

    #[error("Download error: {0}")]
    Download(#[from] DownloadError),

    #[error("Serialization error: {0}")]
    Serialization(#[from] serde_json::Error),

    #[error("Path not allowed: {0}")]
    PathNotAllowed(String),

    #[error("{0}")]
    Other(String),
}

impl From<crate::path_utils::PathError> for PatchError {
    fn from(err: crate::path_utils::PathError) -> Self {
        PatchError::PathNotAllowed(err.to_string())
    }
}

impl From<PatchError> for LauncherError {
    fn from(err: PatchError) -> Self {
        match err {
            PatchError::Io(e) => LauncherError::Io(e.to_string()),
            PatchError::Download(e) => e.into(),
            PatchError::Serialization(e) => LauncherError::ManifestParse(e.to_string()),
            PatchError::PathNotAllowed(path) => LauncherError::PathNotAllowed { path },
            PatchError::Other(s) => LauncherError::Other(s),
        }
    }
}

/// Serializes the read-modify-write of an installation record.
///
/// save_installation is atomic against a crash but not against another writer, and
/// two writers read-modify-write this file. tokio::sync::Mutex is already imported
/// under that name, so this one is spelled in full.
static INSTALLATION_WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Poisoning means a previous holder panicked mid-write. The file was written
/// atomically, so the record on disk is intact and refusing every later write
/// would be worse than continuing.
fn lock_installation_write() -> std::sync::MutexGuard<'static, ()> {
    INSTALLATION_WRITE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn save_installation(
    app_data_dir: &Path,
    installation: &GameInstallation,
) -> Result<(), PatchError> {
    validate_game_id(&installation.game_id)?;

    let installs_dir = app_data_dir.join("installations");
    fs::create_dir_all(&installs_dir)?;

    let file_path = installs_dir.join(format!("{}.json", installation.game_id));
    let json = serde_json::to_string_pretty(installation)?;

    crate::persistence::write_atomic(&file_path, json.as_bytes())?;
    Ok(())
}

/// Write a record built before a download, keeping any playtime recorded since.
///
/// patch_game reads the record, downloads for as long as the build takes, and only
/// then writes the record it read at the start. A session that ended in that window
/// is on disk but not in the snapshot, so writing the snapshot alone silently drops
/// it. Playtime only ever grows, so the larger of the two totals is the true one and
/// `last_played` moves forward with it.
pub fn save_installation_keeping_playtime(
    app_data_dir: &Path,
    installation: &mut GameInstallation,
) -> Result<(), PatchError> {
    let _guard = lock_installation_write();

    if let Some(stored) = load_installation(app_data_dir, &installation.game_id)? {
        if stored.total_playtime_seconds > installation.total_playtime_seconds {
            installation.total_playtime_seconds = stored.total_playtime_seconds;
        }
        if stored.last_played > installation.last_played {
            installation.last_played = stored.last_played;
        }
    }

    save_installation(app_data_dir, installation)
}

pub fn load_installation(
    app_data_dir: &Path,
    game_id: &str,
) -> Result<Option<GameInstallation>, PatchError> {
    validate_game_id(game_id)?;

    let file_path = app_data_dir
        .join("installations")
        .join(format!("{}.json", game_id));

    if !file_path.exists() {
        return Ok(None);
    }

    let json = fs::read_to_string(file_path)?;
    let installation = serde_json::from_str(&json)?;

    Ok(Some(installation))
}

/// Record a play session for an installed game: adds `duration_seconds` to the
/// accumulated playtime, sets `last_played` to now, and saves the record.
/// Returns the updated installation.
pub fn record_playtime(
    app_data_dir: &Path,
    game_id: &str,
    duration_seconds: u64,
) -> Result<GameInstallation, PatchError> {
    let _guard = lock_installation_write();

    let mut installation = load_installation(app_data_dir, game_id)?
        .ok_or_else(|| PatchError::Other(format!("Game '{}' is not installed", game_id)))?;

    installation.total_playtime_seconds = installation
        .total_playtime_seconds
        .saturating_add(duration_seconds);
    installation.last_played = Some(chrono::Utc::now());

    save_installation(app_data_dir, &installation)?;

    Ok(installation)
}

pub fn list_installations(app_data_dir: &Path) -> Result<Vec<GameInstallation>, PatchError> {
    let installs_dir = app_data_dir.join("installations");

    if !installs_dir.exists() {
        return Ok(Vec::new());
    }

    let mut installations = Vec::new();

    for entry in fs::read_dir(installs_dir)? {
        let entry = entry?;
        let path = entry.path();

        if path.extension().map(|e| e == "json").unwrap_or(false) {
            let json = fs::read_to_string(&path)?;
            if let Ok(installation) = serde_json::from_str(&json) {
                installations.push(installation);
            }
        }
    }

    Ok(installations)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    // =========================================================================
    // compute_file_hash Tests
    // =========================================================================

    #[test]
    fn test_compute_file_hash_sync_success() {
        let temp_dir = tempfile::tempdir().unwrap();
        let file_path = temp_dir.path().join("test.txt");

        let content = b"Hello, World!";
        fs::write(&file_path, content).unwrap();

        let hash = compute_file_hash_sync(&file_path).unwrap();

        // SHA256 of "Hello, World!" is known
        assert_eq!(hash.len(), 64); // Hex encoded SHA256

        // Same content should produce same hash
        let hash2 = compute_file_hash_sync(&file_path).unwrap();
        assert_eq!(hash, hash2);
    }

    #[tokio::test]
    async fn test_compute_file_hash_async_success() {
        let temp_dir = tempfile::tempdir().unwrap();
        let file_path = temp_dir.path().join("test.txt");

        let content = b"Hello, World!";
        fs::write(&file_path, content).unwrap();

        let hash = compute_file_hash(&file_path).await.unwrap();

        // Async and sync should produce same result
        let hash_sync = compute_file_hash_sync(&file_path).unwrap();
        assert_eq!(hash, hash_sync);
    }

    #[tokio::test]
    async fn test_compute_file_hash_matches_sync_on_large_file() {
        let temp_dir = tempfile::tempdir().unwrap();
        let file_path = temp_dir.path().join("large.bin");

        let content: Vec<u8> = (0..4_000_000).map(|i| (i % 256) as u8).collect();
        fs::write(&file_path, &content).unwrap();

        let sync_hash = compute_file_hash_sync(&file_path).unwrap();
        let async_hash = compute_file_hash(&file_path).await.unwrap();

        assert_eq!(async_hash, sync_hash);
        assert_eq!(async_hash.len(), 64);
    }

    #[test]
    fn test_compute_file_hash_different_content() {
        let temp_dir = tempfile::tempdir().unwrap();
        let file1 = temp_dir.path().join("file1.txt");
        let file2 = temp_dir.path().join("file2.txt");

        fs::write(&file1, b"content A").unwrap();
        fs::write(&file2, b"content B").unwrap();

        let hash1 = compute_file_hash_sync(&file1).unwrap();
        let hash2 = compute_file_hash_sync(&file2).unwrap();

        assert_ne!(hash1, hash2);
    }

    #[test]
    fn test_compute_file_hash_nonexistent_file() {
        let temp_dir = tempfile::tempdir().unwrap();
        let file_path = temp_dir.path().join("does_not_exist.txt");

        let result = compute_file_hash_sync(&file_path);
        assert!(result.is_err());
    }

    #[test]
    fn test_compute_file_hash_empty_file() {
        let temp_dir = tempfile::tempdir().unwrap();
        let file_path = temp_dir.path().join("empty.txt");

        fs::write(&file_path, b"").unwrap();

        let hash = compute_file_hash_sync(&file_path).unwrap();

        // SHA256 of empty file
        assert_eq!(
            hash,
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    // =========================================================================
    // VerificationResult Tests
    // =========================================================================

    #[test]
    fn test_verification_result_total_files() {
        let result = VerificationResult {
            valid_files: 5,
            invalid_files: vec!["file1.txt".to_string(), "file2.txt".to_string()],
            missing_files: vec!["file3.txt".to_string()],
            is_valid: false,
        };

        assert_eq!(result.total_files(), 8);
    }

    #[test]
    fn test_verification_result_problematic_count() {
        let result = VerificationResult {
            valid_files: 5,
            invalid_files: vec!["file1.txt".to_string()],
            missing_files: vec!["file2.txt".to_string(), "file3.txt".to_string()],
            is_valid: false,
        };

        assert_eq!(result.problematic_count(), 3);
    }

    #[test]
    fn test_verification_result_summary_valid() {
        let result = VerificationResult {
            valid_files: 10,
            invalid_files: vec![],
            missing_files: vec![],
            is_valid: true,
        };

        assert_eq!(result.summary(), "All 10 files verified successfully");
    }

    #[test]
    fn test_verification_result_summary_invalid() {
        let result = VerificationResult {
            valid_files: 7,
            invalid_files: vec!["bad1.txt".to_string(), "bad2.txt".to_string()],
            missing_files: vec!["missing.txt".to_string()],
            is_valid: false,
        };

        assert_eq!(
            result.summary(),
            "Verification failed: 7 valid, 2 invalid, 1 missing"
        );
    }

    #[test]
    fn test_verification_result_is_file_problematic() {
        let result = VerificationResult {
            valid_files: 5,
            invalid_files: vec!["invalid.txt".to_string()],
            missing_files: vec!["missing.txt".to_string()],
            is_valid: false,
        };

        assert!(result.is_file_problematic("invalid.txt"));
        assert!(result.is_file_problematic("missing.txt"));
        assert!(!result.is_file_problematic("valid.txt"));
    }

    #[test]
    fn test_verification_result_serialization() {
        let result = VerificationResult {
            valid_files: 8,
            invalid_files: vec!["corrupt.dat".to_string()],
            missing_files: vec!["gone.txt".to_string()],
            is_valid: false,
        };

        let json = serde_json::to_string(&result).unwrap();
        let deserialized: VerificationResult = serde_json::from_str(&json).unwrap();

        assert_eq!(deserialized.valid_files, result.valid_files);
        assert_eq!(deserialized.invalid_files, result.invalid_files);
        assert_eq!(deserialized.is_valid, result.is_valid);
    }

    // =========================================================================
    // save_installation Tests
    // =========================================================================

    #[test]
    fn test_save_installation_creates_directory() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data_dir = temp_dir.path().join("app_data");

        let installation = create_test_installation();

        save_installation(&app_data_dir, &installation).unwrap();

        // Check directory was created
        assert!(app_data_dir.join("installations").exists());

        // Check file was created
        let file_path = app_data_dir.join("installations").join("test-game.json");
        assert!(file_path.exists());
    }

    #[test]
    fn test_save_and_load_installation() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data_dir = temp_dir.path();

        let installation = create_test_installation();

        // Save
        save_installation(app_data_dir, &installation).unwrap();

        // Load
        let loaded = load_installation(app_data_dir, "test-game").unwrap();

        assert!(loaded.is_some());
        let loaded = loaded.unwrap();
        assert_eq!(loaded.game_id, installation.game_id);
        assert_eq!(loaded.installed_version, installation.installed_version);
        assert_eq!(
            loaded.installed_files.len(),
            installation.installed_files.len()
        );
    }

    #[test]
    fn test_load_installation_not_found() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data_dir = temp_dir.path();

        let result = load_installation(app_data_dir, "nonexistent").unwrap();

        assert!(result.is_none());
    }

    #[test]
    fn test_load_installation_invalid_json() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data_dir = temp_dir.path();
        let installs_dir = app_data_dir.join("installations");
        fs::create_dir_all(&installs_dir).unwrap();

        // Write invalid JSON
        let file_path = installs_dir.join("bad-game.json");
        fs::write(&file_path, "not valid json").unwrap();

        let result = load_installation(app_data_dir, "bad-game");
        assert!(result.is_err());
    }

    // =========================================================================
    // list_installations Tests
    // =========================================================================

    #[test]
    fn test_list_installations_empty() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data_dir = temp_dir.path();

        let installations = list_installations(app_data_dir).unwrap();
        assert!(installations.is_empty());
    }

    #[test]
    fn test_list_installations_with_no_installs_dir() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data_dir = temp_dir.path();

        let installations = list_installations(app_data_dir).unwrap();
        assert!(installations.is_empty());
    }

    #[test]
    fn test_list_installations_multiple() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data_dir = temp_dir.path();

        // Create multiple installations
        let mut inst1 = create_test_installation();
        inst1.game_id = "game-1".to_string();

        let mut inst2 = create_test_installation();
        inst2.game_id = "game-2".to_string();

        let mut inst3 = create_test_installation();
        inst3.game_id = "game-3".to_string();

        save_installation(app_data_dir, &inst1).unwrap();
        save_installation(app_data_dir, &inst2).unwrap();
        save_installation(app_data_dir, &inst3).unwrap();

        let installations = list_installations(app_data_dir).unwrap();

        assert_eq!(installations.len(), 3);

        let game_ids: Vec<_> = installations.iter().map(|i| &i.game_id).collect();
        assert!(game_ids.contains(&&"game-1".to_string()));
        assert!(game_ids.contains(&&"game-2".to_string()));
        assert!(game_ids.contains(&&"game-3".to_string()));
    }

    #[test]
    fn test_list_installations_skips_invalid_files() {
        let temp_dir = tempfile::tempdir().unwrap();
        let app_data_dir = temp_dir.path();
        let installs_dir = app_data_dir.join("installations");
        fs::create_dir_all(&installs_dir).unwrap();

        // Create one valid installation
        let installation = create_test_installation();
        save_installation(app_data_dir, &installation).unwrap();

        // Create an invalid JSON file
        fs::write(installs_dir.join("invalid.json"), "not json").unwrap();

        // Create a non-JSON file
        fs::write(installs_dir.join("readme.txt"), "hello").unwrap();

        let installations = list_installations(app_data_dir).unwrap();

        // Should only return the valid one
        assert_eq!(installations.len(), 1);
        assert_eq!(installations[0].game_id, "test-game");
    }

    // =========================================================================
    // PatchManager Tests
    // =========================================================================

    #[tokio::test]
    async fn test_patch_manager_new() {
        let manager = PatchManager::new(4, Some(1024)).expect("the HTTP client builds");
        let status = manager.get_status().await;

        assert_eq!(status.status, PatchState::Idle);
        assert_eq!(status.game_id, "");
    }

    #[tokio::test]
    async fn test_check_for_updates_new_install() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path().join("install");

        let manifest = create_test_manifest();
        let manager = PatchManager::new(4, None).expect("the HTTP client builds");

        let files_to_update = manager
            .check_for_updates(&manifest, &install_path)
            .await
            .unwrap();

        // All files should need updating since directory doesn't exist
        assert_eq!(files_to_update.len(), manifest.files.len());
    }

    #[tokio::test]
    async fn test_check_for_updates_all_valid() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path().join("install");

        // Create files with correct hashes
        fs::create_dir_all(&install_path).unwrap();

        let exe_content = b"game exe";
        let config_content = b"config json";

        let exe_path = install_path.join("game.exe");
        let config_path = install_path.join("data");
        fs::create_dir_all(&config_path).unwrap();
        let config_path = config_path.join("config.json");

        fs::write(&exe_path, exe_content).unwrap();
        fs::write(&config_path, config_content).unwrap();

        // Get actual hashes
        let exe_hash = compute_file_hash_sync(&exe_path).unwrap();
        let config_hash = compute_file_hash_sync(&config_path).unwrap();

        // Create manifest with correct hashes
        let mut manifest = create_test_manifest();
        manifest
            .files
            .retain(|f| f.path == "game.exe" || f.path == "data/config.json");
        manifest.files[0].hash = exe_hash;
        manifest.files[0].size = exe_content.len() as u64;
        manifest.files[1].hash = config_hash;
        manifest.files[1].size = config_content.len() as u64;

        let manager = PatchManager::new(4, None).expect("the HTTP client builds");
        let files_to_update = manager
            .check_for_updates(&manifest, &install_path)
            .await
            .unwrap();

        // No files should need updating
        assert!(files_to_update.is_empty());
    }

    #[tokio::test]
    async fn test_check_for_updates_modified_file() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path().join("install");
        fs::create_dir_all(&install_path).unwrap();

        // Create a file
        let file_path = install_path.join("game.exe");
        fs::write(&file_path, b"original").unwrap();
        let correct_hash = compute_file_hash_sync(&file_path).unwrap();

        // Modify the file
        fs::write(&file_path, b"modified").unwrap();

        // Create manifest with original hash
        let mut manifest = create_test_manifest();
        manifest.files.retain(|f| f.path == "game.exe");
        manifest.files[0].hash = correct_hash;

        let manager = PatchManager::new(4, None).expect("the HTTP client builds");
        let files_to_update = manager
            .check_for_updates(&manifest, &install_path)
            .await
            .unwrap();

        // File should need updating due to hash mismatch
        assert_eq!(files_to_update.len(), 1);
        assert_eq!(files_to_update[0].path, "game.exe");
    }

    #[tokio::test]
    async fn test_verify_installation_all_valid() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path();

        // Create files
        let exe_content = b"game exe";
        let exe_path = install_path.join("game.exe");
        fs::write(&exe_path, exe_content).unwrap();
        let exe_hash = compute_file_hash_sync(&exe_path).unwrap();

        // Create manifest
        let mut manifest = create_test_manifest();
        manifest.files = vec![FileEntry {
            path: "game.exe".to_string(),
            hash: exe_hash,
            size: exe_content.len() as u64,
            url: "game.exe".to_string(),
            compress: None,
        }];

        let manager = PatchManager::new(4, None).expect("the HTTP client builds");
        let result = manager
            .verify_installation(&manifest, install_path, None)
            .await
            .unwrap();

        assert!(result.is_valid);
        assert_eq!(result.valid_files, 1);
        assert!(result.invalid_files.is_empty());
        assert!(result.missing_files.is_empty());
    }

    #[tokio::test]
    async fn test_verify_installation_with_missing() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path();

        // Create only one file
        let exe_content = b"game exe";
        let exe_path = install_path.join("game.exe");
        fs::write(&exe_path, exe_content).unwrap();
        let exe_hash = compute_file_hash_sync(&exe_path).unwrap();

        // Create manifest with two files
        let mut manifest = create_test_manifest();
        manifest.files = vec![
            FileEntry {
                path: "game.exe".to_string(),
                hash: exe_hash,
                size: exe_content.len() as u64,
                url: "game.exe".to_string(),
                compress: None,
            },
            FileEntry {
                path: "missing.dat".to_string(),
                hash: "abc".repeat(16),
                size: 100,
                url: "missing.dat".to_string(),
                compress: None,
            },
        ];

        let manager = PatchManager::new(4, None).expect("the HTTP client builds");
        let result = manager
            .verify_installation(&manifest, install_path, None)
            .await
            .unwrap();

        assert!(!result.is_valid);
        assert_eq!(result.valid_files, 1);
        assert_eq!(result.missing_files.len(), 1);
        assert!(result.missing_files.contains(&"missing.dat".to_string()));
    }

    #[tokio::test]
    async fn test_verify_installation_with_invalid() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path();

        // Create a file with wrong content
        let exe_path = install_path.join("game.exe");
        fs::write(&exe_path, b"wrong content").unwrap();

        // Create manifest with different hash
        let mut manifest = create_test_manifest();
        manifest.files = vec![FileEntry {
            path: "game.exe".to_string(),
            hash: "abc".repeat(16),
            size: 100,
            url: "game.exe".to_string(),
            compress: None,
        }];

        let manager = PatchManager::new(4, None).expect("the HTTP client builds");
        let result = manager
            .verify_installation(&manifest, install_path, None)
            .await
            .unwrap();

        assert!(!result.is_valid);
        assert_eq!(result.valid_files, 0);
        assert_eq!(result.invalid_files.len(), 1);
        assert!(result.invalid_files.contains(&"game.exe".to_string()));
    }

    #[tokio::test]
    async fn test_verify_installation_empty_manifest() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path();

        let mut manifest = create_test_manifest();
        manifest.files = vec![];

        let manager = PatchManager::new(4, None).expect("the HTTP client builds");
        let result = manager
            .verify_installation(&manifest, install_path, None)
            .await
            .unwrap();

        assert!(result.is_valid);
        assert_eq!(result.valid_files, 0);
        assert!(result.invalid_files.is_empty());
        assert!(result.missing_files.is_empty());
    }

    // =========================================================================
    // Orphan Cleanup Tests
    // =========================================================================

    #[test]
    fn test_cleanup_orphaned_files_removes_obsolete_previous_files() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path().join("install");
        fs::create_dir_all(&install_path).unwrap();

        fs::write(install_path.join("old.dat"), "old").unwrap();
        fs::write(install_path.join("keep.dat"), "keep").unwrap();

        let mut previous_files = HashSet::new();
        previous_files.insert("old.dat".to_string());
        previous_files.insert("keep.dat".to_string());

        let manifest = GameManifest {
            game_id: "test-game".to_string(),
            name: "Test Game".to_string(),
            version: "1.0.0".to_string(),
            build_number: 1,
            description: None,
            icon_url: None,
            banner_url: None,
            executable: "game.exe".to_string(),
            files: vec![FileEntry {
                path: "keep.dat".to_string(),
                hash: "abc".repeat(16),
                size: 4,
                url: "keep.dat".to_string(),
                compress: None,
            }],
            channel: "stable".to_string(),

            platforms: None,
            size_bytes: None,
        };

        let mut swap = FileSwap::new(&install_path).unwrap();
        PatchManager::cleanup_orphaned_files(&manifest, Some(&previous_files), &mut swap).unwrap();
        swap.apply(temp_dir.path(), "test-game", None).unwrap();
        swap.commit().unwrap();

        assert!(!install_path.join("old.dat").exists());
        assert!(install_path.join("keep.dat").exists());
    }

    #[test]
    fn test_cleanup_orphaned_files_preserves_user_files_when_no_previous_manifest() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path().join("install");
        let saves_dir = install_path.join("saves");
        fs::create_dir_all(&saves_dir).unwrap();
        fs::write(saves_dir.join("save.sav"), "player data").unwrap();

        let manifest = create_test_manifest();

        let mut swap = FileSwap::new(&install_path).unwrap();
        PatchManager::cleanup_orphaned_files(&manifest, None, &mut swap).unwrap();
        swap.apply(temp_dir.path(), "test-game", None).unwrap();
        swap.commit().unwrap();

        assert!(saves_dir.join("save.sav").exists());
    }

    #[test]
    fn test_cleanup_orphaned_files_normalizes_backslash_paths() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path().join("install");
        let data_dir = install_path.join("data");
        fs::create_dir_all(&data_dir).unwrap();

        fs::write(data_dir.join("config.json"), "config").unwrap();

        let mut previous_files = HashSet::new();
        previous_files.insert("data\\config.json".to_string());

        let manifest = GameManifest {
            game_id: "test-game".to_string(),
            name: "Test Game".to_string(),
            version: "1.0.0".to_string(),
            build_number: 1,
            description: None,
            icon_url: None,
            banner_url: None,
            executable: "game.exe".to_string(),
            files: vec![FileEntry {
                path: "data/config.json".to_string(),
                hash: "def".repeat(16),
                size: 7,
                url: "data/config.json".to_string(),
                compress: None,
            }],
            channel: "stable".to_string(),

            platforms: None,
            size_bytes: None,
        };

        let mut swap = FileSwap::new(&install_path).unwrap();
        PatchManager::cleanup_orphaned_files(&manifest, Some(&previous_files), &mut swap).unwrap();
        swap.apply(temp_dir.path(), "test-game", None).unwrap();
        swap.commit().unwrap();

        assert!(data_dir.join("config.json").exists());
    }

    #[tokio::test]
    async fn test_check_for_updates_rejects_traversal_path() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path().join("install");

        let mut manifest = create_test_manifest();
        manifest.files = vec![FileEntry {
            path: "../secret.txt".to_string(),
            hash: "a".repeat(64),
            size: 100,
            url: "secret.txt".to_string(),
            compress: None,
        }];

        let manager = PatchManager::new(4, None).expect("the HTTP client builds");
        let result = manager.check_for_updates(&manifest, &install_path).await;
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_verify_installation_rejects_traversal_path() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path();

        let mut manifest = create_test_manifest();
        manifest.files = vec![FileEntry {
            path: "../secret.txt".to_string(),
            hash: "a".repeat(64),
            size: 100,
            url: "secret.txt".to_string(),
            compress: None,
        }];

        let manager = PatchManager::new(4, None).expect("the HTTP client builds");
        let result = manager
            .verify_installation(&manifest, install_path, None)
            .await;
        assert!(result.is_err());
    }

    #[test]
    fn test_cleanup_orphaned_files_rejects_traversal_previous_files() {
        let temp_dir = tempfile::tempdir().unwrap();
        let install_path = temp_dir.path().join("install");
        fs::create_dir_all(&install_path).unwrap();

        let mut previous_files = HashSet::new();
        previous_files.insert("../outside.txt".to_string());

        let manifest = create_test_manifest();

        let mut swap = FileSwap::new(&install_path).unwrap();
        let result =
            PatchManager::cleanup_orphaned_files(&manifest, Some(&previous_files), &mut swap);
        assert!(result.is_err());
    }

    // =========================================================================
    // Helper Functions for Tests
    // =========================================================================

    #[tokio::test]
    async fn failed_first_install_preserves_user_files_and_can_be_retried() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path();
        let root = data.join("test-game");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("save"), "keep").unwrap();
        let blocker = data.join("installations/test-game.json.tmp");
        fs::create_dir_all(&blocker).unwrap();

        let mut manifest = create_test_manifest();
        manifest.files.truncate(1);
        manifest.files[0].hash = format!("{:x}", Sha256::digest(b"game"));
        manifest.files[0].size = 4;
        let mut server = mockito::Server::new_async().await;
        let download = server
            .mock("GET", "/game.exe")
            .with_body("game")
            .expect(2)
            .create_async()
            .await;
        let manager = PatchManager::new(1, None).unwrap();
        let install = || {
            manager.patch_game(
                manifest.clone(),
                root.clone(),
                data,
                server.url(),
                Channel::new(|_| Ok(())),
            )
        };

        assert!(install().await.is_err());
        assert!(!root.join("game.exe").exists());
        assert!(!data.join("pending-updates/test-game.json").exists());
        assert!(load_installation(data, "test-game").unwrap().is_none());
        assert_eq!(fs::read(root.join("save")).unwrap(), b"keep");

        fs::remove_dir(blocker).unwrap();
        let installed = install().await.unwrap();
        assert_eq!(
            load_installation(data, "test-game").unwrap(),
            Some(installed)
        );
        assert_eq!(fs::read(root.join("game.exe")).unwrap(), b"game");
        assert_eq!(fs::read(root.join("save")).unwrap(), b"keep");
        download.assert_async().await;
    }

    #[test]
    fn failed_swap_restores_files_without_rewriting_an_unchanged_record() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path();
        let root = data.join("test-game");
        fs::create_dir(&root).unwrap();
        let mut old = create_test_installation();
        old.install_path = root.clone();
        save_installation(data, &old).unwrap();
        let record = data.join("installations/test-game.json");
        let compact = serde_json::to_vec(&old).unwrap();
        fs::write(&record, &compact).unwrap();
        fs::create_dir(record.with_extension("json.tmp")).unwrap();

        fs::write(root.join("game.exe"), "old").unwrap();
        fs::write(root.join("save"), "keep").unwrap();
        let staged = data.join("staged");
        fs::write(&staged, "new").unwrap();
        let mut swap = FileSwap::new(&root).unwrap();
        swap.replace("game.exe", Some(&staged)).unwrap();
        swap.replace("asset", Some(&data.join("missing"))).unwrap();
        assert!(swap.apply(data, "test-game", Some(old)).is_err());
        assert!(!staged.exists());
        drop(swap);

        assert_eq!(fs::read(root.join("game.exe")).unwrap(), b"old");
        assert_eq!(fs::read(root.join("save")).unwrap(), b"keep");
        assert_eq!(fs::read(record).unwrap(), compact);
        assert!(!data.join("pending-updates/test-game.json").exists());
        recover_pending(data, data).unwrap();
        assert_eq!(fs::read_dir(root).unwrap().count(), 2);
    }

    #[test]
    fn restart_restores_interrupted_swap_and_record() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path();
        let root = data.join("test-game");
        fs::create_dir(&root).unwrap();
        let mut old = create_test_installation();
        old.install_path = root.clone();
        old.total_playtime_seconds = 42;
        save_installation(data, &old).unwrap();
        fs::write(root.join("game.exe"), "old").unwrap();
        fs::write(root.join("obsolete"), "original").unwrap();
        let mut swap = FileSwap::new(&root).unwrap();
        swap.replace("obsolete", None).unwrap();
        for name in ["game.exe", "added"] {
            let source = data.join(name);
            fs::write(&source, "new").unwrap();
            swap.replace(name, Some(&source)).unwrap();
        }
        swap.apply(data, "test-game", Some(old)).unwrap();
        std::mem::forget(swap); // Simulate process death without running Drop.
        let mut new = create_test_installation();
        new.installed_build = 2;
        save_installation(data, &new).unwrap();
        assert_eq!(fs::read(root.join("game.exe")).unwrap(), b"new");
        // Interrupt recovery after it removes the new file.
        fs::remove_file(root.join("added")).unwrap();
        for _ in 0..2 {
            recover_pending(data, data).unwrap();
            let record = load_installation(data, "test-game").unwrap().unwrap();
            assert_eq!(
                (record.installed_build, record.total_playtime_seconds),
                (1, 42)
            );
            assert_eq!(fs::read(root.join("game.exe")).unwrap(), b"old");
            assert_eq!(fs::read(root.join("obsolete")).unwrap(), b"original");
            assert!(!root.join("added").exists());
            assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        }
    }

    #[test]
    fn restart_only_removes_uncommitted_installs() {
        for commit in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let data = temp.path();
            let root = data.join("test-game");
            fs::create_dir(&root).unwrap();
            let source = data.join("staged");
            fs::write(&source, "new").unwrap();
            let mut swap = FileSwap::new(&root).unwrap();
            swap.replace("game.exe", Some(&source)).unwrap();
            swap.apply(data, "test-game", None).unwrap();
            save_installation(data, &create_test_installation()).unwrap();
            if commit {
                swap.commit().unwrap();
            } else {
                std::mem::forget(swap);
                assert!(recover(data, data, "test-game").is_err());
            }
            recover_pending(data, data).unwrap();
            assert_eq!(root.join("game.exe").exists(), commit);
            assert_eq!(
                load_installation(data, "test-game").unwrap().is_some(),
                commit
            );
        }
    }

    fn create_test_installation() -> GameInstallation {
        let mut installed_files = HashMap::new();
        installed_files.insert("game.exe".to_string(), "abc".repeat(16));

        GameInstallation {
            game_id: "test-game".to_string(),
            installed_version: "1.0.0".to_string(),
            installed_build: 1,
            install_path: PathBuf::from("/test/path"),
            installed_files,
            installed_at: chrono::Utc::now(),
            last_played: None,
            total_playtime_seconds: 0,
            executable: "game.exe".to_string(),
            channel: "stable".to_string(),
        }
    }

    fn create_test_manifest() -> GameManifest {
        GameManifest {
            game_id: "test-game".to_string(),
            name: "Test Game".to_string(),
            version: "1.0.0".to_string(),
            build_number: 1,
            description: None,
            icon_url: None,
            banner_url: None,
            executable: "game.exe".to_string(),
            files: vec![
                FileEntry {
                    path: "game.exe".to_string(),
                    hash: "abc".repeat(16),
                    size: 100,
                    url: "game.exe".to_string(),
                    compress: None,
                },
                FileEntry {
                    path: "data/config.json".to_string(),
                    hash: "def".repeat(16),
                    size: 50,
                    url: "config.json".to_string(),
                    compress: None,
                },
            ],
            channel: "stable".to_string(),

            platforms: None,
            size_bytes: None,
        }
    }
}
