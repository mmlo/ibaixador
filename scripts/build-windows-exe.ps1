[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $RootDir

$manifest = Get-Content -LiteralPath (Join-Path $RootDir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = [string]$manifest.version
if (-not $Version) {
    throw "Missing version in manifest.json"
}

$ExtZip = Join-Path $RootDir "dist\ibaixador-v$Version.zip"
if (-not (Test-Path -LiteralPath $ExtZip)) {
    throw "Extension archive not found: $ExtZip. Run scripts/build.sh first."
}

$IcoPath = Join-Path $RootDir "installer\windows-exe\ibaixador.ico"
if (-not (Test-Path -LiteralPath $IcoPath)) {
    Write-Host "==> Generating ibaixador.ico..."
    & python (Join-Path $RootDir "scripts\generate-ico.py")
    if ($LASTEXITCODE -ne 0) { throw "Failed to generate ibaixador.ico" }
}

$IsccCandidates = @()
$cmdIscc = Get-Command "ISCC.exe" -ErrorAction SilentlyContinue
if ($cmdIscc) { $IsccCandidates += $cmdIscc.Source }
$IsccCandidates += "C:\Program Files (x86)\Inno Setup 6\ISCC.exe"
$IsccCandidates += "C:\Program Files\Inno Setup 6\ISCC.exe"

$IsccExe = $IsccCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if (-not $IsccExe) {
    throw "Inno Setup 6 (ISCC.exe) not found. Install via: choco install innosetup -y (or winget install JRSoftware.InnoSetup)"
}

$StagingBase = Join-Path $RootDir "dist\_exe_staging"
$StagingExt = Join-Path $StagingBase "extension"
if (Test-Path -LiteralPath $StagingBase) {
    Remove-Item -LiteralPath $StagingBase -Recurse -Force
}
New-Item -ItemType Directory -Path $StagingExt -Force | Out-Null

try {
    Write-Host "==> Extracting $ExtZip to staging..."
    Expand-Archive -LiteralPath $ExtZip -DestinationPath $StagingExt -Force

    $IssPath = Join-Path $RootDir "installer\windows-exe\iBaixador.iss"
    Write-Host "==> Compiling iBaixador-v$Version-Setup.exe with $IsccExe..."
    & $IsccExe "/DMyAppVersion=$Version" "/DStagingExtDir=$StagingExt" "$IssPath"
    if ($LASTEXITCODE -ne 0) {
        throw "ISCC.exe failed with exit code $LASTEXITCODE"
    }
} finally {
    if (Test-Path -LiteralPath $StagingBase) {
        Remove-Item -LiteralPath $StagingBase -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$ExeOut = Join-Path $RootDir "dist\iBaixador-v$Version-Setup.exe"
if (-not (Test-Path -LiteralPath $ExeOut)) {
    throw "Expected installer not generated: $ExeOut"
}

$info = Get-Item -LiteralPath $ExeOut
$hash = (Get-FileHash -LiteralPath $ExeOut -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "[OK] Installer ready: $ExeOut ($([math]::Round($info.Length / 1KB, 1)) KB)" -ForegroundColor Green
Write-Host "     SHA256: $hash"
