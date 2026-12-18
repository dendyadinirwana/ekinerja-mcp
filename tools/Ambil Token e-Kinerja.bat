@echo off
title Ambil Token e-Kinerja
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js belum terpasang. Install Node.js 22 ke atas dari nodejs.org, lalu double-click lagi.
  pause
  exit /b 1
)
node get-token.mjs
if errorlevel 1 (
  echo.
  echo GAGAL. Token TIDAK diambil, clipboard tidak berubah.
) else (
  echo.
  echo BERHASIL. Token sudah di clipboard.
)
pause
