"""Tests for browser-sized display image generation and keys."""

from __future__ import annotations

import io

from parking_core.images import (
    DISPLAY_CONTENT_TYPE,
    DISPLAY_MAX_SIDE,
    image_dimensions,
    make_display_image,
)
from parking_core.keys import display_image_key
from PIL import Image


def _jpeg_bytes(width: int, height: int, orientation: int | None = None) -> bytes:
    img = Image.new("RGB", (width, height), color=(40, 120, 200))
    buf = io.BytesIO()
    if orientation is not None:
        exif = Image.Exif()
        exif[0x0112] = orientation
        img.save(buf, format="JPEG", exif=exif)
    else:
        img.save(buf, format="JPEG")
    return buf.getvalue()


def test_display_image_key():
    assert display_image_key("raw/lot/V1/img-1.jpg") == "raw/lot/V1/img-1.display.webp"
    assert (
        display_image_key("reference/lot/V1/abcdef123456")
        == "reference/lot/V1/abcdef123456.display.webp"
    )
    assert (
        display_image_key("reference/lot/V1/abcdef123456.jpg")
        == "reference/lot/V1/abcdef123456.display.webp"
    )


def test_make_display_image_resizes_large_photo():
    data = _jpeg_bytes(4000, 3000)
    res = make_display_image(data)
    assert res is not None
    assert res.content_type == DISPLAY_CONTENT_TYPE
    assert (res.original_width, res.original_height) == (4000, 3000)
    assert (res.display_width, res.display_height) == (DISPLAY_MAX_SIDE, 1536)
    with Image.open(io.BytesIO(res.data)) as out:
        assert out.format == "WEBP"
        assert out.size == (DISPLAY_MAX_SIDE, 1536)


def test_make_display_image_keeps_smaller_photo_dimensions():
    data = _jpeg_bytes(800, 600)
    res = make_display_image(data)
    assert res is not None
    assert (res.original_width, res.original_height) == (800, 600)
    assert (res.display_width, res.display_height) == (800, 600)


def test_make_display_image_applies_exif_orientation():
    data = _jpeg_bytes(3200, 2400, orientation=6)
    res = make_display_image(data)
    assert res is not None
    assert (res.original_width, res.original_height) == (2400, 3200)
    assert (res.display_width, res.display_height) == (1536, DISPLAY_MAX_SIDE)
    with Image.open(io.BytesIO(res.data)) as out:
        assert out.size == (1536, DISPLAY_MAX_SIDE)


def test_make_display_image_returns_none_on_invalid_bytes():
    assert make_display_image(b"not an image") is None


def test_image_dimensions_reads_header_and_exif_orientation():
    assert image_dimensions(_jpeg_bytes(4000, 3000)) == (4000, 3000)
    assert image_dimensions(_jpeg_bytes(3200, 2400, orientation=6)) == (2400, 3200)
    assert image_dimensions(b"not an image") is None


def test_pillow_pixel_limit_allows_original_photo_fallback(monkeypatch):
    data = _jpeg_bytes(20, 20)
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", 100)
    assert make_display_image(data) is None
    assert image_dimensions(data) is None
