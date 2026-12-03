$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot

if (-not $env:RUNTIME_ROOT) {
  $env:RUNTIME_ROOT = Join-Path $RepoRoot "runtime"
}
if (-not $env:PNPM_HOME) {
  $env:PNPM_HOME = Join-Path $env:RUNTIME_ROOT "pnpm-store"
}
$ApiPort = if ($env:API_PORT) { $env:API_PORT } else { "3001" }

Write-Host "==========================================" -ForegroundColor Cyan
Write-Host " 数字人工作台 & 本机 Remotion 渲染启动" -ForegroundColor Cyan
Write-Host " 源码目录: $RepoRoot"
Write-Host " 运行目录: $env:RUNTIME_ROOT"
Write-Host " 工作台前端: http://127.0.0.1:5173"
Write-Host " 工作台后端: http://127.0.0.1:$ApiPort"
Write-Host "==========================================" -ForegroundColor Cyan

Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$RepoRoot'; pnpm run dev:api"
Start-Sleep -Seconds 2
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$RepoRoot'; pnpm run dev:worker"
Start-Sleep -Seconds 2
Start-Process powershell -ArgumentList "-NoExit", "-Command", "cd '$RepoRoot'; pnpm run dev:web"
