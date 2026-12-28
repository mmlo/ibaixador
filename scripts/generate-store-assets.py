#!/usr/bin/env python3
"""
Generate Chrome Web Store screenshots (1280x800 RGB PNG, no alpha) and
small promo tiles (440x280 RGB PNG, no alpha) for iBaixador in both
English (en) and Portuguese (pt_BR), using X.com as the showcase example.
"""

import base64
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "store-assets"
_ICON_B64_CACHE: str | None = None


def get_icon_b64() -> str:
    global _ICON_B64_CACHE
    if _ICON_B64_CACHE is None:
        _ICON_B64_CACHE = base64.b64encode((ROOT / "icons/icon128.png").read_bytes()).decode("ascii")
    return _ICON_B64_CACHE


def find_chrome_bin() -> str:
    for cand in ("google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(cand)
        if found:
            return found
    fallback = Path("/opt/google/chrome/chrome")
    if fallback.is_file():
        return str(fallback)
    raise RuntimeError("No Chrome/Chromium binary found in PATH or /opt/google/chrome/chrome")


def svg_art(kind: str) -> str:
    """Crisp inline SVG artwork for clean, policy-safe X.com tech/space/photo cards."""
    if kind == "nebula":
        return """
        <svg viewBox="0 0 640 400" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice">
          <defs>
            <radialGradient id="g1" cx="38%" cy="42%" r="65%">
              <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.95"/>
              <stop offset="35%" stop-color="#6366f1" stop-opacity="0.72"/>
              <stop offset="72%" stop-color="#1e1b4b" stop-opacity="0.95"/>
              <stop offset="100%" stop-color="#090d16"/>
            </radialGradient>
            <radialGradient id="g2" cx="68%" cy="58%" r="48%">
              <stop offset="0%" stop-color="#f472b6" stop-opacity="0.65"/>
              <stop offset="55%" stop-color="#7c3aed" stop-opacity="0.25"/>
              <stop offset="100%" stop-color="#090d16" stop-opacity="0"/>
            </radialGradient>
          </defs>
          <rect width="640" height="400" fill="#070a12"/>
          <rect width="640" height="400" fill="url(#g1)"/>
          <rect width="640" height="400" fill="url(#g2)"/>
          <g fill="#ffffff">
            <circle cx="92" cy="70" r="1.4" opacity="0.85"/><circle cx="170" cy="48" r="1" opacity="0.6"/>
            <circle cx="240" cy="112" r="1.8" opacity="0.9"/><circle cx="315" cy="42" r="1.2" opacity="0.7"/>
            <circle cx="465" cy="64" r="1.6" opacity="0.85"/><circle cx="545" cy="96" r="1.1" opacity="0.7"/>
            <circle cx="122" cy="240" r="1.3" opacity="0.6"/><circle cx="490" cy="290" r="1.8" opacity="0.9"/>
            <circle cx="578" cy="210" r="1.2" opacity="0.65"/><circle cx="62" cy="330" r="1.5" opacity="0.75"/>
          </g>
          <circle cx="255" cy="168" r="46" fill="#e0f2fe" opacity="0.22"/>
          <circle cx="255" cy="168" r="18" fill="#ffffff" opacity="0.85"/>
        </svg>"""
    if kind == "orbital":
        return """
        <svg viewBox="0 0 640 400" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice">
          <defs>
            <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#04070e"/>
              <stop offset="55%" stop-color="#0c1c36"/>
              <stop offset="100%" stop-color="#1d4ed8"/>
            </linearGradient>
            <radialGradient id="sun" cx="62%" cy="48%" r="40%">
              <stop offset="0%" stop-color="#fff7ed"/>
              <stop offset="18%" stop-color="#38bdf8"/>
              <stop offset="50%" stop-color="#0284c7" stop-opacity="0.45"/>
              <stop offset="100%" stop-color="#04070e" stop-opacity="0"/>
            </radialGradient>
          </defs>
          <rect width="640" height="400" fill="url(#sky)"/>
          <rect width="640" height="400" fill="url(#sun)"/>
          <path d="M-40,385 Q320,225 680,385 L680,430 L-40,430 Z" fill="#061224"/>
          <path d="M-40,385 Q320,225 680,385" fill="none" stroke="#38bdf8" stroke-width="5" opacity="0.9"/>
          <path d="M-40,385 Q320,225 680,385" fill="none" stroke="#e0f2fe" stroke-width="1.6" opacity="0.95"/>
          <g transform="translate(150,115) rotate(-14)" opacity="0.9">
            <rect x="-56" y="-8" width="44" height="16" rx="2" fill="#1e3a8a" stroke="#60a5fa" stroke-width="1"/>
            <rect x="12" y="-8" width="44" height="16" rx="2" fill="#1e3a8a" stroke="#60a5fa" stroke-width="1"/>
            <rect x="-12" y="-11" width="24" height="22" rx="4" fill="#cbd5e1"/>
          </g>
        </svg>"""
    if kind == "alpine":
        return """
        <svg viewBox="0 0 640 400" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice">
          <defs>
            <linearGradient id="alpSky" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#0f172a"/>
              <stop offset="55%" stop-color="#1e3a5f"/>
              <stop offset="100%" stop-color="#f59e0b" stop-opacity="0.72"/>
            </linearGradient>
          </defs>
          <rect width="640" height="400" fill="url(#alpSky)"/>
          <circle cx="500" cy="112" r="36" fill="#fde68a" opacity="0.9"/>
          <polygon points="0,400 175,165 340,400" fill="#1e293b"/>
          <polygon points="175,165 220,235 162,218 135,235" fill="#e2e8f0" opacity="0.9"/>
          <polygon points="195,400 390,128 595,400" fill="#0f172a"/>
          <polygon points="390,128 452,212 396,195 345,216" fill="#f8fafc" opacity="0.95"/>
          <polygon points="0,400 110,275 265,400" fill="#09101d"/>
        </svg>"""
    if kind == "hardware":
        return """
        <svg viewBox="0 0 640 400" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice">
          <rect width="640" height="400" fill="#0c1518"/>
          <g stroke="#164e63" stroke-width="1" opacity="0.55">
            <path d="M0 80 H640 M0 160 H640 M0 240 H640 M0 320 H640"/>
            <path d="M120 0 V400 M240 0 V400 M360 0 V400 M480 0 V400"/>
          </g>
          <rect x="135" y="75" width="370" height="250" rx="18" fill="#064e3b" stroke="#34d399" stroke-width="2.5"/>
          <rect x="255" y="135" width="130" height="130" rx="10" fill="#111827" stroke="#94a3b8" stroke-width="2"/>
          <text x="320" y="196" fill="#38bdf8" font-size="20" font-family="monospace" font-weight="700" text-anchor="middle">ESP32-S3</text>
          <text x="320" y="220" fill="#9ca3af" font-size="13" font-family="monospace" text-anchor="middle">240MHz · Wi-Fi</text>
          <g fill="#f59e0b">
            <rect x="165" y="96" width="14" height="22" rx="3"/><rect x="192" y="96" width="14" height="22" rx="3"/>
            <rect x="219" y="96" width="14" height="22" rx="3"/><rect x="407" y="96" width="14" height="22" rx="3"/>
            <rect x="434" y="96" width="14" height="22" rx="3"/><rect x="461" y="96" width="14" height="22" rx="3"/>
          </g>
          <path d="M172 135 V170 H255 M199 135 V195 H255 M385 190 H468 V135" fill="none" stroke="#34d399" stroke-width="2.2"/>
        </svg>"""
    if kind == "wave":
        return """
        <svg viewBox="0 0 640 400" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice">
          <defs>
            <linearGradient id="wv" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#172554"/>
              <stop offset="50%" stop-color="#0f766e"/>
              <stop offset="100%" stop-color="#3b0764"/>
            </linearGradient>
          </defs>
          <rect width="640" height="400" fill="url(#wv)"/>
          <path d="M0,250 C140,145 250,315 390,210 C490,135 565,180 640,140 L640,400 L0,400 Z" fill="#0ea5e9" opacity="0.28"/>
          <path d="M0,285 C170,210 295,335 455,245 C540,198 595,215 640,195 L640,400 L0,400 Z" fill="#38bdf8" opacity="0.34"/>
          <path d="M0,210 C150,275 290,115 440,185 C530,226 595,160 640,130" fill="none" stroke="#bae6fd" stroke-width="3" opacity="0.75"/>
        </svg>"""
    return """
    <svg viewBox="0 0 640 400" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid slice">
      <defs>
        <linearGradient id="st" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#111827"/>
          <stop offset="100%" stop-color="#1f2937"/>
        </linearGradient>
      </defs>
      <rect width="640" height="400" fill="url(#st)"/>
      <rect x="88" y="62" width="464" height="276" rx="16" fill="#0b0f17" stroke="#334155" stroke-width="2"/>
      <rect x="118" y="96" width="180" height="195" rx="10" fill="#1e293b"/>
      <rect x="322" y="96" width="200" height="86" rx="10" fill="#0ea5e9" opacity="0.28"/>
      <rect x="322" y="202" width="200" height="89" rx="10" fill="#22c55e" opacity="0.22"/>
      <circle cx="208" cy="185" r="44" fill="#38bdf8" opacity="0.78"/>
    </svg>"""


BASE_CSS = """
:root {
  --bg: #0b0d10;
  --surface: #13171e;
  --surface-elevated: #1a2029;
  --surface-hover: #212834;
  --border: rgba(255, 255, 255, 0.10);
  --border-strong: rgba(255, 255, 255, 0.18);
  --text: #f3f5f8;
  --text-muted: #9aa5b4;
  --accent: #1d9bf0;
  --accent-hover: #1a8cd8;
  --gold: #f59e0b;
  --success: #22c55e;
  --danger: #ef4444;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  width: 1280px;
  height: 800px;
  overflow: hidden;
  background: #06080b;
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  -webkit-font-smoothing: antialiased;
}
.canvas {
  position: relative;
  width: 1280px;
  height: 800px;
  background:
    radial-gradient(circle at 12% 14%, rgba(29, 155, 240, 0.16), transparent 42%),
    radial-gradient(circle at 86% 84%, rgba(245, 158, 11, 0.12), transparent 44%),
    #06080b;
  overflow: hidden;
}
.badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  line-height: 1.2;
}
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 600;
  padding: 7px 12px;
  border: 1px solid var(--border-strong);
  background: var(--surface-elevated);
  color: var(--text);
}
.btn-primary {
  background: var(--accent);
  border-color: transparent;
  color: #ffffff;
}
.btn-gold {
  background: rgba(245, 158, 11, 0.16);
  border-color: rgba(245, 158, 11, 0.45);
  color: #fcd34d;
}
"""


def build_screen_1(lang: str) -> str:
    en = lang == "en"
    t = {
        "headline": "X.com Media Gallery & Batch Downloader" if en else "Galeria de Mídias & Download em Lote no X.com",
        "sub": "Videos, GIFs & Photos detected automatically on any page" if en else "Vídeos, GIFs e Fotos detectados automaticamente na página",
        "source": "x.com/cosmos_lab/media · 14 items detected" if en else "x.com/cosmos_lab/media · 14 itens detectados",
        "tab_page": "Current page" if en else "Página atual",
        "tab_fav": "Favorites" if en else "Favoritos",
        "btn_rescan": "Rescan" if en else "Reescanear",
        "btn_side": "Side panel" if en else "Painel lateral",
        "btn_full": "Full tab" if en else "Tela cheia",
        "btn_set": "Settings" if en else "Configurações",
        "all": "All" if en else "Todos",
        "videos": "Videos" if en else "Vídeos",
        "audio": "Audio" if en else "Áudio",
        "gifs": "GIFs",
        "images": "Images" if en else "Imagens",
        "cap_x": "Capture post (X)" if en else "Capturar post (X)",
        "dl_all": "Download all (14)" if en else "Baixar todos (14)",
        "search": "Filter by @author, post text or filename..." if en else "Filtrar por @autor, texto ou arquivo...",
        "sort": "Page order" if en else "Ordem da página",
        "hide_dl": "Hide downloaded" if en else "Ocultar baixados",
        "select": "Select" if en else "Selecionar",
        "batch_sum": "3 selected · X.com" if en else "3 selecionados · X.com",
        "dl_sel": "Download selected (3)" if en else "Baixar selecionados (3)",
        "fav_sel": "★ Favorite selected" if en else "★ Favoritar selecionados",
        "dl_btn": "Download" if en else "Baixar",
        "done_tag": "✓ Downloaded" if en else "✓ Baixado",
        "v_tag": "Video" if en else "Vídeo",
        "i_tag": "Image" if en else "Imagem",
    }
    cards = [
        ("orbital", True, "1080p MP4 · 01:42", t["v_tag"], "MP4", "@cosmos_lab — Orbital Sunrise Timelapse over the Pacific...", "1080p MP4", False, True),
        ("nebula", False, "4K JPG · 3840×2160", t["i_tag"], "JPG", "@cosmos_lab — Orion Nebula Long-Exposure Stack", "Original JPG", True, True),
        ("wave", False, "GIF · 1080×608", "GIF", "GIF", "@cosmos_lab — Fluid Dynamics Simulation Loop", "GIF MP4", False, True),
        ("alpine", False, "4K JPG · 4096×2730", t["i_tag"], "JPG", "@alpine_shots — Dawn Light on Dolomites Ridge", "Original JPG", False, False),
        ("hardware", True, "720p MP4 · 00:48", t["v_tag"], "MP4", "@devtools_hq — Custom ESP32-S3 Telemetry Board Demo", "720p MP4", True, False),
        ("studio", False, "PNG · 2560×1440", t["i_tag"], "PNG", "@ui_craft — Dark Dashboard Design System Grid", "Original PNG", False, False),
    ]
    card_html = []
    for art, is_vid, top_badge, kind_lbl, fmt, title, qual, downloaded, checked in cards:
        chk_cls = "mv-chk is-checked" if checked else "mv-chk"
        chk_mark = "✓" if checked else ""
        dl_badge = f'<span class="badge mv-done">{t["done_tag"]}</span>' if downloaded else ""
        play_overlay = '<div class="mv-play">▶</div>' if is_vid else ""
        select_html = f'<span class="mv-sel">{qual} ▾</span>' if is_vid or art == "wave" else ""
        fav_cls = "mv-icon-btn is-fav" if downloaded or checked else "mv-icon-btn"
        card_html.append(f"""
        <div class="mv-card">
          <div class="mv-thumb">
            {svg_art(art)}
            <div class="{chk_cls}">{chk_mark}</div>
            {dl_badge}
            {play_overlay}
            <span class="mv-res">{top_badge}</span>
          </div>
          <div class="mv-body">
            <div class="mv-meta">
              <span class="mv-kind">{kind_lbl}</span>
              <span class="mv-fmt">{fmt}</span>
            </div>
            <div class="mv-title">{title}</div>
            <div class="mv-actions">
              {select_html}
              <span class="{fav_cls}">★</span>
              <span class="btn btn-primary mv-dl-btn">{t["dl_btn"]}</span>
            </div>
          </div>
        </div>""")

    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><style>{BASE_CSS}
    .header-strip {{
      position: absolute; top: 20px; left: 36px; right: 36px;
      display: flex; align-items: center; justify-content: space-between;
    }}
    .hero-tag {{
      display: inline-flex; align-items: center; gap: 10px;
    }}
    .hero-tag img {{ width: 32px; height: 32px; border-radius: 8px; }}
    .hero-title {{ font-size: 22px; font-weight: 800; letter-spacing: -0.02em; }}
    .hero-sub {{ font-size: 13px; color: var(--text-muted); margin-top: 2px; }}
    .x-pill {{
      background: rgba(255,255,255,0.06); border: 1px solid var(--border-strong);
      border-radius: 999px; padding: 6px 14px; font-size: 12px; font-weight: 700; color: #e2e8f0;
    }}
    /* Subtle X.com background frame */
    .x-bg {{
      position: absolute; top: 84px; left: 36px; width: 690px; height: 686px;
      background: #000000; border: 1px solid #2f3336; border-radius: 16px; overflow: hidden;
      opacity: 0.94; box-shadow: 0 24px 60px rgba(0,0,0,0.65);
    }}
    .x-banner {{ height: 120px; background: linear-gradient(125deg, #0f172a, #1d4ed8, #0f766e); }}
    .x-prof {{ padding: 14px 20px; border-bottom: 1px solid #2f3336; }}
    .x-ava {{
      width: 68px; height: 68px; border-radius: 999px; background: #1d9bf0;
      border: 4px solid #000; margin-top: -48px; display: flex; align-items: center;
      justify-content: center; font-weight: 800; font-size: 24px;
    }}
    .x-name {{ font-size: 18px; font-weight: 800; margin-top: 8px; display: flex; align-items: center; gap: 6px; }}
    .x-verified {{ color: #1d9bf0; font-size: 15px; }}
    .x-handle {{ font-size: 13px; color: #71767b; }}
    .x-tabs {{ display: flex; border-bottom: 1px solid #2f3336; font-size: 13px; font-weight: 700; color: #71767b; }}
    .x-tabs span {{ padding: 12px 24px; }}
    .x-tabs .is-on {{ color: #fff; box-shadow: inset 0 -3px 0 #1d9bf0; }}
    .x-grid {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 3px; padding: 3px; }}
    .x-cell {{ aspect-ratio: 1 / 1; overflow: hidden; position: relative; }}
    .x-cell svg {{ width: 100%; height: 100%; display: block; }}
    /* Foreground iBaixador Window */
    .mv-win {{
      position: absolute; top: 96px; right: 36px; width: 854px; height: 668px;
      background: var(--bg); border: 1px solid rgba(255,255,255,0.22);
      border-radius: 14px; overflow: hidden;
      box-shadow: 0 32px 80px rgba(0,0,0,0.88), 0 0 0 1px rgba(29,155,240,0.25);
      display: flex; flex-direction: column;
    }}
    .mv-topbar {{
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding: 10px 14px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
    }}
    .mv-brand {{ display: flex; align-items: center; gap: 9px; }}
    .mv-brand img {{ width: 26px; height: 26px; border-radius: 6px; }}
    .mv-brand-t {{ font-weight: 800; font-size: 14px; }}
    .mv-brand-s {{ font-size: 11px; color: var(--text-muted); white-space: nowrap; }}
    .mv-views {{ display: flex; gap: 4px; background: var(--bg); padding: 3px; border-radius: 8px; border: 1px solid var(--border); }}
    .mv-vtab {{ font-size: 11px; font-weight: 600; padding: 4px 8px; border-radius: 6px; color: var(--text-muted); white-space: nowrap; }}
    .mv-vtab.on {{ background: var(--surface-elevated); color: #fff; }}
    .mv-top-btns {{ display: flex; gap: 4px; flex-shrink: 0; }}
    .mv-tbtn {{ font-size: 10.5px; font-weight: 600; padding: 5px 7px; border-radius: 6px; background: var(--surface-elevated); border: 1px solid var(--border); color: var(--text-muted); white-space: nowrap; }}
    .mv-toolbar {{ padding: 10px 14px; background: #0f1319; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }}
    .mv-row {{ display: flex; align-items: center; justify-content: space-between; gap: 8px; }}
    .mv-segs {{ display: flex; gap: 4px; background: var(--bg); padding: 3px; border-radius: 8px; border: 1px solid var(--border); }}
    .mv-seg {{ font-size: 11px; font-weight: 600; padding: 4px 8px; border-radius: 6px; color: var(--text-muted); white-space: nowrap; }}
    .mv-seg.on {{ background: var(--accent); color: #fff; }}
    .mv-cnt {{ opacity: 0.85; font-size: 10px; margin-left: 3px; }}
    .mv-search {{ flex: 1; background: var(--surface); border: 1px solid var(--border); border-radius: 7px; padding: 6px 10px; font-size: 11px; color: var(--text-muted); }}
    .mv-chip {{ font-size: 11px; padding: 5px 9px; border-radius: 7px; background: var(--surface); border: 1px solid var(--border); color: var(--text-muted); }}
    .mv-chip.on {{ border-color: rgba(29,155,240,0.5); color: #7dd3fc; background: rgba(29,155,240,0.12); }}
    .mv-batch {{
      display: flex; align-items: center; justify-content: space-between;
      padding: 7px 10px; border-radius: 8px; background: rgba(29,155,240,0.12);
      border: 1px solid rgba(29,155,240,0.38); font-size: 11px; font-weight: 700;
    }}
    .mv-grid {{
      flex: 1; padding: 12px 14px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;
      background: var(--bg);
    }}
    .mv-card {{
      background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden;
      display: flex; flex-direction: column;
    }}
    .mv-thumb {{ position: relative; height: 132px; background: #090c10; overflow: hidden; }}
    .mv-thumb svg {{ width: 100%; height: 100%; display: block; }}
    .mv-chk {{
      position: absolute; top: 8px; left: 8px; width: 20px; height: 20px; border-radius: 6px;
      border: 1.5px solid rgba(255,255,255,0.7); background: rgba(0,0,0,0.55);
      display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 800; color: #fff;
    }}
    .mv-chk.is-checked {{ background: var(--accent); border-color: var(--accent); }}
    .mv-done {{
      position: absolute; top: 8px; right: 8px; background: rgba(34, 197, 94, 0.92); color: #052e16;
    }}
    .mv-play {{
      position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%);
      width: 36px; height: 36px; border-radius: 999px; background: rgba(0,0,0,0.72);
      border: 1px solid rgba(255,255,255,0.3); display: flex; align-items: center;
      justify-content: center; color: #fff; font-size: 13px; padding-left: 2px;
    }}
    .mv-res {{
      position: absolute; right: 7px; bottom: 7px; background: rgba(0,0,0,0.78);
      border-radius: 5px; padding: 2px 6px; font-size: 10px; font-weight: 700; color: #f8fafc;
    }}
    .mv-body {{ padding: 8px 10px 9px; display: flex; flex-direction: column; gap: 6px; flex: 1; }}
    .mv-meta {{ display: flex; align-items: center; justify-content: space-between; font-size: 11px; }}
    .mv-kind {{ color: #60a5fa; font-weight: 700; }}
    .mv-fmt {{ color: var(--text-muted); font-weight: 600; font-size: 10px; }}
    .mv-title {{ font-size: 11px; color: #cbd5e1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
    .mv-actions {{ display: flex; align-items: center; gap: 5px; margin-top: auto; }}
    .mv-sel {{ font-size: 10px; padding: 5px 7px; border-radius: 6px; background: var(--surface-elevated); border: 1px solid var(--border); color: var(--text); }}
    .mv-icon-btn {{
      width: 26px; height: 26px; border-radius: 6px; border: 1px solid var(--border);
      background: var(--surface-elevated); display: flex; align-items: center; justify-content: center;
      font-size: 12px; color: var(--text-muted);
    }}
    .mv-icon-btn.is-fav {{ color: var(--gold); border-color: rgba(245,158,11,0.45); background: rgba(245,158,11,0.12); }}
    .mv-dl-btn {{ flex: 1; padding: 5px 8px; font-size: 11px; border-radius: 6px; }}
    </style></head><body>
    <div class="canvas">
      <div class="header-strip">
        <div class="hero-tag">
          <img src="data:image/png;base64,{get_icon_b64()}" />
          <div>
            <div class="hero-title">{t["headline"]}</div>
            <div class="hero-sub">{t["sub"]}</div>
          </div>
        </div>
        <div class="x-pill">𝕏 x.com/cosmos_lab/media</div>
      </div>

      <div class="x-bg">
        <div class="x-banner"></div>
        <div class="x-prof">
          <div class="x-ava">CL</div>
          <div class="x-name">Cosmos Lab <span class="x-verified">✔</span></div>
          <div class="x-handle">@cosmos_lab · Astrophotography &amp; Orbital Feeds</div>
        </div>
        <div class="x-tabs">
          <span>Posts</span><span>Replies</span><span class="is-on">Media</span><span>Likes</span>
        </div>
        <div class="x-grid">
          <div class="x-cell">{svg_art("orbital")}</div>
          <div class="x-cell">{svg_art("nebula")}</div>
          <div class="x-cell">{svg_art("wave")}</div>
          <div class="x-cell">{svg_art("alpine")}</div>
          <div class="x-cell">{svg_art("hardware")}</div>
          <div class="x-cell">{svg_art("studio")}</div>
        </div>
      </div>

      <div class="mv-win">
        <div class="mv-topbar">
          <div class="mv-brand">
            <img src="data:image/png;base64,{get_icon_b64()}" />
            <div>
              <div class="mv-brand-t">iBaixador</div>
              <div class="mv-brand-s">{t["source"]}</div>
            </div>
          </div>
          <div class="mv-views">
            <span class="mv-vtab on">{t["tab_page"]} <b>14</b></span>
            <span class="mv-vtab">{t["tab_fav"]} <b>16</b></span>
          </div>
          <div class="mv-top-btns">
            <span class="mv-tbtn">{t["btn_rescan"]}</span>
            <span class="mv-tbtn">{t["btn_side"]}</span>
            <span class="mv-tbtn">{t["btn_full"]}</span>
            <span class="mv-tbtn">{t["btn_set"]}</span>
          </div>
        </div>

        <div class="mv-toolbar">
          <div class="mv-row">
            <div class="mv-segs">
              <span class="mv-seg on">{t["all"]}<span class="mv-cnt">14</span></span>
              <span class="mv-seg">{t["videos"]}<span class="mv-cnt">4</span></span>
              <span class="mv-seg">{t["audio"]}<span class="mv-cnt">2</span></span>
              <span class="mv-seg">{t["gifs"]}<span class="mv-cnt">2</span></span>
              <span class="mv-seg">{t["images"]}<span class="mv-cnt">6</span></span>
            </div>
            <div style="display:flex;gap:6px;">
              <span class="btn" style="padding:5px 10px;font-size:11px;">{t["cap_x"]}</span>
              <span class="btn btn-primary" style="padding:5px 10px;font-size:11px;">{t["dl_all"]}</span>
            </div>
          </div>
          <div class="mv-row">
            <div class="mv-search">{t["search"]}</div>
            <span class="mv-chip">{t["sort"]} ▾</span>
            <span class="mv-chip">{t["hide_dl"]}</span>
            <span class="mv-chip on">☑ {t["select"]}</span>
          </div>
          <div class="mv-batch">
            <span>{t["batch_sum"]}</span>
            <div style="display:flex;gap:6px;">
              <span class="btn" style="padding:4px 9px;font-size:11px;">{t["fav_sel"]}</span>
              <span class="btn btn-primary" style="padding:4px 9px;font-size:11px;">{t["dl_sel"]}</span>
            </div>
          </div>
        </div>

        <div class="mv-grid">{''.join(card_html)}</div>
      </div>
    </div></body></html>"""


def build_screen_2(lang: str) -> str:
    en = lang == "en"
    t = {
        "headline": "Built-in Video Lightbox Player & Clip Trimmer" if en else "Player Integrado no Lightbox & Recorte de Trechos",
        "sub": "Preview X.com videos with timeline scrubbing, speed control & start/end trim" if en else "Visualize vídeos do X.com com linha do tempo, velocidade e recorte início:fim",
        "kind": "Video" if en else "Vídeo",
        "close": "Close (Esc)" if en else "Fechar (Esc)",
        "trim_btn": "✂ Trim" if en else "✂ Recortar",
        "start_lbl": "Start" if en else "Início",
        "end_lbl": "End" if en else "Fim",
        "set_start": "Set Start" if en else "Marcar Início",
        "set_end": "Set End" if en else "Marcar Fim",
        "preview": "Preview clip" if en else "Pré-visualizar",
        "dl_clip": "Download clip (36s)" if en else "Baixar trecho (36s)",
        "open_orig": "Open original post" if en else "Abrir página original",
        "fav": "★ Favorited" if en else "★ Favoritado",
        "copy": "Copy URL" if en else "Copiar URL",
        "dl": "Download (D)" if en else "Baixar (D)",
    }
    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><style>{BASE_CSS}
    .header-strip {{
      position: absolute; top: 18px; left: 40px; right: 40px;
      display: flex; align-items: center; justify-content: space-between;
    }}
    .hero-tag {{ display: flex; align-items: center; gap: 10px; }}
    .hero-tag img {{ width: 32px; height: 32px; border-radius: 8px; }}
    .hero-title {{ font-size: 21px; font-weight: 800; }}
    .hero-sub {{ font-size: 13px; color: var(--text-muted); margin-top: 2px; }}
    .lb-panel {{
      position: absolute; top: 82px; left: 56px; right: 56px; bottom: 28px;
      background: #0e1218; border: 1px solid rgba(255,255,255,0.20); border-radius: 16px;
      box-shadow: 0 34px 90px rgba(0,0,0,0.88);
      display: flex; flex-direction: column; overflow: hidden;
    }}
    .lb-head {{
      padding: 12px 18px; background: var(--surface); border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between; flex-shrink: 0;
    }}
    .lb-head-left {{ display: flex; align-items: center; gap: 10px; }}
    .lb-kind {{ color: #60a5fa; font-weight: 800; font-size: 13px; }}
    .lb-title {{ color: #e2e8f0; font-size: 13px; font-weight: 600; }}
    .lb-stage {{
      flex: 1; min-height: 0; position: relative; background: #040609; display: flex; align-items: center; justify-content: center;
      padding: 14px 64px; overflow: hidden;
    }}
    .lb-nav {{
      position: absolute; top: 50%; transform: translateY(-50%);
      width: 38px; height: 52px; border-radius: 10px; background: rgba(255,255,255,0.08);
      border: 1px solid var(--border-strong); display: flex; align-items: center; justify-content: center;
      font-size: 22px; color: #fff;
    }}
    .lb-nav.prev {{ left: 14px; }}
    .lb-nav.next {{ right: 14px; }}
    .vid-frame {{
      width: 100%; height: 100%; max-height: 100%; border-radius: 10px; overflow: hidden; position: relative;
      border: 1px solid rgba(255,255,255,0.14); background: #000;
    }}
    .vid-frame svg {{ width: 100%; height: 100%; display: block; object-fit: cover; }}
    .vid-caption {{
      position: absolute; top: 14px; left: 14px; background: rgba(0,0,0,0.68);
      border: 1px solid rgba(255,255,255,0.16); border-radius: 8px; padding: 6px 10px;
      font-size: 12px; font-weight: 600; color: #f8fafc;
    }}
    /* Custom Pro Player Bar + Trim Bar */
    .player-bars {{
      background: #11161f; border-top: 1px solid var(--border); padding: 10px 18px 12px;
      display: flex; flex-direction: column; gap: 10px; flex-shrink: 0;
    }}
    .timeline-row {{ display: flex; align-items: center; gap: 12px; font-size: 12px; font-variant-numeric: tabular-nums; }}
    .track {{
      flex: 1; height: 8px; border-radius: 999px; background: rgba(255,255,255,0.14); position: relative;
    }}
    .trim-range {{
      position: absolute; top: 0; bottom: 0; left: 12%; width: 35%;
      background: rgba(245, 158, 11, 0.50); border-radius: 999px;
    }}
    .play-prog {{
      position: absolute; top: 0; bottom: 0; left: 0; width: 28%;
      background: var(--accent); border-radius: 999px;
    }}
    .thumb-dot {{
      position: absolute; top: 50%; left: 28%; transform: translate(-50%, -50%);
      width: 14px; height: 14px; border-radius: 999px; background: #fff;
      box-shadow: 0 0 0 3px var(--accent);
    }}
    .controls-row {{ display: flex; align-items: center; justify-content: space-between; gap: 8px; }}
    .ctrl-grp {{ display: flex; align-items: center; gap: 6px; }}
    .ctrl-btn {{
      padding: 6px 10px; border-radius: 7px; background: var(--surface-elevated);
      border: 1px solid var(--border-strong); font-size: 12px; font-weight: 700; color: #f8fafc;
    }}
    .trim-panel {{
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 9px 12px; border-radius: 10px; background: rgba(245, 158, 11, 0.10);
      border: 1px solid rgba(245, 158, 11, 0.42);
    }}
    .trim-inputs {{ display: flex; align-items: center; gap: 10px; font-size: 12px; }}
    .time-box {{
      background: #0b0d10; border: 1px solid var(--border-strong); border-radius: 6px;
      padding: 4px 9px; font-family: monospace; font-size: 12px; font-weight: 700; color: #fde68a;
    }}
    .lb-foot {{
      padding: 10px 18px; background: var(--surface); border-top: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between; flex-shrink: 0;
    }}
    </style></head><body>
    <div class="canvas">
      <div class="header-strip">
        <div class="hero-tag">
          <img src="data:image/png;base64,{get_icon_b64()}" />
          <div>
            <div class="hero-title">{t["headline"]}</div>
            <div class="hero-sub">{t["sub"]}</div>
          </div>
        </div>
        <div class="btn" style="border-radius:999px;">𝕏 1080p MP4 · HLS Ready</div>
      </div>

      <div class="lb-panel">
        <div class="lb-head">
          <div class="lb-head-left">
            <span class="lb-kind">{t["kind"]}</span>
            <span class="lb-title">@cosmos_lab — Orbital Sunrise Timelapse (1920×1080)</span>
          </div>
          <span class="btn">{t["close"]}</span>
        </div>

        <div class="lb-stage">
          <div class="lb-nav prev">‹</div>
          <div class="vid-frame">
            {svg_art("orbital")}
            <div class="vid-caption">x.com/cosmos_lab/status/18945102938</div>
          </div>
          <div class="lb-nav next">›</div>
        </div>

        <div class="player-bars">
          <div class="timeline-row">
            <span>00:29</span>
            <div class="track">
              <div class="trim-range"></div>
              <div class="play-prog"></div>
              <div class="thumb-dot"></div>
            </div>
            <span style="color:var(--text-muted)">01:42</span>
          </div>
          <div class="controls-row">
            <div class="ctrl-grp">
              <span class="ctrl-btn" style="background:var(--accent);border-color:transparent;">❚❚ Pause</span>
              <span class="ctrl-btn">■ Stop</span>
              <span class="ctrl-btn">↺ -10s</span>
              <span class="ctrl-btn">+10s ↻</span>
              <span class="ctrl-btn">🔊 100%</span>
            </div>
            <div class="ctrl-grp">
              <span class="ctrl-btn">1.0× ▾</span>
              <span class="ctrl-btn">10s ▾</span>
              <span class="btn btn-gold">{t["trim_btn"]}</span>
            </div>
          </div>
          <div class="trim-panel">
            <div class="trim-inputs">
              <span style="font-weight:700;color:#fcd34d;">{t["start_lbl"]}:</span>
              <span class="time-box">00:12</span>
              <span class="ctrl-btn" style="font-size:11px;padding:4px 8px;">{t["set_start"]}</span>
              <span style="font-weight:700;color:#fcd34d;margin-left:6px;">{t["end_lbl"]}:</span>
              <span class="time-box">00:48</span>
              <span class="ctrl-btn" style="font-size:11px;padding:4px 8px;">{t["set_end"]}</span>
            </div>
            <div class="ctrl-grp">
              <span class="btn" style="padding:5px 10px;font-size:11px;">▶ {t["preview"]}</span>
              <span class="btn btn-primary" style="padding:5px 11px;font-size:11px;">{t["dl_clip"]}</span>
            </div>
          </div>
        </div>

        <div class="lb-foot">
          <div style="font-size:12px;color:var(--text-muted);">
            1920×1080 · 01:42 · MP4 &nbsp; <span style="color:var(--accent);font-weight:600;">{t["open_orig"]}</span>
          </div>
          <div style="display:flex;gap:8px;">
            <span class="btn">1080p MP4 (12.4 MB) ▾</span>
            <span class="btn btn-gold">{t["fav"]}</span>
            <span class="btn">{t["copy"]}</span>
            <span class="btn btn-primary">{t["dl"]}</span>
          </div>
        </div>
      </div>
    </div></body></html>"""


def build_screen_3(lang: str) -> str:
    en = lang == "en"
    t = {
        "headline": "1-Click X.com Post Capture (PNG) & Per-Site Folders" if en else "Captura de Posts no X.com (PNG) & Pastas por Site",
        "sub": "Clean post screenshots without sticky headers, saved automatically into site subfolders" if en else "Capturas limpas sem barra sobreposta, organizadas automaticamente em subpastas por site",
        "cap_badge": "Clean PNG Post Capture" if en else "Captura Limpa do Post em PNG",
        "post_text": "Open-source ESP32-S3 telemetry lab: real-time spectrum logs over Wi-Fi, 3D-printed enclosure, and schematic files updated in the repo today." if en else "Laboratório open-source com ESP32-S3: logs de espectro em tempo real via Wi-Fi, case impresso em 3D e esquemáticos atualizados hoje.",
        "trans_lbl": "Captured via iBaixador · Zero header overlap" if en else "Capturado com iBaixador · Sem corte de cabeçalho",
        "toast": "Saved to Downloads/iBaixador/x/post_devtools_hq_20261220.png" if en else "Salvo em Downloads/iBaixador/x/post_devtools_hq_20261220.png",
        "set_title": "Storage & Folders" if en else "Salvamento e Pastas",
        "dir_lbl": "Default folder: Downloads/iBaixador/&lt;site&gt;/" if en else "Pasta padrão: Downloads/iBaixador/&lt;site&gt;/",
        "pick_pc": "Choose folder on PC" if en else "Escolher pasta no PC",
        "base_sub": "Base folder inside Downloads" if en else "Pasta base em Downloads",
        "org_site": "Organize by site (x/, instagram/, reddit/)" if en else "Separar por site (x/, instagram/, reddit/)",
        "org_author": "Author subfolder inside site" if en else "Subpasta por autor dentro do site",
        "filt_title": "Filters & X.com" if en else "Filtros e X.com",
        "min_img": "Ignore images smaller than" if en else "Ignorar imagens menores que",
        "min_opt": "150 px (Recommended)" if en else "150 px (Recomendado)",
        "x_btn": 'Show "Capture post" button on X.com posts' if en else 'Botão "Capturar post" nos posts do X.com',
        "x_autodl": "Auto-download PNG right after capturing post" if en else "Baixar PNG automaticamente ao capturar post",
    }
    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><style>{BASE_CSS}
    .header-strip {{
      position: absolute; top: 20px; left: 40px; right: 40px;
      display: flex; align-items: center; justify-content: space-between;
    }}
    .hero-tag {{ display: flex; align-items: center; gap: 10px; }}
    .hero-tag img {{ width: 32px; height: 32px; border-radius: 8px; }}
    .hero-title {{ font-size: 21px; font-weight: 800; }}
    .hero-sub {{ font-size: 13px; color: var(--text-muted); margin-top: 2px; }}
    .split {{
      position: absolute; top: 90px; left: 40px; right: 40px; bottom: 32px;
      display: grid; grid-template-columns: 1.18fr 0.82fr; gap: 24px;
    }}
    .panel {{
      background: var(--surface); border: 1px solid var(--border-strong); border-radius: 16px;
      padding: 20px; box-shadow: 0 26px 70px rgba(0,0,0,0.65); display: flex; flex-direction: column;
    }}
    .cap-head {{ display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }}
    .x-post-shot {{
      background: #000000; border: 1px solid #2f3336; border-radius: 14px; padding: 18px;
      display: flex; flex-direction: column; gap: 12px; flex: 1;
    }}
    .x-p-top {{ display: flex; align-items: center; justify-content: space-between; }}
    .x-user {{ display: flex; align-items: center; gap: 10px; }}
    .x-uava {{
      width: 42px; height: 42px; border-radius: 999px; background: linear-gradient(135deg, #1d9bf0, #0f766e);
      display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 15px;
    }}
    .x-p-img {{
      height: 290px; border-radius: 12px; overflow: hidden; border: 1px solid #2f3336;
    }}
    .x-p-img svg {{ width: 100%; height: 100%; display: block; }}
    .x-p-foot {{
      display: flex; align-items: center; justify-content: space-between; padding-top: 8px;
      border-top: 1px solid #2f3336; color: #71767b; font-size: 13px;
    }}
    .cap-pill-hi {{
      display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px;
      background: rgba(29,155,240,0.22); border: 1.5px solid #1d9bf0; color: #7dd3fc;
      font-size: 12px; font-weight: 700;
    }}
    .toast-bar {{
      margin-top: 12px; padding: 10px 14px; border-radius: 10px;
      background: rgba(34,197,94,0.14); border: 1px solid rgba(34,197,94,0.45);
      color: #86efac; font-size: 12px; font-weight: 600; display: flex; align-items: center; gap: 8px;
    }}
    .set-box {{
      background: var(--surface-elevated); border: 1px solid var(--border); border-radius: 10px;
      padding: 12px; margin-bottom: 12px;
    }}
    .set-h {{ font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #7dd3fc; font-weight: 800; margin-bottom: 10px; }}
    .field {{ display: flex; flex-direction: column; gap: 5px; margin-bottom: 10px; font-size: 12px; color: var(--text-muted); }}
    .input-mock {{
      background: var(--bg); border: 1px solid var(--border-strong); border-radius: 8px;
      padding: 8px 11px; font-size: 13px; color: #fff; font-weight: 600;
    }}
    .chk-row {{ display: flex; align-items: center; gap: 9px; font-size: 12.5px; margin: 8px 0; color: #e2e8f0; }}
    .chk-box {{
      width: 17px; height: 17px; border-radius: 4px; background: var(--accent);
      display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 800;
    }}
    .chk-box.off {{ background: var(--bg); border: 1px solid var(--border-strong); }}
    .tree-box {{
      margin-top: auto; background: #090c10; border: 1px solid var(--border); border-radius: 10px;
      padding: 12px 14px; font-family: monospace; font-size: 12px; color: #94a3b8; line-height: 1.55;
    }}
    .tree-hi {{ color: #38bdf8; font-weight: 700; }}
    </style></head><body>
    <div class="canvas">
      <div class="header-strip">
        <div class="hero-tag">
          <img src="data:image/png;base64,{get_icon_b64()}" />
          <div>
            <div class="hero-title">{t["headline"]}</div>
            <div class="hero-sub">{t["sub"]}</div>
          </div>
        </div>
        <div class="badge" style="background:rgba(29,155,240,0.16);border:1px solid rgba(29,155,240,0.4);color:#7dd3fc;padding:6px 12px;">PNG · 2× Retina</div>
      </div>

      <div class="split">
        <div class="panel">
          <div class="cap-head">
            <span style="font-weight:800;font-size:14px;">{t["cap_badge"]}</span>
            <span style="font-size:12px;color:var(--text-muted);">{t["trans_lbl"]}</span>
          </div>
          <div class="x-post-shot">
            <div class="x-p-top">
              <div class="x-user">
                <div class="x-uava">DH</div>
                <div>
                  <div style="font-weight:800;font-size:15px;">DevTools Hardware <span style="color:#1d9bf0;">✔</span></div>
                  <div style="font-size:12px;color:#71767b;">@devtools_hq · 2h</div>
                </div>
              </div>
              <span style="color:#71767b;font-weight:800;">𝕏</span>
            </div>
            <div style="font-size:14px;line-height:1.45;color:#e7e9ea;">{t["post_text"]}</div>
            <div class="x-p-img">{svg_art("hardware")}</div>
            <div class="x-p-foot">
              <span>💬 28 &nbsp;&nbsp; 🔁 142 &nbsp;&nbsp; ♥ 1.4K &nbsp;&nbsp; 📊 48K</span>
              <span class="cap-pill-hi">📷 { "Capture post" if en else "Capturar post" }</span>
            </div>
          </div>
          <div class="toast-bar">✔ &nbsp;{t["toast"]}</div>
        </div>

        <div class="panel">
          <div class="set-h">{t["set_title"]}</div>
          <div class="set-box">
            <div style="font-size:12px;font-weight:600;color:#e2e8f0;margin-bottom:8px;">{t["dir_lbl"]}</div>
            <span class="btn">{t["pick_pc"]}</span>
          </div>
          <div class="field">
            <span>{t["base_sub"]}</span>
            <div class="input-mock">iBaixador</div>
          </div>
          <div class="chk-row"><span class="chk-box">✓</span><span>{t["org_site"]}</span></div>
          <div class="chk-row"><span class="chk-box off"></span><span>{t["org_author"]}</span></div>

          <hr style="border:0;border-top:1px solid var(--border);margin:14px 0;">
          <div class="set-h">{t["filt_title"]}</div>
          <div class="field">
            <span>{t["min_img"]}</span>
            <div class="input-mock">{t["min_opt"]} ▾</div>
          </div>
          <div class="chk-row"><span class="chk-box">✓</span><span>{t["x_btn"]}</span></div>
          <div class="chk-row"><span class="chk-box">✓</span><span>{t["x_autodl"]}</span></div>

          <div class="tree-box">
            <div>📁 Downloads / <span class="tree-hi">iBaixador</span> /</div>
            <div>&nbsp;&nbsp;├── 📁 <span class="tree-hi">x</span> / post_devtools_hq_20261220.png</div>
            <div>&nbsp;&nbsp;├── 📁 <span class="tree-hi">instagram</span> / studio_reel_1080p.mp4</div>
            <div>&nbsp;&nbsp;└── 📁 <span class="tree-hi">reddit</span> / showcase_build_4k.jpg</div>
          </div>
        </div>
      </div>
    </div></body></html>"""


def build_screen_4(lang: str) -> str:
    en = lang == "en"
    t = {
        "headline": "Multi-Site Favorites, Tags & Offline Thumbnails" if en else "Favoritos Multi-Site, Tags & Miniaturas Offline",
        "sub": "Bookmark media from X.com and across the web with collections, notes & JSON backup" if en else "Salve mídias do X.com e de outros sites com coleções, anotações e backup em JSON",
        "tab_page": "Current page" if en else "Página atual",
        "tab_fav": "Favorites" if en else "Favoritos",
        "all_sites": "All sites" if en else "Todos os sites",
        "all": "All" if en else "Todos",
        "videos": "Videos" if en else "Vídeos",
        "audio": "Audio" if en else "Áudio",
        "gifs": "GIFs",
        "images": "Images" if en else "Imagens",
        "captures": "Captures" if en else "Capturas",
        "export": "Export JSON" if en else "Exportar JSON",
        "import": "Import JSON" if en else "Importar JSON",
        "search": "Search by title, @author, #tag, note or site..." if en else "Buscar por título, @autor, #tag, anotação ou site...",
        "coll": "All collections" if en else "Todas as coleções",
        "status": "All statuses" if en else "Todos os status",
        "open": "Open link" if en else "Abrir link",
        "dl": "Download" if en else "Baixar",
        "edit": "Edit tags" if en else "Editar tags",
        "saved_disk": "✓ Saved on disk" if en else "✓ Baixado no disco",
        "link_only": "Link + offline thumb" if en else "Link + thumb offline",
    }
    favs = [
        ("orbital", "𝕏", "X.com", "@cosmos_lab — Orbital Sunrise 1080p", "#space #timelapse", t["saved_disk"], True),
        ("hardware", "𝕏", "X.com", "@devtools_hq — ESP32-S3 Post Capture", "#hardware #esp32", t["saved_disk"], True),
        ("alpine", "r/", "Reddit", "r/Landscapes — Dolomites Dawn 4K", "#photography #alpine", t["link_only"], False),
        ("nebula", "𝕏", "X.com", "@cosmos_lab — Orion Nebula RAW", "#space #astrophoto", t["saved_disk"], True),
        ("studio", "P", "Pinterest", "Dark UI Grid Inspiration", "#design #ui", t["link_only"], False),
        ("wave", "I", "Imgur", "Shader Fluid Loop GIF", "#graphics #gif", t["link_only"], False),
    ]
    cards = []
    for art, ico, site, title, tags, st_lbl, on_disk in favs:
        st_cls = "mv-done" if on_disk else "mv-link-badge"
        ico_bg = "#111827" if site in ("X", "X.com") else ("#ea580c" if site == "Reddit" else ("#b91c1c" if site == "Pinterest" else "#15803d"))
        cards.append(f"""
        <div class="fav-card">
          <div class="fav-thumb">
            {svg_art(art)}
            <span class="site-pill"><span class="site-ico" style="background:{ico_bg}">{ico}</span>{site}</span>
            <span class="badge {st_cls}" style="position:absolute;top:8px;right:8px;">{st_lbl}</span>
          </div>
          <div class="fav-body">
            <div class="fav-title">{title}</div>
            <div class="fav-tags">{tags}</div>
            <div class="fav-actions">
              <span class="btn" style="padding:5px 8px;font-size:11px;">{t["open"]}</span>
              <span class="btn" style="padding:5px 8px;font-size:11px;">{t["edit"]}</span>
              <span class="btn btn-primary" style="flex:1;padding:5px 8px;font-size:11px;">{t["dl"]}</span>
            </div>
          </div>
        </div>""")

    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><style>{BASE_CSS}
    .header-strip {{
      position: absolute; top: 18px; left: 40px; right: 40px;
      display: flex; align-items: center; justify-content: space-between;
    }}
    .hero-tag {{ display: flex; align-items: center; gap: 10px; }}
    .hero-tag img {{ width: 32px; height: 32px; border-radius: 8px; }}
    .hero-title {{ font-size: 21px; font-weight: 800; }}
    .hero-sub {{ font-size: 13px; color: var(--text-muted); margin-top: 2px; }}
    .fav-win {{
      position: absolute; top: 82px; left: 40px; right: 40px; bottom: 26px;
      background: var(--bg); border: 1px solid rgba(255,255,255,0.20); border-radius: 14px;
      overflow: hidden; box-shadow: 0 32px 84px rgba(0,0,0,0.85);
      display: flex; flex-direction: column;
    }}
    .mv-topbar {{
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding: 10px 16px; display: flex; align-items: center; justify-content: space-between;
    }}
    .mv-views {{ display: flex; gap: 4px; background: var(--bg); padding: 3px; border-radius: 8px; border: 1px solid var(--border); }}
    .mv-vtab {{ font-size: 12px; font-weight: 600; padding: 5px 11px; border-radius: 6px; color: var(--text-muted); }}
    .mv-vtab.on {{ background: var(--surface-elevated); color: #fff; }}
    .fav-tb {{ padding: 10px 16px; background: #0f1319; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 9px; }}
    .site-bar {{ display: flex; gap: 7px; }}
    .spill {{
      display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px;
      background: var(--surface); border: 1px solid var(--border); font-size: 12px; font-weight: 600; color: var(--text-muted);
      white-space: nowrap;
    }}
    .spill.on {{ background: rgba(29,155,240,0.16); border-color: var(--accent); color: #fff; }}
    .mv-segs {{ display: flex; gap: 4px; background: var(--bg); padding: 3px; border-radius: 8px; border: 1px solid var(--border); flex-shrink: 0; }}
    .mv-seg {{ font-size: 11.5px; font-weight: 600; padding: 5px 9px; border-radius: 6px; color: var(--text-muted); white-space: nowrap; }}
    .mv-seg.on {{ background: var(--accent); color: #fff; }}
    .tags-row {{ display: flex; gap: 6px; }}
    .tag-pill {{ font-size: 11px; padding: 3px 9px; border-radius: 999px; background: rgba(245,158,11,0.12); border: 1px solid rgba(245,158,11,0.35); color: #fcd34d; font-weight: 600; }}
    .fav-grid {{
      flex: 1; padding: 14px 16px; display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px;
    }}
    .fav-card {{
      background: var(--surface); border: 1px solid var(--border); border-radius: 11px; overflow: hidden;
      display: flex; flex-direction: column;
    }}
    .fav-thumb {{ position: relative; height: 144px; overflow: hidden; }}
    .fav-thumb svg {{ width: 100%; height: 100%; display: block; }}
    .site-pill {{
      position: absolute; top: 8px; left: 8px; display: inline-flex; align-items: center; gap: 5px;
      padding: 3px 8px; border-radius: 999px; background: rgba(0,0,0,0.78);
      border: 1px solid rgba(255,255,255,0.2); font-size: 11px; font-weight: 700;
    }}
    .site-ico {{ width: 15px; height: 15px; border-radius: 4px; display: inline-flex; align-items: center; justify-content: center; font-size: 9px; }}
    .mv-done {{ background: rgba(34,197,94,0.92); color: #052e16; }}
    .mv-link-badge {{ background: rgba(15,23,42,0.88); border: 1px solid rgba(255,255,255,0.2); color: #cbd5e1; }}
    .fav-body {{ padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; flex: 1; }}
    .fav-title {{ font-size: 12.5px; font-weight: 700; color: #f1f5f9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
    .fav-tags {{ font-size: 11.5px; color: #60a5fa; font-weight: 600; }}
    .fav-actions {{ display: flex; gap: 6px; margin-top: auto; }}
    </style></head><body>
    <div class="canvas">
      <div class="header-strip">
        <div class="hero-tag">
          <img src="data:image/png;base64,{get_icon_b64()}" />
          <div>
            <div class="hero-title">{t["headline"]}</div>
            <div class="hero-sub">{t["sub"]}</div>
          </div>
        </div>
        <div class="btn btn-gold">IndexedDB · Offline Ready</div>
      </div>

      <div class="fav-win">
        <div class="mv-topbar">
          <div style="display:flex;align-items:center;gap:10px;">
            <img src="data:image/png;base64,{get_icon_b64()}" style="width:26px;height:26px;border-radius:6px;" />
            <span style="font-weight:800;font-size:15px;">iBaixador</span>
          </div>
          <div class="mv-views">
            <span class="mv-vtab">{t["tab_page"]} 14</span>
            <span class="mv-vtab on">★ {t["tab_fav"]} 16</span>
          </div>
          <div style="display:flex;gap:6px;">
            <span class="btn" style="padding:5px 10px;font-size:11px;">{t["export"]}</span>
            <span class="btn" style="padding:5px 10px;font-size:11px;">{t["import"]}</span>
          </div>
        </div>

        <div class="fav-tb">
          <div class="site-bar">
            <span class="spill on">{t["all_sites"]} (16)</span>
            <span class="spill">𝕏 X.com (9)</span>
            <span class="spill">◎ Instagram (2)</span>
            <span class="spill">r/ Reddit (3)</span>
            <span class="spill">I Imgur (1)</span>
            <span class="spill">P Pinterest (1)</span>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
            <div class="mv-segs">
              <span class="mv-seg on">{t["all"]} 16</span>
              <span class="mv-seg">{t["videos"]} 5</span>
              <span class="mv-seg">{t["audio"]} 2</span>
              <span class="mv-seg">{t["gifs"]} 2</span>
              <span class="mv-seg">{t["images"]} 5</span>
              <span class="mv-seg">{t["captures"]} 2</span>
            </div>
            <div style="flex:1;background:var(--surface);border:1px solid var(--border);border-radius:7px;padding:6px 10px;font-size:12px;color:var(--text-muted);">{t["search"]}</div>
            <span class="btn" style="padding:6px 10px;font-size:11px;">{t["coll"]} ▾</span>
            <span class="btn" style="padding:6px 10px;font-size:11px;">{t["status"]} ▾</span>
          </div>
          <div class="tags-row">
            <span class="tag-pill">#space</span>
            <span class="tag-pill">#hardware</span>
            <span class="tag-pill">#timelapse</span>
            <span class="tag-pill">#design</span>
            <span class="tag-pill">#esp32</span>
          </div>
        </div>

        <div class="fav-grid">{''.join(cards)}</div>
      </div>
    </div></body></html>"""


def svg_album_art(kind: str = "synth") -> str:
    """Original policy-safe SVG album cover artwork for the Audio / Music Player showcase."""
    if kind == "lofi":
        return """
        <svg viewBox="0 0 240 240" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="lf1" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#0f766e"/>
              <stop offset="55%" stop-color="#1d4ed8"/>
              <stop offset="100%" stop-color="#1e1b4b"/>
            </linearGradient>
          </defs>
          <rect width="240" height="240" fill="url(#lf1)"/>
          <circle cx="170" cy="68" r="34" fill="#fde68a" opacity="0.88"/>
          <path d="M0 165 Q60 128 120 156 T240 142 V240 H0 Z" fill="#0f172a" opacity="0.72"/>
          <path d="M0 188 Q80 162 155 184 T240 172 V240 H0 Z" fill="#38bdf8" opacity="0.34"/>
        </svg>"""
    if kind == "acoustic":
        return """
        <svg viewBox="0 0 240 240" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="ac1" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#7c2d12"/>
              <stop offset="52%" stop-color="#b45309"/>
              <stop offset="100%" stop-color="#1f2937"/>
            </linearGradient>
          </defs>
          <rect width="240" height="240" fill="url(#ac1)"/>
          <circle cx="120" cy="120" r="68" fill="none" stroke="#fde68a" stroke-width="6" opacity="0.5"/>
          <circle cx="120" cy="120" r="42" fill="#0b0d10" stroke="#fcd34d" stroke-width="3" opacity="0.88"/>
          <circle cx="120" cy="120" r="10" fill="#fbbf24"/>
        </svg>"""
    return """
    <svg viewBox="0 0 240 240" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="sw1" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#0ea5e9"/>
          <stop offset="48%" stop-color="#6366f1"/>
          <stop offset="100%" stop-color="#0f172a"/>
        </linearGradient>
        <radialGradient id="swSun" cx="50%" cy="46%" r="36%">
          <stop offset="0%" stop-color="#fff7ed"/>
          <stop offset="42%" stop-color="#f472b6" stop-opacity="0.9"/>
          <stop offset="100%" stop-color="#6366f1" stop-opacity="0"/>
        </radialGradient>
      </defs>
      <rect width="240" height="240" fill="url(#sw1)"/>
      <rect width="240" height="240" fill="url(#swSun)"/>
      <circle cx="120" cy="110" r="52" fill="#fdf2f8" opacity="0.24"/>
      <circle cx="120" cy="110" r="36" fill="#fbcfe8" opacity="0.85"/>
      <rect x="0" y="128" width="240" height="112" fill="#090d16" opacity="0.92"/>
      <g stroke="#38bdf8" stroke-width="1.6" opacity="0.55">
        <line x1="0" y1="142" x2="240" y2="142"/>
        <line x1="0" y1="160" x2="240" y2="160"/>
        <line x1="0" y1="184" x2="240" y2="184"/>
        <line x1="0" y1="214" x2="240" y2="214"/>
        <line x1="120" y1="128" x2="120" y2="240"/>
        <line x1="120" y1="128" x2="24" y2="240"/>
        <line x1="120" y1="128" x2="216" y2="240"/>
        <line x1="120" y1="128" x2="-40" y2="205"/>
        <line x1="120" y1="128" x2="280" y2="205"/>
      </g>
    </svg>"""


def build_screen_5(lang: str) -> str:
    en = lang == "en"
    t = {
        "headline": "Built-in Music Player & Audio Tab" if en else "Player de Música Integrado & Aba de Áudio",
        "sub": "Play HTML5 tracks with album art, equalizer, playback speed & MP3 clip trimmer" if en else "Ouça faixas HTML5 com capa, equalizer, controle de velocidade e recorte em MP3",
        "pill_top": "Audio · MP3 · M4A",
        "tab_page": "Current page" if en else "Página atual",
        "tab_fav": "Favorites" if en else "Favoritos",
        "all": "All" if en else "Todos",
        "videos": "Videos" if en else "Vídeos",
        "audio": "Audio" if en else "Áudio",
        "gifs": "GIFs",
        "images": "Images" if en else "Imagens",
        "queue_title": "Detected Audio Tracks" if en else "Faixas de Áudio Detectadas",
        "playing_lbl": "Now playing" if en else "Reproduzindo",
        "trim_btn": "✂ Trim MP3" if en else "✂ Recortar MP3",
        "start_lbl": "Start" if en else "Início",
        "end_lbl": "End" if en else "Fim",
        "set_start": "Set Start" if en else "Marcar Início",
        "set_end": "Set End" if en else "Marcar Fim",
        "preview": "Preview clip" if en else "Pré-visualizar",
        "dl_clip": "Download clip (45s)" if en else "Baixar trecho (45s)",
        "open_orig": "Open original page" if en else "Abrir página original",
        "fav": "★ Favorited" if en else "★ Favoritado",
        "copy": "Copy URL" if en else "Copiar URL",
        "dl": "Download MP3" if en else "Baixar MP3",
    }
    tracks = [
        ("synth", "Midnight Orbital — Synthwave Mix", "@studio_waves", "MP3 · 03:24", True),
        ("lofi", "Neon Harbor (Lo-Fi Loop)", "@calm_signals", "M4A · 02:18", False),
        ("acoustic", "Acoustic Rain Session", "@open_field_rec", "MP3 · 04:05", False),
    ]
    track_rows = []
    for art, title, artist, meta, active in tracks:
        cls = "aud-row is-active" if active else "aud-row"
        badge = f'<span class="aud-playing">{t["playing_lbl"]}</span>' if active else f'<span class="aud-dur">{meta}</span>'
        track_rows.append(f"""
        <div class="{cls}">
          <div class="aud-mini-cover">{svg_album_art(art)}</div>
          <div class="aud-row-info">
            <div class="aud-row-t">{title}</div>
            <div class="aud-row-a">{artist} · {meta}</div>
          </div>
          {badge}
        </div>""")

    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><style>{BASE_CSS}
    .header-strip {{
      position: absolute; top: 18px; left: 40px; right: 40px;
      display: flex; align-items: center; justify-content: space-between;
    }}
    .hero-tag {{ display: flex; align-items: center; gap: 10px; }}
    .hero-tag img {{ width: 32px; height: 32px; border-radius: 8px; }}
    .hero-title {{ font-size: 21px; font-weight: 800; }}
    .hero-sub {{ font-size: 13px; color: var(--text-muted); margin-top: 2px; }}
    .shell {{
      position: absolute; top: 82px; left: 40px; right: 40px; bottom: 26px;
      background: var(--bg); border: 1px solid rgba(255,255,255,0.20); border-radius: 15px;
      overflow: hidden; box-shadow: 0 34px 90px rgba(0,0,0,0.88);
      display: flex; flex-direction: column;
    }}
    .mv-topbar {{
      background: var(--surface); border-bottom: 1px solid var(--border);
      padding: 10px 16px; display: flex; align-items: center; justify-content: space-between; gap: 12px;
    }}
    .mv-views {{ display: flex; gap: 4px; background: var(--bg); padding: 3px; border-radius: 8px; border: 1px solid var(--border); }}
    .mv-vtab {{ font-size: 12px; font-weight: 600; padding: 5px 11px; border-radius: 6px; color: var(--text-muted); white-space: nowrap; }}
    .mv-vtab.on {{ background: var(--surface-elevated); color: #fff; }}
    .mv-segs {{ display: flex; gap: 4px; background: var(--bg); padding: 3px; border-radius: 8px; border: 1px solid var(--border); }}
    .mv-seg {{ font-size: 11.5px; font-weight: 600; padding: 5px 10px; border-radius: 6px; color: var(--text-muted); white-space: nowrap; }}
    .mv-seg.on {{ background: var(--accent); color: #fff; }}
    .mv-cnt {{ opacity: 0.85; font-size: 10.5px; margin-left: 4px; }}
    .body-grid {{
      flex: 1; min-height: 0; display: grid; grid-template-columns: 350px 1fr; gap: 0;
    }}
    .side-queue {{
      background: #0f1319; border-right: 1px solid var(--border); padding: 16px;
      display: flex; flex-direction: column; gap: 10px;
    }}
    .queue-h {{
      font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em;
      color: #7dd3fc; font-weight: 800; margin-bottom: 4px;
    }}
    .aud-row {{
      display: flex; align-items: center; gap: 11px; padding: 10px;
      border-radius: 10px; background: var(--surface); border: 1px solid var(--border);
    }}
    .aud-row.is-active {{
      background: rgba(29,155,240,0.14); border-color: rgba(29,155,240,0.55);
      box-shadow: 0 0 0 1px rgba(29,155,240,0.2);
    }}
    .aud-mini-cover {{ width: 46px; height: 46px; border-radius: 8px; overflow: hidden; flex-shrink: 0; border: 1px solid var(--border); }}
    .aud-mini-cover svg {{ width: 100%; height: 100%; display: block; }}
    .aud-row-info {{ min-width: 0; flex: 1; }}
    .aud-row-t {{ font-size: 12px; font-weight: 700; color: #f8fafc; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
    .aud-row-a {{ font-size: 11px; color: var(--text-muted); margin-top: 2px; }}
    .aud-dur {{ font-size: 10px; color: var(--text-muted); font-family: monospace; white-space: nowrap; }}
    .aud-playing {{
      font-size: 10px; font-weight: 700; color: #7dd3fc; background: rgba(29,155,240,0.18);
      border: 1px solid rgba(29,155,240,0.4); border-radius: 999px; padding: 2px 7px; white-space: nowrap;
    }}
    .queue-note {{
      margin-top: auto; padding: 12px; border-radius: 10px;
      background: rgba(255,255,255,0.03); border: 1px solid var(--border);
      font-size: 11.5px; color: var(--text-muted); line-height: 1.45;
    }}
    .player-pane {{
      padding: 26px 34px; display: flex; flex-direction: column; justify-content: center; gap: 18px;
      background:
        radial-gradient(circle at 22% 18%, rgba(29, 155, 240, 0.14), transparent 46%),
        radial-gradient(circle at 84% 78%, rgba(99, 102, 241, 0.14), transparent 46%),
        #0b0d10;
    }}
    .lb-music-hero {{
      width: 100%; display: flex; align-items: center; gap: 22px; padding: 22px;
      border-radius: 14px;
      background: linear-gradient(135deg, rgba(29, 155, 240, 0.16), rgba(20, 26, 36, 0.94));
      border: 1px solid var(--border-strong);
      box-shadow: 0 18px 46px rgba(0, 0, 0, 0.45);
    }}
    .lb-music-cover {{
      width: 148px; height: 148px; border-radius: 12px; overflow: hidden; flex-shrink: 0;
      border: 1px solid rgba(255,255,255,0.16); box-shadow: 0 12px 28px rgba(0, 0, 0, 0.55);
    }}
    .lb-music-cover svg {{ width: 100%; height: 100%; display: block; }}
    .lb-music-info {{ min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 8px; }}
    .lb-music-title {{ font-size: 23px; font-weight: 800; color: #f8fafc; letter-spacing: -0.02em; }}
    .lb-music-artist {{ font-size: 14px; color: var(--accent); font-weight: 700; }}
    .lb-music-tags {{ font-size: 12.5px; color: var(--text-muted); }}
    .lb-music-eq {{ display: inline-flex; align-items: flex-end; gap: 5px; height: 28px; margin-top: 4px; }}
    .lb-music-eq span {{ width: 5px; border-radius: 999px; background: var(--accent); }}
    .lb-music-eq .b1 {{ height: 14px; opacity: 0.85; }}
    .lb-music-eq .b2 {{ height: 26px; opacity: 1; }}
    .lb-music-eq .b3 {{ height: 19px; opacity: 0.92; }}
    .lb-music-eq .b4 {{ height: 24px; opacity: 0.96; }}
    .lb-music-eq .b5 {{ height: 11px; opacity: 0.78; }}
    .deck {{
      background: #11161f; border: 1px solid var(--border); border-radius: 14px;
      padding: 16px 20px; display: flex; flex-direction: column; gap: 12px;
    }}
    .timeline-row {{ display: flex; align-items: center; gap: 12px; font-size: 12.5px; font-variant-numeric: tabular-nums; }}
    .track {{ flex: 1; height: 8px; border-radius: 999px; background: rgba(255,255,255,0.14); position: relative; }}
    .trim-range {{
      position: absolute; top: 0; bottom: 0; left: 22%; width: 22%;
      background: rgba(245, 158, 11, 0.55); border-radius: 999px;
    }}
    .play-prog {{ position: absolute; top: 0; bottom: 0; left: 0; width: 33%; background: var(--accent); border-radius: 999px; }}
    .thumb-dot {{
      position: absolute; top: 50%; left: 33%; transform: translate(-50%, -50%);
      width: 14px; height: 14px; border-radius: 999px; background: #fff;
      box-shadow: 0 0 0 3px var(--accent);
    }}
    .controls-row {{ display: flex; align-items: center; justify-content: space-between; gap: 8px; }}
    .ctrl-grp {{ display: flex; align-items: center; gap: 6px; }}
    .ctrl-btn {{
      padding: 7px 11px; border-radius: 8px; background: var(--surface-elevated);
      border: 1px solid var(--border-strong); font-size: 12px; font-weight: 700; color: #f8fafc;
    }}
    .trim-panel {{
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      padding: 10px 13px; border-radius: 10px; background: rgba(245, 158, 11, 0.10);
      border: 1px solid rgba(245, 158, 11, 0.42);
    }}
    .trim-inputs {{ display: flex; align-items: center; gap: 9px; font-size: 12px; }}
    .time-box {{
      background: #0b0d10; border: 1px solid var(--border-strong); border-radius: 6px;
      padding: 4px 9px; font-family: monospace; font-size: 12px; font-weight: 700; color: #fde68a;
    }}
    .lb-foot {{
      padding: 12px 18px; background: var(--surface); border-top: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between; flex-shrink: 0;
    }}
    </style></head><body>
    <div class="canvas">
      <div class="header-strip">
        <div class="hero-tag">
          <img src="data:image/png;base64,{get_icon_b64()}" />
          <div>
            <div class="hero-title">{t["headline"]}</div>
            <div class="hero-sub">{t["sub"]}</div>
          </div>
        </div>
        <div class="badge" style="background:rgba(29,155,240,0.16);border:1px solid rgba(29,155,240,0.45);color:#7dd3fc;padding:6px 12px;">{t["pill_top"]}</div>
      </div>

      <div class="shell">
        <div class="mv-topbar">
          <div style="display:flex;align-items:center;gap:10px;">
            <img src="data:image/png;base64,{get_icon_b64()}" style="width:26px;height:26px;border-radius:6px;" />
            <span style="font-weight:800;font-size:15px;">iBaixador</span>
          </div>
          <div class="mv-segs">
            <span class="mv-seg">{t["all"]}<span class="mv-cnt">14</span></span>
            <span class="mv-seg">{t["videos"]}<span class="mv-cnt">4</span></span>
            <span class="mv-seg on">{t["audio"]}<span class="mv-cnt">3</span></span>
            <span class="mv-seg">{t["gifs"]}<span class="mv-cnt">2</span></span>
            <span class="mv-seg">{t["images"]}<span class="mv-cnt">5</span></span>
          </div>
          <div class="mv-views">
            <span class="mv-vtab on">{t["tab_page"]} 14</span>
            <span class="mv-vtab">{t["tab_fav"]} 16</span>
          </div>
        </div>

        <div class="body-grid">
          <div class="side-queue">
            <div class="queue-h">{t["queue_title"]}</div>
            {''.join(track_rows)}
            <div class="queue-note">
              <strong style="color:#e2e8f0;">{"Folder organization:" if en else "Organização automática:"}</strong><br/>
              Downloads/iBaixador/studio_waves/<br/>
              {"Save full MP3 or trimmed clip segments directly from the player." if en else "Salve o MP3 completo ou apenas o trecho recortado direto do player."}
            </div>
          </div>

          <div class="player-pane">
            <div class="lb-music-hero">
              <div class="lb-music-cover">{svg_album_art("synth")}</div>
              <div class="lb-music-info">
                <div class="lb-music-title">Midnight Orbital — Synthwave Mix</div>
                <div class="lb-music-artist">@studio_waves · studio-waves.example</div>
                <div class="lb-music-eq">
                  <span class="b1"></span><span class="b2"></span><span class="b3"></span><span class="b4"></span><span class="b5"></span>
                </div>
                <div class="lb-music-tags">MP3 · 320 kbps · 03:24 · #synthwave #ambient #electronic</div>
              </div>
            </div>

            <div class="deck">
              <div class="timeline-row">
                <span>01:08</span>
                <div class="track">
                  <div class="trim-range"></div>
                  <div class="play-prog"></div>
                  <div class="thumb-dot"></div>
                </div>
                <span style="color:var(--text-muted)">03:24</span>
              </div>
              <div class="controls-row">
                <div class="ctrl-grp">
                  <span class="ctrl-btn" style="background:var(--accent);border-color:transparent;">❚❚ Pause</span>
                  <span class="ctrl-btn">■ Stop</span>
                  <span class="ctrl-btn">↺ -10s</span>
                  <span class="ctrl-btn">+10s ↻</span>
                  <span class="ctrl-btn">🔊 100%</span>
                </div>
                <div class="ctrl-grp">
                  <span class="ctrl-btn">1.0× ▾</span>
                  <span class="ctrl-btn">10s ▾</span>
                  <span class="btn btn-gold">{t["trim_btn"]}</span>
                </div>
              </div>
              <div class="trim-panel">
                <div class="trim-inputs">
                  <span style="font-weight:700;color:#fcd34d;">{t["start_lbl"]}:</span>
                  <span class="time-box">00:45</span>
                  <span class="ctrl-btn" style="font-size:11px;padding:4px 8px;">{t["set_start"]}</span>
                  <span style="font-weight:700;color:#fcd34d;margin-left:4px;">{t["end_lbl"]}:</span>
                  <span class="time-box">01:30</span>
                  <span class="ctrl-btn" style="font-size:11px;padding:4px 8px;">{t["set_end"]}</span>
                </div>
                <div class="ctrl-grp">
                  <span class="btn" style="padding:5px 10px;font-size:11px;">▶ {t["preview"]}</span>
                  <span class="btn btn-primary" style="padding:5px 11px;font-size:11px;">{t["dl_clip"]}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="lb-foot">
          <div style="font-size:12px;color:var(--text-muted);">
            MP3 · 320 kbps · 03:24 &nbsp; <span style="color:var(--accent);font-weight:600;">{t["open_orig"]}</span>
          </div>
          <div style="display:flex;gap:8px;">
            <span class="btn btn-gold">{t["fav"]}</span>
            <span class="btn">{t["copy"]}</span>
            <span class="btn btn-primary">{t["dl"]}</span>
          </div>
        </div>
      </div>
    </div></body></html>"""


def build_promo(lang: str) -> str:
    en = lang == "en"
    sub = "Media Gallery, Music Player & Favorites" if en else "Galeria de Mídias, Player & Favoritos"
    pill1 = "Videos · Audio · GIFs · Images" if en else "Vídeos · Áudio · GIFs · Imagens"
    pill2 = "X.com · 1-Click Batch" if en else "X.com · Lote 1-Clique"
    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0; padding: 0; width: 440px; height: 280px; overflow: hidden;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      color: #f8fafc;
      background:
        radial-gradient(circle at 82% 20%, rgba(29, 155, 240, 0.34), transparent 55%),
        radial-gradient(circle at 18% 90%, rgba(245, 158, 11, 0.20), transparent 50%),
        #0b0d10;
    }}
    .wrap {{
      width: 440px; height: 280px; padding: 26px; display: flex; flex-direction: column;
      justify-content: space-between; border: 1px solid rgba(255,255,255,0.08);
    }}
    .top {{ display: flex; align-items: center; gap: 14px; }}
    .top img {{ width: 58px; height: 58px; border-radius: 14px; box-shadow: 0 10px 24px rgba(0,0,0,0.5); }}
    .name {{ font-size: 28px; font-weight: 900; letter-spacing: -0.02em; }}
    .sub {{ font-size: 13.5px; color: #cbd5e1; margin-top: 3px; font-weight: 600; }}
    .pills {{ display: flex; gap: 7px; flex-wrap: nowrap; }}
    .pill {{
      background: rgba(255,255,255,0.08); border: 1px solid rgba(255,255,255,0.16);
      border-radius: 999px; padding: 6px 10px; font-size: 11px; font-weight: 700; color: #7dd3fc;
      white-space: nowrap;
    }}
    </style></head><body>
    <div class="wrap">
      <div class="top">
        <img src="data:image/png;base64,{get_icon_b64()}" />
        <div>
          <div class="name">iBaixador</div>
          <div class="sub">{sub}</div>
        </div>
      </div>
      <div class="pills">
        <span class="pill">{pill1}</span>
        <span class="pill" style="color:#fcd34d;border-color:rgba(245,158,11,0.4);">{pill2}</span>
      </div>
    </div></body></html>"""


def render_png(html: str, out_path: Path, width: int, height: int) -> None:
    chrome_bin = find_chrome_bin()
    with tempfile.TemporaryDirectory(prefix="ibx_cws_") as tmp_dir:
        scratch_html = Path(tmp_dir) / "render.html"
        tmp_raw = Path(tmp_dir) / "raw.png"
        scratch_html.write_text(html, encoding="utf-8")
        cmd = [
            chrome_bin,
            "--headless=new",
            "--disable-gpu",
            "--hide-scrollbars",
            "--force-device-scale-factor=1",
            f"--window-size={width},{height}",
            f"--screenshot={tmp_raw}",
            f"file://{scratch_html}",
        ]
        if os.environ.get("IBX_CHROME_NO_SANDBOX") == "1":
            cmd.insert(1, "--no-sandbox")
        proc = subprocess.run(cmd, check=False, capture_output=True, text=True, timeout=60)
        if proc.returncode != 0:
            raise RuntimeError(f"Headless browser render failed ({proc.returncode}): {proc.stderr.strip()}")
        with Image.open(tmp_raw) as im:
            rgb = im.convert("RGB")
            if rgb.size != (width, height):
                rgb = rgb.resize((width, height), Image.Resampling.LANCZOS)
            rgb.save(out_path, "PNG", optimize=True)


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    jobs = [
        ("01-x-gallery-en.png", build_screen_1("en"), 1280, 800),
        ("01-x-gallery-pt.png", build_screen_1("pt_BR"), 1280, 800),
        ("02-x-player-trim-en.png", build_screen_2("en"), 1280, 800),
        ("02-x-player-trim-pt.png", build_screen_2("pt_BR"), 1280, 800),
        ("03-x-post-capture-en.png", build_screen_3("en"), 1280, 800),
        ("03-x-post-capture-pt.png", build_screen_3("pt_BR"), 1280, 800),
        ("04-favorites-en.png", build_screen_4("en"), 1280, 800),
        ("04-favorites-pt.png", build_screen_4("pt_BR"), 1280, 800),
        ("05-audio-music-player-en.png", build_screen_5("en"), 1280, 800),
        ("05-audio-music-player-pt.png", build_screen_5("pt_BR"), 1280, 800),
        ("promo-440x280-en.png", build_promo("en"), 440, 280),
        ("promo-440x280-pt.png", build_promo("pt_BR"), 440, 280),
    ]
    for name, html, w, h in jobs:
        out_path = OUT_DIR / name
        render_png(html, out_path, w, h)
        with Image.open(out_path) as check:
            print(f"Generated {out_path.name}: size={check.size}, mode={check.mode}")
            assert check.size == (w, h), f"Wrong size {check.size}"
            assert check.mode == "RGB", f"Must be RGB without alpha, got {check.mode}"


if __name__ == "__main__":
    main()
