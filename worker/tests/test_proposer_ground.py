"""Find stalls on photos taken at an angle (`proposer.ground`), inside a crop
(`proposer.crop`), and with cars detected in tiles (`proposer.tiles`)."""

from __future__ import annotations

import cv2
import numpy as np
from parking_core.models import Crop, ProposedStall, Rect
from parking_core.settings import Settings
from parking_worker.proposer import build_proposer
from parking_worker.proposer.crop import crop_box, uncrop
from parking_worker.proposer.ground import GroundFrame, ground_frame
from parking_worker.proposer.lines import paint_mask, segments, stroke_width
from parking_worker.proposer.tiles import detect_tiled, tile_grid
from parking_worker.scorers.acpds_yolo import Detection

SIZE = 900
PITCH, DEPTH, LINE = 50, 110, 4
N_STALLS, X0 = 12, 150


def asphalt() -> np.ndarray:
    rng = np.random.default_rng(0)
    noise = rng.normal(0, 6, (SIZE, SIZE, 1)).astype(np.int16)
    return np.clip(95 + noise + np.zeros((1, 1, 3), np.int16), 0, 255).astype(np.uint8)


def jpeg(bgr: np.ndarray) -> bytes:
    ok, buf = cv2.imencode(".jpg", bgr, [cv2.IMWRITE_JPEG_QUALITY, 92])
    assert ok
    return buf.tobytes()


def double_row(
    img: np.ndarray, top: int, color: tuple[int, int, int] = (235, 235, 235)
) -> list[tuple[int, int, int, int]]:
    """Two back-to-back rows of painted stalls sharing a row line (as in test_proposer)."""
    white = color
    mid = top + DEPTH
    cv2.line(img, (X0, mid), (X0 + N_STALLS * PITCH, mid), white, LINE)
    stalls = []
    for y0, y1 in [(top, mid), (mid, mid + DEPTH)]:
        for k in range(N_STALLS + 1):
            cv2.line(img, (X0 + k * PITCH, y0), (X0 + k * PITCH, y1), white, LINE)
        stalls += [(X0 + k * PITCH, y0, X0 + (k + 1) * PITCH, y1) for k in range(N_STALLS)]
    return stalls


def rect_poly(r: tuple[int, int, int, int]) -> np.ndarray:
    x0, y0, x1, y1 = r
    return np.array([[x0, y0], [x1, y0], [x1, y1], [x0, y1]], np.float64)


def iou(p: np.ndarray, q: np.ndarray) -> float:
    a, b = p.astype(np.float32), q.astype(np.float32)
    inter, _ = cv2.intersectConvexConvex(a, b)
    return float(inter / (cv2.contourArea(a) + cv2.contourArea(b) - inter))


def to_px(stalls: list[ProposedStall], w: int = SIZE, h: int = SIZE) -> list[np.ndarray]:
    return [np.array(s.polygon) * [w, h] for s in stalls]


OBLIQUE = np.float32([[330, 250], [860, 330], [700, 700], [0, 520]])
"""Where the corners of a straight-down 900 px lot land on a photo taken at an angle: stalls
lean and shrink towards the back, as on a drone photo of a whole lot."""


def oblique_lot() -> tuple[np.ndarray, list[np.ndarray]]:
    """Four rows of 12 painted stalls, no cars, seen at an angle; and the stalls' outlines."""
    top = asphalt()
    truth = double_row(top, 150) + double_row(top, 500)
    src = np.float32([[0, 0], [SIZE, 0], [SIZE, SIZE], [0, SIZE]])
    h = cv2.getPerspectiveTransform(src, OBLIQUE)
    photo = cv2.warpPerspective(top, h, (SIZE, SIZE), borderValue=(95, 95, 95))
    outlines = [
        cv2.perspectiveTransform(rect_poly(t).reshape(-1, 1, 2), h).reshape(-1, 2) for t in truth
    ]
    return photo, outlines


def proposer():
    return build_proposer(Settings())


def matched(truth: list[np.ndarray], stalls: list[ProposedStall], w=SIZE, h=SIZE) -> int:
    props = to_px(stalls, w, h)
    return sum(max((iou(t, p) for p in props), default=0.0) > 0.6 for t in truth)


def test_an_empty_lot_seen_at_an_angle_is_found_from_its_paint():
    photo, truth = oblique_lot()
    stalls = proposer().propose(jpeg(photo))
    assert len(stalls) == len(truth)
    assert matched(truth, stalls) == len(truth)
    # The stalls lean with the photo: outlines are parallelograms, not upright rectangles.
    lean = [abs(p[3, 0] - p[0, 0]) for p in to_px(stalls)]
    assert np.median(lean) > 10


def test_the_ground_frame_makes_stalls_rectangles_again():
    photo, truth = oblique_lot()
    mask = paint_mask(photo)
    stroke = stroke_width(mask)
    frame = ground_frame(segments(mask), stroke, SIZE, SIZE)
    assert isinstance(frame, GroundFrame)
    for t in truth[:12]:
        q = frame.to_frame(t)
        # Left and right sides vertical, top and bottom horizontal (within a few px).
        assert abs(q[0, 0] - q[3, 0]) < 4 and abs(q[1, 0] - q[2, 0]) < 4
        assert abs(q[0, 1] - q[1, 1]) < 4 and abs(q[2, 1] - q[3, 1]) < 4
        back = frame.to_photo(q)
        assert np.allclose(back, t, atol=1e-6)


def test_a_photo_from_straight_above_keeps_the_plain_rotation():
    top = asphalt()
    double_row(top, 150)
    double_row(top, 500)
    mask = paint_mask(top)
    assert ground_frame(segments(mask), stroke_width(mask), SIZE, SIZE) is None


def test_a_crop_keeps_out_what_is_not_the_lot():
    photo, truth = oblique_lot()
    # Bright stripes outside the lot (a roof's edges) that the crop leaves out.
    for x in range(40, 300, 22):
        cv2.line(photo, (x, 20), (x + 60, 200), (240, 240, 240), 4)
    crop = Crop(x=0.0, y=0.25, w=1.0, h=0.6)
    stalls = proposer().propose(jpeg(photo), crop=crop)
    assert matched(truth, stalls) == len(truth)
    assert all(y >= 0.25 - 1e-6 for s in stalls for _, y in s.polygon)


def test_crop_box_ignores_a_tiny_crop():
    assert crop_box(None, 800, 600) == (0, 0, 800, 600)
    assert crop_box(Crop(x=0.5, y=0.5, w=0.01, h=0.5), 800, 600) == (0, 0, 800, 600)
    assert crop_box(Crop(x=0.25, y=0.5, w=0.5, h=0.5), 800, 600) == (200, 300, 600, 600)


def test_uncrop_maps_outlines_back_to_the_whole_photo():
    def stall(polygon, whole):
        return ProposedStall(
            polygon=polygon,
            whole_polygon=whole,
            partial=True,
            evidence=0.5,
            row=0,
            col=0,
            map_rect=Rect(x=0.1, y=0.0, w=0.2, h=0.4),
        )

    # Cut off by the crop's left border, inside the photo: the crop was drawn round the lot.
    cut = stall(
        [(0.0, 0.1), (0.5, 0.1), (0.5, 0.5), (0.0, 0.5)],
        [(-0.2, 0.1), (0.5, 0.1), (0.5, 0.5), (-0.2, 0.5)],
    )
    # Cut off by the crop's bottom border, which is the photo's bottom edge too.
    edge = stall(
        [(0.5, 0.6), (0.9, 0.6), (0.9, 1.0), (0.5, 1.0)],
        [(0.5, 0.6), (0.9, 0.6), (0.9, 1.2), (0.5, 1.2)],
    )
    (out,) = uncrop([cut, edge], (200, 300, 600, 600), 800, 600)
    assert out.partial is True
    assert out.polygon == [(0.5, 0.8), (0.7, 0.8), (0.7, 1.0), (0.5, 1.0)]
    assert out.whole_polygon == [(0.5, 0.8), (0.7, 0.8), (0.7, 1.1), (0.5, 1.1)]
    assert out.map_rect == Rect(x=0.05, y=0.0, w=0.1, h=0.2)


def test_tiles_cover_a_large_photo_and_merge_cars_seen_twice():
    grid = tile_grid(4000, 3000, 1920)
    assert 1 < len(grid) <= 12
    covered = np.zeros((3000, 4000), bool)
    for x0, y0, x1, y1 in grid:
        covered[y0:y1, x0:x1] = True
    assert covered.all()
    assert tile_grid(1500, 1000, 1920) == [(0, 0, 1500, 1000)]

    cars = [(1850.0, 900.0, 1900.0, 930.0), (300.0, 300.0, 340.0, 320.0)]
    origins = iter(grid)  # detect_tiled looks at the tiles in grid order

    def detect(tile: np.ndarray) -> list[Detection]:
        """A fake detector: every car wholly or partly in the tile, cut at its edges."""
        x0, y0, x1, y1 = next(origins)
        out = []
        for a, b, c, d in cars:
            box = (max(a, x0) - x0, max(b, y0) - y0, min(c, x1) - x0, min(d, y1) - y0)
            if box[2] > box[0] and box[3] > box[1]:
                out.append(Detection("car", 0.9, box))
        return out

    found = detect_tiled(detect, np.zeros((3000, 4000, 3), np.uint8), 1280)
    assert sorted(d.box_xyxy for d in found) == sorted(cars)


YELLOW = (40, 215, 235)  # BGR


def test_yellow_stalls_under_a_white_grid_are_found_from_the_yellow():
    # A school lot: yellow stalls, with a white grid (a court, an old layout) painted across.
    img = asphalt()
    truth = double_row(img, 250, YELLOW)
    for y in range(90, SIZE, 70):
        cv2.line(img, (40, y), (SIZE - 40, y), (240, 240, 240), LINE)
    stalls = build_proposer(Settings(_env_file=None)).propose(jpeg(img))
    props = to_px(stalls)
    assert len(stalls) == 2 * N_STALLS
    assert all(max(iou(rect_poly(r), p) for p in props) > 0.7 for r in truth)


def test_a_hatched_aisle_is_not_a_stall():
    img = asphalt()
    truth = double_row(img, 250)
    x0, y0, x1, y1 = truth[5]
    for k in range(-DEPTH, PITCH, 14):  # hatching across the sixth stall of the upper row
        a, b = (x0 + k, y1), (x0 + k + DEPTH, y0)
        ok, a, b = cv2.clipLine((x0 + 3, y0 + 3, PITCH - 6, DEPTH - 6), a, b)
        if ok:
            cv2.line(img, a, b, (235, 235, 235), 3)
    stalls = build_proposer(Settings(_env_file=None)).propose(jpeg(img))
    props = to_px(stalls)
    assert len(stalls) == 2 * N_STALLS - 1
    assert max(iou(rect_poly(truth[5]), p) for p in props) < 0.3
