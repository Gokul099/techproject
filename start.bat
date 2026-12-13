@echo off
setlocal
cd /d "%~dp0"
echo Starting NextGen on http://localhost:3000 ...

if not exist ".venv\Scripts\python.exe" (
    echo [ERROR] Python environment is missing. Run run_first_time.bat first.
    pause
    exit /b 1
)

if not exist "dist\index.html" (
    echo Frontend build is missing. Building it now...
    call npm run build
    if %ERRORLEVEL% NEQ 0 (
        echo [ERROR] Frontend build failed.
        pause
        exit /b 1
    )
)

call ".venv\Scripts\python.exe" server.py
pause
