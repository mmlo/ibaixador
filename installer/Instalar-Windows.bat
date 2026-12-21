@echo off
chcp 65001 >nul
setlocal
set "SCRIPT_DIR=%~dp0"

echo.
echo ============================================================
echo   iBaixador — Instalador para Windows
echo ============================================================
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%install-windows.ps1" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERRO] A instalacao terminou com erro ^(codigo %EXIT_CODE%^).
    pause
)

exit /b %EXIT_CODE%
