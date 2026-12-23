@echo off
setlocal
rem Abre o KINO. Se o Node.js faltar ou for antigo, baixa uma copia oficial so para o KINO, em .runtime.
set "CHECK=const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>20||(a===20&&b>=10)?0:1)"
where npm >nul 2>nul
if errorlevel 1 goto runtime
node -e "%CHECK%" >nul 2>nul
if not errorlevel 1 goto run

:runtime
set "PATH=%~dp0.runtime\node;%PATH%"
if exist "%~dp0.runtime\node\node.exe" goto run
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\get-node.ps1"
if errorlevel 1 exit /b 1

:run
rem O bloco fica inteiro na memoria: "kino atualizar" pode trocar este arquivo durante a execucao.
(
  node "%~dp0scripts\launch.mjs" %*
  exit /b
)
