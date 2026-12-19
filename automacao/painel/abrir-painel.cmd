@echo off
title Fabrica - painel (feche esta janela para desligar)
cd /d "%~dp0"
node server.js
if errorlevel 1 pause
