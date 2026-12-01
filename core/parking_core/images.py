"""Browser-sized display copy generation for uploaded photos."""

from __future__ import annotations

import io
from dataclasses import dataclass

from PIL import Image, ImageOps, UnidentifiedImageError

DISPLAY_MAX_SIDE = 2048
DISPLAY_QUALITY = 80
DISPLAY_CONTENT_TYPE = "image/webp"
IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"
_QUARTER_TURNS = frozenset({5, 6, 7, 8})


def image_dimensions(data: bytes) -> tuple[int, int] | None:
    """Read upright ``(width, height)`` from image headers without decoding pixel data."""
    try:
        with Image.open(io.BytesIO(data)) as img:
            w, h = img.size
            if w <= 0 or h <= 0:
                return None
            orientation = img.getexif().get(0x0112, 1)
            return (h, w) if orientation in _QUARTER_TURNS else (w, h)
    except (OSError, UnidentifiedImageError, ValueError):
        return None


@dataclass(frozen=True)
class DisplayImage:
    """Resized WebP copy paired with the original upright pixel dimensions."""

    data: bytes
    content_type: str
    original_width: int
    original_height: int
    display_width: int
    display_height: int


def make_display_image(
    data: bytes,
    max_side: int = DISPLAY_MAX_SIDE,
    quality: int = DISPLAY_QUALITY,
) -> DisplayImage | None:
    """Create a browser-sized WebP copy of ``data`` (longest side <= ``max_side``).

    Applies EXIF orientation so the display copy matches how browsers and OpenCV orient the
    original photo. Returns ``None`` when ``data`` cannot be decoded as an image (e.g.
    header-only synthetic bytes in unit tests), letting callers fall back to the original.
    """
    try:
        with Image.open(io.BytesIO(data)) as raw:
            img = ImageOps.exif_transpose(raw)
            orig_w, orig_h = img.size
            if orig_w <= 0 or orig_h <= 0:
                return None
            if img.mode == "P" and "transparency" in img.info:
                img = img.convert("RGBA")
            elif img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGB")
            if max(orig_w, orig_h) > max_side:
                img.thumbnail((max_side, max_side), Image.Resampling.LANCZOS)
            disp_w, disp_h = img.size
            out = io.BytesIO()
            img.save(out, format="WEBP", quality=quality, method=4)
    except (OSError, UnidentifiedImageError, ValueError):
        return None
    return DisplayImage(
        data=out.getvalue(),
        content_type=DISPLAY_CONTENT_TYPE,
        original_width=orig_w,
        original_height=orig_h,
        display_width=disp_w,
        display_height=disp_h,
    )
