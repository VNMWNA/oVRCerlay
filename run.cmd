@echo off
rem Same as "npm run", using the portable Node.js in .tools\node when present
setlocal
set "PATH=%~dp0.tools\node;%PATH%"
cd /d "%~dp0"
npm run %*
