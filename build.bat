@echo off
setlocal
cd /d "%~dp0"

echo Installing dependencies...
python -m pip install -r requirements.txt

echo Building wallet bridge vendor bundles...
pushd src\wallet_bridge
call npm install
if %ERRORLEVEL% NEQ 0 (
  echo Wallet bridge npm install failed.
  popd
  exit /b %ERRORLEVEL%
)
call npm run build:vendor
if %ERRORLEVEL% NEQ 0 (
  echo Wallet bridge vendor build failed.
  popd
  exit /b %ERRORLEVEL%
)
popd

echo Building CLMM Dashboard executable...
python -m PyInstaller ^
  --noconfirm ^
  --onefile ^
  --windowed ^
  --name CLMM-Dashboard ^
  --collect-all customtkinter ^
  --collect-all matplotlib ^
  --collect-all anchorpy_core ^
  --collect-all anchorpy ^
  --collect-all orca_whirlpool ^
  --collect-all solders ^
  --hidden-import anchorpy_core ^
  --hidden-import anchorpy ^
  --hidden-import orca_whirlpool ^
  --hidden-import solders ^
  --hidden-import solana ^
  --hidden-import construct ^
  --hidden-import borsh_construct ^
  --hidden-import cryptography ^
  --add-data "src\wallet_bridge;wallet_bridge" ^
  dashboard.py

if %ERRORLEVEL% NEQ 0 (
  echo Build failed.
  exit /b %ERRORLEVEL%
)

echo.
echo Build complete: dist\CLMM-Dashboard.exe
endlocal