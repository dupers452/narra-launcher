"""Собирает фирменную иконку Narra 1024x1024 из иллюстрации лисы.

Вход:  assets/fox-artwork.png  — исходная иллюстрация (прямоугольная, любая).
Выход: assets/narra-fox-icon.png — квадратная PNG-иконка 1024x1024 с прозрачными углами:
       тёмная плитка, лаймовая рамка, размытый фон из той же иллюстрации и сама лиса.
       assets/icon.svg — та же иконка, встроенная в SVG (для предпросмотра/документации).

Зависимость: Pillow (pip install pillow).
Запуск из корня проекта:  python tools/build_brand_icon.py
Затем при необходимости пересоберите ICO/PNG-размеры:  python tools/build_icons.py
"""
from __future__ import annotations

import base64
import io
from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
SRC = ASSETS / "fox-artwork.png"
OUT = ASSETS / "narra-fox-icon.png"
OUT_SVG = ASSETS / "icon.svg"

S = 2  # суперсэмплинг для гладких краёв
SIZE = 1024
W = SIZE * S
GREEN = (164, 243, 107)
TILE_BG = (11, 15, 12)
GLOW_RGB = (22, 42, 28)

# Область исходника с лисой: обрезаем тёмный ствол дерева слева,
# чтобы фоном была только трава. Для исходника 748x421 это (118, 0, 628, H).
# Если вы заменяете иллюстрацию, при необходимости поправьте CROP.
CROP = (0.158, 0.0, 0.840, 1.0)  # доли ширины/высоты исходника


def rr_mask(size: int, box: tuple, radius: int) -> Image.Image:
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle(box, radius=radius, fill=255)
    return m


def build_icon(src: Image.Image) -> tuple[Image.Image, Image.Image]:
    sw, sh = src.size
    x0, y0, x1, y1 = CROP
    crop = src.crop((round(x0 * sw), round(y0 * sh), round(x1 * sw), round(y1 * sh))).convert("RGB")
    cw, ch = crop.size

    # ---- фон плитки: тёмный с мягким зеленоватым свечением сверху ----
    bg = Image.new("RGB", (W, W), TILE_BG)
    glow = Image.new("L", (W, W), 0)
    gd = ImageDraw.Draw(glow)
    for i in range(60):
        r = int(0.62 * W * (1 - i / 60))
        gd.ellipse((W // 2 - r, -int(0.30 * W) - r // 2, W // 2 + r, -int(0.30 * W) + r), fill=int(2.0 * (i + 1)))
    glow = glow.filter(ImageFilter.GaussianBlur(W * 0.06))
    bg = Image.composite(Image.new("RGB", (W, W), GLOW_RGB), bg, glow.point(lambda v: min(v, 70)))

    # ---- внутренняя панель: квадрат со скруглением ----
    panel_inset = 78 * S
    panel_size = W - panel_inset * 2
    panel_radius = 158 * S

    # фон панели — размытая и затемнённая та же иллюстрация, растянутая по квадрату (cover)
    scale_cover = max(panel_size / cw, panel_size / ch)
    cover = crop.resize((round(cw * scale_cover), round(ch * scale_cover)), Image.LANCZOS)
    left = (cover.width - panel_size) // 2
    top = (cover.height - panel_size) // 2
    cover = cover.crop((left, top, left + panel_size, top + panel_size))
    cover = cover.filter(ImageFilter.GaussianBlur(30 * S))
    cover = ImageEnhance.Brightness(cover).enhance(0.72)
    cover = ImageEnhance.Color(cover).enhance(1.08)

    # сама лиса: вписываем по ширине, целиком, по центру панели
    fg_w = panel_size
    fg_h = round(ch * (fg_w / cw))
    fg = crop.resize((fg_w, fg_h), Image.LANCZOS)
    fg = ImageEnhance.Contrast(fg).enhance(1.06)
    fg = ImageEnhance.Color(fg).enhance(1.10)
    fg = ImageEnhance.Sharpness(fg).enhance(1.15)
    fy = (panel_size - fg_h) // 2

    # мягкая тень под прямоугольником иллюстрации, чтобы он «вплавлялся» в фон
    shadow = Image.new("L", (panel_size, panel_size), 0)
    ImageDraw.Draw(shadow).rounded_rectangle((0, fy, fg_w - 1, fy + fg_h - 1), radius=34 * S, fill=150)
    shadow = shadow.filter(ImageFilter.GaussianBlur(26 * S))
    cover = Image.composite(Image.new("RGB", cover.size, (4, 8, 5)), cover, shadow)
    cover.paste(fg, (0, fy))

    panel_mask = rr_mask(panel_size, (0, 0, panel_size - 1, panel_size - 1), panel_radius)
    tile = bg.copy()
    tile.paste(cover, (panel_inset, panel_inset), panel_mask)

    # ---- лаймовая рамка ----
    b = 24 * S
    ImageDraw.Draw(tile).rounded_rectangle(
        (b, b, W - b - 1, W - b - 1), radius=206 * S, outline=GREEN, width=24 * S
    )

    # ---- внешнее скругление и прозрачные углы ----
    outer = rr_mask(W, (0, 0, W - 1, W - 1), 224 * S)
    out = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    out.paste(tile, (0, 0), outer)
    return out.resize((SIZE, SIZE), Image.LANCZOS), crop


def main() -> None:
    if not SRC.exists():
        raise SystemExit(f"Не найден исходник {SRC}")
    src = Image.open(SRC).convert("RGB")
    out, _ = build_icon(src)
    out.save(OUT, "PNG", optimize=True)

    buf = io.BytesIO()
    out.save(buf, "PNG", optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    OUT_SVG.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">\n'
        "  <!-- Собрано tools/build_brand_icon.py из assets/fox-artwork.png -->\n"
        f'  <image href="data:image/png;base64,{b64}" width="1024" height="1024"/>\n'
        "</svg>\n",
        encoding="utf-8",
    )
    print(f"Готово: {OUT} ({out.width}x{out.height}) и {OUT_SVG}")


if __name__ == "__main__":
    main()
