@echo off
cd /d "%~dp0.."
node tools\get-token.mjs %*
echo.
pause
