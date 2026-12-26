<p align="center">
  <img src="icons/icon128.png" width="96" height="96" alt="iBaixador Icon" />
</p>

<h1 align="center">iBaixador</h1>

<p align="center">
  <strong>Universal Chrome &amp; Firefox MV3 Media Gallery, Batch Downloader, X.com Post Capture, Lightbox Player &amp; Multi-Site Favorites</strong><br/>
  <em>Galeria universal de mídias, download em lote, captura de posts no X.com, player integrado e favoritos multi-site</em>
</p>

<p align="center">
  <a href="https://t.me/iBaixadorBOT">
    <img src="https://img.shields.io/badge/Telegram-Canal%20Oficial%20(@iBaixadorBOT)-26A5E4?logo=telegram&logoColor=white" alt="Canal Oficial Telegram" />
  </a>
  <a href="https://t.me/iBaixador">
    <img src="https://img.shields.io/badge/Telegram-Grupo%20de%20D%C3%BAvidas%20(@iBaixador)-229ED9?logo=telegram&logoColor=white" alt="Grupo de Dúvidas Telegram" />
  </a>
  <a href="https://github.com/mmlo/ibaixador/actions/workflows/release.yml">
    <img src="https://github.com/mmlo/ibaixador/actions/workflows/release.yml/badge.svg" alt="Build and Release" />
  </a>
  <a href="https://github.com/mmlo/ibaixador/releases/latest">
    <img src="https://img.shields.io/github/v/release/mmlo/ibaixador" alt="Latest Release" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" />
  </a>
</p>

---

## Developer & Support / Desenvolvedor e Suporte

- **Developer / Official Telegram Channel:** [https://t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)
- **Questions & Support Group:** [https://t.me/iBaixador](https://t.me/iBaixador)

---

## Video Demo / Demonstração em Vídeo

[![Watch iBaixador Demo Video](store-assets/demo-youtube-poster.png)](store-assets/demo-youtube-ibaixador.mp4)

> **[Assistir / Baixar Vídeo Demonstrativo (MP4 — 1080p)](store-assets/demo-youtube-ibaixador.mp4)** — demonstração completa da extensão no YouTube, Painel Lateral, Galeria em Tela Cheia, Player Integrado com **Recorte de Trechos**, **Favoritos Multi-site** e **Motor Local (`yt-dlp` + `ffmpeg`)**.

---

## Showcase (X.com & Multi-Site)

| Media Gallery & Batch Selection | Built-in Lightbox Player & Clip Trimmer |
| :---: | :---: |
| ![X.com Media Gallery](store-assets/01-x-gallery-en.png) | ![Video Lightbox Player & Clip Trimmer](store-assets/02-x-player-trim-en.png) |

| 1-Click X.com Post Capture (PNG) | Multi-Site Favorites & Offline Thumbs |
| :---: | :---: |
| ![X.com Post Capture & Site Folders](store-assets/03-x-post-capture-en.png) | ![Multi-Site Favorites](store-assets/04-favorites-en.png) |

| Audio Tab & Built-in Music Player |
| :---: |
| ![Audio Tab & Built-in Music Player](store-assets/05-audio-music-player-en.png) |

---

## Key Features

- **Organized Media Gallery (`Popup`, `Side Panel`, `Full Tab`):** Automatically separates detected page media into **Videos**, **Audio**, **GIFs**, and **Images** with resolution, duration, and downloaded indicators.
- **Smart Noise Filtering:** Filters out small avatars, icons, and decorative UI assets (configurable minimum size threshold, default `150 px`).
- **1-Click X.com Post Capture (`PNG`):** Capture clean screenshots of X.com posts without overlapping sticky headers — directly from the inline post button or inside the gallery.
- **Built-in Music & Video Lightbox Players:** Preview images, animated GIFs (`<img>` + `.mp4` loops), dedicated **Music Player** for **Audio** tracks (album art, equalizer, playback speed, timeline scrubbing, and MP3 clip trimmer), and adaptive HLS/MP4 **Video Player** with **Clip Trimmer (`Start : End`)**.
- **Dedicated Adapters (`X.com`, `Instagram`, `YouTube`, `XVideos`, `Suno` & Universal):** GraphQL/SSR extraction on X.com and Instagram (Reels, Carousels, Posts, Profiles without DASH noise), adaptive streams on YouTube/1000+ sites, and clean **Audio** catalog, built-in music player, and audio download support on Suno & HTML5 audio pages. Every visible track — song pages, **Explore**, feeds, profiles, playlists, and workspace — is organized cleanly for playback and saving.
- **Batch Download & Site-Organized Folders:** Select individual media or download an entire tab at once, automatically saving into per-site folders (e.g., `Downloads/iBaixador/x/`, `reddit/`, etc.) or a custom local folder on your PC.
- **Multi-Site Favorites Manager:** Save favorite media and page links from any site in local IndexedDB with offline WebP thumbnails, site icons, collections, custom tags, personal notes, and **JSON export/import** backup.
- **100% Local & Private:** Zero accounts, zero tracking, zero analytics.

---

## Installation

### Option 1 — Local Multiplatform Distribution (Telegram / Direct Download, No Store Required)
Ideal for distributing directly in the official Telegram channel ([t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)) or via [**GitHub Releases**](https://github.com/mmlo/ibaixador/releases/latest) without relying on the Chrome Web Store:

- **Windows Graphical Installer (`iBaixador-vX.Y.Z-Setup.exe`):** Classic *Next → Next → Finish* wizard built with Inno Setup 6. Installs to `%LOCALAPPDATA%\iBaixador\extension`, copies the path to clipboard, opens the visual setup guide, and lets the user pick optional apps with clear **reasons ("Motivos")** for each one:
  - **Companion Helper (`127.0.0.1:47891`):** Bridge between the browser and local tools.
  - **Python 3 (Portable):** Runtime that executes the Companion Helper without touching system Python.
  - **yt-dlp:** Downloads adaptive streams from YouTube, Reddit, Vimeo, Twitch, and 1000+ sites.
  - **FFmpeg:** Merges 1080p/4K video+audio into MP4, extracts MP3 audio, and trims clips (`Start:End`).
  - **Deno (JS Runtime):** Solves modern YouTube anti-bot challenges used by `yt-dlp`.
- **All-in-one bundle (`iBaixador-vX.Y.Z-bundle.zip`):** Includes the clean extension `.zip`, script installers for Windows/Linux/macOS, the optional Companion Helper, and an offline visual guide (`guia-instalacao.html`).
  - **Windows:** Extract and double-click `Instalar-Windows.bat` (or run `install-windows.ps1` directly alongside `ibaixador-vX.Y.Z.zip`), which also prompts interactively with the reason for each optional tool.
  - **macOS (`.pkg` or `.command`):** Open `iBaixador-vX.Y.Z-macOS.pkg` (right-click → *Open*) to install into `/Applications/iBaixador/extension` (you can opt in to the Companion Helper under *Customize*), or double-click `Instalar-macOS.command` inside the bundle.
  - **Linux:** Run `chmod +x install-unix.sh && ./install-unix.sh` to install into `~/.local/share/ibaixador/extension`.
- **Updating without losing data:** Run the new installer in the same fixed folder and click **↻ (Reload)** on the iBaixador card in `chrome://extensions`. Your **Favorites (IndexedDB)** and settings remain intact.

### Option 2 — Manual Install from Extension Archive
1. Download `ibaixador-vX.Y.Z.zip` from [**GitHub Releases**](https://github.com/mmlo/ibaixador/releases/latest) (or [t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)).
2. Extract the `.zip` archive into a permanent local folder.
3. Open `chrome://extensions` in Google Chrome / Chromium / Brave / Edge.
4. Enable **Developer mode** (top-right toggle).
5. Click **Load unpacked** and select the extracted folder.

### Option 3 — Chrome Web Store
- Chrome Web Store item: [**iBaixador — `omnhhjpikolmkjkineepggcepfkcboba`**](https://chromewebstore.google.com/detail/omnhhjpikolmkjkineepggcepfkcboba).

### Option 4 — Optional Local Companion Helper (Windows, macOS & Linux)
For streams requiring local muxing, HLS proxying, or video segment trimming (`Start:End`) via `yt-dlp` + `ffmpeg` (`127.0.0.1:47891`):

- **Via local installers:** Choose components in `iBaixador-vX.Y.Z-Setup.exe`, pass `-WithHelper` / `-InstallAllDeps` (`install-windows.ps1`) or `--with-helper` (`install-unix.sh`), or enable it in *Customize* inside `iBaixador-vX.Y.Z-macOS.pkg` (sets up portable `bin/` + Startup `.vbs` on Windows, `LaunchAgent` on macOS, and `systemd --user` on Linux).
- **Manual Linux (`systemd`):**
  ```bash
  chmod +x helper/install-service.sh
  ./helper/install-service.sh
  ```

*(The extension — Chrome & Firefox — works standalone without the companion helper for direct images, GIFs, MP4s, X.com post capture, and favorites.)*

### Option 5 — Firefox (MV3)
1. **Direct install (signed `.xpi`, recommended):** Download `iBaixador-firefox-vX.Y.Z.xpi` from [**GitHub Releases**](https://github.com/mmlo/ibaixador/releases/latest) (or [t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)) and drag it into a Firefox tab — or open `about:addons` → gear icon (⚙) → **Install Add-on From File…**.
2. **Mozilla Add-ons (AMO):** [addons.mozilla.org/firefox/addon/ibaixador/](https://addons.mozilla.org/firefox/addon/ibaixador/) *(public listing submitted for Mozilla review)*.
3. **Development / temporary install:** Run `./scripts/build.sh` to generate the unpacked Firefox folder (`dist/firefox/`) and the unsigned package (`dist/ibaixador-vX.Y.Z-firefox.xpi`), then open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `dist/firefox/manifest.json`.
4. **Companion Helper:** `helper/ibaixador_helper.py` accepts both `chrome-extension://` and `moz-extension://` origins and automatically passes `--cookies-from-browser firefox` when enabled from Firefox.
5. **Firefox note:** On first use in Firefox MV3, click **Permitir acesso aos sites** in the gallery banner if host access (`<all_urls>`) has not yet been granted in `about:addons`.

---

## Development & Automated Build

Run linting, locale checks, unit tests, and build the clean Chrome extension `.zip`, unpacked Firefox folder (`dist/firefox/`), Firefox package (`dist/ibaixador-vX.Y.Z-firefox.xpi`), standalone installers (`dist/install-windows.ps1`, `dist/install-unix.sh`), multiplatform bundle (`dist/iBaixador-vX.Y.Z-bundle.zip`), and `dist/SHA256SUMS.txt` locally:

```bash
chmod +x scripts/build.sh
./scripts/build.sh
```

To build the native Windows installer (`dist/iBaixador-vX.Y.Z-Setup.exe`) on Windows with Inno Setup 6:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-windows-exe.ps1
```

To build the native macOS installer (`dist/iBaixador-vX.Y.Z-macOS.pkg`) on a Mac:

```bash
chmod +x scripts/build-macos-pkg.sh
./scripts/build-macos-pkg.sh
```

Run unit tests directly:

```bash
node --test tests/*.test.mjs
python3 -B -m unittest discover -s tests -p 'test_*.py'
```

Every push to `main` runs the [`Build and Release`](.github/workflows/release.yml) GitHub Actions workflow (`ubuntu-latest`, `macos-latest`, and `windows-latest`), building the bundle + native `.exe` + native `.pkg`, smoke-testing all installers, and publishing all release assets automatically when a version tag (`v*`) is pushed.

---

## Visão Geral (Português)

O **iBaixador** está disponível para **Chrome (Edge/Brave)** e **Firefox** e organiza todas as mídias da página atual em uma galeria separada por **Vídeos**, **Áudio**, **GIFs** e **Imagens**, com suporte dedicado para **Instagram** (Reels, carrosséis e perfis sem ruído DASH), **X.com** (captura de posts em PNG + extração completa), **YouTube** (`yt-dlp` + `ffmpeg`), **Player de Música e Vídeo integrado com recorte de trechos**, favoritos multi-site com miniaturas offline em WebP e downloads em lote separados por pastas de cada site.

- **Canal oficial (Desenvolvedor):** [https://t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)
- **Grupo oficial para dúvidas e suporte:** [https://t.me/iBaixador](https://t.me/iBaixador)
- **Firefox (`.xpi` assinado):** Baixe `iBaixador-firefox-vX.Y.Z.xpi` nos [**GitHub Releases**](https://github.com/mmlo/ibaixador/releases/latest) (ou [t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)) e arraste para uma aba do Firefox (ou `about:addons` → ⚙ → *Instalar extensão de arquivo*). Listagem oficial no AMO: [addons.mozilla.org/firefox/addon/ibaixador/](https://addons.mozilla.org/firefox/addon/ibaixador/) *(em revisão)*.
- **Distribuição direta (Telegram / sem loja):** No Windows, execute `iBaixador-vX.Y.Z-Setup.exe` (assistente gráfico com seleção de `Python 3`, `yt-dlp`, `FFmpeg` e `Deno` e explicação do motivo de cada um) ou use `iBaixador-vX.Y.Z-bundle.zip` (`Instalar-Windows.bat`, `Instalar-macOS.command`, `./install-unix.sh` ou `iBaixador-vX.Y.Z-macOS.pkg`).
- **Instalação manual (Chrome/Edge/Brave):** Baixe `ibaixador-vX.Y.Z.zip`, extraia em uma pasta fixa, abra `chrome://extensions`, ative o **Modo do desenvolvedor** e clique em **Carregar sem compactação**.
- **Atalhos:** `Alt+Shift+M` abre a galeria em tela cheia; dentro do Lightbox, use `Setas`, `D` (baixar) e `Esc` (fechar).
