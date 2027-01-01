<p align="center">
  <img src="icons/icon128.png" width="96" height="96" alt="iBaixador Icon" />
</p>

<h1 align="center">iBaixador</h1>

<p align="center">
  <strong>100% Pure-Browser Chrome &amp; Firefox MV3 Media Gallery, Batch Downloader, Live HLS &amp; MSE Recorder, X.com Post Capture, Lightbox Player &amp; Multi-Site Favorites</strong><br/>
  <em>Galeria universal de mídias, download em lote, gravação nativa de streams HLS e MSE, captura de posts no X.com, player integrado e favoritos multi-site — sem nenhum serviço local</em>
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

## Showcase (X.com & Multi-Site)

| Media Gallery & Batch Selection | Built-in Lightbox Player |
| :---: | :---: |
| ![X.com Media Gallery](store-assets/01-x-gallery-en.png) | ![Video Lightbox Player](store-assets/02-x-player-trim-en.png) |

| 1-Click X.com Post Capture (PNG) | Multi-Site Favorites & Offline Thumbs |
| :---: | :---: |
| ![X.com Post Capture & Site Folders](store-assets/03-x-post-capture-en.png) | ![Multi-Site Favorites](store-assets/04-favorites-en.png) |

| Audio Tab & Built-in Music Player |
| :---: |
| ![Audio Tab & Built-in Music Player](store-assets/05-audio-music-player-en.png) |

---

## Key Features

- **100% Standalone in the Browser:** Zero background services, zero desktop installers, zero external dependencies. Works identically on Windows, macOS, Linux, and ChromeOS.
- **Organized Media Gallery (`Popup`, `Side Panel`, `Full Tab`):** Automatically separates detected page media into **Videos**, **Audio**, **GIFs**, and **Images** with resolution, duration, live, and downloaded indicators.
- **1-Click Audio M4A Extraction & Built-in Clip Trimmer (`v1.6.5`):** Extract lossless M4A audio from MP4 and HLS VOD videos or trim exact audio and video clips right inside the player — 100% pure JavaScript in your browser.
- **Universal HTML5 & Blob Audio Support (`v1.6.6`):** Detect, preview, trim, and download audio from any website — including `blob:` URLs, detached `new Audio()` instances, `data:audio/`, and `Content-Disposition` audio responses, with automatic format signature detection and clean track metadata extraction.
- **Native Live HLS & MSE Stream Recording (`.mp4`):**
  - Record live HLS (`.m3u8`) streams directly in the background with pure-JS fMP4 / MPEG-TS transmuxing (`● Record` → `■ Stop & save`).
  - Record HTML5 `MediaSource` (MSE) playback in real time without re-encoding (`vp09`/`av01`/`avc1` + `aac`/`Opus` muxed into `.mp4` in pure JS, with automatic `MediaRecorder` fallback when MSE is unavailable).
  - Smart streaming-segment filtering prevents `.m4s`/`.ts`/chunk spam from cluttering the gallery.
- **Smart Noise Filtering:** Filters out small avatars, icons, and decorative UI assets (configurable minimum size threshold, default `150 px`).
- **1-Click X.com Post Capture (`PNG`, updated `v1.6.7`):** Capture clean, full-width screenshots of X.com posts (timeline and focal `/status/` pages) without overlapping sticky headers or scrollbar crop offsets — directly from the inline post button or inside the gallery, with an optional subtle `iBaixador` footer watermark.
- **Built-in Music & Video Lightbox Players:** Preview images, animated GIFs (`<img>` + `.mp4` loops), dedicated **Music Player** for **Audio** tracks (album art, equalizer, playback speed, timeline scrubbing), and adaptive HLS/MP4 **Video Player** (including live streams).
- **Dedicated Adapters (`X.com`, `Instagram`, `YouTube`, `XVideos`, `Suno` & Universal):** GraphQL/SSR extraction on X.com and Instagram (Reels, Carousels, Posts, Profiles without DASH noise), direct MP4/HLS detection on XVideos and video sites, MSE recording on streaming players, and clean **Audio** catalog, built-in music player, and audio download support on Suno & HTML5 audio pages.
- **Batch Download & Site-Organized Folders:** Select individual media or download an entire tab at once, automatically saving into per-site folders (e.g., `Downloads/iBaixador/x/`, `reddit/`, etc.) or a custom local folder on your PC.
- **Multi-Site Favorites Manager:** Save favorite media and page links from any site in local IndexedDB with offline WebP thumbnails, site icons, collections, custom tags, personal notes, and **JSON export/import** backup.
- **100% Local & Private:** Zero accounts, zero tracking, zero analytics. Static site icons load from the public [Homarr Dashboard Icons](https://github.com/homarr-labs/dashboard-icons) CDN with local SVG fallbacks.
- **Third-Party Library:** Bundles unmodified [`hls.js v1.5.17`](vendor/hls.js.LICENSE) (Apache-2.0 License) for in-browser HLS preview.

---

## Installation

### Option 1 — Chrome Web Store
- Chrome Web Store item: [**iBaixador — `omnhhjpikolmkjkineepggcepfkcboba`**](https://chromewebstore.google.com/detail/omnhhjpikolmkjkineepggcepfkcboba).

### Option 2 — Manual Install (Chrome / Chromium / Brave / Edge)
1. Download `ibaixador-vX.Y.Z.zip` from [**GitHub Releases**](https://github.com/mmlo/ibaixador/releases/latest) (or [t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)).
2. Extract the `.zip` archive into a permanent local folder.
3. Open `chrome://extensions`.
4. Enable **Developer mode** (top-right toggle).
5. Click **Load unpacked** and select the extracted folder.

### Option 3 — Firefox (MV3)
1. **Direct install (`.xpi`):** Download `ibaixador-vX.Y.Z-firefox.xpi` from [**GitHub Releases**](https://github.com/mmlo/ibaixador/releases/latest) (or [t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)) and drag it into a Firefox tab — or open `about:addons` → gear icon (⚙) → **Install Add-on From File…**.
2. **Mozilla Add-ons (AMO):** [addons.mozilla.org/firefox/addon/ibaixador/](https://addons.mozilla.org/firefox/addon/ibaixador/).
3. **Development / temporary install:** Run `./scripts/build.sh` to generate `dist/firefox/`, then open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `dist/firefox/manifest.json`.
4. **Firefox note:** On first use in Firefox MV3, click **Allow site access** (*Permitir acesso aos sites*) in the gallery banner if host access (`<all_urls>`) has not yet been granted in `about:addons`.

---

## Development & Automated Build

Run manifest/locale checks, JS syntax checks, all unit tests, and build the clean Chrome `.zip`, unpacked Firefox folder (`dist/firefox/`), Firefox `.xpi`, and `dist/SHA256SUMS.txt`:

```bash
chmod +x scripts/build.sh
IBX_REQUIRE_FFMPEG=1 ./scripts/build.sh
```

Run unit tests directly:

```bash
node --test tests/*.test.mjs
```

Every push to `main` runs the [`Build and Release`](.github/workflows/release.yml) GitHub Actions workflow (`ubuntu-latest`), publishing the Chrome `.zip`, Firefox `.xpi`, and `SHA256SUMS.txt` automatically when a version tag (`v*`) is pushed.

---

## Visão Geral (Português)

O **iBaixador** roda **100% dentro do navegador** (Chrome, Edge, Brave e Firefox), sem nenhum serviço local ou programa externo no computador do usuário. Ele organiza mídias da página em **Vídeos**, **Áudio**, **GIFs** e **Imagens**, inclui **gravação nativa de streams HLS e captura MSE em tempo real sem perdas**, captura de posts do X.com em PNG, player integrado de áudio e vídeo, favoritos multi-site com miniaturas offline em WebP e download em lote separado por pastas de cada site.

- **Canal oficial (Desenvolvedor):** [https://t.me/iBaixadorBOT](https://t.me/iBaixadorBOT)
- **Grupo oficial para dúvidas e suporte:** [https://t.me/iBaixador](https://t.me/iBaixador)
- **Atalhos:** `Alt+Shift+M` abre a galeria em tela cheia; dentro do Lightbox, use `Setas`, `D` (baixar) e `Esc` (fechar).
