#!/usr/bin/env python3
"""
Gera o vídeo promocional de demonstração do iBaixador (1920x1080, 30 fps CFR,
H.264 High Profile + AAC stereo 192 kbps +faststart) e o poster 1920x1080 a
partir das gravações reais em inputs/yt.mp4 e inputs/x.mp4.

Projetado para executar via CLI (`python3 scripts/generate-promo-video.py`)
usando pipe rawvideo para Intro/Outro (sem gravar centenas de PNGs em disco).
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import wave
from dataclasses import dataclass
from pathlib import Path
from typing import List, Optional, Tuple

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 1920, 1080
FPS = 30
SR = 48000

# Paleta oficial iBaixador
BG_TOP = (6, 9, 15)
BG_BOT = (12, 19, 34)
ACCENT_BLUE = (29, 155, 240)
ACCENT_CYAN = (56, 189, 248)
ACCENT_GOLD = (245, 158, 11)
ACCENT_GREEN = (34, 197, 94)
ACCENT_RED = (239, 68, 68)
TEXT_WHITE = (248, 250, 252)
TEXT_MUTED = (148, 163, 184)
SURFACE = (19, 23, 30)


@dataclass
class HeaderSpec:
    step_idx: int          # 0..6 (7 indicadores de etapa)
    badge: str
    badge_color: Tuple[int, int, int]
    title: str
    subtitle: str
    tag: str


@dataclass
class SegmentSpec:
    seg_id: str
    kind: str              # "intro" | "clip" | "outro"
    source: Optional[str] = None          # "yt" | "x"
    start: float = 0.0
    end: float = 0.0
    speed: float = 1.0
    crop: Optional[Tuple[int, int, int, int]] = None  # x, y, w, h em 2160x1398
    zoom_in: float = 0.0                  # leve zoom suave 1.0 -> 1.0 + zoom_in
    hold_end: float = 0.0                 # tpad clone final
    max_stage: Tuple[int, int] = (1468, 950)
    stage_y_center: int = 571             # centro vertical dentro de y=96..1046
    header: Optional[HeaderSpec] = None
    animate_header: bool = True
    trans_after: str = "fade"             # xfade transition para o próximo segmento
    trans_dur: float = 0.25
    sfx_chapter: bool = False             # whoosh na entrada deste segmento
    chime_offset: Optional[float] = None  # chime opcional (segundos relativos ao início)
    duration_override: float = 0.0        # para intro/outro
    watermark: bool = True


# 7 capítulos visuais nas cenas de demonstração
H_YT = HeaderSpec(
    step_idx=0,
    badge="YOUTUBE",
    badge_color=ACCENT_RED,
    title="Galeria instantânea em 1 clique",
    subtitle="Vídeos, Áudios, GIFs e Imagens separados automaticamente",
    tag="Detecção imediata",
)
H_SIDE = HeaderSpec(
    step_idx=1,
    badge="PAINEL LATERAL",
    badge_color=ACCENT_BLUE,
    title="Navegue e baixe lado a lado",
    subtitle="Painel redimensionável com detecção em tempo real enquanto você rola",
    tag="98 -> 180 mídias",
)
H_FULL = HeaderSpec(
    step_idx=2,
    badge="TELA CHEIA",
    badge_color=ACCENT_CYAN,
    title="Galeria completa com filtros rápidos",
    subtitle="Explore centenas de mídias por categoria, resolução e duração",
    tag="180 mídias",
)
H_PLAYER = HeaderSpec(
    step_idx=3,
    badge="PLAYER INTEGRADO",
    badge_color=ACCENT_BLUE,
    title="Busque, assista e recorte sem sair da aba",
    subtitle="Busca em tempo real, seletor de qualidade e recorte de trechos",
    tag="1080p HD",
)
H_4K = HeaderSpec(
    step_idx=4,
    badge="ATÉ 4K · 2160P",
    badge_color=ACCENT_GOLD,
    title="Ordene por resolução em 1 clique",
    subtitle="Encontre e baixe vídeos em até 4K (2160p MP4) instantaneamente",
    tag="4K 2160p",
)
H_FAV = HeaderSpec(
    step_idx=5,
    badge="FAVORITOS",
    badge_color=ACCENT_GOLD,
    title="Salve favoritos com miniaturas offline",
    subtitle="Organize por site, coleções e faça backup completo em JSON",
    tag="Backup JSON",
)
H_X = HeaderSpec(
    step_idx=6,
    badge="X.COM",
    badge_color=ACCENT_CYAN,
    title="Suporte nativo ao X.com e Captura de Posts",
    subtitle="Player HD direto no feed, captura em PNG e qualidade máxima",
    tag="Feed + Lightbox",
)
H_BATCH = HeaderSpec(
    step_idx=6,
    badge="DOWNLOAD EM LOTE",
    badge_color=ACCENT_GREEN,
    title="Baixe em 1 clique ou a aba inteira",
    subtitle="Selo de baixado, múltiplos MP4 simultâneos e pastas por site",
    tag="MP4 em lote",
)


def build_segments() -> List[SegmentSpec]:
    """
    Roteiro auditado quadro a quadro:
    - Exclui 'Página não suportada' (yt 15-16s) e 'Carregando player' (yt 36-37.8s)
    - Exclui título sensível em yt 10.0s
    - Exclui flash vazio em x 1.0s e trecho 12-21.5s de x.mp4
    - Em 07a_x_dlclick usa crop cirúrgico validado em pixel: x=766, y=120, w=1144, h=726
      (corta estritamente em y=846, acima da 2a fileira que inicia em y=864; botão verde em y=786..830)
    """
    return [
        SegmentSpec(
            seg_id="00_intro",
            kind="intro",
            duration_override=3.5,
            trans_after="fade",
            trans_dur=0.35,
            chime_offset=0.32,
            watermark=False,
        ),
        SegmentSpec(
            seg_id="01_yt_popup",
            kind="clip",
            source="yt",
            start=0.80,
            end=4.80,
            speed=1.0,
            crop=(0, 0, 2160, 1398),
            zoom_in=0.03,
            header=H_YT,
            animate_header=True,
            trans_after="fade",
            trans_dur=0.30,
            sfx_chapter=True,
        ),
        SegmentSpec(
            seg_id="02a_yt_side1",
            kind="clip",
            source="yt",
            start=7.60,
            end=9.60,
            speed=1.0,
            crop=(0, 0, 2160, 1398),
            header=H_SIDE,
            animate_header=True,
            trans_after="fade",
            trans_dur=0.20,
            sfx_chapter=True,
        ),
        SegmentSpec(
            seg_id="02b_yt_side2",
            kind="clip",
            source="yt",
            start=10.60,
            end=12.75,
            speed=0.90,
            crop=(0, 0, 2160, 1398),
            header=H_SIDE,
            animate_header=False,
            trans_after="fade",
            trans_dur=0.30,
        ),
        SegmentSpec(
            seg_id="03a_yt_full",
            kind="clip",
            source="yt",
            start=17.20,
            end=21.40,
            speed=1.25,
            crop=(0, 0, 2160, 1398),
            header=H_FULL,
            animate_header=True,
            trans_after="fade",
            trans_dur=0.20,
            sfx_chapter=True,
        ),
        SegmentSpec(
            seg_id="03b_yt_filter",
            kind="clip",
            source="yt",
            start=24.20,
            end=26.40,
            speed=1.0,
            crop=(0, 0, 2160, 1398),
            header=H_FULL,
            animate_header=False,
            trans_after="fade",
            trans_dur=0.30,
        ),
        SegmentSpec(
            seg_id="04a_yt_search",
            kind="clip",
            source="yt",
            start=33.00,
            end=35.20,
            speed=1.0,
            crop=(0, 0, 2160, 1398),
            header=H_PLAYER,
            animate_header=True,
            trans_after="fade",
            trans_dur=0.20,
            sfx_chapter=True,
        ),
        SegmentSpec(
            seg_id="04b_yt_player",
            kind="clip",
            source="yt",
            start=38.20,
            end=41.70,
            speed=0.90,
            crop=(160, 100, 1840, 1190),
            max_stage=(1500, 944),
            header=H_PLAYER,
            animate_header=False,
            trans_after="fade",
            trans_dur=0.30,
        ),
        SegmentSpec(
            seg_id="05a_yt_4k",
            kind="clip",
            source="yt",
            start=44.00,
            end=47.40,
            speed=1.0,
            crop=(0, 0, 2160, 1398),
            header=H_4K,
            animate_header=True,
            trans_after="fade",
            trans_dur=0.30,
            sfx_chapter=True,
        ),
        SegmentSpec(
            seg_id="05b_yt_favstar",
            kind="clip",
            source="yt",
            start=54.30,
            end=56.20,
            speed=1.0,
            crop=(0, 0, 2160, 1398),
            header=H_FAV,
            animate_header=True,
            trans_after="fade",
            trans_dur=0.20,
            sfx_chapter=True,
            chime_offset=0.55,
        ),
        SegmentSpec(
            seg_id="05c_yt_favtab",
            kind="clip",
            source="yt",
            start=56.90,
            end=58.50,
            speed=1.0,
            hold_end=0.90,
            crop=(0, 0, 2160, 1398),
            header=H_FAV,
            animate_header=False,
            trans_after="fade",
            trans_dur=0.35,
        ),
        SegmentSpec(
            seg_id="06a_x_popup",
            kind="clip",
            source="x",
            start=1.60,
            end=3.10,
            speed=0.75,
            # Enquadra popup + feed limpo e evita bordas inferiores sensíveis
            crop=(520, 44, 1430, 800),
            max_stage=(1600, 920),
            header=H_X,
            animate_header=True,
            trans_after="fade",
            trans_dur=0.18,
            sfx_chapter=True,
        ),
        SegmentSpec(
            seg_id="06b_x_player",
            kind="clip",
            source="x",
            start=3.20,
            end=8.20,
            speed=1.05,
            crop=(260, 64, 1780, 1152),
            max_stage=(1500, 944),
            header=H_X,
            animate_header=False,
            trans_after="fade",
            trans_dur=0.25,
        ),
        SegmentSpec(
            seg_id="07a_x_dlclick",
            kind="clip",
            source="x",
            start=9.60,
            end=11.80,
            speed=0.85,
            # Crop cirúrgico validado em x_114.png:
            # Popup x=768..1908, top y=120, botão verde Baixado y=786..830,
            # gap escuro y=832..860, fileira 2 inicia em y=864.
            crop=(764, 118, 1148, 728),
            max_stage=(1490, 944),
            header=H_BATCH,
            animate_header=True,
            trans_after="fade",
            trans_dur=0.22,
            sfx_chapter=True,
            chime_offset=1.35,
        ),
        SegmentSpec(
            seg_id="07b_x_multi1",
            kind="clip",
            source="x",
            start=22.15,
            end=23.25,
            speed=0.55,
            # Mostra popover Downloads do Chrome (topo direito) + fileira 1 com Baixado
            # Cortando estritamente em y=860 para evitar qualquer sobra abaixo dos botões
            crop=(520, 44, 1580, 816),
            max_stage=(1600, 890),
            header=H_BATCH,
            animate_header=False,
            trans_after="fade",
            trans_dur=0.22,
        ),
        SegmentSpec(
            seg_id="07c_x_multi2",
            kind="clip",
            source="x",
            start=27.00,
            end=28.50,
            speed=1.0,
            # Filtro Vídeos no popup (33 vídeos) + feed do X limpo, corte y<=846
            crop=(520, 44, 1430, 800),
            max_stage=(1600, 920),
            header=H_BATCH,
            animate_header=False,
            trans_after="fade",
            trans_dur=0.35,
        ),
        SegmentSpec(
            seg_id="08_outro",
            kind="outro",
            duration_override=5.5,
            trans_after="none",
            trans_dur=0.0,
            sfx_chapter=True,
            chime_offset=0.28,
            watermark=False,
        ),
    ]


# ---------------------------------------------------------------------------
# Fontes e utilitários gráficos
# ---------------------------------------------------------------------------
class Fonts:
    def __init__(self, fonts_dir: Path):
        self.dir = fonts_dir
        self._cache = {}

    def get(self, weight: str, size: int) -> ImageFont.FreeTypeFont:
        key = (weight, size)
        if key not in self._cache:
            path = self.dir / f"Montserrat-{weight}.otf"
            self._cache[key] = ImageFont.truetype(str(path), size)
        return self._cache[key]


def ease_out_cubic(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return 1.0 - (1.0 - t) ** 3


def ease_out_back(t: float, s: float = 1.35) -> float:
    t = max(0.0, min(1.0, t))
    c3 = s + 1.0
    return 1.0 + c3 * ((t - 1.0) ** 3) + s * ((t - 1.0) ** 2)


def ease_in_out_sine(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return -(math.cos(math.pi * t) - 1.0) / 2.0


def clamp01(x: float) -> float:
    return max(0.0, min(1.0, x))


def make_ambient_bg(seed_glow: str = "default") -> Image.Image:
    """Fundo 1920x1080 escuro tecnológico com grade sutil e halos radiais."""
    yy = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None]
    xx = np.linspace(0.0, 1.0, W, dtype=np.float32)[None, :]

    r = BG_TOP[0] + (BG_BOT[0] - BG_TOP[0]) * yy
    g = BG_TOP[1] + (BG_BOT[1] - BG_TOP[1]) * yy
    b = BG_TOP[2] + (BG_BOT[2] - BG_TOP[2]) * yy

    if seed_glow == "hero":
        g1 = np.exp(-(((xx - 0.50) / 0.34) ** 2 + ((yy - 0.42) / 0.38) ** 2))
        g2 = np.exp(-(((xx - 0.22) / 0.28) ** 2 + ((yy - 0.20) / 0.30) ** 2))
        g3 = np.exp(-(((xx - 0.80) / 0.28) ** 2 + ((yy - 0.78) / 0.32) ** 2))
        r = r + 14 * g1 + 8 * g2 + 52 * g3
        g = g + 68 * g1 + 42 * g2 + 34 * g3
        b = b + 115 * g1 + 84 * g2 + 12 * g3
    else:
        g1 = np.exp(-(((xx - 0.14) / 0.34) ** 2 + ((yy - 0.10) / 0.38) ** 2))
        g2 = np.exp(-(((xx - 0.88) / 0.32) ** 2 + ((yy - 0.90) / 0.38) ** 2))
        g3 = np.exp(-(((xx - 0.50) / 0.42) ** 2 + ((yy - 0.54) / 0.46) ** 2))
        r = r + 10 * g1 + 46 * g2 + 5 * g3
        g = g + 46 * g1 + 28 * g2 + 18 * g3
        b = b + 82 * g1 + 10 * g2 + 34 * g3

    arr = np.stack([r, g, b], axis=-1)
    arr = np.clip(arr, 0, 255).astype(np.uint8)
    img = Image.fromarray(arr, mode="RGB").convert("RGBA")

    # Grade sutil 48px
    grid = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(grid)
    line_col = (148, 163, 184, 9)
    for x in range(0, W, 48):
        d.line([(x, 0), (x, H)], fill=line_col, width=1)
    for y in range(0, H, 48):
        d.line([(0, y), (W, y)], fill=line_col, width=1)

    return Image.alpha_composite(img, grid)


def load_rounded_icon(path: Path, size: int, radius: int) -> Image.Image:
    im = Image.open(path).convert("RGBA").resize((size, size), Image.Resampling.LANCZOS)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(im, (0, 0), mask)
    return out


def make_rounded_mask(w: int, h: int, radius: int) -> Image.Image:
    # Supersample 2x para cantos suaves
    sw, sh, sr = w * 2, h * 2, radius * 2
    m = Image.new("L", (sw, sh), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, sw - 1, sh - 1], radius=sr, fill=255)
    return m.resize((w, h), Image.Resampling.LANCZOS)


def fit_stage(src_w: int, src_h: int, max_w: int, max_h: int) -> Tuple[int, int]:
    scale = min(max_w / src_w, max_h / src_h)
    tw = int(round(src_w * scale))
    th = int(round(src_h * scale))
    # Dimensões pares para yuv420p
    tw = max(2, tw - (tw % 2))
    th = max(2, th - (th % 2))
    return tw, th


def add_stage_shadow_and_frame(
    bg_rgba: Image.Image, sx: int, sy: int, sw: int, sh: int, radius: int = 18
) -> Image.Image:
    """Desenha sombra externa macia atrás do palco de vídeo."""
    out = bg_rgba.copy()
    shadow_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow_layer)
    sd.rounded_rectangle(
        [sx - 4, sy + 14, sx + sw + 4, sy + sh + 26],
        radius=radius + 4,
        fill=(0, 0, 0, 145),
    )
    shadow_layer = shadow_layer.filter(ImageFilter.GaussianBlur(radius=22))
    out = Image.alpha_composite(out, shadow_layer)

    # Halo sutil ao redor da moldura
    glow_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow_layer)
    gd.rounded_rectangle(
        [sx - 2, sy - 2, sx + sw + 2, sy + sh + 2],
        radius=radius + 2,
        outline=(56, 189, 248, 55),
        width=4,
    )
    glow_layer = glow_layer.filter(ImageFilter.GaussianBlur(radius=8))
    out = Image.alpha_composite(out, glow_layer)
    return out


def make_border_overlay(sx: int, sy: int, sw: int, sh: int, radius: int = 18) -> Image.Image:
    ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)
    d.rounded_rectangle(
        [sx, sy, sx + sw - 1, sy + sh - 1],
        radius=radius,
        outline=(56, 189, 248, 82),
        width=2,
    )
    # Brilho superior discreto
    d.line([(sx + radius + 12, sy + 1), (sx + sw - radius - 12, sy + 1)], fill=(255, 255, 255, 42), width=1)
    return ov


def draw_header_overlay(header: HeaderSpec, fonts: Fonts) -> Image.Image:
    """Faixa superior transparente (y=16..84) sem tocar na UI gravada."""
    ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)

    x_left = 114
    y_top = 18

    # Badge pill
    f_badge = fonts.get("Bold", 13)
    bw = d.textlength(header.badge, font=f_badge)
    pill_w = int(round(bw + 34))
    pill_h = 26
    bc = header.badge_color
    d.rounded_rectangle(
        [x_left, y_top + 4, x_left + pill_w, y_top + 4 + pill_h],
        radius=13,
        fill=(bc[0], bc[1], bc[2], 36),
        outline=(bc[0], bc[1], bc[2], 130),
        width=1,
    )
    # Dot luminoso
    d.ellipse([x_left + 10, y_top + 13, x_left + 18, y_top + 21], fill=(bc[0], bc[1], bc[2], 255))
    d.text((x_left + 23, y_top + 9), header.badge, font=f_badge, fill=(248, 250, 252, 245))

    # Título ao lado do badge (linha 1)
    f_title = fonts.get("ExtraBold", 28)
    title_x = x_left + pill_w + 16
    d.text((title_x, y_top), header.title, font=f_title, fill=TEXT_WHITE + (255,))

    # Subtítulo logo abaixo (linha 2)
    f_sub = fonts.get("Medium", 16)
    d.text((x_left + 2, y_top + 40), header.subtitle, font=f_sub, fill=TEXT_MUTED + (245,))

    # Direita: 7 indicadores de etapa
    x_right = 1806
    total_steps = 7
    dot_y = y_top + 13
    step_items = []
    cur_w = 0
    for i in range(total_steps):
        w_item = 26 if i == header.step_idx else 8
        step_items.append(w_item)
        cur_w += w_item + (7 if i < total_steps - 1 else 0)
    sx = x_right - cur_w
    for i, w_item in enumerate(step_items):
        if i == header.step_idx:
            col = (bc[0], bc[1], bc[2], 255)
        elif i < header.step_idx:
            col = (56, 189, 248, 120)
        else:
            col = (148, 163, 184, 58)
        d.rounded_rectangle([sx, dot_y, sx + w_item, dot_y + 8], radius=4, fill=col)
        sx += w_item + 7

    # Micro-tag abaixo dos pontos
    f_tag = fonts.get("SemiBold", 14)
    tw = d.textlength(header.tag, font=f_tag)
    tag_pad_x = 12
    tag_w = int(round(tw + tag_pad_x * 2))
    tag_h = 25
    tx1 = x_right
    tx0 = tx1 - tag_w
    ty0 = y_top + 38
    d.rounded_rectangle(
        [tx0, ty0, tx1, ty0 + tag_h],
        radius=12,
        fill=(19, 27, 42, 220),
        outline=(56, 189, 248, 86),
        width=1,
    )
    d.text((tx0 + tag_pad_x, ty0 + 4), header.tag, font=f_tag, fill=(224, 242, 254, 245))

    return ov


def draw_watermark(icon_path: Path, fonts: Fonts) -> Image.Image:
    ov = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    d = ImageDraw.Draw(ov)
    ic = load_rounded_icon(icon_path, 26, 7)
    # Aplica opacidade 0.72
    r, g, b, a = ic.split()
    a = a.point(lambda v: int(v * 0.72))
    ic = Image.merge("RGBA", (r, g, b, a))

    f = fonts.get("Bold", 15)
    label = "iBaixador"
    lw = d.textlength(label, font=f)
    total_w = 26 + 8 + lw
    x0 = W - 26 - int(round(total_w))
    y0 = H - 18 - 28
    ov.alpha_composite(ic, (x0, y0))
    d.text((x0 + 34, y0 + 4), label, font=f, fill=(226, 232, 240, 178))
    return ov


def draw_check_vector(d: ImageDraw.ImageDraw, cx: int, cy: int, size: int, color: Tuple[int, int, int, int], width: int = 3):
    p1 = (cx - size * 0.45, cy + size * 0.02)
    p2 = (cx - size * 0.12, cy + size * 0.36)
    p3 = (cx + size * 0.48, cy - size * 0.34)
    d.line([p1, p2, p3], fill=color, width=width, joint="curve")


def draw_globe_icon(d: ImageDraw.ImageDraw, cx: int, cy: int, r: int, color):
    d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=color, width=2)
    d.ellipse([cx - r // 2, cy - r, cx + r // 2, cy + r], outline=color, width=2)
    d.line([cx - r, cy, cx + r, cy], fill=color, width=2)


def draw_telegram_icon(d: ImageDraw.ImageDraw, cx: int, cy: int, s: int, color):
    pts = [
        (cx - s, cy + s * 0.02),
        (cx + s * 0.95, cy - s * 0.72),
        (cx + s * 0.55, cy + s * 0.78),
        (cx - s * 0.12, cy + s * 0.28),
    ]
    d.polygon(pts, fill=color)
    d.line([(cx + s * 0.95, cy - s * 0.72), (cx - s * 0.12, cy + s * 0.28)], fill=(12, 19, 34, 210), width=2)


def draw_shield_icon(d: ImageDraw.ImageDraw, cx: int, cy: int, s: int, color):
    pts = [
        (cx, cy - s),
        (cx + s * 0.85, cy - s * 0.58),
        (cx + s * 0.72, cy + s * 0.26),
        (cx, cy + s * 0.98),
        (cx - s * 0.72, cy + s * 0.26),
        (cx - s * 0.85, cy - s * 0.58),
    ]
    d.polygon(pts, outline=color, width=2)
    draw_check_vector(d, cx, cy + 1, int(s * 0.75), color, width=2)


def make_particles(n: int = 44, seed: int = 7):
    rng = np.random.default_rng(seed)
    return [
        (
            float(rng.uniform(0, W)),
            float(rng.uniform(0, H)),
            float(rng.uniform(1.2, 3.2)),
            float(rng.uniform(-14.0, -4.0)),
            float(rng.uniform(0.0, 2 * math.pi)),
            float(rng.uniform(0.14, 0.36)),
        )
        for _ in range(n)
    ]


def paste_centered_scaled(dst: Image.Image, src: Image.Image, cx: float, cy: float, scale: float, alpha: float):
    if alpha <= 0.005 or scale <= 0.01:
        return
    nw = max(1, int(round(src.width * scale)))
    nh = max(1, int(round(src.height * scale)))
    im = src if (nw == src.width and nh == src.height) else src.resize((nw, nh), Image.Resampling.LANCZOS)
    if alpha < 0.995:
        r, g, b, a = im.split()
        a = a.point(lambda v: int(v * alpha))
        im = Image.merge("RGBA", (r, g, b, a))
    dst.alpha_composite(im, (int(round(cx - nw / 2)), int(round(cy - nh / 2))))


def render_intro_video(
    out_path: Path, mascot_path: Path, fonts: Fonts, duration: float = 3.5
):
    bg_base = make_ambient_bg("hero")
    mascot_size = 248
    mascot_card = load_rounded_icon(mascot_path, mascot_size, 52)
    # Borda brilhante suave no mascote
    m_border = Image.new("RGBA", (mascot_size + 12, mascot_size + 12), (0, 0, 0, 0))
    ImageDraw.Draw(m_border).rounded_rectangle(
        [4, 4, mascot_size + 7, mascot_size + 7],
        radius=54,
        outline=(56, 189, 248, 175),
        width=3,
    )
    m_card_full = Image.new("RGBA", (mascot_size + 12, mascot_size + 12), (0, 0, 0, 0))
    m_card_full.alpha_composite(mascot_card, (6, 6))
    m_card_full.alpha_composite(m_border, (0, 0))

    # Halo atrás do mascote
    halo = Image.new("RGBA", (540, 540), (0, 0, 0, 0))
    hd = ImageDraw.Draw(halo)
    hd.ellipse([90, 90, 450, 450], fill=(29, 155, 240, 78))
    hd.ellipse([155, 155, 385, 385], fill=(56, 189, 248, 72))
    halo = halo.filter(ImageFilter.GaussianBlur(radius=56))

    # Pré-renderiza título e subtítulo como camadas RGBA limpas
    f_title = fonts.get("Black", 94)
    f_sub = fonts.get("Medium", 30)
    f_kicker = fonts.get("Bold", 15)
    f_chip = fonts.get("SemiBold", 20)

    kicker_txt = "EXTENSÃO PARA CHROME  ·  MV3"
    title_txt = "iBaixador"
    sub_txt = "Todas as mídias de qualquer página em 1 clique"

    title_layer = Image.new("RGBA", (900, 130), (0, 0, 0, 0))
    td = ImageDraw.Draw(title_layer)
    tw = td.textlength(title_txt, font=f_title)
    td.text(((900 - tw) / 2, 10), title_txt, font=f_title, fill=TEXT_WHITE + (255,))
    # Sublinha gradiente sutil abaixo do logo
    lx0 = int((900 - 220) / 2)
    for ix in range(220):
        frac = ix / 219.0
        cr = int(ACCENT_BLUE[0] + (ACCENT_CYAN[0] - ACCENT_BLUE[0]) * frac)
        cg = int(ACCENT_BLUE[1] + (ACCENT_CYAN[1] - ACCENT_BLUE[1]) * frac)
        cb = int(ACCENT_BLUE[2] + (ACCENT_CYAN[2] - ACCENT_BLUE[2]) * frac)
        td.line([(lx0 + ix, 118), (lx0 + ix, 122)], fill=(cr, cg, cb, 235), width=1)

    sub_layer = Image.new("RGBA", (1100, 60), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sub_layer)
    sw_txt = sd.textlength(sub_txt, font=f_sub)
    sd.text(((1100 - sw_txt) / 2, 10), sub_txt, font=f_sub, fill=(203, 213, 225, 255))

    kicker_layer = Image.new("RGBA", (420, 40), (0, 0, 0, 0))
    kd = ImageDraw.Draw(kicker_layer)
    kw = kd.textlength(kicker_txt, font=f_kicker)
    kp_w = int(kw + 36)
    kp_x = int((420 - kp_w) / 2)
    kd.rounded_rectangle(
        [kp_x, 4, kp_x + kp_w, 34],
        radius=15,
        fill=(29, 155, 240, 32),
        outline=(56, 189, 248, 125),
        width=1,
    )
    kd.text(((420 - kw) / 2, 10), kicker_txt, font=f_kicker, fill=(186, 230, 253, 255))

    chips = [
        ("YouTube", (239, 68, 68)),
        ("X.com", (56, 189, 248)),
        ("Instagram", (236, 72, 153)),
        ("Suno", (245, 158, 11)),
        ("+1000 sites", (34, 197, 94)),
    ]
    chip_imgs = []
    chip_widths = []
    tmp_d = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
    for label, col in chips:
        lw = tmp_d.textlength(label, font=f_chip)
        cw = int(round(lw + 52))
        ch = 46
        ci = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        cd = ImageDraw.Draw(ci)
        cd.rounded_rectangle(
            [1, 1, cw - 2, ch - 2],
            radius=23,
            fill=(15, 23, 42, 222),
            outline=(col[0], col[1], col[2], 145),
            width=2,
        )
        cd.ellipse([16, 18, 26, 28], fill=(col[0], col[1], col[2], 255))
        cd.text((34, 11), label, font=f_chip, fill=TEXT_WHITE + (255,))
        chip_imgs.append(ci)
        chip_widths.append(cw)
    chip_gap = 16
    total_chips_w = sum(chip_widths) + chip_gap * (len(chips) - 1)

    particles = make_particles(42, seed=42)
    total_frames = int(round(duration * FPS))

    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{W}x{H}", "-r", str(FPS),
        "-i", "-",
        "-c:v", "libx264", "-crf", "15", "-preset", "veryfast",
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-video_track_timescale", "30000",
        str(out_path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        for fi in range(total_frames):
            t = fi / FPS
            frame = bg_base.copy()
            pd = ImageDraw.Draw(frame)

            # Partículas sutis
            for px, py, pr, vy, ph, op in particles:
                ny = (py + vy * t) % H
                nx = px + math.sin(t * 1.1 + ph) * 8.0
                twinkle = 0.65 + 0.35 * math.sin(t * 2.2 + ph)
                al = int(255 * op * twinkle * clamp01(t / 0.5))
                pd.ellipse([nx - pr, ny - pr, nx + pr, ny + pr], fill=(56, 189, 248, al))

            # Kicker
            ka = ease_out_cubic(t / 0.45)
            paste_centered_scaled(frame, kicker_layer, W / 2, 162 - (1 - ka) * 16, 1.0, ka)

            # Halo pulsante + mascote
            ma = ease_out_cubic(t / 0.52)
            ms = 0.72 + 0.28 * ease_out_back(t / 0.65, 1.25)
            pulse = 1.0 + 0.06 * math.sin(t * 3.0)
            paste_centered_scaled(frame, halo, W / 2, 342, pulse * (0.8 + 0.2 * ma), ma * 0.95)
            paste_centered_scaled(frame, m_card_full, W / 2, 342 + (1 - ma) * 26, ms, ma)

            # Título iBaixador
            ta = ease_out_cubic((t - 0.18) / 0.52)
            paste_centered_scaled(frame, title_layer, W / 2, 560 + (1 - ta) * 28, 0.94 + 0.06 * ta, ta)

            # Subtítulo
            sa = ease_out_cubic((t - 0.40) / 0.50)
            paste_centered_scaled(frame, sub_layer, W / 2, 668 + (1 - sa) * 22, 1.0, sa)

            # Chips escalonados
            cx = (W - total_chips_w) / 2
            for idx, (ci, cw) in enumerate(zip(chip_imgs, chip_widths)):
                delay = 0.68 + idx * 0.11
                ca = ease_out_cubic((t - delay) / 0.42)
                cs = 0.85 + 0.15 * ease_out_back((t - delay) / 0.48, 1.2)
                paste_centered_scaled(frame, ci, cx + cw / 2, 774 + (1 - ca) * 22, cs, ca)
                cx += cw + chip_gap

            proc.stdin.write(frame.convert("RGB").tobytes())
    finally:
        proc.stdin.close()
        ret = proc.wait()
        if ret != 0:
            raise RuntimeError(f"FFmpeg intro falhou com código {ret}")


def render_outro_video(
    out_path: Path, mascot_path: Path, fonts: Fonts, duration: float = 5.5
):
    bg_base = make_ambient_bg("hero")
    mascot_size = 154
    mascot_card = load_rounded_icon(mascot_path, mascot_size, 34)
    m_card_full = Image.new("RGBA", (mascot_size + 10, mascot_size + 10), (0, 0, 0, 0))
    m_card_full.alpha_composite(mascot_card, (5, 5))
    ImageDraw.Draw(m_card_full).rounded_rectangle(
        [3, 3, mascot_size + 6, mascot_size + 6],
        radius=36,
        outline=(56, 189, 248, 175),
        width=3,
    )

    halo = Image.new("RGBA", (420, 420), (0, 0, 0, 0))
    hd = ImageDraw.Draw(halo)
    hd.ellipse([60, 60, 360, 360], fill=(29, 155, 240, 74))
    halo = halo.filter(ImageFilter.GaussianBlur(radius=48))

    # Logo + Headline
    f_title = fonts.get("Black", 74)
    f_sub = fonts.get("Medium", 26)
    f_badge = fonts.get("SemiBold", 17)
    f_card_k = fonts.get("Bold", 14)
    f_card_v = fonts.get("ExtraBold", 25)
    f_card_s = fonts.get("Medium", 15)
    f_foot = fonts.get("Medium", 15)

    title_layer = Image.new("RGBA", (860, 100), (0, 0, 0, 0))
    td = ImageDraw.Draw(title_layer)
    tw = td.textlength("iBaixador", font=f_title)
    td.text(((860 - tw) / 2, 6), "iBaixador", font=f_title, fill=TEXT_WHITE + (255,))

    sub_txt = "Organize, visualize e baixe mídias com velocidade e privacidade"
    sub_layer = Image.new("RGBA", (1200, 52), (0, 0, 0, 0))
    sd = ImageDraw.Draw(sub_layer)
    sw = sd.textlength(sub_txt, font=f_sub)
    sd.text(((1200 - sw) / 2, 8), sub_txt, font=f_sub, fill=(203, 213, 225, 255))

    # 4 badges de confiança
    badges = [
        ("100% Local e Privado", ACCENT_GREEN, "shield"),
        ("Sem Conta", ACCENT_CYAN, "check"),
        ("Windows · macOS · Linux", ACCENT_BLUE, "check"),
        ("YouTube · X · Instagram · Suno", ACCENT_GOLD, "check"),
    ]
    badge_imgs = []
    badge_ws = []
    td0 = ImageDraw.Draw(Image.new("RGBA", (10, 10)))
    for lbl, col, ic_kind in badges:
        lw = td0.textlength(lbl, font=f_badge)
        bw = int(round(lw + 52))
        bh = 42
        bi = Image.new("RGBA", (bw, bh), (0, 0, 0, 0))
        bd = ImageDraw.Draw(bi)
        bd.rounded_rectangle(
            [1, 1, bw - 2, bh - 2],
            radius=21,
            fill=(15, 23, 42, 225),
            outline=(col[0], col[1], col[2], 120),
            width=1,
        )
        if ic_kind == "shield":
            draw_shield_icon(bd, 22, bh // 2, 8, (col[0], col[1], col[2], 255))
        else:
            draw_check_vector(bd, 22, bh // 2, 11, (col[0], col[1], col[2], 255), width=2)
        bd.text((37, 10), lbl, font=f_badge, fill=(241, 245, 249, 255))
        badge_imgs.append(bi)
        badge_ws.append(bw)
    b_gap = 14
    total_bw = sum(badge_ws) + b_gap * (len(badges) - 1)

    # 3 cards CTA luminosos
    cta_cards = [
        ("CANAL OFICIAL · TELEGRAM", "t.me/iBaixadorBOT", "Novidades, atualizações e lançamentos", ACCENT_BLUE, "tg"),
        ("GRUPO DE SUPORTE", "t.me/iBaixador", "Tire dúvidas e envie sugestões", ACCENT_CYAN, "tg"),
        ("CÓDIGO & LOJA", "github.com/mmlo/ibaixador", "Chrome Web Store e Mozilla Add-ons", ACCENT_GOLD, "globe"),
    ]
    cw, ch = 468, 152
    c_gap = 28
    card_imgs = []
    for kicker, val, desc, col, ic_kind in cta_cards:
        ci = Image.new("RGBA", (cw + 24, ch + 24), (0, 0, 0, 0))
        # Glow sutil atrás do card
        gl = Image.new("RGBA", (cw + 24, ch + 24), (0, 0, 0, 0))
        ImageDraw.Draw(gl).rounded_rectangle(
            [12, 12, 12 + cw, 12 + ch],
            radius=20,
            outline=(col[0], col[1], col[2], 95),
            width=4,
        )
        gl = gl.filter(ImageFilter.GaussianBlur(radius=8))
        ci = Image.alpha_composite(ci, gl)

        cd = ImageDraw.Draw(ci)
        cd.rounded_rectangle(
            [12, 12, 12 + cw, 12 + ch],
            radius=20,
            fill=(14, 21, 36, 240),
            outline=(col[0], col[1], col[2], 165),
            width=2,
        )
        # Barra de acento no topo do card
        cd.rounded_rectangle([38, 12, 12 + cw - 26, 16], radius=2, fill=(col[0], col[1], col[2], 235))

        # Círculo do ícone
        ic_cx, ic_cy = 52, 54
        cd.ellipse([ic_cx - 20, ic_cy - 20, ic_cx + 20, ic_cy + 20], fill=(col[0], col[1], col[2], 42))
        if ic_kind == "tg":
            draw_telegram_icon(cd, ic_cx - 1, ic_cy, 11, (col[0], col[1], col[2], 255))
        else:
            draw_globe_icon(cd, ic_cx, ic_cy, 11, (col[0], col[1], col[2], 255))

        cd.text((86, 44), kicker, font=f_card_k, fill=(col[0], col[1], col[2], 255))
        cd.text((34, 82), val, font=f_card_v, fill=TEXT_WHITE + (255,))
        cd.text((34, 120), desc, font=f_card_s, fill=TEXT_MUTED + (245,))
        card_imgs.append(ci)

    total_cards_w = len(cta_cards) * cw + (len(cta_cards) - 1) * c_gap

    foot_txt = "Chrome Web Store & Mozilla Add-ons  ·  Gratuito e Open Source (MIT)"
    foot_layer = Image.new("RGBA", (1100, 36), (0, 0, 0, 0))
    fd = ImageDraw.Draw(foot_layer)
    fw = fd.textlength(foot_txt, font=f_foot)
    fd.text(((1100 - fw) / 2, 6), foot_txt, font=f_foot, fill=(148, 163, 184, 215))

    particles = make_particles(42, seed=99)
    total_frames = int(round(duration * FPS))

    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{W}x{H}", "-r", str(FPS),
        "-i", "-",
        "-c:v", "libx264", "-crf", "15", "-preset", "veryfast",
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-video_track_timescale", "30000",
        str(out_path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        for fi in range(total_frames):
            t = fi / FPS
            frame = bg_base.copy()
            pd = ImageDraw.Draw(frame)

            for px, py, pr, vy, ph, op in particles:
                ny = (py + vy * t) % H
                nx = px + math.sin(t * 1.0 + ph) * 8.0
                twinkle = 0.65 + 0.35 * math.sin(t * 2.0 + ph)
                al = int(255 * op * twinkle)
                pd.ellipse([nx - pr, ny - pr, nx + pr, ny + pr], fill=(56, 189, 248, al))

            # Mascote + Título
            ma = ease_out_cubic(t / 0.45)
            ms = 0.78 + 0.22 * ease_out_back(t / 0.58, 1.2)
            pulse = 1.0 + 0.05 * math.sin(t * 2.8)
            paste_centered_scaled(frame, halo, W / 2, 198, pulse, ma * 0.9)
            paste_centered_scaled(frame, m_card_full, W / 2, 198 + (1 - ma) * 18, ms, ma)

            ta = ease_out_cubic((t - 0.12) / 0.45)
            paste_centered_scaled(frame, title_layer, W / 2, 342 + (1 - ta) * 20, 0.95 + 0.05 * ta, ta)

            sa = ease_out_cubic((t - 0.26) / 0.45)
            paste_centered_scaled(frame, sub_layer, W / 2, 412 + (1 - sa) * 16, 1.0, sa)

            # 4 badges
            bx = (W - total_bw) / 2
            for idx, (bi, bw) in enumerate(zip(badge_imgs, badge_ws)):
                ba = ease_out_cubic((t - (0.42 + idx * 0.08)) / 0.40)
                paste_centered_scaled(frame, bi, bx + bw / 2, 496 + (1 - ba) * 16, 1.0, ba)
                bx += bw + b_gap

            # 3 cards CTA
            cx0 = (W - total_cards_w) / 2
            for idx, ci in enumerate(card_imgs):
                delay = 0.72 + idx * 0.14
                ca = ease_out_cubic((t - delay) / 0.48)
                cs = 0.90 + 0.10 * ease_out_back((t - delay) / 0.52, 1.15)
                float_y = math.sin(t * 1.8 + idx * 1.2) * 3.0 if t > 1.3 else 0.0
                paste_centered_scaled(frame, ci, cx0 + cw / 2, 686 + (1 - ca) * 28 + float_y, cs, ca)
                cx0 += cw + c_gap

            # Rodapé
            fa = ease_out_cubic((t - 1.25) / 0.50)
            paste_centered_scaled(frame, foot_layer, W / 2, 856 + (1 - fa) * 12, 1.0, fa)

            proc.stdin.write(frame.convert("RGB").tobytes())
    finally:
        proc.stdin.close()
        ret = proc.wait()
        if ret != 0:
            raise RuntimeError(f"FFmpeg outro falhou com código {ret}")


def render_clip_segment(
    seg: SegmentSpec,
    src_path: Path,
    tmp_dir: Path,
    icon_path: Path,
    fonts: Fonts,
    bg_rgba: Image.Image,
    wm_rgba: Image.Image,
    out_path: Path,
):
    assert seg.crop is not None
    cx, cy, cw, ch = seg.crop
    sw, sh = fit_stage(cw, ch, seg.max_stage[0], seg.max_stage[1])
    sx = (W - sw) // 2
    sy = int(round(seg.stage_y_center - sh / 2))
    # Mantém dentro de y=96..1048
    sy = max(96, min(1048 - sh, sy))

    # Camada de fundo com sombra
    stage_bg = add_stage_shadow_and_frame(bg_rgba, sx, sy, sw, sh, radius=18)
    stage_bg_path = tmp_dir / f"{seg.seg_id}_bg.png"
    stage_bg.convert("RGB").save(stage_bg_path, format="PNG")

    # Máscara arredondada do vídeo (luminância em PNG)
    mask_path = tmp_dir / f"{seg.seg_id}_mask.png"
    make_rounded_mask(sw, sh, radius=18).save(mask_path, format="PNG")

    # Borda + watermark combinados num único overlay PNG
    border_wm = make_border_overlay(sx, sy, sw, sh, radius=18)
    if seg.watermark:
        border_wm = Image.alpha_composite(border_wm, wm_rgba)
    border_wm_path = tmp_dir / f"{seg.seg_id}_border.png"
    border_wm.save(border_wm_path, format="PNG")

    # Cabeçalho PNG separado (para poder animar fade-in apenas nas mudanças de capítulo)
    assert seg.header is not None
    hdr_path = tmp_dir / f"{seg.seg_id}_hdr.png"
    draw_header_overlay(seg.header, fonts).save(hdr_path, format="PNG")

    # Calcula duração alvo antes de tpad
    raw_dur = seg.end - seg.start
    clip_dur = raw_dur / seg.speed
    total_dur = clip_dur + seg.hold_end

    # Zoom-in sutil se configurado (aplicado via crop dinâmico antes do scale)
    vid_chain = [
        f"trim=start={seg.start:.4f}:end={seg.end:.4f}",
        f"setpts=(PTS-STARTPTS)/{seg.speed:.5f}",
        f"fps={FPS}",
    ]
    if seg.hold_end > 0.0:
        vid_chain.append(f"tpad=stop_mode=clone:stop_duration={seg.hold_end:.4f}")
    vid_chain.append(f"crop={cw}:{ch}:{cx}:{cy}")
    if seg.zoom_in > 0.001:
        # Zoom suave central via crop progressivo (sem jitter) — garante w/h pares
        z = seg.zoom_in
        vid_chain.append(
            f"scale={sw * 2}:{sh * 2}:flags=lanczos,"
            f"zoompan=z='min(1+{z:.4f},1+{z:.4f}*on/{max(1, int(total_dur * FPS))})':"
            f"x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={sw}x{sh}:fps={FPS}"
        )
    else:
        vid_chain.append(f"scale={sw}:{sh}:flags=lanczos")
    vid_chain.append("format=rgba")

    hdr_chain = "format=rgba"
    if seg.animate_header:
        hdr_chain += ",fade=t=in:st=0:d=0.30:alpha=1"

    fc = (
        f"[0:v]{','.join(vid_chain)}[vid];"
        f"[2:v]format=gray[msk];"
        f"[vid][msk]alphamerge[vid_r];"
        f"[1:v][vid_r]overlay={sx}:{sy}:shortest=1[s1];"
        f"[s1][3:v]overlay=0:0:shortest=1[s2];"
        f"[4:v]{hdr_chain}[hdr];"
        f"[s2][hdr]overlay=0:0:shortest=1,format=yuv420p[outv]"
    )

    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(src_path),
        "-loop", "1", "-framerate", str(FPS), "-i", str(stage_bg_path),
        "-loop", "1", "-framerate", str(FPS), "-i", str(mask_path),
        "-loop", "1", "-framerate", str(FPS), "-i", str(border_wm_path),
        "-loop", "1", "-framerate", str(FPS), "-i", str(hdr_path),
        "-filter_complex", fc,
        "-map", "[outv]",
        "-t", f"{total_dur:.4f}",
        "-c:v", "libx264", "-crf", "15", "-preset", "veryfast",
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-video_track_timescale", "30000",
        str(out_path),
    ]
    subprocess.run(cmd, check=True)


def ffprobe_duration(path: Path) -> float:
    out = subprocess.check_output(
        [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        text=True,
    ).strip()
    return float(out)


def make_progress_bar_overlay(out_path: Path):
    """Gradiente 1920x6 para barra de progresso global."""
    xs = np.linspace(0.0, 1.0, W, dtype=np.float32)[None, :]
    r = (ACCENT_BLUE[0] + (ACCENT_CYAN[0] - ACCENT_BLUE[0]) * xs)
    g = (ACCENT_BLUE[1] + (ACCENT_CYAN[1] - ACCENT_BLUE[1]) * xs)
    b = (ACCENT_BLUE[2] + (ACCENT_CYAN[2] - ACCENT_BLUE[2]) * xs)
    arr = np.repeat(np.stack([r, g, b], axis=-1), 6, axis=0).astype(np.uint8)
    Image.fromarray(arr, mode="RGB").save(out_path, format="PNG")


def assemble_video_with_xfade(
    seg_files: List[Path],
    segments: List[SegmentSpec],
    tmp_dir: Path,
    out_video_only: Path,
) -> Tuple[float, List[float], List[float]]:
    """
    Concatena os segmentos com xfade dinâmico a partir das durações reais via ffprobe.
    Retorna (duracao_total, inicios_reais, duracoes_reais).
    """
    durs = [ffprobe_duration(p) for p in seg_files]
    starts = [0.0]
    for i in range(len(durs) - 1):
        td = segments[i].trans_dur
        starts.append(starts[-1] + durs[i] - td)
    total_dur = starts[-1] + durs[-1]

    bar_png = tmp_dir / "progress_bar.png"
    make_progress_bar_overlay(bar_png)

    inputs = []
    for p in seg_files:
        inputs += ["-i", str(p)]
    bar_idx = len(seg_files)
    inputs += ["-loop", "1", "-framerate", str(FPS), "-i", str(bar_png)]

    fc_parts = []
    for i in range(len(seg_files)):
        fc_parts.append(f"[{i}:v]fps={FPS},format=yuv420p,settb=1/30000[v{i}]")

    prev = "v0"
    for i in range(len(seg_files) - 1):
        td = segments[i].trans_dur
        offset = starts[i + 1]
        tr = segments[i].trans_after if segments[i].trans_after != "none" else "fade"
        nxt = f"vx{i}"
        fc_parts.append(
            f"[{prev}][v{i + 1}]xfade=transition={tr}:duration={td:.4f}:offset={offset:.4f}[{nxt}]"
        )
        prev = nxt

    # Trilha discreta + barra de progresso animada em y=1074..1080
    fc_parts.append(
        f"[{prev}]drawbox=x=0:y={H - 6}:w={W}:h=6:color=white@0.09:t=fill[bgbar];"
        f"[bgbar][{bar_idx}:v]overlay=x='-w+w*min(1,t/{total_dur:.4f})':y={H - 6}:shortest=1,"
        f"format=yuv420p[outv]"
    )

    fc = ";".join(fc_parts)
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        *inputs,
        "-filter_complex", fc,
        "-map", "[outv]",
        "-t", f"{total_dur:.4f}",
        "-c:v", "libx264", "-profile:v", "high", "-level", "4.1",
        "-crf", "18", "-preset", "slow",
        "-pix_fmt", "yuv420p", "-r", str(FPS),
        "-movflags", "+faststart",
        str(out_video_only),
    ]
    subprocess.run(cmd, check=True)
    return total_dur, starts, durs


# ---------------------------------------------------------------------------
# Síntese de Trilha Instrumental Moderna (112 BPM) + SFX sincronizados
# ---------------------------------------------------------------------------
def midi_to_hz(m: float) -> float:
    return 440.0 * (2.0 ** ((m - 69.0) / 12.0))


def one_pole_lowpass(x: np.ndarray, cutoff_hz: float) -> np.ndarray:
    """Filtro passa-baixas suave IIR de 1 polo em bloco vetorizado por FFT."""
    # FFT smooth Gaussian-like low-pass: ultra rápido em numpy e fase linear (sem atraso)
    n = len(x)
    freqs = np.fft.rfftfreq(n, d=1.0 / SR)
    resp = 1.0 / np.sqrt(1.0 + (freqs / cutoff_hz) ** 4)
    return np.fft.irfft(np.fft.rfft(x) * resp, n=n).astype(np.float32)


def bandpass_fft(x: np.ndarray, low_hz: float, high_hz: float) -> np.ndarray:
    n = len(x)
    freqs = np.fft.rfftfreq(n, d=1.0 / SR)
    hp = 1.0 / np.sqrt(1.0 + (low_hz / np.maximum(freqs, 1.0)) ** 4)
    lp = 1.0 / np.sqrt(1.0 + (freqs / high_hz) ** 4)
    return np.fft.irfft(np.fft.rfft(x) * (hp * lp), n=n).astype(np.float32)


def add_stereo(mix_l: np.ndarray, mix_r: np.ndarray, start_s: float, sig_l: np.ndarray, sig_r: np.ndarray):
    i0 = int(round(start_s * SR))
    if i0 >= len(mix_l) or i0 + len(sig_l) <= 0:
        return
    src_off = max(0, -i0)
    dst_off = max(0, i0)
    n = min(len(sig_l) - src_off, len(mix_l) - dst_off)
    if n > 0:
        mix_l[dst_off:dst_off + n] += sig_l[src_off:src_off + n]
        mix_r[dst_off:dst_off + n] += sig_r[src_off:src_off + n]


def synth_music_and_sfx(
    out_wav: Path,
    total_dur: float,
    segments: List[SegmentSpec],
    seg_starts: List[float],
):
    n_total = int(math.ceil((total_dur + 0.2) * SR))
    mix_l = np.zeros(n_total, dtype=np.float32)
    mix_r = np.zeros(n_total, dtype=np.float32)

    bpm = 112.0
    beat = 60.0 / bpm            # ~0.5357s
    bar = beat * 4.0             # ~2.1429s
    drop_t = seg_starts[1] if len(seg_starts) > 1 else 3.2
    outro_t = seg_starts[-1] if len(seg_starts) > 1 else max(0.0, total_dur - 5.5)

    # Progressão moderna luminosa: Fmaj7 -> G6 -> Em7 -> Am9
    chords = [
        (41, [53, 57, 60, 64, 67]),  # Fmaj7(9)
        (43, [55, 59, 62, 64, 67]),  # G6
        (40, [52, 55, 59, 62, 67]),  # Em7
        (45, [57, 60, 64, 67, 71]),  # Am9
    ]

    pad_l = np.zeros(n_total, dtype=np.float32)
    pad_r = np.zeros(n_total, dtype=np.float32)
    arp_l = np.zeros(n_total, dtype=np.float32)
    arp_r = np.zeros(n_total, dtype=np.float32)

    n_bars = int(math.ceil(total_dur / bar)) + 1
    rng = np.random.default_rng(2026)

    for bi in range(n_bars):
        b_start = bi * bar
        if b_start > total_dur:
            break
        root_midi, notes = chords[bi % len(chords)]

        # 1) Pad analógico quente estéreo (detuned L/R)
        pn = int(round((bar + 0.35) * SR))
        pt = np.arange(pn, dtype=np.float32) / SR
        atk = np.clip(pt / 0.28, 0.0, 1.0)
        rel = np.clip(((bar + 0.35) - pt) / 0.55, 0.0, 1.0)
        env = np.sin(atk * math.pi / 2) * rel

        pl = np.zeros(pn, dtype=np.float32)
        pr = np.zeros(pn, dtype=np.float32)
        for nm in notes:
            f0 = midi_to_hz(nm)
            # Detune suave ±0.32% para largura estéreo quente
            ph0 = float(rng.uniform(0, 2 * math.pi))
            fl = f0 * 0.9968
            fr = f0 * 1.0032
            pl += (0.72 * np.sin(2 * math.pi * fl * pt + ph0) + 0.20 * np.sin(4 * math.pi * fl * pt + ph0))
            pr += (0.72 * np.sin(2 * math.pi * fr * pt + ph0) + 0.20 * np.sin(4 * math.pi * fr * pt + ph0))
        pl *= env * 0.042
        pr *= env * 0.042
        add_stereo(pad_l, pad_r, b_start, pl, pr)

        # 2) Arpejo Rhodes / Pluck melódico sincopado
        step = beat / 2.0  # colcheias
        pattern = [0, 2, 1, 3, 2, 4, 3, 1]
        for si, pi_idx in enumerate(pattern):
            nt = b_start + si * step
            if nt >= total_dur:
                break
            # Leve variação dinâmica de energia na intro e outro
            in_drop = (nt >= drop_t - 0.15) and (nt < outro_t)
            vel = 1.0 if in_drop else (0.58 if nt < drop_t else 0.72)
            # Padrão mais espaçado na intro/outro
            if not in_drop and si % 2 == 1:
                continue
            f_n = midi_to_hz(notes[pi_idx % len(notes)] + (12 if si == 5 else 0))
            dn = int(round(0.75 * SR))
            dt = np.arange(dn, dtype=np.float32) / SR
            a_env = np.clip(dt / 0.008, 0.0, 1.0) * np.exp(-5.8 * dt)
            tone = (
                0.78 * np.sin(2 * math.pi * f_n * dt)
                + 0.17 * np.sin(4 * math.pi * f_n * dt) * np.exp(-3.0 * dt)
                + 0.05 * np.sin(6 * math.pi * f_n * dt) * np.exp(-6.0 * dt)
            ) * a_env * (0.095 * vel)
            pan = 0.5 + 0.28 * math.sin(si * 1.45)
            add_stereo(arp_l, arp_r, nt, tone * math.sqrt(1 - pan), tone * math.sqrt(pan))

        # 3) Sub-bass quente (ativo após o drop até a entrada do outro)
        if b_start + bar > drop_t and b_start < outro_t:
            fb = midi_to_hz(root_midi)
            bass_hits = [0.0, 2.5 * beat]
            for off in bass_hits:
                ht = b_start + off
                if ht < drop_t - 0.05 or ht >= outro_t:
                    continue
                b_len = min(beat * 2.1 if off == 0.0 else beat * 1.35, outro_t - ht + 0.2)
                bn = int(round(max(0.2, b_len) * SR))
                bt = np.arange(bn, dtype=np.float32) / SR
                benv = np.clip(bt / 0.015, 0.0, 1.0) * np.exp(-1.55 * bt) * np.clip((b_len - bt) / 0.08, 0.0, 1.0)
                bsig = (0.85 * np.sin(2 * math.pi * fb * bt) + 0.15 * np.sin(4 * math.pi * fb * bt)) * benv * 0.21
                add_stereo(mix_l, mix_r, ht, bsig, bsig)

        # 4) Groove minimalista (kick + clap suave + hi-hat fechado)
        if b_start + bar > drop_t and b_start < outro_t:
            for k in range(4):
                kt = b_start + k * beat
                if kt < drop_t - 0.02 or kt >= outro_t:
                    continue
                # Kick suave 135 -> 46 Hz
                kn = int(round(0.22 * SR))
                k_t = np.arange(kn, dtype=np.float32) / SR
                f_inst = 46.0 + 92.0 * np.exp(-k_t / 0.028)
                phase = 2 * math.pi * np.cumsum(f_inst) / SR
                k_env = np.clip(k_t / 0.004, 0.0, 1.0) * np.exp(-15.5 * k_t)
                k_sig = np.sin(phase).astype(np.float32) * k_env * 0.25
                add_stereo(mix_l, mix_r, kt, k_sig, k_sig)

                # Sidechain ducking no pad
                i0 = int(round(kt * SR))
                sc_n = min(int(round(0.24 * SR)), n_total - i0)
                if sc_n > 0:
                    sc_t = np.arange(sc_n, dtype=np.float32) / SR
                    duck = 1.0 - 0.34 * np.exp(-sc_t / 0.085)
                    pad_l[i0:i0 + sc_n] *= duck
                    pad_r[i0:i0 + sc_n] *= duck

                # Clap/snare suave nos tempos 2 e 4
                if k in (1, 3):
                    cn = int(round(0.14 * SR))
                    c_t = np.arange(cn, dtype=np.float32) / SR
                    c_noise = rng.standard_normal(cn).astype(np.float32)
                    c_noise = bandpass_fft(c_noise, 900.0, 4200.0)
                    c_env = np.clip(c_t / 0.005, 0.0, 1.0) * np.exp(-26.0 * c_t)
                    c_sig = c_noise * c_env * 0.055
                    add_stereo(mix_l, mix_r, kt, c_sig * 0.95, c_sig * 1.05)

            # Hi-hats sutis em colcheias (off-beats mais claros)
            for hk in range(8):
                ht = b_start + hk * (beat / 2.0)
                if ht < drop_t - 0.02 or ht >= outro_t:
                    continue
                hn = int(round(0.055 * SR))
                h_t = np.arange(hn, dtype=np.float32) / SR
                h_noise = rng.standard_normal(hn).astype(np.float32)
                h_noise = bandpass_fft(h_noise, 5500.0, 13000.0)
                h_vel = 0.032 if (hk % 2 == 1) else 0.016
                h_sig = h_noise * np.exp(-52.0 * h_t) * h_vel
                hp_pan = 0.58 if hk % 2 == 0 else 0.42
                add_stereo(mix_l, mix_r, ht, h_sig * math.sqrt(1 - hp_pan), h_sig * math.sqrt(hp_pan))

    # Delay ping-pong suave no arpejo (3/16 do compasso -> 3/4 de tempo)
    delay_samp = int(round(beat * 0.75 * SR))
    d1_l = np.zeros_like(arp_l)
    d1_r = np.zeros_like(arp_r)
    if delay_samp < n_total:
        d1_l[delay_samp:] = arp_r[:-delay_samp] * 0.30
        d1_r[delay_samp:] = arp_l[:-delay_samp] * 0.30
    d2_l = np.zeros_like(arp_l)
    d2_r = np.zeros_like(arp_r)
    if delay_samp * 2 < n_total:
        d2_l[delay_samp * 2:] = arp_l[:-delay_samp * 2] * 0.14
        d2_r[delay_samp * 2:] = arp_r[:-delay_samp * 2] * 0.14

    pad_l = one_pole_lowpass(pad_l, 1650.0)
    pad_r = one_pole_lowpass(pad_r, 1650.0)
    arp_mix_l = one_pole_lowpass(arp_l + d1_l + d2_l, 4800.0)
    arp_mix_r = one_pole_lowpass(arp_r + d1_r + d2_r, 4800.0)

    mix_l += pad_l + arp_mix_l
    mix_r += pad_r + arp_mix_r

    # 5) SFX sutis sincronizados às transições e destaques
    def add_whoosh(at_s: float):
        dur_w = 0.28
        wn = int(round(dur_w * SR))
        wt = np.arange(wn, dtype=np.float32) / SR
        w_env = np.sin(np.pi * wt / dur_w) ** 1.7
        noise = rng.standard_normal(wn).astype(np.float32)
        # Varredura simples combinando 2 bandas
        low_b = bandpass_fft(noise, 380.0, 1200.0)
        hi_b = bandpass_fft(noise, 1100.0, 2900.0)
        morph = np.sin(np.pi * wt / dur_w)
        sig = (low_b * (1.0 - morph) + hi_b * morph) * w_env * 0.085
        # Leve movimento L->R
        pan = np.linspace(0.32, 0.68, wn, dtype=np.float32)
        add_stereo(mix_l, mix_r, max(0.0, at_s - 0.12), sig * np.sqrt(1 - pan), sig * np.sqrt(pan))

    def add_chime(at_s: float, notes_midi=(77, 84)):
        cn = int(round(0.65 * SR))
        ct = np.arange(cn, dtype=np.float32) / SR
        sig_l = np.zeros(cn, dtype=np.float32)
        sig_r = np.zeros(cn, dtype=np.float32)
        for ni, nm in enumerate(notes_midi):
            off = int(round(ni * 0.085 * SR))
            rem = cn - off
            if rem <= 0:
                continue
            tt = np.arange(rem, dtype=np.float32) / SR
            f = midi_to_hz(nm)
            ev = np.clip(tt / 0.008, 0.0, 1.0) * np.exp(-6.2 * tt)
            tone = (0.80 * np.sin(2 * math.pi * f * tt) + 0.20 * np.sin(4 * math.pi * f * tt)) * ev * 0.095
            sig_l[off:] += tone * (0.95 if ni == 0 else 0.72)
            sig_r[off:] += tone * (0.72 if ni == 0 else 0.95)
        add_stereo(mix_l, mix_r, at_s, sig_l, sig_r)

    for seg, st in zip(segments, seg_starts):
        if seg.sfx_chapter:
            add_whoosh(st)
        if seg.chime_offset is not None:
            notes_c = (79, 86) if seg.seg_id in ("00_intro", "08_outro") else (76, 83)
            add_chime(st + seg.chime_offset, notes_c)

    # Corta exatamente na duração final, aplica fade-in/out e soft limiter
    n_out = int(round(total_dur * SR))
    mix_l = mix_l[:n_out]
    mix_r = mix_r[:n_out]

    fade_in = int(round(0.25 * SR))
    fade_out = int(round(1.80 * SR))
    if fade_in > 0:
        env_in = np.linspace(0.0, 1.0, fade_in, dtype=np.float32)
        mix_l[:fade_in] *= env_in
        mix_r[:fade_in] *= env_in
    if fade_out > 0 and n_out > fade_out:
        env_out = np.linspace(1.0, 0.0, fade_out, dtype=np.float32) ** 1.4
        mix_l[-fade_out:] *= env_out
        mix_r[-fade_out:] *= env_out

    # Normaliza antes do tanh para evitar clipping ou volume baixo
    peak = max(float(np.max(np.abs(mix_l))), float(np.max(np.abs(mix_r))), 1e-6)
    mix_l = np.tanh((mix_l / peak) * 1.15) * 0.88
    mix_r = np.tanh((mix_r / peak) * 1.15) * 0.88

    stereo = np.stack([mix_l, mix_r], axis=-1)
    pcm = np.clip(stereo * 32767.0, -32767, 32767).astype("<i2")

    with wave.open(str(out_wav), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())


def mux_final(video_only: Path, audio_wav: Path, out_mp4: Path):
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(video_only),
        "-i", str(audio_wav),
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy",
        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
        "-c:a", "aac", "-b:a", "192k", "-ar", str(SR), "-ac", "2",
        "-shortest",
        "-movflags", "+faststart",
        str(out_mp4),
    ]
    subprocess.run(cmd, check=True)


# ---------------------------------------------------------------------------
# Poster Promocional 1920x1080
# ---------------------------------------------------------------------------
def generate_poster(
    yt_path: Path, mascot_path: Path, fonts: Fonts, tmp_dir: Path, out_poster: Path
):
    bg = make_ambient_bg("hero")
    # Extrai frame real limpo da galeria em tela cheia (yt.mp4 t=24.5s)
    shot_path = tmp_dir / "poster_shot.png"
    subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-ss", "24.5", "-i", str(yt_path),
            "-frames:v", "1", str(shot_path),
        ],
        check=True,
    )
    shot = Image.open(shot_path).convert("RGBA")
    mw, mh = 1040, 674
    shot = shot.resize((mw, mh), Image.Resampling.LANCZOS)
    mask = make_rounded_mask(mw, mh, 20)
    card = Image.new("RGBA", (mw, mh), (0, 0, 0, 0))
    card.paste(shot, (0, 0), mask)
    ImageDraw.Draw(card).rounded_rectangle(
        [0, 0, mw - 1, mh - 1],
        radius=20,
        outline=(56, 189, 248, 175),
        width=3,
    )

    # Sombra do mockup
    sh_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(sh_layer).rounded_rectangle(
        [808, 212, 808 + mw + 24, 212 + mh + 34],
        radius=26,
        fill=(0, 0, 0, 170),
    )
    sh_layer = sh_layer.filter(ImageFilter.GaussianBlur(radius=30))
    bg = Image.alpha_composite(bg, sh_layer)

    # Leve rotação estilosa
    card_rot = card.rotate(-2.2, resample=Image.Resampling.BICUBIC, expand=True)
    bg.alpha_composite(card_rot, (790, 176))

    # Coluna esquerda (identidade + copy)
    d = ImageDraw.Draw(bg)
    x0 = 96

    mascot = load_rounded_icon(mascot_path, 96, 22)
    bg.alpha_composite(mascot, (x0, 182))
    ImageDraw.Draw(bg).rounded_rectangle(
        [x0, 182, x0 + 95, 182 + 95],
        radius=22,
        outline=(56, 189, 248, 150),
        width=2,
    )

    f_kicker = fonts.get("Bold", 15)
    f_title = fonts.get("Black", 82)
    f_sub = fonts.get("SemiBold", 28)
    f_body = fonts.get("Medium", 20)
    f_badge = fonts.get("Bold", 16)
    f_cta = fonts.get("ExtraBold", 22)

    d = ImageDraw.Draw(bg)
    d.rounded_rectangle([x0 + 114, 212, x0 + 362, 244], radius=16, fill=(29, 155, 240, 38), outline=(56, 189, 248, 140), width=1)
    d.text((x0 + 132, 218), "DEMO OFICIAL  ·  CHROME", font=f_kicker, fill=(186, 230, 253, 255))

    d.text((x0, 306), "iBaixador", font=f_title, fill=TEXT_WHITE + (255,))
    # Barra gradiente
    for ix in range(180):
        frac = ix / 179.0
        cr = int(ACCENT_BLUE[0] + (ACCENT_CYAN[0] - ACCENT_BLUE[0]) * frac)
        cg = int(ACCENT_BLUE[1] + (ACCENT_CYAN[1] - ACCENT_BLUE[1]) * frac)
        cb = int(ACCENT_BLUE[2] + (ACCENT_CYAN[2] - ACCENT_BLUE[2]) * frac)
        d.line([(x0 + ix, 412), (x0 + ix, 417)], fill=(cr, cg, cb, 255), width=1)

    d.text((x0, 444), "Galeria Universal, Player HD", font=f_sub, fill=TEXT_WHITE + (255,))
    d.text((x0, 482), "e Downloads em 1 Clique", font=f_sub, fill=ACCENT_CYAN + (255,))

    d.text((x0, 542), "Vídeos, Áudios, GIFs e Imagens organizados", font=f_body, fill=TEXT_MUTED + (255,))
    d.text((x0, 570), "automaticamente com favoritos offline.", font=f_body, fill=TEXT_MUTED + (255,))

    # Badges
    p_badges = [
        ("YouTube · X.com · Instagram · Suno", ACCENT_CYAN),
        ("Até 4K (2160p)", ACCENT_GOLD),
        ("100% Local e Privado", ACCENT_GREEN),
    ]
    bx = x0
    by = 638
    for idx, (lbl, col) in enumerate(p_badges):
        lw = d.textlength(lbl, font=f_badge)
        bw = int(round(lw + 34))
        if idx == 1:
            bx = x0
            by += 52
        d.rounded_rectangle(
            [bx, by, bx + bw, by + 40],
            radius=20,
            fill=(15, 23, 42, 235),
            outline=(col[0], col[1], col[2], 145),
            width=2,
        )
        d.text((bx + 17, by + 10), lbl, font=f_badge, fill=TEXT_WHITE + (255,))
        bx += bw + 14

    # Botão CTA visual
    d.rounded_rectangle([x0, 774, x0 + 382, 838], radius=16, fill=ACCENT_BLUE + (255,))
    d.text((x0 + 30, 792), "t.me/iBaixadorBOT", font=f_cta, fill=TEXT_WHITE + (255,))
    # Triângulo Play sutil à direita dentro do botão
    px, py = x0 + 332, 806
    d.polygon([(px - 8, py - 10), (px - 8, py + 10), (px + 10, py)], fill=TEXT_WHITE + (245,))

    d.text((x0, 862), "Suporte: t.me/iBaixador  ·  github.com/mmlo/ibaixador", font=fonts.get("Medium", 17), fill=TEXT_MUTED + (220,))

    bg.convert("RGB").save(out_poster, format="PNG", optimize=True)


def main():
    parser = argparse.ArgumentParser(description="Gera vídeo promocional e poster do iBaixador.")
    parser.add_argument("--workdir", type=Path, required=True, help="Diretório base com inputs/, assets/, fonts/, tmp/, out/")
    args = parser.parse_args()

    wd: Path = args.workdir.resolve()
    inputs_dir = wd / "inputs"
    assets_dir = wd / "assets"
    fonts_dir = wd / "fonts"
    tmp_dir = wd / "tmp"
    out_dir = wd / "out"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    yt_path = inputs_dir / "yt.mp4"
    x_path = inputs_dir / "x.mp4"
    mascot_path = assets_dir / "mascot.png"
    icon_path = assets_dir / "icon128.png"

    for p in (yt_path, x_path, mascot_path, icon_path):
        if not p.exists():
            raise FileNotFoundError(f"Arquivo ausente: {p}")

    fonts = Fonts(fonts_dir)
    bg_rgba = make_ambient_bg("default")
    wm_rgba = draw_watermark(icon_path, fonts)

    segments = build_segments()
    seg_files: List[Path] = []

    print(f"[1/5] Renderizando {len(segments)} segmentos...")
    for seg in segments:
        out_seg = tmp_dir / f"{seg.seg_id}.mp4"
        if seg.kind == "intro":
            print(f"  - {seg.seg_id} (intro PIL/rawvideo {seg.duration_override:.1f}s)")
            render_intro_video(out_seg, mascot_path, fonts, seg.duration_override)
        elif seg.kind == "outro":
            print(f"  - {seg.seg_id} (outro PIL/rawvideo {seg.duration_override:.1f}s)")
            render_outro_video(out_seg, mascot_path, fonts, seg.duration_override)
        else:
            src = yt_path if seg.source == "yt" else x_path
            print(f"  - {seg.seg_id} ({seg.source} {seg.start:.2f}->{seg.end:.2f}s @{seg.speed:.2f}x crop={seg.crop})")
            render_clip_segment(seg, src, tmp_dir, icon_path, fonts, bg_rgba, wm_rgba, out_seg)
        seg_files.append(out_seg)

    print("[2/5] Montando timeline com xfade + barra de progresso...")
    video_only = tmp_dir / "video_only.mp4"
    total_dur, starts, durs = assemble_video_with_xfade(seg_files, segments, tmp_dir, video_only)
    print(f"  -> Duração final exata: {total_dur:.3f}s")
    for seg, st, du in zip(segments, starts, durs):
        print(f"     {seg.seg_id:15s}: start={st:6.2f}s  dur={du:5.2f}s")

    print("[3/5] Sintetizando trilha instrumental (112 BPM) + SFX sincronizados...")
    audio_wav = tmp_dir / "audio_master.wav"
    synth_music_and_sfx(audio_wav, total_dur, segments, starts)

    print("[4/5] Muxando vídeo + áudio (loudnorm -16 LUFS, AAC 192 kbps)...")
    final_mp4 = out_dir / "iBaixador-promo-demo-1080p.mp4"
    mux_final(video_only, audio_wav, final_mp4)

    print("[5/5] Gerando poster promocional 1920x1080...")
    final_poster = out_dir / "iBaixador-promo-poster.png"
    generate_poster(yt_path, mascot_path, fonts, tmp_dir, final_poster)

    meta = {
        "duration": total_dur,
        "segments": [
            {"id": s.seg_id, "start": round(st, 3), "duration": round(du, 3)}
            for s, st, du in zip(segments, starts, durs)
        ],
    }
    (out_dir / "timeline.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(f"OK! Vídeo: {final_mp4} ({final_mp4.stat().st_size / (1024 * 1024):.2f} MB)")
    print(f"OK! Poster: {final_poster} ({final_poster.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
