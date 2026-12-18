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
echo.
echo Selesai. Token ada di clipboard kalau berhasil.
pause
