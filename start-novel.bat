@echo off
chcp 65001 >nul
title 小说写作系统
echo 启动小说写作系统桌面端...
cd /d "%~dp0"
npm run app
