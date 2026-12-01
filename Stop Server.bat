@echo off
title Xync-image-3d
powershell -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0server.ps1" stop %*
if errorlevel 1 pause
