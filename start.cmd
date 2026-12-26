@echo off
setlocal
cd /d "%~dp0"
for /d %%P in ("%LocalAppData%\Python\pythoncore-*") do (
    if exist "%%~fP\python.exe" (
        "%%~fP\python.exe" -B -c "import sys, tkinter; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
        if not errorlevel 1 (
            "%%~fP\python.exe" -B -m music_sorter
            goto finished
        )
    )
)
py -3 -B -c "import sys, tkinter; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if not errorlevel 1 (
    py -3 -B -m music_sorter
    goto finished
)
python -B -c "import sys, tkinter; sys.exit(sys.version_info < (3, 10))" >nul 2>&1
if not errorlevel 1 (
    python -B -m music_sorter
    goto finished
)
echo Python 3.10+ with Tcl/Tk is required. See README.md.
pause
exit /b 1

:finished
if errorlevel 1 pause
