[CmdletBinding()]
param(
    [string]$ZipPath = "",
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "iBaixador"),
    [switch]$WithHelper,
    [switch]$NoHelper,
    [switch]$InstallPython,
    [switch]$InstallYtDlp,
    [switch]$InstallFfmpeg,
    [switch]$InstallDeno,
    [switch]$InstallAllDeps,
    [switch]$Uninstall,
    [switch]$NoOpen,
    [switch]$Silent
)

$ErrorActionPreference = "Stop"
$FallbackRepo = "mmlo/ibaixador"

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch {
}

function Write-Step([string]$Msg) {
    Write-Host "==> $Msg" -ForegroundColor Cyan
}

function Write-Ok([string]$Msg) {
    Write-Host "[OK] $Msg" -ForegroundColor Green
}

function Write-WarnMsg([string]$Msg) {
    Write-Host "[AVISO] $Msg" -ForegroundColor Yellow
}

function Get-StartupVbsPath {
    $startupDir = [Environment]::GetFolderPath("Startup")
    return (Join-Path $startupDir "iBaixador-Helper.vbs")
}

function Stop-iBaixadorHelper([string]$TargetDir) {
    $expectedHelper = Join-Path $TargetDir "helper\ibaixador_helper.py"
    try {
        $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
            $_.CommandLine -and ($_.CommandLine -like "*$expectedHelper*")
        }
        foreach ($p in $procs) {
            try {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
            } catch {
            }
        }
    } catch {
    }
}

function Invoke-Uninstall([string]$TargetDir) {
    Write-Step "Desinstalando iBaixador de: $TargetDir"

    if (-not $Silent) {
        $ans = Read-Host "Deseja remover a pasta '$TargetDir' e o atalho do Companion Helper? [s/N]"
        if ($ans -notmatch '^(s|sim|y|yes)$') {
            Write-Host "Desinstalação cancelada."
            return
        }
    }

    Stop-iBaixadorHelper $TargetDir

    $expectedHelper = Join-Path $TargetDir "helper\ibaixador_helper.py"
    $startupFiles = @(
        (Get-StartupVbsPath),
        (Join-Path ([Environment]::GetFolderPath("Startup")) "iBaixador Helper.vbs")
    )
    foreach ($sf in $startupFiles) {
        if (Test-Path -LiteralPath $sf) {
            $content = Get-Content -LiteralPath $sf -Raw -ErrorAction SilentlyContinue
            if ($content -and ($content.IndexOf($expectedHelper, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
                Remove-Item -LiteralPath $sf -Force -ErrorAction SilentlyContinue
                Write-Ok "Atalho de inicialização removido: $sf"
            }
        }
    }

    if (Test-Path -LiteralPath $TargetDir) {
        Remove-Item -LiteralPath $TargetDir -Recurse -Force
        Write-Ok "Pasta removida: $TargetDir"
    } else {
        Write-WarnMsg "Pasta não encontrada: $TargetDir"
    }

    Write-Host ""
    Write-Host "Para concluir, abra chrome://extensions no navegador e remova o cartão do iBaixador." -ForegroundColor Gray
}

function Get-VersionScore([string]$FileName) {
    if ($FileName -match 'ibaixador-v(\d+)\.(\d+)\.(\d+)') {
        return ([int]$Matches[1] * 1000000) + ([int]$Matches[2] * 1000) + [int]$Matches[3]
    }
    return 0
}

function Find-LocalExtensionZip([string]$ExplicitPath) {
    if ($ExplicitPath) {
        if (-not (Test-Path -LiteralPath $ExplicitPath)) {
            throw "Arquivo ZIP especificado não encontrado: $ExplicitPath"
        }
        return (Resolve-Path -LiteralPath $ExplicitPath).Path
    }

    $candidates = @()
    $searchDirs = @()
    if ($PSScriptRoot) {
        $searchDirs += $PSScriptRoot
        $parent = Split-Path -Path $PSScriptRoot -Parent
        if ($parent) { $searchDirs += $parent }
    }
    $searchDirs += (Get-Location).Path
    $downloads = Join-Path $HOME "Downloads"
    $searchDirs += $downloads
    $searchDirs += (Join-Path $downloads "Telegram Desktop")

    $seenDirs = @{}
    foreach ($dir in $searchDirs) {
        if (-not $dir -or $seenDirs.ContainsKey($dir)) { continue }
        $seenDirs[$dir] = $true
        if (Test-Path -LiteralPath $dir) {
            $files = Get-ChildItem -LiteralPath $dir -Filter "ibaixador-v*.zip" -File -ErrorAction SilentlyContinue | Where-Object {
                $_.Name -notlike "*-bundle.zip"
            }
            if ($files) {
                $candidates += $files
            }
        }
    }

    if ($candidates.Count -eq 0) {
        return $null
    }

    $best = $candidates | Sort-Object -Property @{Expression = { Get-VersionScore $_.Name }; Descending = $true}, @{Expression = { $_.LastWriteTime }; Descending = $true} | Select-Object -First 1
    return $best.FullName
}

function Download-LatestZipFromGitHub([string]$TempDir) {
    $apiUrl = "https://api.github.com/repos/$FallbackRepo/releases/latest"
    Write-Step "Consultando última versão no GitHub Releases..."
    $headers = @{ "User-Agent" = "iBaixador-Installer" }
    $rel = Invoke-RestMethod -Uri $apiUrl -Headers $headers -TimeoutSec 20
    $asset = $rel.assets | Where-Object { $_.name -like "ibaixador-v*.zip" -and $_.name -notlike "*-bundle.zip" } | Select-Object -First 1
    if (-not $asset) {
        throw "Nenhum arquivo ibaixador-v*.zip encontrado no último release do GitHub."
    }
    if (-not (Test-Path -LiteralPath $TempDir)) {
        New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
    }
    $dest = Join-Path $TempDir $asset.name
    Write-Step "Baixando $($asset.name)..."
    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $dest -Headers $headers -UseBasicParsing -TimeoutSec 60

    $shaAsset = $rel.assets | Where-Object { $_.name -eq "SHA256SUMS.txt" } | Select-Object -First 1
    if ($shaAsset) {
        $shaDest = Join-Path $TempDir "SHA256SUMS.txt"
        try {
            Invoke-WebRequest -Uri $shaAsset.browser_download_url -OutFile $shaDest -Headers $headers -UseBasicParsing -TimeoutSec 20
        } catch {
        }
    }
    return $dest
}

function Verify-ZipChecksumIfPresent([string]$ZipFile) {
    $zipDir = Split-Path -Path $ZipFile -Parent
    $zipName = Split-Path -Path $ZipFile -Leaf
    $sumsFile = Join-Path $zipDir "SHA256SUMS.txt"
    if (-not (Test-Path -LiteralPath $sumsFile)) {
        return
    }

    $lines = Get-Content -LiteralPath $sumsFile -Encoding UTF8 -ErrorAction SilentlyContinue
    foreach ($line in $lines) {
        if ($line -match '^\s*([a-fA-F0-9]{64})\s+\*?(.+?)\s*$') {
            $expected = $Matches[1].ToLowerInvariant()
            $targetName = Split-Path -Path $Matches[2] -Leaf
            if ($targetName -eq $zipName) {
                $actual = (Get-FileHash -LiteralPath $ZipFile -Algorithm SHA256).Hash.ToLowerInvariant()
                if ($actual -ne $expected) {
                    throw "Falha na verificação SHA-256 para $zipName! Esperado: $expected | Obtido: $actual"
                }
                Write-Ok "Integridade SHA-256 verificada ($zipName)."
                return
            }
        }
    }
}

function Find-PythonCommand([string]$TargetDir = "") {
    if ($TargetDir) {
        $portablePyW = Join-Path $TargetDir "python\pythonw.exe"
        if (Test-Path -LiteralPath $portablePyW) {
            return @{ Exe = $portablePyW; ArgsPrefix = "" }
        }
        $portablePy = Join-Path $TargetDir "python\python.exe"
        if (Test-Path -LiteralPath $portablePy) {
            return @{ Exe = $portablePy; ArgsPrefix = "" }
        }
    }
    foreach ($cmdName in @("pythonw", "python", "py")) {
        $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
        if ($cmd) {
            if ($cmdName -eq "py") {
                return @{ Exe = $cmd.Source; ArgsPrefix = "-3 " }
            }
            return @{ Exe = $cmd.Source; ArgsPrefix = "" }
        }
    }
    return $null
}

function Find-LocalOrSystemTool([string]$TargetDir, [string]$ExeName) {
    if ($TargetDir) {
        $portable = Join-Path (Join-Path $TargetDir "bin") $ExeName
        if (Test-Path -LiteralPath $portable) {
            return $portable
        }
    }
    $base = [System.IO.Path]::GetFileNameWithoutExtension($ExeName)
    $cmd = Get-Command $base -ErrorAction SilentlyContinue
    if ($cmd) {
        return $cmd.Source
    }
    return $null
}

function Try-WingetInstall([string]$PackageId, [switch]$UserScope) {
    $wg = Get-Command "winget" -ErrorAction SilentlyContinue
    if (-not $wg) { return $false }
    try {
        $argsList = @("install", "--id", $PackageId, "--exact", "--silent", "--accept-package-agreements", "--accept-source-agreements")
        if ($UserScope) { $argsList += @("--scope", "user") }
        $proc = Start-Process -FilePath $wg.Source -ArgumentList $argsList -Wait -PassThru -NoNewWindow
        return ($proc.ExitCode -eq 0)
    } catch {
        return $false
    }
}

function Install-PortableTool([string]$TargetDir, [string]$ToolId) {
    $headers = @{ "User-Agent" = "iBaixador-Installer" }
    $binDir = Join-Path $TargetDir "bin"
    if ($ToolId -eq "python") {
        $pyDir = Join-Path $TargetDir "python"
        $pyExe = Join-Path $pyDir "python.exe"
        if (Test-Path -LiteralPath $pyExe) { return $true }
        Write-Step "Baixando Python 3.12 portátil..."
        $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-py-" + [guid]::NewGuid().ToString("N") + ".zip")
        try {
            Invoke-WebRequest -Uri "https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip" -OutFile $tmpZip -Headers $headers -UseBasicParsing -TimeoutSec 120
            if (-not (Test-Path -LiteralPath $pyDir)) { New-Item -ItemType Directory -Path $pyDir -Force | Out-Null }
            Expand-Archive -LiteralPath $tmpZip -DestinationPath $pyDir -Force
            if (Test-Path -LiteralPath $pyExe) { Write-Ok "Python 3.12 instalado em $pyDir"; return $true }
        } catch {
            Write-WarnMsg "Falha no download do Python portátil: $($_.Exception.Message)"
        } finally {
            if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
        }
        return (Try-WingetInstall -PackageId "Python.Python.3.12" -UserScope)
    }

    if (-not (Test-Path -LiteralPath $binDir)) { New-Item -ItemType Directory -Path $binDir -Force | Out-Null }

    if ($ToolId -eq "ytdlp") {
        $dest = Join-Path $binDir "yt-dlp.exe"
        Write-Step "Baixando yt-dlp..."
        try {
            Invoke-WebRequest -Uri "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe" -OutFile $dest -Headers $headers -UseBasicParsing -TimeoutSec 120
            if (Test-Path -LiteralPath $dest) { Write-Ok "yt-dlp instalado em $dest"; return $true }
        } catch {
            Write-WarnMsg "Falha no download do yt-dlp: $($_.Exception.Message)"
        }
        return (Try-WingetInstall -PackageId "yt-dlp.yt-dlp")
    }

    if ($ToolId -eq "ffmpeg") {
        $dest = Join-Path $binDir "ffmpeg.exe"
        Write-Step "Baixando FFmpeg..."
        $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-ff-" + [guid]::NewGuid().ToString("N") + ".zip")
        $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-ff-ext-" + [guid]::NewGuid().ToString("N"))
        try {
            Invoke-WebRequest -Uri "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip" -OutFile $tmpZip -Headers $headers -UseBasicParsing -TimeoutSec 240
            Expand-Archive -LiteralPath $tmpZip -DestinationPath $tmpDir -Force
            $ffExe = Get-ChildItem -LiteralPath $tmpDir -Filter "ffmpeg.exe" -Recurse -File | Select-Object -First 1
            $fpExe = Get-ChildItem -LiteralPath $tmpDir -Filter "ffprobe.exe" -Recurse -File | Select-Object -First 1
            if ($ffExe) {
                Copy-Item -LiteralPath $ffExe.FullName -Destination $dest -Force
                if ($fpExe) { Copy-Item -LiteralPath $fpExe.FullName -Destination (Join-Path $binDir "ffprobe.exe") -Force }
                Write-Ok "FFmpeg instalado em $dest"
                return $true
            }
        } catch {
            Write-WarnMsg "Falha no download do FFmpeg: $($_.Exception.Message)"
        } finally {
            if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
            if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
        }
        return (Try-WingetInstall -PackageId "Gyan.FFmpeg")
    }

    if ($ToolId -eq "deno") {
        $dest = Join-Path $binDir "deno.exe"
        Write-Step "Baixando Deno..."
        $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-dn-" + [guid]::NewGuid().ToString("N") + ".zip")
        $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-dn-ext-" + [guid]::NewGuid().ToString("N"))
        try {
            Invoke-WebRequest -Uri "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip" -OutFile $tmpZip -Headers $headers -UseBasicParsing -TimeoutSec 120
            Expand-Archive -LiteralPath $tmpZip -DestinationPath $tmpDir -Force
            $denoExe = Get-ChildItem -LiteralPath $tmpDir -Filter "deno.exe" -Recurse -File | Select-Object -First 1
            if ($denoExe) {
                Copy-Item -LiteralPath $denoExe.FullName -Destination $dest -Force
                Write-Ok "Deno instalado em $dest"
                return $true
            }
        } catch {
            Write-WarnMsg "Falha no download do Deno: $($_.Exception.Message)"
        } finally {
            if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
            if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
        }
        return (Try-WingetInstall -PackageId "DenoLand.Deno")
    }
    return $false
}

function Get-EmbeddedGuideTemplate {
    return @'
<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>iBaixador v__IBX_VERSION__ — Guia de Instalação Local</title>
  <link rel="icon" type="image/png" href="extension/icons/icon48.png" />
  <style>
    :root { color-scheme: dark; --bg:#0b0e14; --surface:#131823; --surface-2:#192130; --border:#263147; --text:#eef2f8; --muted:#9aa7bd; --accent:#38bdf8; --accent-2:#22c55e; --warn:#f59e0b; --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; --sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; }
    * { box-sizing: border-box; }
    body { margin:0; padding:28px 18px 48px; font-family:var(--sans); background:radial-gradient(circle at top right,#142238 0%,var(--bg) 52%); color:var(--text); line-height:1.55; }
    .container { max-width:820px; margin:0 auto; }
    .hero { background:linear-gradient(135deg,rgba(56,189,248,.14),rgba(34,197,94,.08)); border:1px solid var(--border); border-radius:16px; padding:24px 26px; margin-bottom:20px; }
    .hero-top { display:flex; align-items:center; gap:14px; }
    .hero-avatar { width:56px; height:56px; border-radius:14px; flex-shrink:0; }
    .badges { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:12px; }
    .badge { display:inline-flex; align-items:center; padding:4px 10px; border-radius:999px; font-size:12px; font-weight:600; background:var(--surface-2); border:1px solid var(--border); color:var(--accent); }
    .badge.ok { color:var(--accent-2); }
    h1 { margin:0 0 8px; font-size:26px; }
    .subtitle { margin:0; color:var(--muted); font-size:15px; }
    .card { background:var(--surface); border:1px solid var(--border); border-radius:14px; padding:20px 22px; margin-bottom:16px; }
    .card h2 { margin:0 0 12px; font-size:17px; color:#fff; }
    .path-box { display:flex; flex-wrap:wrap; gap:10px; align-items:center; background:#0a0d12; border:1px solid var(--border); border-radius:10px; padding:12px 14px; }
    .path-box code { flex:1 1 320px; font-family:var(--mono); font-size:13px; color:#7dd3fc; word-break:break-all; user-select:all; }
    button.btn { border:1px solid #2b4c6f; background:#0ea5e9; color:#06101b; font-weight:700; font-size:13px; padding:9px 14px; border-radius:8px; cursor:pointer; }
    button.btn.secondary { background:var(--surface-2); color:var(--text); border-color:var(--border); font-weight:600; }
    button.btn.copied { background:var(--accent-2); border-color:var(--accent-2); color:#051b0d; }
    .browser-row { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }
    .steps { margin:0; padding-left:20px; }
    .steps li { margin-bottom:12px; }
    kbd { display:inline-block; padding:2px 7px; font-family:var(--mono); font-size:12px; background:var(--surface-2); border:1px solid var(--border); border-radius:6px; color:#fff; }
    .note { margin-top:12px; padding:11px 13px; border-radius:10px; background:rgba(245,158,11,.1); border:1px solid rgba(245,158,11,.35); color:#fde68a; font-size:13px; }
    .status-line { font-size:14px; color:var(--muted); margin:0; }
    .status-line strong { color:var(--text); }
  </style>
</head>
<body>
  <main class="container">
    <section class="hero">
      <div class="hero-top">
        <img class="hero-avatar" src="extension/icons/icon128.png" alt="iBaixador" width="56" height="56" onerror="this.style.display='none'" />
        <div>
          <div class="badges"><span class="badge">iBaixador v__IBX_VERSION__</span><span class="badge">__IBX_OS_LABEL__</span><span class="badge ok">100% Local &amp; Offline</span></div>
          <h1>__IBX_MODE_TITLE__</h1>
          <p class="subtitle">__IBX_MODE_NOTE__</p>
        </div>
      </div>
    </section>
    <section class="card">
      <h2>1. Pasta da extensão instalada</h2>
      <div class="path-box"><code id="install-path">__IBX_INSTALL_PATH__</code><button type="button" class="btn" data-copy-target="install-path">Copiar caminho</button></div>
      <div class="note">Não apague esta pasta após carregar no navegador: o Chrome/Brave/Edge lê os arquivos da extensão diretamente dela.</div>
    </section>
    <section class="card">
      <h2>2. Carregar no navegador (3 passos)</h2>
      <ol class="steps">
        <li>Abra a página de extensões do seu navegador:
          <div class="browser-row">
            <button type="button" class="btn secondary" data-copy-text="chrome://extensions">Copiar chrome://extensions</button>
            <button type="button" class="btn secondary" data-copy-text="brave://extensions">Copiar brave://extensions</button>
            <button type="button" class="btn secondary" data-copy-text="edge://extensions">Copiar edge://extensions</button>
          </div>
        </li>
        <li>Ative o <strong>Modo do desenvolvedor</strong> no canto superior direito.</li>
        <li>Clique em <strong>Carregar sem compactação</strong>, cole o caminho com <kbd>__IBX_PASTE_SHORTCUT__</kbd> e confirme.</li>
      </ol>
    </section>
    <section class="card">
      <h2>3. Atualizações futuras sem perder Favoritos</h2>
      <p class="status-line">Ao instalar uma nova versão na mesma pasta, abra <code>chrome://extensions</code> e clique em <strong>↻ (Recarregar)</strong> no cartão do iBaixador. Seus Favoritos (IndexedDB) permanecem intactos.</p>
    </section>
    <section class="card">
      <h2>4. Companion Helper Local (opcional)</h2>
      <p class="status-line"><strong>Status:</strong> __IBX_HELPER_STATUS__</p>
    </section>
    <section class="card">
      <h2>5. Desenvolvedor &amp; Suporte no Telegram</h2>
      <p class="status-line"><strong>Canal oficial (Desenvolvedor):</strong> <a href="https://t.me/iBaixadorBOT" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">https://t.me/iBaixadorBOT</a></p>
      <p class="status-line" style="margin-top:6px;"><strong>Grupo para dúvidas e suporte:</strong> <a href="https://t.me/iBaixador" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">https://t.me/iBaixador</a></p>
    </section>
  </main>
  <script>
    (function(){
      function fb(t){var a=document.createElement('textarea');a.value=t;a.style.position='fixed';a.style.top='-9999px';document.body.appendChild(a);a.select();try{document.execCommand('copy');}catch(e){}document.body.removeChild(a);}
      document.querySelectorAll('button[data-copy-target],button[data-copy-text]').forEach(function(b){
        b.addEventListener('click',function(){
          var tid=b.getAttribute('data-copy-target');
          var txt=tid?(document.getElementById(tid)||{}).textContent:b.getAttribute('data-copy-text');
          var orig=b.getAttribute('data-orig')||b.textContent; b.setAttribute('data-orig',orig);
          var done=function(){b.textContent='Copiado!';b.classList.add('copied');setTimeout(function(){b.textContent=orig;b.classList.remove('copied');},1600);};
          if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText((txt||'').trim()).then(done).catch(function(){fb((txt||'').trim());done();});}else{fb((txt||'').trim());done();}
        });
      });
    })();
  </script>
</body>
</html>
'@
}

if ($Uninstall) {
    Invoke-Uninstall $InstallDir
    exit 0
}

Write-Host ""
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host "  iBaixador — Instalador Local (Windows)" -ForegroundColor Cyan
Write-Host "============================================================" -ForegroundColor Cyan
Write-Host ""

$TempDownloadDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-dl-" + [guid]::NewGuid().ToString("N"))

try {
    $ResolvedZip = Find-LocalExtensionZip $ZipPath
    if (-not $ResolvedZip) {
        Write-WarnMsg "Arquivo ibaixador-v*.zip não encontrado localmente."
        $shouldDownload = $false
        if ($Silent) {
            $shouldDownload = $true
        } else {
            $ans = Read-Host "Deseja baixar a versão mais recente do servidor oficial (GitHub)? [S/n]"
            if ($ans -eq "" -or $ans -match '^(s|sim|y|yes)$') {
                $shouldDownload = $true
            }
        }
        if (-not $shouldDownload) {
            throw "Coloque o arquivo ibaixador-vX.Y.Z.zip na mesma pasta deste script e tente novamente."
        }
        $ResolvedZip = Download-LatestZipFromGitHub $TempDownloadDir
    }

    Write-Step "Pacote selecionado: $ResolvedZip"
    Verify-ZipChecksumIfPresent $ResolvedZip

    if (-not (Test-Path -LiteralPath $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }

    $ExtDir = Join-Path $InstallDir "extension"
    $StagingDir = Join-Path $InstallDir "_staging"
    $IsUpdate = $false
    $PreviousVersion = ""
    $ExistingManifest = Join-Path $ExtDir "manifest.json"
    if (Test-Path -LiteralPath $ExistingManifest) {
        $IsUpdate = $true
        try {
            $prevObj = Get-Content -LiteralPath $ExistingManifest -Raw -Encoding UTF8 | ConvertFrom-Json
            $PreviousVersion = [string]$prevObj.version
        } catch {
        }
    }

    if (Test-Path -LiteralPath $StagingDir) {
        Remove-Item -LiteralPath $StagingDir -Recurse -Force
    }

    Write-Step "Extraindo extensão..."
    Expand-Archive -LiteralPath $ResolvedZip -DestinationPath $StagingDir -Force

    if (-not (Test-Path -LiteralPath (Join-Path $StagingDir "manifest.json"))) {
        $subDirs = Get-ChildItem -LiteralPath $StagingDir -Directory
        if ($subDirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $subDirs[0].FullName "manifest.json"))) {
            $inner = $subDirs[0].FullName
            Get-ChildItem -LiteralPath $inner -Force | ForEach-Object {
                Move-Item -LiteralPath $_.FullName -Destination $StagingDir -Force
            }
            Remove-Item -LiteralPath $inner -Recurse -Force
        } else {
            throw "O arquivo ZIP não contém manifest.json válido na raiz."
        }
    }

    Stop-iBaixadorHelper $InstallDir

    if (Test-Path -LiteralPath $ExtDir) {
        Remove-Item -LiteralPath $ExtDir -Recurse -Force
    }
    Move-Item -LiteralPath $StagingDir -Destination $ExtDir -Force

    $manifestObj = Get-Content -LiteralPath (Join-Path $ExtDir "manifest.json") -Raw -Encoding UTF8 | ConvertFrom-Json
    $Version = [string]$manifestObj.version
    Set-Content -LiteralPath (Join-Path $InstallDir "version.txt") -Value $Version -Encoding UTF8

    if ($IsUpdate) {
        Write-Ok "Extensão atualizada (v$PreviousVersion -> v$Version) em: $ExtDir"
    } else {
        Write-Ok "Extensão instalada (v$Version) em: $ExtDir"
    }

    # --- Companion Helper (Opcional) ---
    $HelperStatus = "Não instalado (opcional — a extensão funciona normalmente sem ele)"
    $InstallHelper = $false
    if ($WithHelper -or $InstallAllDeps -or $InstallPython -or $InstallYtDlp -or $InstallFfmpeg -or $InstallDeno) {
        $InstallHelper = $true
    } elseif ($NoHelper -or $Silent) {
        $InstallHelper = $false
    } else {
        Write-Host ""
        Write-Host "Companion Helper Local (opcional — porta 47891):" -ForegroundColor Cyan
        Write-Host "  Motivo: conecta o navegador a ferramentas locais para baixar YouTube/Reddit/1000+ sites," -ForegroundColor Gray
        Write-Host "  unir vídeo+áudio 1080p/4K, extrair MP3 e recortar trechos (Início:Fim)." -ForegroundColor Gray
        Write-Host "  (Sem ele, a extensão continua funcionando para imagens, GIFs, MP4 diretos e X.com.)" -ForegroundColor DarkGray
        $ansHelper = Read-Host "Deseja instalar o Companion Helper e escolher os aplicativos auxiliares? [s/N]"
        if ($ansHelper -match '^(s|sim|y|yes)$') {
            $InstallHelper = $true
        }
    }

    if ($InstallHelper) {
        Write-Step "Configurando Companion Helper local..."
        $HelperDir = Join-Path $InstallDir "helper"
        if (-not (Test-Path -LiteralPath $HelperDir)) {
            New-Item -ItemType Directory -Path $HelperDir -Force | Out-Null
        }
        $HelperDest = Join-Path $HelperDir "ibaixador_helper.py"

        $HelperSrc = $null
        $helperCandidates = @()
        if ($PSScriptRoot) {
            $helperCandidates += (Join-Path $PSScriptRoot "helper\ibaixador_helper.py")
            $parentDir = Split-Path -Path $PSScriptRoot -Parent
            if ($parentDir) {
                $helperCandidates += (Join-Path $parentDir "helper\ibaixador_helper.py")
            }
        }
        foreach ($hc in $helperCandidates) {
            if (Test-Path -LiteralPath $hc) {
                $HelperSrc = $hc
                break
            }
        }

        if ($HelperSrc) {
            Copy-Item -LiteralPath $HelperSrc -Destination $HelperDest -Force
        } else {
            $rawUrl = "https://raw.githubusercontent.com/$FallbackRepo/v$Version/helper/ibaixador_helper.py"
            try {
                Invoke-WebRequest -Uri $rawUrl -OutFile $HelperDest -UseBasicParsing -TimeoutSec 20
            } catch {
                $mainRawUrl = "https://raw.githubusercontent.com/$FallbackRepo/main/helper/ibaixador_helper.py"
                Invoke-WebRequest -Uri $mainRawUrl -OutFile $HelperDest -UseBasicParsing -TimeoutSec 20
            }
        }

        $depCatalog = @(
            @{ Id = "python"; Name = "Python 3 (Portátil)"; Flag = ($InstallPython -or $InstallAllDeps); Present = [bool](Find-PythonCommand $InstallDir); Reason = "Motor que executa o Companion Helper em segundo plano (sem alterar o sistema)." },
            @{ Id = "ytdlp"; Name = "yt-dlp"; Flag = ($InstallYtDlp -or $InstallAllDeps); Present = [bool](Find-LocalOrSystemTool $InstallDir "yt-dlp.exe"); Reason = "Baixa vídeos e áudios de YouTube, Reddit, Vimeo, Twitch e 1000+ sites." },
            @{ Id = "ffmpeg"; Name = "FFmpeg"; Flag = ($InstallFfmpeg -or $InstallAllDeps); Present = [bool](Find-LocalOrSystemTool $InstallDir "ffmpeg.exe"); Reason = "Une vídeo+áudio 1080p/4K em MP4, extrai MP3 e recorta trechos (Início:Fim)." },
            @{ Id = "deno"; Name = "Deno (Runtime JS)"; Flag = ($InstallDeno -or $InstallAllDeps); Present = [bool](Find-LocalOrSystemTool $InstallDir "deno.exe"); Reason = "Resolve desafios anti-bot modernos do YouTube usados pelo yt-dlp." }
        )

        if (-not $Silent -and (-not $InstallAllDeps)) {
            Write-Host ""
            Write-Host "Aplicativos auxiliares opcionais (instalados em $InstallDir sem Admin):" -ForegroundColor Cyan
            foreach ($dep in $depCatalog) {
                $badge = if ($dep.Present) { "[Já instalado]" } else { "[Não instalado]" }
                $color = if ($dep.Present) { "Green" } else { "Yellow" }
                Write-Host ("  • {0} {1}" -f $dep.Name, $badge) -ForegroundColor $color
                Write-Host ("    Motivo: {0}" -f $dep.Reason) -ForegroundColor Gray
            }
            Write-Host ""
        }

        foreach ($dep in $depCatalog) {
            $shouldInstallDep = $false
            if ($dep.Flag) {
                $shouldInstallDep = $true
            } elseif ((-not $dep.Present) -and (-not $Silent)) {
                $ansDep = Read-Host ("Instalar {0}? ({1}) [S/n]" -f $dep.Name, $dep.Reason)
                if ($ansDep -eq "" -or $ansDep -match '^(s|sim|y|yes)$') {
                    $shouldInstallDep = $true
                }
            }
            if ($shouldInstallDep) {
                [void](Install-PortableTool $InstallDir $dep.Id)
            }
        }

        $pyInfo = Find-PythonCommand $InstallDir
        $ytdlpCmd = Find-LocalOrSystemTool $InstallDir "yt-dlp.exe"
        $ffmpegCmd = Find-LocalOrSystemTool $InstallDir "ffmpeg.exe"
        $denoCmd = Find-LocalOrSystemTool $InstallDir "deno.exe"

        $vbsDest = Join-Path $HelperDir "start-helper.vbs"
        $startupVbs = Get-StartupVbsPath
        $pyExeForVbs = if ($pyInfo) { $pyInfo.Exe } else { "pythonw" }
        $pyPrefix = if ($pyInfo) { $pyInfo.ArgsPrefix } else { "" }

        $vbsContent = @"
Set WshShell = CreateObject("WScript.Shell")
WshShell.Run """$pyExeForVbs"" $pyPrefix""$HelperDest""", 0, False
"@
        Set-Content -LiteralPath $vbsDest -Value $vbsContent -Encoding ASCII
        Copy-Item -LiteralPath $vbsDest -Destination $startupVbs -Force

        $pyLabel = if ($pyInfo) { "OK" } else { "ausente" }
        $ytLabel = if ($ytdlpCmd) { "OK" } else { "ausente" }
        $ffLabel = if ($ffmpegCmd) { "OK" } else { "ausente" }
        $dnLabel = if ($denoCmd) { "OK" } else { "ausente" }

        if ($pyInfo) {
            Start-Process -FilePath "wscript.exe" -ArgumentList "`"$vbsDest`"" -WindowStyle Hidden
            Start-Sleep -Milliseconds 900
            $healthy = $false
            try {
                $resp = Invoke-WebRequest -Uri "http://127.0.0.1:47891/health" -UseBasicParsing -TimeoutSec 3
                if ($resp.StatusCode -eq 200) { $healthy = $true }
            } catch {
            }
            if ($healthy) {
                Write-Ok "Companion Helper ativo em http://127.0.0.1:47891"
                $HelperStatus = "Instalado e ativo em 127.0.0.1:47891 (Python: $pyLabel | yt-dlp: $ytLabel | FFmpeg: $ffLabel | Deno: $dnLabel)"
            } else {
                Write-WarnMsg "Companion Helper configurado em Startup, mas não respondeu ao teste imediato."
                $HelperStatus = "Configurado em Startup (Python: $pyLabel | yt-dlp: $ytLabel | FFmpeg: $ffLabel | Deno: $dnLabel)"
            }
        } else {
            Write-WarnMsg "Python 3 não encontrado — o Helper precisa de Python 3 para iniciar."
            $HelperStatus = "Arquivos copiados, mas requer Python 3 (yt-dlp: $ytLabel | FFmpeg: $ffLabel | Deno: $dnLabel)"
        }
    }

    # --- Copiar script e criar desinstalador ---
    $SelfDest = Join-Path $InstallDir "install-windows.ps1"
    if ($PSCommandPath -and ($PSCommandPath -ne $SelfDest)) {
        Copy-Item -LiteralPath $PSCommandPath -Destination $SelfDest -Force
    }

    $UninstallBat = Join-Path $InstallDir "Desinstalar-iBaixador.bat"
    $uninstallBatBody = "@echo off`r`nchcp 65001 >nul`r`npowershell.exe -NoProfile -ExecutionPolicy Bypass -File `"%~dp0install-windows.ps1`" -Uninstall`r`npause`r`n"
    [System.IO.File]::WriteAllText($UninstallBat, $uninstallBatBody, [System.Text.UTF8Encoding]::new($false))

    # --- Renderizar guia HTML local ---
    $TemplateHtml = $null
    if ($PSScriptRoot) {
        foreach ($cand in @((Join-Path $PSScriptRoot "guia-instalacao.html"), (Join-Path $PSScriptRoot "guia-instalacao.template.html"))) {
            if (Test-Path -LiteralPath $cand) {
                $tContent = Get-Content -LiteralPath $cand -Raw -Encoding UTF8
                if ($tContent -match '__IBX_INSTALL_PATH__') {
                    $TemplateHtml = $tContent
                    break
                }
            }
        }
    }
    if (-not $TemplateHtml) {
        $TemplateHtml = Get-EmbeddedGuideTemplate
    }

    $ModeTitle = if ($IsUpdate) { "Atualização concluída!" } else { "Instalação pronta!" }
    $ModeNote = if ($IsUpdate) {
        "Atualizado de v$PreviousVersion para v$Version na mesma pasta fixa. Abra chrome://extensions e clique em Recarregar (↻) — seus Favoritos permanecem intactos."
    } else {
        "A extensão foi extraída em uma pasta permanente. Siga os 3 passos abaixo para ativá-la no seu navegador."
    }

    $RenderedHtml = $TemplateHtml.
        Replace("__IBX_VERSION__", $Version).
        Replace("__IBX_INSTALL_PATH__", $ExtDir).
        Replace("__IBX_OS_LABEL__", "Windows").
        Replace("__IBX_MODE_TITLE__", $ModeTitle).
        Replace("__IBX_MODE_NOTE__", $ModeNote).
        Replace("__IBX_PASTE_SHORTCUT__", "Ctrl+V").
        Replace("__IBX_HELPER_STATUS__", $HelperStatus)

    $GuideOut = Join-Path $InstallDir "guia-instalacao.html"
    [System.IO.File]::WriteAllText($GuideOut, $RenderedHtml, [System.Text.UTF8Encoding]::new($false))

    try {
        Set-Clipboard -Value $ExtDir
        Write-Ok "Caminho da extensão copiado para a área de transferência!"
    } catch {
    }

    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host "  $ModeTitle (iBaixador v$Version)" -ForegroundColor Green
    Write-Host "============================================================" -ForegroundColor Green
    Write-Host "Pasta da extensão: $ExtDir"
    if ($IsUpdate) {
        Write-Host "Próximo passo: abra chrome://extensions e clique em Recarregar (↻)."
    } else {
        Write-Host "Próximo passo:"
        Write-Host "  1. Abra chrome://extensions (ou brave://extensions / edge://extensions)"
        Write-Host "  2. Ative 'Modo do desenvolvedor' (canto superior direito)"
        Write-Host "  3. Clique em 'Carregar sem compactação' e cole (Ctrl+V) o caminho acima"
    }
    Write-Host ""
    Write-Host "Canal oficial (Desenvolvedor): https://t.me/iBaixadorBOT" -ForegroundColor Cyan
    Write-Host "Grupo de dúvidas e suporte:    https://t.me/iBaixador" -ForegroundColor Cyan
    Write-Host ""

    if (-not $NoOpen -and -not $Silent) {
        try {
            Start-Process $GuideOut | Out-Null
        } catch {
        }
        try {
            if ([Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
                [void](Read-Host "Pressione Enter para fechar")
            }
        } catch {
        }
    }
} finally {
    if (Test-Path -LiteralPath $TempDownloadDir) {
        Remove-Item -LiteralPath $TempDownloadDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}
