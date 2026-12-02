"""Find stalls inside the admin's crop of the reference photo (the part that shows the lot).

A drone photo often shows roofs, roads and fields around the lot. Their edges look like paint,
so the crop keeps them out of the search, and a smaller area is searched (and its cars detected)
faster and at a finer scale. Stalls come back in whole-photo fractions, as without a crop.

A custom crop is a shape the admin drew round the lot. Its bounding box is searched as a
rectangle crop is, with everything outside the shape painted over in the lot's own colour
(`mask_outside`), and stalls whose middle lies outside the shape are dropped (`inside_shape`).
"""

from __future__ import annotations

from collections.abc import Sequence

import cv2
import numpy as np
from parking_core.models import Crop, Polygon, ProposedStall, Rect, touches_photo_edge

COORD_DIGITS = 4
MIN_CROP_PX = 32
"""A crop narrower or shorter than this (in photo px) is ignored: the whole photo is searched."""


def usable(crop: Crop | None, width: int, height: int) -> Crop | None:
    """The crop, or None when it is too small to be one (the whole photo is searched)."""
    if crop is None:
        return None
    if crop.w * width < MIN_CROP_PX or crop.h * height < MIN_CROP_PX:
        return None
    return crop


def crop_box(crop: Crop | None, width: int, height: int) -> tuple[int, int, int, int]:
    """The crop in photo px as (x0, y0, x1, y1); the whole photo for no crop or a tiny one."""
    if crop is None:
        return 0, 0, width, height
    x0 = int(np.clip(np.floor(crop.x * width), 0, width))
    y0 = int(np.clip(np.floor(crop.y * height), 0, height))
    x1 = int(np.clip(np.ceil((crop.x + crop.w) * width), 0, width))
    y1 = int(np.clip(np.ceil((crop.y + crop.h) * height), 0, height))
    if x1 - x0 < MIN_CROP_PX or y1 - y0 < MIN_CROP_PX:
        return 0, 0, width, height
    return x0, y0, x1, y1


def _poly(
    poly: Sequence[tuple[float, float]], box: tuple[int, int, int, int], size: tuple[int, int]
) -> Polygon:
    x0, y0, x1, y1 = box
    w, h = size
    return [
        (
            round((x0 + float(x) * (x1 - x0)) / w, COORD_DIGITS),
            round((y0 + float(y) * (y1 - y0)) / h, COORD_DIGITS),
        )
        for x, y in poly
    ]


def uncrop(
    stalls: Sequence[ProposedStall], box: tuple[int, int, int, int], width: int, height: int
) -> list[ProposedStall]:
    """Stalls found in the crop ``box`` (fractions of the crop) as fractions of the photo.

    A stall cut off by the crop's border, not the photo's, is left out: the crop is drawn
    round the lot. `map_rect` stays in photo-width units."""
    x0, y0, x1, y1 = box
    if (x0, y0, x1, y1) == (0, 0, width, height):
        return list(stalls)
    size = (width, height)
    scale = (x1 - x0) / width
    out = []
    for s in stalls:
        polygon = _poly(s.polygon, box, size)
        whole = _poly(s.whole_polygon, box, size) if s.whole_polygon else None
        if s.whole_polygon and any(
            (x < 0 and x0 > 0)
            or (x > 1 and x1 < width)
            or (y < 0 and y0 > 0)
            or (y > 1 and y1 < height)
            for x, y in s.whole_polygon
        ):
            continue
        partial = touches_photo_edge(polygon)
        paint = (
            [
                tuple(v for pt in _poly([(a, b), (c, d)], box, size) for v in pt)
                for a, b, c, d in s.paint
            ]
            if s.paint
            else s.paint
        )
        r = s.map_rect
        out.append(
            s.model_copy(
                update={
                    "polygon": polygon,
                    "whole_polygon": whole if partial else None,
                    "partial": partial,
                    "paint": paint,
                    "map_rect": Rect(
                        x=round(r.x * scale, 5),
                        y=round(r.y * scale, 5),
                        w=round(r.w * scale, 5),
                        h=round(r.h * scale, 5),
                    ),
                }
            )
        )
    return out


def _shape_px(crop: Crop, box: tuple[int, int, int, int], width: int, height: int) -> np.ndarray:
    """The custom crop's corners in px of the crop ``box`` (int32, for OpenCV)."""
    assert crop.polygon is not None
    x0, y0 = box[0], box[1]
    pts = [(x * width - x0, y * height - y0) for x, y in crop.polygon]
    return np.round(np.array(pts, dtype=np.float64)).astype(np.int32)


def mask_outside(
    bgr: np.ndarray, crop: Crop | None, box: tuple[int, int, int, int], width: int, height: int
) -> np.ndarray:
    """``bgr`` (the crop ``box`` of the photo) with everything outside a custom crop's shape
    painted the median colour inside it, so roofs and roads there add neither paint nor cars.

    The lot's own colour rather than black: a black edge against grey asphalt reads as a
    painted line. A rectangle crop, or a shape too small to hold a pixel, leaves ``bgr`` as is."""
    if crop is None or crop.polygon is None:
        return bgr
    mask = np.zeros(bgr.shape[:2], dtype=np.uint8)
    cv2.fillPoly(mask, [_shape_px(crop, box, width, height)], 255)
    inside = mask > 0
    if not inside.any() or inside.all():
        return bgr
    out = bgr.copy()
    out[~inside] = np.median(bgr[inside], axis=0).astype(bgr.dtype)
    return out


def _inside(pt: tuple[float, float], shape: Sequence[tuple[float, float]]) -> bool:
    """Whether ``pt`` lies inside the polygon ``shape`` (even-odd rule)."""
    x, y = pt
    hit = False
    n = len(shape)
    for i in range(n):
        ax, ay = shape[i]
        bx, by = shape[(i + 1) % n]
        if (ay > y) != (by > y) and x < ax + (y - ay) * (bx - ax) / (by - ay):
            hit = not hit
    return hit


def inside_shape(stalls: Sequence[ProposedStall], crop: Crop | None) -> list[ProposedStall]:
    """The stalls (in photo fractions) whose middle lies inside a custom crop's shape: one that
    lies outside was found on the painted-over part, or is cut by the shape's border. A
    rectangle crop keeps them all (`uncrop` already dropped the ones it cuts)."""
    if crop is None or crop.polygon is None:
        return list(stalls)
    shape = [(float(x), float(y)) for x, y in crop.polygon]
    out = []
    for s in stalls:
        poly = s.whole_polygon or s.polygon
        cx = sum(float(p[0]) for p in poly) / len(poly)
        cy = sum(float(p[1]) for p in poly) / len(poly)
        if _inside((cx, cy), shape):
            out.append(s)
    return out
