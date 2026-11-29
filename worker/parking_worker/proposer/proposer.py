"""The layout proposer (HDD §4.6): stall outlines from painted lines and parked cars.

Pipeline, all on one photo: paint mask -> divider direction (LSD) -> rotate into the divider
frame -> stall bands split at row lines -> divider peaks per band -> lot pitch -> evenly spaced
stalls per row (missing dividers filled, rows extended over parked cars and past the photo's
edge) -> rows of cars with no paint -> outlines back on the photo.

Evidence per stall (0..1), so admins can review the least certain first:

    evidence = min(1, 0.1 + 0.35 * L + 0.35 * R + 0.3 * C)

L and R are the painted share of the stall's left and right divider, scaled so 50% of the
row depth counts as fully seen (``min(1, share / 0.5)``; 0 for a divider filled in from the
lattice); C is 1 when a detected car is centred in the stall. So two clear dividers give
0.8, a car-only stall 0.4, and a pure lattice fill 0.1.
"""

from __future__ import annotations

from collections.abc import Sequence

import cv2
import numpy as np
from parking_core.layouts import is_valid_quad
from parking_core.models import ProposedStall, Rect, touches_photo_edge

from ..scorers.acpds_yolo import CarDetector, Detection, decode_photo
from . import rows as R
from .angled import car_stalls, paint_misses_cars, parked_cars
from .cars import Car, car_boxes, to_frame
from .frame import Frame, make_frame
from .lines import WHITE, YELLOW, divider_angle, paint_layers, segments, stroke_width

ALGO_VERSION = "proposer-1"
COORD_DIGITS = 4
"""Outline corners are stored to 4 decimals (0.2 px on a 2000 px photo), like drawn outlines,
which keeps a run of many hundreds of stalls well inside a DynamoDB item."""
WORK_SIDE = 2000
"""Photos with a longer side are downscaled to it first: a drone frame is 4000-8000 px wide,
and stall lines stay several pixels wide at 2000 px. `LayoutProposerImpl` decodes the photo at
this size, so the car detector (which sees at most `yolo_imgsz`, 1280 px) and the paint pass for
a photo taken at an angle never touch the full-size pixels; outlines are photo fractions, so the
result does not depend on the size worked at."""
MIN_PARTIAL = 0.3
"""A stall the photo cuts off is proposed as partial if at least this share of it is in view:
its outline is the part in view (up to the photo's border, `touches_photo_edge`) and its
evidence is scaled by that share. The worker never calls a cut-off stall Free, so another
viewpoint that sees it whole decides it (see `parking_core.fusion`)."""
WHOLE = 0.999
"""In-view share at or above which a stall counts as wholly in the photo."""
EVIDENCE_FLOOR = 0.1
EVIDENCE_DIVIDER = 0.35
EVIDENCE_CAR = 0.3
DIVIDER_SEEN = 0.5
"""Painted share of the row depth at which a divider counts as fully seen."""
ONE_COLOUR = 0.8
"""When at least this share of the divider strokes is one colour (yellow, or white), only that
colour's paint shapes the rows: a lot painted twice over, such as yellow stalls on a white
marching-band grid, must not have its rows cut at the other grid's lines."""
OTHER_GRID = 0.2
"""Share of the row-line strokes the other colour must have to count as a second grid; a few
yellow pixels on a white lot (a yellow car's edge, a kerb) are not one."""
HATCHED = 4
"""A stall with at least this many hatch stripe edges inside (`hatch_stripes`; LSD finds both
edges of a stripe) is a hatched no-parking area, such as an access aisle, not a stall."""
STRIPE_LEN = 0.4
"""Hatch stripe edges are at least this share of the pitch long."""
STRIPE_SLANT = (20.0, 70.0)
"""Hatch stripes run at this many degrees to the dividers; a car's outline and the stall's
own lines run along or across them."""
CAR_CENTRED = 0.3
"""A car is in a stall when its centre is within this share of the stall width of the
stall's centre line (and between the stall's ends)."""


class LayoutProposerImpl:
    """`LayoutProposer` over numpy + OpenCV, with an optional car detector (YOLO)."""

    def __init__(self, car_detector: CarDetector | None = None) -> None:
        self.car_detector = car_detector
        self.model_version = f"{ALGO_VERSION}|lines" + ("+cars" if car_detector else "")

    def propose(self, image: bytes) -> list[ProposedStall]:
        bgr = decode_photo(image, max_side=WORK_SIDE)
        detections = self.car_detector(bgr) if self.car_detector is not None else []
        return propose_stalls(bgr, detections)


def evidence(stall: R.FrameStall) -> float:
    left = min(1.0, stall.left / DIVIDER_SEEN)
    right = min(1.0, stall.right / DIVIDER_SEEN)
    value = EVIDENCE_FLOOR + EVIDENCE_DIVIDER * (left + right) + EVIDENCE_CAR * stall.car
    return float(min(1.0, value))


def _mark_cars(stalls: Sequence[R.FrameStall], cars: Sequence[Car]) -> None:
    for s in stalls:
        xc, half = (s.x0 + s.x1) / 2, CAR_CENTRED * (s.x1 - s.x0)
        s.car = s.car or any(abs(c.cx - xc) <= half and s.y0 <= c.cy <= s.y1 for c in cars)


def _visible_part(poly: np.ndarray, width: int, height: int) -> np.ndarray | None:
    """The stall's part inside the photo as 4 corners, clockwise, or None when the photo cuts it
    into another shape (across a photo corner) or a sliver too thin to be a valid outline."""
    rect = np.array([[0, 0], [width, 0], [width, height], [0, height]], dtype=np.float32)
    _, pts = cv2.intersectConvexConvex(poly.astype(np.float32), rect)
    if pts is None:
        return None
    pts = pts.reshape(-1, 2).astype(np.float64)
    corners: list[np.ndarray] = []
    for p in pts:  # drop repeated corners (a side lying on the border)
        if all(np.hypot(*(p - q)) > 0.5 for q in corners):
            corners.append(p)
    if len(corners) != 4:
        return None
    quad = np.array(corners)
    mid = quad.mean(axis=0)
    # Clockwise on the photo (y down): increasing angle from the middle.
    quad = quad[np.argsort(np.arctan2(quad[:, 1] - mid[1], quad[:, 0] - mid[0]))]
    if not is_valid_quad([(float(x) / width, float(y) / height) for x, y in quad]):
        return None
    return quad


def _in_frame_share(poly: np.ndarray, width: int, height: int) -> float:
    area = cv2.contourArea(poly.astype(np.float32))
    if area <= 0:
        return 0.0
    rect = np.array([[0, 0], [width, 0], [width, height], [0, height]], dtype=np.float32)
    inter, _ = cv2.intersectConvexConvex(poly.astype(np.float32), rect)
    return float(inter) / area


def _fit_depths(frame: Frame, bands: list[R.Band], vert: np.ndarray, stroke: float) -> float:
    """Typical row depth from rows seen whole; rows running off the photo get that depth
    (extended past the photo edge, where the in-frame check judges their stalls)."""
    cut: list[tuple[bool, bool]] = []
    for band in bands:
        xs = [x for x, _ in R.column_peaks(vert, band, stroke)]
        top = band.top_open and R.off_photo(frame, xs, band.y0 - 3 * stroke)
        bottom = band.bottom_open and R.off_photo(frame, xs, band.y1 + 3 * stroke)
        cut.append((top, bottom))
    whole = [b.depth for b, c in zip(bands, cut, strict=True) if not any(c)]
    depth = float(np.median(whole or [b.depth for b in bands]))
    for band, (top, bottom) in zip(bands, cut, strict=True):
        if band.depth < depth:
            if top:
                band.y0 = band.y1 - depth
            elif bottom:
                band.y1 = band.y0 + depth
    return depth


def lot_paint(vert: np.ndarray, horiz: np.ndarray, colour: np.ndarray) -> np.ndarray:
    """uint8 0/1 mask of the paint that belongs to the stalls. When the white and yellow
    divider strokes (``vert``) are mostly one colour (`ONE_COLOUR`) and the other colour draws
    row-line strokes (``horiz``) of its own (at least `OTHER_GRID` of them), that other colour
    is left out: it is a second grid that would cut the rows. Otherwise all the paint counts."""

    def counts(strokes: np.ndarray) -> tuple[int, int]:
        on = strokes > 0
        return int((colour[on] == WHITE).sum()), int((colour[on] == YELLOW).sum())

    paint = colour > 0
    white, yellow = counts(vert)
    across_white, across_yellow = counts(horiz)
    across = across_white + across_yellow
    if white + yellow == 0 or across == 0:
        return paint.astype(np.uint8)
    if yellow >= ONE_COLOUR * (white + yellow) and across_white >= OTHER_GRID * across:
        paint &= colour != WHITE
    elif white >= ONE_COLOUR * (white + yellow) and across_yellow >= OTHER_GRID * across:
        paint &= colour != YELLOW
    return paint.astype(np.uint8)


def hatch_stripes(stall: R.FrameStall, stripes: np.ndarray) -> int:
    """Hatch stripes inside the stall: diagonal paint edges (``stripes``, frame px) at least
    `STRIPE_LEN` of the pitch long whose middle is in the stall."""
    if len(stripes) == 0:
        return 0
    mid = (stripes[:, :2] + stripes[:, 2:]) / 2.0
    inside = (
        (mid[:, 0] > stall.x0)
        & (mid[:, 0] < stall.x1)
        & (mid[:, 1] > stall.y0)
        & (mid[:, 1] < stall.y1)
    )
    return int(inside.sum())


def diagonal_segments(painted: np.ndarray, pitch: float) -> np.ndarray:
    """Edges of the lot's paint (frame px, ``[N, 4]``) that run at a slant to the dividers and
    are long enough to be hatching, not a car's outline or a painted number."""
    if not painted.any():
        return np.zeros((0, 4))
    found = cv2.createLineSegmentDetector().detect(painted * 255)[0]
    if found is None:
        return np.zeros((0, 4))
    segs = found.reshape(-1, 4).astype(np.float64)
    d = segs[:, 2:] - segs[:, :2]
    angle = np.degrees(np.arctan2(np.abs(d[:, 1]), np.abs(d[:, 0])))
    slant = (angle >= STRIPE_SLANT[0]) & (angle <= STRIPE_SLANT[1])
    long = np.hypot(d[:, 0], d[:, 1]) >= STRIPE_LEN * pitch
    return segs[slant & long]


def find_rows(bgr: np.ndarray, boxes: np.ndarray) -> tuple[Frame, list[list[R.FrameStall]]]:
    """Stall rows in the divider frame, from the paint and the car boxes (photo px)."""
    height, width = bgr.shape[:2]
    side = max(height, width)
    mask, colour = paint_layers(bgr)
    stroke = stroke_width(mask)
    angle = divider_angle(segments(mask), stroke, side)
    if angle is None and len(boxes):
        # No paint: cars park along the stall's depth, so dividers run along the boxes' long side.
        tall = np.median(boxes[:, 3] - boxes[:, 1]) >= np.median(boxes[:, 2] - boxes[:, 0])
        angle = 90.0 if tall else 0.0
    frame = make_frame(angle, width, height)
    cars = to_frame(boxes, frame)
    colour = frame.warp(colour)
    vert, horiz = R.stroke_masks(frame.warp(mask), stroke, side)
    painted = lot_paint(vert, horiz, colour)
    vert, horiz = vert * painted, horiz * painted
    vert = R.mask_cars(vert, cars, stroke)
    bands = R.find_bands(vert, horiz, stroke, side)
    pitch = depth = None
    if bands:
        bands = R.split_tall(bands, depth=float(np.median([b.depth for b in bands])))
        peaks = [R.column_peaks(vert, b, stroke) for b in bands]
        pitch = R.estimate_pitch(peaks, float(np.median([b.depth for b in bands])))
        if pitch:
            bands = R.split_tall(bands, pitch=pitch)
        depth = _fit_depths(frame, bands, vert, stroke)
    rows: list[list[R.FrameStall]] = []
    if pitch:
        stripes = diagonal_segments(painted, pitch)
        for band in bands:
            peaks = R.column_peaks(vert, band, stroke)
            stalls = R.row_stalls(R.select_dividers(peaks, pitch), pitch, band, cars)
            stalls = R.extend_to_edge(stalls, pitch, band, frame)
            stalls = [s for s in stalls if hatch_stripes(s, stripes) < HATCHED]
            if stalls:
                rows.append(stalls)
    placed = [s for row in rows for s in row]
    _mark_cars(placed, cars)
    loose = [
        c for c in cars if not any(s.x0 <= c.cx <= s.x1 and s.y0 <= c.cy <= s.y1 for s in placed)
    ]
    rows.extend(R.car_rows(loose, pitch, depth))
    return frame, rows


def propose_stalls(bgr: np.ndarray, detections: Sequence[Detection]) -> list[ProposedStall]:
    """Proposed stalls for a decoded BGR photo, sorted by row then column: from the paint, or,
    when the paint leaves most parked cars outside its stalls (a photo taken at an angle), one
    stall per parked car (`angled.car_stalls`)."""
    found = paint_stalls(bgr, detections)
    height, width = bgr.shape[:2]
    cars = parked_cars(detections)
    if paint_misses_cars(found, cars, width, height):
        return car_stalls(cars, width, height, bgr)
    return found


def paint_stalls(bgr: np.ndarray, detections: Sequence[Detection]) -> list[ProposedStall]:
    """Stalls from the painted lines (cars add rows, fills and evidence)."""
    height, width = bgr.shape[:2]
    scale = min(1.0, WORK_SIDE / max(height, width))
    work = bgr
    if scale < 1.0:
        size = (max(2, round(width * scale)), max(2, round(height * scale)))
        work = cv2.resize(bgr, size, interpolation=cv2.INTER_AREA)
    wh, ww = work.shape[:2]
    boxes = car_boxes(detections, width, height) * scale
    frame, rows = find_rows(work, boxes)

    kept: list[tuple[float, list[tuple[R.FrameStall, np.ndarray, float]]]] = []
    for row in rows:
        good = []
        for s in sorted(row, key=lambda s: s.x0):
            corners = np.array([[s.x0, s.y0], [s.x1, s.y0], [s.x1, s.y1], [s.x0, s.y1]])
            poly = frame.to_photo(corners)
            share = _in_frame_share(poly, ww, wh)
            if share >= WHOLE:
                good.append((s, poly, None))
            elif share >= MIN_PARTIAL:
                visible = _visible_part(poly, ww, wh)
                if visible is not None:
                    good.append((s, poly, (visible, share)))
        if good:
            kept.append((float(np.mean([(s.y0 + s.y1) / 2 for s, _, _ in good])), good))
    kept.sort(key=lambda r: r[0])
    if not kept:
        return []
    min_x = min(s.x0 for _, row in kept for s, _, _ in row)
    min_y = min(s.y0 for _, row in kept for s, _, _ in row)
    out = []
    for r, (_, row) in enumerate(kept):
        for c, (s, poly, cut) in enumerate(row):
            # A cut-off stall's outline is the part in view, up to the photo's border.
            frac = np.clip((cut[0] if cut else poly) / [ww, wh], 0.0, 1.0)
            polygon = [
                (round(float(x), COORD_DIGITS), round(float(y), COORD_DIGITS)) for x, y in frac
            ]
            # Partial means what the worker will see: an outline reaching the border (a stall
            # wholly in view but flush with the border included), never just an area share.
            partial = touches_photo_edge(polygon)
            score = evidence(s) * (cut[1] if cut else 1.0)
            out.append(
                ProposedStall(
                    polygon=polygon,
                    evidence=round(score, 3),
                    row=r,
                    col=c,
                    partial=partial,
                    whole_polygon=(
                        [
                            (round(float(x), COORD_DIGITS), round(float(y), COORD_DIGITS))
                            for x, y in poly / [ww, wh]
                        ]
                        if partial
                        else None
                    ),
                    map_rect=Rect(
                        x=round((s.x0 - min_x) / ww, 5),
                        y=round((s.y0 - min_y) / ww, 5),
                        w=round((s.x1 - s.x0) / ww, 5),
                        h=round((s.y1 - s.y0) / ww, 5),
                    ),
                )
            )
    return out
