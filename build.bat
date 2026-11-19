@echo off
setlocal

REM 工位电台 - 打包脚本
REM 生成 NSIS 安装包，产物在 src-tauri\target\release\bundle\nsis\

cd /d "%~dp0"

echo ==========================================
echo   工位电台 - 打包
echo ==========================================
echo.

REM 检查 Node / npm
where npm >nul 2>nul
if errorlevel 1 (
    echo [错误] 未检测到 npm。请先安装 Node.js ^(https://nodejs.org^)。
    goto :fail
)

REM 首次需要安装前端依赖（@tauri-apps/cli）
if not exist "node_modules" (
    echo [1/2] 安装依赖...
    call npm install
    if errorlevel 1 goto :fail
) else (
    echo [1/2] 依赖已就绪，跳过安装。
)

echo.
echo [2/2] 构建发布版 + 打包 NSIS 安装包...
echo       这一步会编译 Rust，首次较慢，请耐心等待。
echo.
call npm run build
if errorlevel 1 goto :fail

echo.
echo ==========================================
echo   打包完成
echo ==========================================
echo 产物目录：
echo   src-tauri\target\release\bundle\nsis\
echo.
echo 可执行文件：
echo   src-tauri\target\release\desk-radio.exe
echo.
dir /b "src-tauri\target\release\bundle\nsis\*.exe" 2>nul
echo.
echo 即将打开产物目录...
start "" explorer.exe "src-tauri\target\release\bundle\nsis"
goto :end

:fail
echo.
echo [失败] 打包未完成，请检查上方错误信息。
pause
exit /b 1

:end
pause
exit /b 0
