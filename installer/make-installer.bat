@echo off
REM One-step release: build the exe (tests + bundled credentials), then the
REM installer. Output: release\LarkTunnel-Setup-vX.Y.Z.exe
REM Version comes from webapp\server.py VERSION (bump it + package.json first).
REM Keep this file CRLF + ASCII.
setlocal
cd /d "%~dp0"

set "ISCC=%LOCALAPPDATA%\Programs\Inno Setup 6\ISCC.exe"
if not exist "%ISCC%" set "ISCC=%ProgramFiles(x86)%\Inno Setup 6\ISCC.exe"
if not exist "%ISCC%" goto :no_iscc

for /f "tokens=2 delims==" %%v in ('findstr /B /C:"VERSION =" ..\webapp\server.py') do set "VER=%%~v"
set "VER=%VER: =%"
set "VER=%VER:"=%"
if "%VER%"=="" goto :no_ver
echo [installer] version %VER%

if /I "%~1"=="--skip-build" goto :pack
call ..\webapp\build.bat
if errorlevel 1 goto :build_failed

:pack
if not exist "..\webapp\dist\LarkTunnel\LarkTunnel.exe" goto :no_dist
if not exist "..\webapp\dist\LarkTunnel\_internal\config\bundled.bin" goto :no_bundle
copy /Y "..\webapp\dist-extras\*.txt" "..\webapp\dist\LarkTunnel\" >nul
if not exist "..\release" mkdir "..\release"
"%ISCC%" /Q /DAppVersion=%VER% LarkTunnel.iss
if errorlevel 1 goto :iscc_failed
echo.
echo [installer] done: %~dp0..\release\LarkTunnel-Setup-v%VER%.exe
echo [installer] send that single file to teammates; re-running a newer one upgrades in place.
endlocal
exit /b 0

:no_iscc
echo [installer] Inno Setup 6 not found - install it from https://jrsoftware.org/isdl.php
exit /b 1
:no_ver
echo [installer] could not read VERSION from webapp\server.py
exit /b 1
:build_failed
echo [installer] build.bat failed - see output above
exit /b 1
:no_dist
echo [installer] webapp\dist\LarkTunnel\LarkTunnel.exe missing - run without --skip-build
exit /b 1
:no_bundle
echo [installer] the build has no bundled credentials - members could not connect; rebuild
exit /b 1
:iscc_failed
echo [installer] Inno Setup compile failed
exit /b 1
