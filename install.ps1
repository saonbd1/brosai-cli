# BrosAi installer for Windows
# Downloads the latest release binary and adds it to your user PATH.
$ErrorActionPreference = "Stop"

$repo = "saonbd1/brosai-cli"
$installDir = Join-Path $env:LOCALAPPDATA "brosai"
$binPath = Join-Path $installDir "brosai.exe"

New-Item -ItemType Directory -Force -Path $installDir | Out-Null

# Resolve latest release tag
$tag = (Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest").tag_name
Write-Host "Downloading brosai $tag ..."

Invoke-WebRequest -Uri "https://github.com/$repo/releases/download/$tag/brosai.exe" -OutFile $binPath

# Verify against SHA256SUMS when the release ships one
try {
  $sums = Invoke-RestMethod "https://github.com/$repo/releases/download/$tag/SHA256SUMS"
  $want = ($sums -split "`n" | Where-Object { $_ -match "brosai\.exe\s*$" } | Select-Object -First 1) -split "\s+" | Select-Object -First 1
  $got = (Get-FileHash $binPath -Algorithm SHA256).Hash.ToLower()
  if ($want -and $got -ne $want.ToLower()) {
    Remove-Item $binPath -Force
    throw "Checksum mismatch for brosai.exe - download may be corrupt or tampered."
  }
  Write-Host "Checksum verified."
} catch {
  if ($_.Exception.Message -match "Checksum mismatch") { throw }
  Write-Host "No SHA256SUMS asset - skipping checksum verification."
}

# Add to user PATH if not already there
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($userPath -notlike "*$installDir*") {
  [Environment]::SetEnvironmentVariable("Path", "$userPath;$installDir", "User")
  Write-Host "Added $installDir to your user PATH (restart your terminal to pick it up)."
}

Write-Host "Installed: $binPath"
Write-Host "Run 'brosai' to start - the setup wizard will guide you on first run."
