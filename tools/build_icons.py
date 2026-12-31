"""Собирает narra.ico и PNG-размеры для Windows/Linux из assets/narra-fox-icon.png.

Исходник: квадратный PNG 1024x1024 с прозрачностью (assets/narra-fox-icon.png).
Зависимость: Pillow (pip install pillow).
Запуск из корня проекта:  python tools/build_icons.py
"""
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent / "assets"
SRC = ROOT / "narra-fox-icon.png"
OUT_ICO = ROOT / "narra.ico"
OUT_DIR = ROOT / "icons"
SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024]
ICO_SIZES = [16, 24, 32, 48, 64, 128, 256]


def main() -> None:
    if not SRC.exists():
        raise SystemExit(f"Не найден исходник {SRC}")
    img = Image.open(SRC).convert("RGBA")
    if img.width != img.height:
        raise SystemExit("Исходная иконка должна быть квадратной")

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for size in SIZES:
        icon = img.resize((size, size), Image.LANCZOS)
        icon.save(OUT_DIR / f"{size}x{size}.png", "PNG", optimize=True)

    frames = [img.resize((size, size), Image.LANCZOS) for size in ICO_SIZES]
    frames[-1].save(
        OUT_ICO,
        format="ICO",
        sizes=[(size, size) for size in ICO_SIZES],
        append_images=frames[:-1],
    )
    print(f"Готово: {OUT_ICO} и {len(SIZES)} PNG в {OUT_DIR}")


if __name__ == "__main__":
    main()
