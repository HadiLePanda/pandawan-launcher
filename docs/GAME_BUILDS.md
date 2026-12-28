# Game Build Naming & Layout

The contract a Unity build script (or an AI agent automating one) must follow so
its output can be published to the launcher. Complements
[GAME_CATALOG.md](./GAME_CATALOG.md), which covers the CDN side.

## One rule per axis

Four independent things identify a build. Never pack them into one string.

| Axis         | Where it lives                       | Example          |
| ------------ | ------------------------------------ | ---------------- |
| Game slug    | catalog `id`, manifest `game_id`     | `example-game`   |
| Version      | manifest `version`                   | `0.4.0-alpha.3`  |
| Channel      | manifest `channel`                   | `alpha`          |
| Build number | manifest `build_number`              | `102`            |
| Platform     | directory name, launcher self-update | `windows-x86_64` |

### Channel is derived from the version, never passed separately

```
0.4.0                 -> stable
0.4.0-beta.2          -> beta
0.4.0-alpha.3         -> alpha
```

Deriving it removes a parameter that could contradict the version string.
`generate-manifest.py` derives the channel the same way and refuses an
`--channel` that disagrees with the version; omitting `--channel` uses the
derived value.

### Platform keys match Tauri

Use Tauri's `latest.json` platform keys exactly, so one vocabulary covers game
builds and launcher updates:

```
windows-x86_64
macos-aarch64
macos-x86_64
macos-universal
```

## Naming rules

- Lowercase, hyphen-separated. **No spaces anywhere** — a space becomes `%20` in
  the URLs the launcher requests.
- Game slug matches `^[a-z0-9-]+$`.
- Version follows semver: `MAJOR.MINOR.PATCH` with an optional
  `-alpha.N` / `-beta.N` / `-rc.N` prerelease.
- `build_number` is a single integer that **only ever increases across all
  channels and versions**. It is the only value the launcher compares, so
  `1.0.0` may legitimately be a higher build than `0.9.9`.

## Output layout

Builds land under `builds/` in the game repository, version and platform split
into separate directory levels:

```
builds/
└── example-game/
    └── 0.4.0-alpha.3/
        ├── windows-x86_64/                      <- published to the launcher
        │   ├── example-game.exe
        │   └── example-game_Data/
        ├── example-game-0.4.0-alpha.3-windows-x86_64.zip   <- archive / manual sharing
        └── build-report.json
```

Two artifacts, two purposes:

- **The unzipped directory** is what `npm run publish:game -- --input-dir`
  consumes. It must stay unzipped because the launcher patches per file: it
  downloads only the files whose SHA256 changed. Publishing a zip would force a
  full re-download on every update.
- **The zip** is for archival and handing a build to someone directly. It is not
  what the launcher installs.

## Exclusions

Remove before archiving or publishing. Unity emits the first one into every
build and it must never ship:

```
*_BackUpThisFolder_ButDontShipItWithYourGame/
.git/
.vs/
.idea/
*.csproj
*.sln
*.apk
*.aab
```

`generate-manifest.py` also excludes the Unity backup folder independently, so a
missed exclusion cannot silently add dead weight to every install. The rest are
build-script responsibility.

## `build-report.json`

The build script writes this beside the artifacts so the launcher publisher does
not have to guess parameters:

```json
{
  "gameId": "example-game",
  "version": "0.4.0-alpha.3",
  "channel": "alpha",
  "buildNumber": 102,
  "platform": "windows-x86_64",
  "executable": "example-game.exe",
  "unityVersion": "6000.0.23f1",
  "gitCommit": "a1b2c3d",
  "builtAt": "2026-10-01T00:00:00Z",
  "totalBytes": 442000000
}
```

The publisher reads it instead of taking eight command-line arguments, so the
values cannot drift between the build and the manifest.

## Git

Tag the game repository so a build is traceable:

```
example-game-v0.4.0-alpha.3
```

Pattern: `<game-slug>-v<version>`. Never reuse a tag. Pushing is opt-in — leave
it to the developer unless asked.

## Publishing

From the launcher repository:

```bash
npm run publish:game -- \
  --game-id example-game --name "Example Game" \
  --channel alpha --version 0.4.0-alpha.3 --build-number 102 \
  --executable "example-game.exe" \
  --input-dir "C:\...\example-game\builds\example-game\0.4.0-alpha.3\windows-x86_64"

npm run publish:catalog
```

`publish:catalog` is required whenever a game is added or its channel changes.
Without it the launcher cannot discover the game.

Use `--dry-run` to review the file counts before publishing. Each platform
uses its last signed build as a copy source. Matching files copy inside R2.
Changed files upload from disk. If a copy fails, the publisher uploads the
local file. Use `--full-upload` to skip remote copies for a new version.
Each version has its own files, so pruning an old version cannot break a newer one.

## Failed updates

The launcher downloads changed files into a sibling folder. A retry can reuse
verified files or resume a partial download. The launcher keeps backups during
the file swap and restores them if the swap or installation record write fails.
Before the first move, the launcher saves a recovery journal in app data.
After an interruption, startup restores the previous files and installation
record. If recovery fails, launch and update retry it before proceeding.
Keep the journal and the game's `.rollback-*` folder until recovery succeeds.

## Rollback

Keep the previous build's files in the bucket. Replaying the old manifest no longer
reaches players: a client refuses a build older than the newest one it installed on
that channel. Roll back by publishing the older binary again with a **higher build
number** (a new version directory), so clients move forward onto the old code.
Do not delete the files of a build until every client has had time to move off it.

## Concurrent publishers

The dashboard, CLI and release workflow share one R2 lock per bucket.
Use an AWS CLI with conditional PutObject support. A dry run skips the lock.
If another publisher holds it, wait for that run to finish, then retry.

An empty `_publish.lock` is idle. Retry from the same checkout after a crash.
The publisher can reclaim a lock if the local process is gone and the record
in `.publish/` matches the R2 lock. Each AWS write removes that record until
the command returns. An upload can outlive its parent.

Remote locks, missing records and uncertain process checks still block writes.
Check all dashboard, CLI, CI and AWS processes before deleting a stranded lock
in R2. Never clear a lock based on its age. Older scripts bypass this protection.

## Interrupted signed uploads

Before replacing a signed, mutable document, the publisher stores the previous
and incoming signatures under `_recovery/<object-key>`. It keeps one record per
key. If the JSON upload fails, it checks the bucket directly. It restores the
previous signature only if the incoming signature is present and the previous
signature verifies the current JSON.

After a crash, retry the same publish once the lock is clear. Use `--force`
only for an identical game build already uploaded. Dry runs never repair data.
If verification still fails, stop and check the published files and key.

## Check the live catalog

Run `npm run catalog:check` before a launcher release. It verifies signed catalog,
channel, index and build documents. It compares file names and sizes with R2.
It does not download or hash game files.

Use `npm run catalog:check -- --include-dev` to check development games too.
Release builds hide development entries. This does not restrict public downloads.
Keep internal builds in private storage. Backfill cannot create a missing versioned
manifest. Dry-run the game publisher with the original build first.
