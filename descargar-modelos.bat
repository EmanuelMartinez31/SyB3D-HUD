@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul
cd /d "%~dp0"
title Descargar los modelos 3D

rem ===========================================================================
rem  PEGA AQUI EL ENLACE DEL .ZIP DEL RELEASE
rem
rem  Se saca asi: GitHub - tu repo - Releases - el release "Modelos 3D"
rem  - clic derecho en modelos-syb3d.zip - "Copiar direccion del enlace".
rem  Queda algo tipo:
rem  https://github.com/EmanuelMartinez31/SyB3D/releases/download/modelos-v1/modelos-syb3d.zip
rem ===========================================================================
set "URL=https://github.com/EmanuelMartinez31/SyB3D/releases/download/modelos-v1/modelos-syb3d.zip"

echo ===========================================================
echo   DESCARGAR LOS MODELOS 3D
echo ===========================================================
echo.

if "%URL%"=="" (
  echo  Falta el enlace.
  echo.
  echo  Abre descargar-modelos.bat con el Bloc de notas y pega la
  echo  direccion del .zip del release en la linea  set "URL="
  echo.
  echo  Te abro la pagina de releases por si no la encuentras.
  echo.
  start "" "https://github.com/EmanuelMartinez31/SyB3D/releases"
  pause
  exit /b 1
)

if not exist "%~dp0draft" (
  echo [ERROR] No encuentro la carpeta draft.
  echo         Ejecuta esto en la raiz del proyecto.
  echo.
  pause
  exit /b 1
)

set "ZIP=%~dp0modelos-syb3d.zip"
set "PACK=%~dp0_pack-modelos"

echo  Descargando...  (si se corta, vuelve a ejecutarlo: continua donde iba)
echo  %URL%
echo.
curl -L --fail -C - --progress-bar "%URL%" -o "%ZIP%"
if errorlevel 1 (
  echo.
  echo [ERROR] No se pudo descargar. Comprueba el enlace y la conexion.
  echo.
  pause
  exit /b 1
)

echo.
echo  Descomprimiendo...
if exist "%PACK%" rmdir /s /q "%PACK%"
mkdir "%PACK%" 2>nul
tar -xf "%ZIP%" -C "%PACK%"
if errorlevel 1 (
  echo.
  echo [ERROR] No se pudo descomprimir.
  echo         El .zip esta en la raiz; descomprimelo a mano.
  echo.
  pause
  exit /b 1
)

echo.
echo  Colocando cada cosa en su sitio...

if not exist "%~dp0draft\models" mkdir "%~dp0draft\models"
if not exist "%~dp0ingame\overlay\assets\models" mkdir "%~dp0ingame\overlay\assets\models"

if exist "%PACK%\campeones" (
  xcopy "%PACK%\campeones\*.glb" "%~dp0draft\models\" /Y /Q >nul
) else (
  echo [AVISO] El .zip no traia la carpeta campeones.
)
if exist "%PACK%\monstruos" (
  xcopy "%PACK%\monstruos\*.glb" "%~dp0ingame\overlay\assets\models\" /Y /Q >nul
) else (
  echo [AVISO] El .zip no traia la carpeta monstruos.
)

set CAMP=0
set MONS=0
for /f %%A in ('dir /b "%~dp0draft\models\*.glb" 2^>nul ^| find /c /v ""') do set CAMP=%%A
for /f %%A in ('dir /b "%~dp0ingame\overlay\assets\models\*.glb" 2^>nul ^| find /c /v ""') do set MONS=%%A

echo.
echo ===========================================================
echo   LISTO
echo ===========================================================
echo.
echo   Campeones en draft\models\                      : !CAMP!
echo   Monstruos en ingame\overlay\assets\models\      : !MONS!
echo.

if "!MONS!"=="0" (
  echo   [AVISO] No hay monstruos: los avisos del ingame saldrian vacios.
  echo.
)
if "!CAMP!"=="0" (
  echo   [AVISO] No hay campeones: el draft y el postpartida saldrian sin modelos.
  echo.
)

if exist "%ZIP%" del "%ZIP%" 2>nul
if exist "%PACK%" rmdir /s /q "%PACK%" 2>nul

echo   Arranca con iniciar.bat.
echo.
pause
