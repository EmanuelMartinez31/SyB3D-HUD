@echo off
setlocal
cd /d "%~dp0"
title SyB3D - Configurar FPS/MS

if not exist "ingame\server.js" (
  echo [ERROR] Ejecuta este archivo desde la raiz de SyB3D, despues de extraer el ZIP aqui.
  pause
  exit /b 1
)

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] No se encontro Node.js.
  pause
  exit /b 1
)

echo Cerrando la via antigua de FPS/MS...
if exist "ingame\vision\performance.js" del /q "ingame\vision\performance.js"
if exist "ingame\tests\performance.test.js" del /q "ingame\tests\performance.test.js"
if exist "ingame\vision\performance-template.json" del /q "ingame\vision\performance-template.json"
if exist "LEEME-PARCHE-FPS-MS.txt" del /q "LEEME-PARCHE-FPS-MS.txt"
if exist "MANIFIESTO-PARCHE-FPS-MS.json" del /q "MANIFIESTO-PARCHE-FPS-MS.json"
if exist "LEEME-PARCHE-FPS-MS-CONFIG.txt" del /q "LEEME-PARCHE-FPS-MS-CONFIG.txt"
if exist "MANIFIESTO-PARCHE-FPS-MS-CONFIG.json" del /q "MANIFIESTO-PARCHE-FPS-MS-CONFIG.json"
if exist "ingame\data\live\SyBVision.exe" del /q "ingame\data\live\SyBVision.exe"
if defined SYB_DATA_DIR if exist "%SYB_DATA_DIR%\live\SyBVision.exe" del /q "%SYB_DATA_DIR%\live\SyBVision.exe"

echo.
echo Aplicando ShowFPSAndLatency=0. League debe estar cerrado si hace falta escribir.
echo.
node "ingame\live\performance-config.js"
if errorlevel 1 (
  echo.
  echo [PENDIENTE] Cierra League por completo y vuelve a ejecutar este archivo.
  echo Si tu carpeta Config esta en otra ubicacion, define SYB_LEAGUE_CONFIG_DIR.
  pause
  exit /b 1
)

echo.
echo [PREPARADO] Los archivos quedaron verificados en disco, no el resultado visual.
echo Abre un Replay nuevo y comprueba FPS/MS. Si siguen visibles, esta clave no los controla en ese Replay.
pause
