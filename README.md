<p align="center">
  <img src="icons/icon128.png" width="96" height="96" alt="MediaVault Icon" />
</p>

<h1 align="center">MediaVault</h1>

<p align="center">
  <strong>Universal Chrome MV3 Media Gallery, Batch Downloader, X.com Post Capture, Lightbox Player & Multi-Site Favorites</strong><br/>
  <em>Galeria universal de mídias, download em lote, captura de posts no X.com, player integrado e favoritos multi-site</em>
</p>

<p align="center">
  <a href="https://github.com/mmlo/mediavault/actions/workflows/release.yml">
    <img src="https://github.com/mmlo/mediavault/actions/workflows/release.yml/badge.svg" alt="Build and Release" />
  </a>
  <a href="https://github.com/mmlo/mediavault/releases/latest">
    <img src="https://img.shields.io/github/v/release/mmlo/mediavault" alt="Latest Release" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" />
  </a>
</p>

---

## Showcase (X.com & Multi-Site)

| Media Gallery & Batch Selection | Built-in Lightbox Player & Clip Trimmer |
| :---: | :---: |
| ![X.com Media Gallery](store-assets/01-x-gallery-en.png) | ![Video Lightbox Player & Clip Trimmer](store-assets/02-x-player-trim-en.png) |

| 1-Click X.com Post Capture (PNG) | Multi-Site Favorites & Offline Thumbs |
| :---: | :---: |
| ![X.com Post Capture & Site Folders](store-assets/03-x-post-capture-en.png) | ![Multi-Site Favorites](store-assets/04-favorites-en.png) |

---

## Key Features

- **Organized Media Gallery (`Popup`, `Side Panel`, `Full Tab`):** Automatically separates detected page media into **Videos**, **GIFs**, and **Images** with resolution, duration, and downloaded indicators.
- **Smart Noise Filtering:** Filters out small avatars, icons, and decorative UI assets (configurable minimum size threshold, default `150 px`).
- **1-Click X.com Post Capture (`PNG`):** Capture clean screenshots of X.com posts without overlapping sticky headers — directly from the inline post button or inside the gallery.
- **Built-in Lightbox & Pro Video Player:** Preview images, animated GIFs (`<img>` + `.mp4` loops), and adaptive HLS/MP4 videos right inside the gallery with timeline scrubbing, skip forward/backward, playback speed, quality selector, and visual **Clip Trimmer (`Start : End`)**.
- **Batch Download & Site-Organized Folders:** Select individual media or download an entire tab at once, automatically saving into per-site folders (e.g., `Downloads/MediaVault/x/`, `reddit/`, etc.) or a custom local folder on your PC.
- **Multi-Site Favorites Manager:** Save favorite media and page links from any site in local IndexedDB with offline WebP thumbnails, site icons, collections, custom tags, personal notes, and **JSON export/import** backup.
- **100% Local & Private:** Zero accounts, zero tracking, zero analytics.

---

## Installation

### Option 1 — Download from GitHub Releases (Recommended for Manual Install)
1. Download the latest `mediavault-vX.Y.Z.zip` from [**GitHub Releases**](https://github.com/mmlo/mediavault/releases/latest).
2. Extract the `.zip` archive into a local folder.
3. Open `chrome://extensions` in Google Chrome / Chromium.
4. Enable **Developer mode** (top-right toggle).
5. Click **Load unpacked** and select the extracted folder.

### Option 2 — Chrome Web Store
- Available on the Chrome Web Store ([MediaVault — `omnhhjpikolmkjkineepggcepfkcboba`](https://chromewebstore.google.com/detail/omnhhjpikolmkjkineepggcepfkcboba)) *(currently submitted / pending Google compliance review)*.

### Option 3 — Optional Local Companion Helper (Linux `systemd`)
For streams requiring local muxing, HLS proxying, or video segment trimming (`Start:End`) via `yt-dlp` + `ffmpeg`, install the optional local helper service (`127.0.0.1:47891`):

```bash
chmod +x helper/install-service.sh
./helper/install-service.sh
```

*(The Chrome extension works standalone without the companion helper for direct images, GIFs, MP4s, X.com post capture, and favorites.)*

---

## Development & Automated Build

Run linting, locale checks, unit tests, and build a verified Chrome extension `.zip` + `SHA256SUMS.txt` locally:

```bash
chmod +x scripts/build.sh
./scripts/build.sh
```

Run unit tests directly:

```bash
node --test tests/media-utils.test.mjs
```

Every push to `main` runs the [`Build and Release`](.github/workflows/release.yml) GitHub Actions workflow (`ubuntu-latest`), and pushing a version tag (`v*`) automatically builds, verifies checksums, and publishes the `.zip` release asset.

---

## Visão Geral (Português)

O **MediaVault** organiza todas as mídias da página atual em uma galeria separada por **Vídeos**, **GIFs** e **Imagens**, com suporte especial ao **X.com** (captura de posts em PNG + extração completa de vídeos/GIFs/fotos), player integrado com recorte de trechos, favoritos multi-site com miniaturas offline em WebP e downloads em lote separados por pastas de cada site.

- **Instalação manual:** Baixe `mediavault-vX.Y.Z.zip` em [Releases](https://github.com/mmlo/mediavault/releases/latest), extraia, abra `chrome://extensions`, ative o **Modo do desenvolvedor** e clique em **Carregar sem compactação**.
- **Atalhos:** `Alt+Shift+M` abre a galeria em tela cheia; dentro do Lightbox, use `Setas`, `D` (baixar) e `Esc` (fechar).
