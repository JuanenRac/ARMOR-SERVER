@echo off
REM Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
REM GPL-3.0-or-later - see LICENSE
REM ARMOR-SERVER test launcher (tests and checks, never changes the version). GPL-3.0-or-later.
set "ARMOR_COMMON_ROOT=%~dp0..\ARMOR-COMMON"
if defined ARMOR_COMMON_DIR set "ARMOR_COMMON_ROOT=%ARMOR_COMMON_DIR%"
call "%ARMOR_COMMON_ROOT%\scripts\armor-project.bat" test "%~dp0."
exit /b %ERRORLEVEL%
