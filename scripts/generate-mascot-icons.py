#!/usr/bin/env python3
"""Generate extension icons (16/32/48/128), 512px Telegram/store avatar, and Inno Setup wizard BMP."""

from __future__ import annotations

import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter

ROOT_DIR = Path(__file__).resolve().parent.parent
ICONS_DIR = ROOT_DIR / "icons"
STORE_AVATAR = ROOT_DIR / "store-assets" / "ibaixador-mascot-512.png"
WIZARD_BMP = ROOT_DIR / "installer" / "windows-exe" / "wizard-small.bmp"


def make_squircle_mask(size: int, radius_ratio: float = 0.22) -> Image.Image:
    """Create an anti-aliased rounded-square alpha mask at 4x supersampling."""
    scale = 4
    hi = size * scale
    mask = Image.new("L", (hi, hi), 0)
    draw = ImageDraw.Draw(mask)
    radius = int(round(hi * radius_ratio))
    draw.rounded_rectangle((0, 0, hi - 1, hi - 1), radius=radius, fill=255)
    return mask.resize((size, size), Image.Resampling.LANCZOS)


def center_crop_square(im: Image.Image, trim_margin_ratio: float = 0.01) -> Image.Image:
    w, h = im.size
    side = min(w, h)
    left = (w - side) // 2
    top = (h - side) // 2
    sq = im.crop((left, top, left + side, top + side))
    if trim_margin_ratio > 0:
        margin = int(round(side * trim_margin_ratio))
        sq = sq.crop((margin, margin, side - margin, side - margin))
    return sq


def render_squircle_icon(base_sq: Image.Image, size: int, sharpen_level: str = "none") -> Image.Image:
    resized = base_sq.resize((size, size), Image.Resampling.LANCZOS).convert("RGBA")
    if sharpen_level == "small":
        resized = resized.filter(ImageFilter.UnsharpMask(radius=0.7, percent=110, threshold=2))
    elif sharpen_level == "medium":
        resized = resized.filter(ImageFilter.UnsharpMask(radius=0.8, percent=70, threshold=2))
    mask = make_squircle_mask(size, radius_ratio=0.20)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(resized, (0, 0), mask)
    return out


def main() -> None:
    if len(sys.argv) < 2:
        print(f"Usage: {sys.argv[0]} <source-image-path>", file=sys.stderr)
        sys.exit(1)

    src_path = Path(sys.argv[1]).expanduser().resolve()
    if not src_path.is_file():
        raise FileNotFoundError(f"Source image not found: {src_path}")

    with Image.open(src_path) as raw:
        base_sq = center_crop_square(raw.convert("RGBA"), trim_margin_ratio=0.01)

    ICONS_DIR.mkdir(parents=True, exist_ok=True)
    STORE_AVATAR.parent.mkdir(parents=True, exist_ok=True)
    WIZARD_BMP.parent.mkdir(parents=True, exist_ok=True)

    avatar_512 = render_squircle_icon(base_sq, 512, sharpen_level="none")
    avatar_512.save(STORE_AVATAR, "PNG", optimize=True)
    print(f"Saved {STORE_AVATAR} ({avatar_512.size}, {avatar_512.mode})")

    for size, sharp in [(128, "none"), (48, "none"), (32, "medium"), (16, "small")]:
        icon_im = render_squircle_icon(base_sq, size, sharpen_level=sharp)
        out_path = ICONS_DIR / f"icon{size}.png"
        icon_im.save(out_path, "PNG", optimize=True)
        print(f"Saved {out_path} ({icon_im.size}, {icon_im.mode})")

    # Inno Setup WizardSmallImageFile (110x116 24-bit RGB BMP on crisp white header background)
    bmp_w, bmp_h = 110, 116
    badge_size = 96
    badge = render_squircle_icon(base_sq, badge_size, sharpen_level="none")
    canvas = Image.new("RGB", (bmp_w, bmp_h), (255, 255, 255))
    canvas.paste(badge, ((bmp_w - badge_size) // 2, (bmp_h - badge_size) // 2), badge)
    canvas.save(WIZARD_BMP, "BMP")
    print(f"Saved {WIZARD_BMP} ({canvas.size}, {canvas.mode})")


if __name__ == "__main__":
    main()
