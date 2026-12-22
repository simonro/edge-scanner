@echo off
REM Custom (Dale): refresh the RRS sector/industry map, then rebuild the dashboard.
cd /d "%~dp0"
.venv\Scripts\python scripts\build_rrs_map.py
call npm --prefix dashboard-v2 run build
echo.
echo Done. Press Ctrl+Shift+R in the dashboard.
pause
