"""Find stalls inside the admin's crop of the reference photo (the part that shows the lot).

A drone photo often shows roofs, roads and fields around the lot. Their edges look like paint,
so the crop keeps them out of the search, and a smaller area is searched (and its cars detected)
faster and at a finer scale. Stalls come back in whole-photo fractions, as without a crop.
"""

from __future__ import annotations

from collections.abc import Sequence

import numpy as np
from parking_core.models import Crop, Polygon, ProposedStall, Rect, touches_photo_edge

COORD_DIGITS = 4
MIN_CROP_PX = 32
"""A crop narrower or shorter than this (in photo px) is ignored: the whole photo is searched."""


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


def _inside(poly: Polygon) -> bool:
    return all(0.0 <= x <= 1.0 and 0.0 <= y <= 1.0 for x, y in poly)


def uncrop(
    stalls: Sequence[ProposedStall], box: tuple[int, int, int, int], width: int, height: int
) -> list[ProposedStall]:
    """Stalls found in the crop ``box`` (fractions of the crop) as fractions of the photo.

    A stall cut off by the crop's border, not the photo's, is shown whole when the photo has
    all of it: the crop was only drawn tight. `map_rect` stays in photo-width units."""
    x0, y0, x1, y1 = box
    if (x0, y0, x1, y1) == (0, 0, width, height):
        return list(stalls)
    size = (width, height)
    scale = (x1 - x0) / width
    out = []
    for s in stalls:
        polygon = _poly(s.polygon, box, size)
        whole = _poly(s.whole_polygon, box, size) if s.whole_polygon else None
        partial = s.partial
        if partial and whole is not None and _inside(whole) and not touches_photo_edge(whole):
            polygon, whole, partial = whole, None, False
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
                    "whole_polygon": whole,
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
