@echo off
setlocal
where node >nul 2>nul
if not errorlevel 1 goto run

echo O KINO precisa do Node.js, que ainda falta neste computador.
choice /c SN /m "Instalar agora"
if errorlevel 2 goto manual
winget install --id OpenJS.NodeJS.LTS -e
rem O PATH deste terminal só muda ao abrir outro.
set "PATH=%ProgramFiles%\nodejs;%APPDATA%\npm;%PATH%"
where node >nul 2>nul
if not errorlevel 1 goto run

:manual
echo Instale o Node.js em https://nodejs.org e abra o KINO de novo em outro terminal.
exit /b 1

:run
node "%~dp0scripts\launch.mjs" %*
exit /b %errorlevel%
