@echo off
setlocal DisableDelayedExpansion
set "ERRORLEVEL="
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_EXTRA_CA_CERTS="
set "NODE_TLS_REJECT_UNAUTHORIZED="
set "NODE_USE_ENV_PROXY="
echo CuePoint optional FLAC support
echo Downloads the qualified third-party FFmpeg decoder directly from GitHub.
echo Approximately 10 MB; internet required. CuePoint works without FLAC.
echo Close CuePoint and allow active recording or replay operations to finish.
"%SystemRoot%\System32\choice.exe" /C YN /N /M "Install FLAC support? [Y/N] "
if errorlevel 2 exit /b 0
if not errorlevel 1 exit /b 0
"%~dp0resources\backend\runtime\node.exe" "%~dp0resources\app\flac-support\acquire.cjs" --acquire
set "RESULT=%errorlevel%"
if "%RESULT%"=="10" set "RESULT=0"
if not "%RESULT%"=="0" echo See README.txt for retry or manual installation instructions.
pause
exit /b %RESULT%
