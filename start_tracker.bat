@echo off
cd /d "%~dp0"
python "%~dp0server.py" %*
pause
