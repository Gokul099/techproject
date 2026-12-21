@echo off
setlocal
cd /d "%~dp0"
echo ============================================
echo   NextGen - Python Backend Setup
echo ============================================
echo.

where py >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Python launcher is not installed. Install Python 3.11+ from https://www.python.org/
    pause
    exit /b 1
)

where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Node.js is required to build the React frontend. Install Node.js 22+ from https://nodejs.org/
    pause
    exit /b 1
)

if not exist ".venv\Scripts\python.exe" (
    echo Creating Python virtual environment...
    py -3 -m venv .venv
    if %ERRORLEVEL% NEQ 0 (
        echo [ERROR] Python virtual environment creation failed.
        pause
        exit /b 1
    )
)

echo Installing Python dependencies...
call ".venv\Scripts\python.exe" -m pip install -r requirements.txt
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Python dependency installation failed.
    pause
    exit /b 1
)

echo Installing frontend dependencies...
call npm install --legacy-peer-deps
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
)

echo Building the React frontend...
call npm run build
if %ERRORLEVEL% NEQ 0 (
    echo [ERROR] Frontend build failed.
    pause
    exit /b 1
)

if not exist ".env" (
    echo Creating .env from .env.example...
    copy ".env.example" ".env" >nul
    echo.
    echo [ACTION REQUIRED] Open .env and set GEMINI_API_KEY to your valid Gemini API key before starting.
)

echo.
echo Setup complete. Run start.bat to launch NextGen on http://localhost:3000
pause
