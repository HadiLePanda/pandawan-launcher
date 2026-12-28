@echo off
REM Launch the launcher in dev mode (hot reload).
REM
REM Double-click this file. Output is mirrored to logs\dev-launch.log so a failed
REM run can still be read after the window closes.
REM
REM The window stays open on exit so any error is readable. Close with Ctrl+C,
REM or press a key when it stops.

setlocal enabledelayedexpansion
cd /d "%~dp0"
if not exist "logs" mkdir "logs"
set "LOG=%CD%\logs\dev-launch.log"

echo.
echo === Pandawan Launcher - dev mode ===
echo Log: %LOG%
echo.

REM ---------------------------------------------------------------- toolchain
REM Resolves cargo / aws / minisign even when this window was started before
REM those were installed. See scripts\dev-env.bat for why that is needed.
call "%~dp0scripts\dev-env.bat"

where cargo >nul 2>nul
if errorlevel 1 (
  echo.
  echo ERROR: cargo not found.
  echo        Install Rust from https://rustup.rs and reopen this window.
  goto :fail
)

REM ---------------------------------------------------------------- preflight
call npm run --silent keys:check
if errorlevel 1 goto :preflight_failed

if not exist ".env" (
  echo WARNING: .env not found. Copy .env.example to .env to publish games.
)

where aws >nul 2>nul
if errorlevel 1 (
  echo WARNING: aws CLI not found. Game publishing will fail.
  echo          Install with: winget install Amazon.AWSCLI
)

REM A stale instance from an earlier run holds port 1420. Vite runs with
REM strictPort, so it exits immediately and takes this window with it.
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":1420" ^| findstr "LISTENING"') do (
  echo.
  echo ERROR: port 1420 is already in use by PID %%p.
  echo        A previous dev run is probably still going.
  echo        Close it with:  taskkill /PID %%p /F
  goto :fail
)

REM ------------------------------------------------------------------- run
REM First run compiles the whole Rust tree (a few minutes); later runs reuse it
REM and the window opens in seconds.
echo.
echo Starting dev launcher. First run compiles the Rust tree - this takes a
echo few minutes. Output is shown below and mirrored to logs\dev-launch.log.
echo.
REM Merge stderr into stdout inside cmd, before PowerShell sees the output.
REM PowerShell wraps a native command's stderr in a NativeCommandError record,
REM which floods the window with red RemoteException noise for output that is
REM perfectly normal (cargo progress, vite banners). Piping cmd's merged stream
REM keeps stderr out of PowerShell's error stream while still reaching the log.
powershell -NoProfile -Command "& { cmd /c 'npm run tauri:dev 2>&1' | Tee-Object -FilePath '%LOG%' }"

REM `npm run tauri:dev` is normally long-lived. Reaching here means it stopped.
echo.
echo Dev launcher stopped. Full output: %LOG%
goto :done

:preflight_failed
echo.
echo Pre-flight check failed. See the messages above.
goto :done

:fail
echo.
echo Could not start. See the messages above.

:done
echo.
REM Leave a live prompt here instead of a "press a key to continue" nag: the
REM last command is one up-arrow away, and a failure stays on screen to be read
REM and retried. `endlocal & set` re-exports the PATH dev-env.bat added, which a
REM bare endlocal would discard and leave cargo/aws off PATH in the new shell.
endlocal & set "PATH=%PATH%"
cmd /k