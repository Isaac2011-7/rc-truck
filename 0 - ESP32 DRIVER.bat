@echo off
title Install the ESP32 driver
rem Your browser gets the official CP210x driver from silabs.com. This installs it with Windows' own driver tool.
set "ZIP="
call :find
net session >nul 2>&1
if not errorlevel 1 goto install

if defined ZIP goto ask
echo Your browser is opening to download the driver from silabs.com.
echo If it asks, choose Keep or Save, and save it in Downloads.
start "" "https://www.silabs.com/documents/public/software/CP210x_Universal_Windows_Driver.zip"
set /a N=0
:wait
timeout /t 2 /nobreak >nul
call :find
if defined ZIP goto ask
set /a N+=1
if %N% lss 90 goto wait
echo.
echo I waited 3 minutes and the file isn't in Downloads. Look at what the browser shows, then open this again.
pause
exit /b

:ask
echo Got the driver. Windows will ask for permission. Click Yes.
powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
if errorlevel 1 pause
exit /b

:install
if not defined ZIP goto nozip
set "D=%TEMP%\cp210x-driver"
if exist "%D%" rmdir /s /q "%D%"
mkdir "%D%"
echo Unzipping "%ZIP%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%ZIP%' -DestinationPath '%D%' -Force"
set "INF="
for /r "%D%" %%F in (silabser.inf) do if exist "%%F" set "INF=%%F"
if not defined INF goto nounzip
echo Installing it...
pnputil /add-driver "%INF%" /install
pnputil /scan-devices
timeout /t 5 /nobreak >nul
echo.
powershell -NoProfile -Command "$p = Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like 'USB\VID_10C4*' -and $_.Status -eq 'OK' }; if ($p) { Write-Host ('DRIVER WORKS: ' + @($p)[0].FriendlyName) } else { exit 1 }"
if errorlevel 1 goto notyet
echo Now go back to the SETUP window and press Enter.
pause
exit /b
:notyet
echo The ESP32 isn't showing yet. Unplug its USB cable, plug it back in, then press Enter in SETUP.
pause
exit /b
:nozip
echo PROBLEM 1: the driver's zip file isn't in Downloads. Download it, then open this again.
pause
exit /b
:nounzip
echo PROBLEM 2: the zip file wouldn't open. Delete it from Downloads and open this again.
pause
exit /b

:find
for %%Z in ("%~dp0..\CP210x_Universal_Windows_Driver*.zip" "%USERPROFILE%\Downloads\CP210x_Universal_Windows_Driver*.zip") do set "ZIP=%%~fZ"
exit /b
