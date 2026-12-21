[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "iBaixador"),
    [string]$AppVersion = "",
    [switch]$InstallPython,
    [switch]$InstallYtDlp,
    [switch]$InstallFfmpeg,
    [switch]$InstallDeno,
    [switch]$SetupHelper,
    [switch]$RenderGuide,
    [switch]$IsUpdate,
    [string]$PreviousVersion = "",
    [switch]$Uninstall,
    [switch]$Silent,
    [switch]$NoOpen
)

$ErrorActionPreference = "Stop"

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch {
}

function Write-Step([string]$Msg) { Write-Host "==> $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg) { Write-Host "[OK] $Msg" -ForegroundColor Green }
function Write-WarnMsg([string]$Msg) { Write-Host "[AVISO] $Msg" -ForegroundColor Yellow }

function Get-StartupVbsPath {
    return (Join-Path ([Environment]::GetFolderPath("Startup")) "iBaixador-Helper.vbs")
}

function Stop-OwnedHelper([string]$TargetDir) {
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

function Invoke-OwnedUninstall([string]$TargetDir) {
    Stop-OwnedHelper $TargetDir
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
            }
        }
    }
}

if ($Uninstall) {
    Invoke-OwnedUninstall $InstallDir
    exit 0
}

function Find-PythonRuntime([string]$TargetDir) {
    $portablePythonW = Join-Path $TargetDir "python\pythonw.exe"
    if (Test-Path -LiteralPath $portablePythonW) {
        return @{ Exe = $portablePythonW; ArgsPrefix = "" }
    }
    $portablePython = Join-Path $TargetDir "python\python.exe"
    if (Test-Path -LiteralPath $portablePython) {
        return @{ Exe = $portablePython; ArgsPrefix = "" }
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

function Find-ToolPath([string]$TargetDir, [string]$ExeName) {
    $portable = Join-Path (Join-Path $TargetDir "bin") $ExeName
    if (Test-Path -LiteralPath $portable) {
        return $portable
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
        if ($UserScope) {
            $argsList += @("--scope", "user")
        }
        $proc = Start-Process -FilePath $wg.Source -ArgumentList $argsList -Wait -PassThru -NoNewWindow
        return ($proc.ExitCode -eq 0)
    } catch {
        return $false
    }
}

function Install-PortablePython([string]$TargetDir) {
    $pyDir = Join-Path $TargetDir "python"
    $pyExe = Join-Path $pyDir "python.exe"
    if (Test-Path -LiteralPath $pyExe) {
        Write-Ok "Python 3 portátil já presente em $pyDir"
        return $true
    }
    $existingSys = Find-PythonRuntime $TargetDir
    if ($existingSys -and (-not $InstallPython)) {
        return $true
    }

    Write-Step "Baixando Python 3.12 portátil (motor do Companion Helper)..."
    $url = "https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip"
    $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-py-" + [guid]::NewGuid().ToString("N") + ".zip")
    try {
        $headers = @{ "User-Agent" = "iBaixador-Installer" }
        Invoke-WebRequest -Uri $url -OutFile $tmpZip -Headers $headers -UseBasicParsing -TimeoutSec 120
        if (-not (Test-Path -LiteralPath $pyDir)) {
            New-Item -ItemType Directory -Path $pyDir -Force | Out-Null
        }
        Expand-Archive -LiteralPath $tmpZip -DestinationPath $pyDir -Force
        if (Test-Path -LiteralPath $pyExe) {
            Write-Ok "Python 3.12 portátil instalado em $pyDir"
            return $true
        }
    } catch {
        Write-WarnMsg "Falha no download direto do Python portátil: $($_.Exception.Message)"
    } finally {
        if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
    }

    Write-Step "Tentando instalar Python 3.12 via winget..."
    if (Try-WingetInstall -PackageId "Python.Python.3.12" -UserScope) {
        Write-Ok "Python 3.12 instalado via winget."
        return $true
    }
    Write-WarnMsg "Não foi possível instalar o Python 3 automaticamente (offline ou sem winget)."
    return $false
}

function Install-PortableYtDlp([string]$TargetDir) {
    $binDir = Join-Path $TargetDir "bin"
    $dest = Join-Path $binDir "yt-dlp.exe"
    if (-not (Test-Path -LiteralPath $binDir)) {
        New-Item -ItemType Directory -Path $binDir -Force | Out-Null
    }
    Write-Step "Baixando yt-dlp (YouTube, Reddit, Vimeo e 1000+ sites)..."
    $url = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"
    try {
        $headers = @{ "User-Agent" = "iBaixador-Installer" }
        Invoke-WebRequest -Uri $url -OutFile $dest -Headers $headers -UseBasicParsing -TimeoutSec 120
        if ((Test-Path -LiteralPath $dest) -and ((Get-Item -LiteralPath $dest).Length -gt 102400)) {
            Write-Ok "yt-dlp instalado em $dest"
            return $true
        }
    } catch {
        Write-WarnMsg "Falha no download direto do yt-dlp: $($_.Exception.Message)"
    }
    Write-Step "Tentando instalar yt-dlp via winget..."
    if (Try-WingetInstall -PackageId "yt-dlp.yt-dlp") {
        Write-Ok "yt-dlp instalado via winget."
        return $true
    }
    Write-WarnMsg "Não foi possível instalar o yt-dlp automaticamente."
    return $false
}

function Install-PortableFfmpeg([string]$TargetDir) {
    $binDir = Join-Path $TargetDir "bin"
    $dest = Join-Path $binDir "ffmpeg.exe"
    if (-not (Test-Path -LiteralPath $binDir)) {
        New-Item -ItemType Directory -Path $binDir -Force | Out-Null
    }
    Write-Step "Baixando FFmpeg (unir vídeo+áudio 1080p/4K, MP3 e corte de trechos)..."
    $url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
    $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-ff-" + [guid]::NewGuid().ToString("N") + ".zip")
    $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-ff-ext-" + [guid]::NewGuid().ToString("N"))
    try {
        $headers = @{ "User-Agent" = "iBaixador-Installer" }
        Invoke-WebRequest -Uri $url -OutFile $tmpZip -Headers $headers -UseBasicParsing -TimeoutSec 240
        Expand-Archive -LiteralPath $tmpZip -DestinationPath $tmpDir -Force
        $ffExe = Get-ChildItem -LiteralPath $tmpDir -Filter "ffmpeg.exe" -Recurse -File | Select-Object -First 1
        $fpExe = Get-ChildItem -LiteralPath $tmpDir -Filter "ffprobe.exe" -Recurse -File | Select-Object -First 1
        if ($ffExe) {
            Copy-Item -LiteralPath $ffExe.FullName -Destination $dest -Force
            if ($fpExe) {
                Copy-Item -LiteralPath $fpExe.FullName -Destination (Join-Path $binDir "ffprobe.exe") -Force
            }
            Write-Ok "FFmpeg instalado em $dest"
            return $true
        }
    } catch {
        Write-WarnMsg "Falha no download direto do FFmpeg: $($_.Exception.Message)"
    } finally {
        if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
    }
    Write-Step "Tentando instalar FFmpeg via winget..."
    if (Try-WingetInstall -PackageId "Gyan.FFmpeg") {
        Write-Ok "FFmpeg instalado via winget."
        return $true
    }
    Write-WarnMsg "Não foi possível instalar o FFmpeg automaticamente."
    return $false
}

function Install-PortableDeno([string]$TargetDir) {
    $binDir = Join-Path $TargetDir "bin"
    $dest = Join-Path $binDir "deno.exe"
    if (-not (Test-Path -LiteralPath $binDir)) {
        New-Item -ItemType Directory -Path $binDir -Force | Out-Null
    }
    Write-Step "Baixando Deno (runtime JS para desafios anti-bot do YouTube)..."
    $url = "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip"
    $tmpZip = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-deno-" + [guid]::NewGuid().ToString("N") + ".zip")
    $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ibx-deno-ext-" + [guid]::NewGuid().ToString("N"))
    try {
        $headers = @{ "User-Agent" = "iBaixador-Installer" }
        Invoke-WebRequest -Uri $url -OutFile $tmpZip -Headers $headers -UseBasicParsing -TimeoutSec 120
        Expand-Archive -LiteralPath $tmpZip -DestinationPath $tmpDir -Force
        $denoExe = Get-ChildItem -LiteralPath $tmpDir -Filter "deno.exe" -Recurse -File | Select-Object -First 1
        if ($denoExe) {
            Copy-Item -LiteralPath $denoExe.FullName -Destination $dest -Force
            Write-Ok "Deno instalado em $dest"
            return $true
        }
    } catch {
        Write-WarnMsg "Falha no download direto do Deno: $($_.Exception.Message)"
    } finally {
        if (Test-Path -LiteralPath $tmpZip) { Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue }
        if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue }
    }
    Write-Step "Tentando instalar Deno via winget..."
    if (Try-WingetInstall -PackageId "DenoLand.Deno") {
        Write-Ok "Deno instalado via winget."
        return $true
    }
    Write-WarnMsg "Não foi possível instalar o Deno automaticamente."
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

if ($InstallPython) { [void](Install-PortablePython $InstallDir) }
if ($InstallYtDlp) { [void](Install-PortableYtDlp $InstallDir) }
if ($InstallFfmpeg) { [void](Install-PortableFfmpeg $InstallDir) }
if ($InstallDeno) { [void](Install-PortableDeno $InstallDir) }

$HelperStatus = "Não instalado (opcional — a extensão funciona normalmente sem ele)"

if ($SetupHelper) {
    $HelperDest = Join-Path $InstallDir "helper\ibaixador_helper.py"
    if (Test-Path -LiteralPath $HelperDest) {
        Stop-OwnedHelper $InstallDir
        $pyInfo = Find-PythonRuntime $InstallDir
        $vbsDest = Join-Path $InstallDir "helper\start-helper.vbs"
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
        $ytLabel = if (Find-ToolPath $InstallDir "yt-dlp.exe") { "OK" } else { "ausente" }
        $ffLabel = if (Find-ToolPath $InstallDir "ffmpeg.exe") { "OK" } else { "ausente" }
        $dnLabel = if (Find-ToolPath $InstallDir "deno.exe") { "OK" } else { "ausente" }

        if ($pyInfo -and (-not $Silent)) {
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
                $HelperStatus = "Configurado em Startup (Python: $pyLabel | yt-dlp: $ytLabel | FFmpeg: $ffLabel | Deno: $dnLabel)"
            }
        } elseif ($pyInfo) {
            $HelperStatus = "Configurado em Startup (Python: $pyLabel | yt-dlp: $ytLabel | FFmpeg: $ffLabel | Deno: $dnLabel)"
        } else {
            Write-WarnMsg "Python 3 não encontrado — o Helper precisa de Python 3 para iniciar."
            $HelperStatus = "Arquivos copiados, mas Python 3 não está instalado (yt-dlp: $ytLabel | FFmpeg: $ffLabel | Deno: $dnLabel)"
        }
    } else {
        Write-WarnMsg "ibaixador_helper.py não encontrado em $HelperDest"
    }
}

if ($RenderGuide) {
    $ExtDir = Join-Path $InstallDir "extension"
    if (-not $AppVersion) {
        $manifestFile = Join-Path $ExtDir "manifest.json"
        if (Test-Path -LiteralPath $manifestFile) {
            try {
                $AppVersion = [string]((Get-Content -LiteralPath $manifestFile -Raw -Encoding UTF8 | ConvertFrom-Json).version)
            } catch {
            }
        }
    }
    if (-not $AppVersion) { $AppVersion = "1.6.2" }

    $TemplateHtml = $null
    $tplCandidate = Join-Path $InstallDir "scripts\guia-instalacao.template.html"
    if (Test-Path -LiteralPath $tplCandidate) {
        $tContent = Get-Content -LiteralPath $tplCandidate -Raw -Encoding UTF8
        if ($tContent -match '__IBX_INSTALL_PATH__') {
            $TemplateHtml = $tContent
        }
    }
    if (-not $TemplateHtml) {
        $TemplateHtml = Get-EmbeddedGuideTemplate
    }

    $ModeTitle = if ($IsUpdate) { "Atualização concluída!" } else { "Instalação pronta!" }
    $ModeNote = if ($IsUpdate) {
        if ($PreviousVersion) {
            "Atualizado de v$PreviousVersion para v$AppVersion na mesma pasta fixa. Abra chrome://extensions e clique em Recarregar (↻) — seus Favoritos permanecem intactos."
        } else {
            "Atualizado para v$AppVersion na mesma pasta fixa. Abra chrome://extensions e clique em Recarregar (↻) — seus Favoritos permanecem intactos."
        }
    } else {
        "A extensão foi extraída em uma pasta permanente. Siga os 3 passos abaixo para ativá-la no seu navegador."
    }

    $RenderedHtml = $TemplateHtml.
        Replace("__IBX_VERSION__", $AppVersion).
        Replace("__IBX_INSTALL_PATH__", $ExtDir).
        Replace("__IBX_OS_LABEL__", "Windows").
        Replace("__IBX_MODE_TITLE__", $ModeTitle).
        Replace("__IBX_MODE_NOTE__", $ModeNote).
        Replace("__IBX_PASTE_SHORTCUT__", "Ctrl+V").
        Replace("__IBX_HELPER_STATUS__", $HelperStatus)

    $GuideOut = Join-Path $InstallDir "guia-instalacao.html"
    [System.IO.File]::WriteAllText($GuideOut, $RenderedHtml, [System.Text.UTF8Encoding]::new($false))

    if (-not $Silent) {
        try {
            Set-Clipboard -Value $ExtDir
            Write-Ok "Caminho da extensão copiado para a área de transferência: $ExtDir"
        } catch {
        }
    }
}
