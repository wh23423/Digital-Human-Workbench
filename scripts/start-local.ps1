$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

$env:RUNTIME_ROOT = "E:/DigitalHumanRuntime"
$env:PNPM_HOME = "E:/DigitalHumanRuntime/pnpm-store"

Write-Host "==========================================" -ForegroundColor Cyan
Write-Host " 数字人工作台 & 本机 Remotion 渲染启动" -ForegroundColor Cyan
Write-Host " 源码目录: $RepoRoot"
Write-Host " E盘运行目录: E:\DigitalHumanRuntime"
Write-Host " 工作台前端: http://127.0.0.1:5173"
Write-Host " 工作台后端: http://127.0.0.1:3001"
Write-Host "==========================================" -ForegroundColor Cyan

Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$RepoRoot'; pnpm run dev:api"
Start-Sleep -Seconds 2
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$RepoRoot'; pnpm run dev:worker"
Start-Sleep -Seconds 2
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$RepoRoot'; pnpm run dev:web"
