"""Car detection in tiles, for photos where cars are only a few pixels across.

YOLO sees a photo letterboxed to its input size (`yolo_imgsz`, 1280 px). A drone photo of a big
lot taken from far away is 4000 to 8000 px wide, so a car about 40 px long on the photo shrinks
to about 8 px, and most go unseen: Find stalls then lays out only the few it did see. Tiles
each about `TILE_SCALE` times the input size, overlapping so every car is whole in one of them,
keep cars near their own size. The crop shrinks the area first, so a cropped lot needs fewer
tiles. Detections are merged back across tiles.
"""

from __future__ import annotations

import math
from collections.abc import Callable

import numpy as np

from ..scorers.acpds_yolo import Detection

TILE_SCALE = 1.5
"""Tile side as a multiple of the model's input size: cars are downscaled at most this much."""
OVERLAP = 0.15
"""Share of a tile shared with its neighbour, more than a car's length on these photos."""
MAX_TILES = 12
"""Most tiles per photo. A larger photo gets larger tiles (a coarser look) to stay in time."""
SAME_IOU = 0.5
COVERED = 0.7
"""A box this much inside a kept box is the same car, cut off by a tile's edge."""
EDGE_PX = 3.0


def tile_grid(width: int, height: int, tile: int) -> list[tuple[int, int, int, int]]:
    """Overlapping tiles (x0, y0, x1, y1) covering the photo; one tile when it is small."""
    if max(width, height) <= tile * 1.1:
        return [(0, 0, width, height)]

    def starts(length: int, side: int) -> list[int]:
        if length <= side:
            return [0]
        step = side * (1 - OVERLAP)
        n = math.ceil((length - side) / step) + 1
        return [round(i * (length - side) / (n - 1)) for i in range(n)]

    side = tile
    while True:
        xs, ys = starts(width, side), starts(height, side)
        if len(xs) * len(ys) <= MAX_TILES:
            break
        side = int(side * 1.2)
    return [(x, y, min(width, x + side), min(height, y + side)) for y in ys for x in xs]


def _iou(p: tuple[float, ...], q: tuple[float, ...]) -> tuple[float, float]:
    """(IoU, share of ``p`` inside ``q``)."""
    ix = max(0.0, min(p[2], q[2]) - max(p[0], q[0]))
    iy = max(0.0, min(p[3], q[3]) - max(p[1], q[1]))
    inter = ix * iy
    ap = (p[2] - p[0]) * (p[3] - p[1])
    aq = (q[2] - q[0]) * (q[3] - q[1])
    union = ap + aq - inter
    return (inter / union if union > 0 else 0.0), (inter / ap if ap > 0 else 0.0)


def _same(d: Detection, kept: Detection) -> bool:
    iou, inside = _iou(d.box_xyxy, kept.box_xyxy)
    return iou > SAME_IOU or inside >= COVERED


def detect_tiled(
    detect: Callable[[np.ndarray], list[Detection]], bgr: np.ndarray, imgsz: int
) -> list[Detection]:
    """Detections over the whole photo, found tile by tile and merged."""
    height, width = bgr.shape[:2]
    grid = tile_grid(width, height, round(TILE_SCALE * imgsz))
    if len(grid) == 1:
        return detect(bgr)
    found: list[tuple[bool, Detection]] = []
    for x0, y0, x1, y1 in grid:
        for d in detect(np.ascontiguousarray(bgr[y0:y1, x0:x1])):
            a, b, c, e = d.box_xyxy
            # Cut off by an edge inside the photo: another tile likely has the whole car.
            cut = (
                (x0 > 0 and a <= EDGE_PX)
                or (y0 > 0 and b <= EDGE_PX)
                or (x1 < width and c >= x1 - x0 - EDGE_PX)
                or (y1 < height and e >= y1 - y0 - EDGE_PX)
            )
            mx, my = d.mask_xy0
            found.append(
                (
                    cut,
                    Detection(
                        cls_name=d.cls_name,
                        conf=d.conf,
                        box_xyxy=(a + x0, b + y0, c + x0, e + y0),
                        mask=d.mask,
                        mask_xy0=(mx + x0, my + y0),
                    ),
                )
            )
    found.sort(key=lambda cd: (cd[0], -cd[1].conf))
    kept: list[Detection] = []
    for _, d in found:
        if not any(_same(d, k) for k in kept):
            kept.append(d)
    return kept
