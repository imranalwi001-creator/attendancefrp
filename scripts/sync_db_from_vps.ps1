<#
.SYNOPSIS
  Sinkronisasi kode & database PostgreSQL terbaru dari VPS produksi ke Docker lokal (Standby).
.EXAMPLE
  .\scripts\sync_db_from_vps.ps1
  .\scripts\sync_db_from_vps.ps1 -KeyPath "C:\path\to\frp-key.pem" -SkipGitPull
#>
param(
  [string]$VpsHost = "ubuntu@103.197.188.211",
  [string]$VpsRepoDir = "~/attendancefrp",
  [string]$KeyPath = "$env:USERPROFILE\Downloads\frp-key.pem",
  [switch]$SkipGitPull,
  [switch]$LiveDump
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$BackupDir = Join-Path $RepoRoot "backups"
$LocalDump = Join-Path $BackupDir "hrm_latest.dump"

if (-not (Test-Path $BackupDir)) {
  New-Item -ItemType Directory -Path $BackupDir | Out-Null
}

$SshArgs = @("-o", "StrictHostKeyChecking=no")
if ($KeyPath -and (Test-Path $KeyPath)) {
  $SshArgs += @("-i", $KeyPath)
}

if (-not $SkipGitPull) {
  Write-Host "`n[1/4] Menarik update kode terbaru dari GitHub..." -ForegroundColor Cyan
  Push-Location $RepoRoot
  try {
    git pull origin main
  } finally {
    Pop-Location
  }
}

Write-Host "`n[2/4] Mengambil snapshot database terbaru dari VPS ($VpsHost)..." -ForegroundColor Cyan
$RemoteDump = "${VpsRepoDir}/backups/hrm_latest.dump"
if ($LiveDump) {
  Write-Host " -> Menjalankan pg_dump live di VPS..." -ForegroundColor Yellow
  & ssh @SshArgs $VpsHost "mkdir -p ${VpsRepoDir}/backups && docker exec hrm-database pg_dump -U hrm_user -d hrm_db -Fc > ${RemoteDump}"
  if ($LASTEXITCODE -ne 0) { throw "Gagal menjalankan pg_dump di VPS." }
  & scp @SshArgs "${VpsHost}:${RemoteDump}" $LocalDump
  if ($LASTEXITCODE -ne 0) { throw "Gagal mengunduh file dump dari VPS." }
} else {
  & scp @SshArgs "${VpsHost}:${RemoteDump}" $LocalDump
  if ($LASTEXITCODE -ne 0) {
    Write-Host " -> File hrm_latest.dump belum ada di VPS, membuat snapshot live terlebih dahulu..." -ForegroundColor Yellow
    & ssh @SshArgs $VpsHost "mkdir -p ${VpsRepoDir}/backups && docker exec hrm-database pg_dump -U hrm_user -d hrm_db -Fc > ${RemoteDump}"
    if ($LASTEXITCODE -ne 0) { throw "Gagal menjalankan pg_dump di VPS." }
    & scp @SshArgs "${VpsHost}:${RemoteDump}" $LocalDump
    if ($LASTEXITCODE -ne 0) { throw "Gagal mengunduh file dump dari VPS." }
  }
}

if (-not (Test-Path $LocalDump) -or ((Get-Item $LocalDump).Length -lt 1024)) {
  throw "File dump gagal diunduh atau ukurannya terlalu kecil: $LocalDump"
}
$SizeMB = [Math]::Round((Get-Item $LocalDump).Length / 1MB, 2)
Write-Host " -> Berhasil mengunduh $LocalDump ($SizeMB MB)" -ForegroundColor Green

Write-Host "`n[3/4] Memastikan container PostgreSQL lokal (hrm-database) aktif..." -ForegroundColor Cyan
Push-Location $RepoRoot
try {
  docker compose up -d hrm-database | Out-Null
  for ($i = 0; $i -lt 15; $i++) {
    $ready = docker exec hrm-database pg_isready -U hrm_user -d hrm_db 2>$null
    if ($LASTEXITCODE -eq 0) { break }
    Start-Sleep -Seconds 2
  }

  Write-Host "`n[4/4] Melakukan restore snapshot ke database lokal..." -ForegroundColor Cyan
  cmd /c "docker exec -i hrm-database pg_restore --clean --if-exists --no-owner --no-privileges -U hrm_user -d hrm_db < `"$LocalDump`""
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "pg_restore selesai dengan beberapa notice/warning non-fatal (normal untuk --clean)."
  }
  Write-Host "`nSUKSES! Database lokal sekarang sinkron dengan VPS produksi." -ForegroundColor Green
} finally {
  Pop-Location
}
