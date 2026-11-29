@echo off
cd /d "%~dp0\.."

echo ==========================================================
echo   Starting FULL LIVE PARALLEL DEMO:
echo     1) C Server + Web Studio (http://localhost:8080)
echo     2) Live 1000 Hz Hardware AFE Simulator (MCP6004 -> UDP :5005)
echo ==========================================================

start "sEMG C Server + Web Studio" cmd /k "cd /d %cd%\Server && run_server.bat"
timeout /t 2 /nobreak >nul
start "Live Hardware AFE Simulator (1000 Hz)" cmd /k "python Hardware_Sim\live_hardware_sim.py --ip 127.0.0.1 --port 5005"
