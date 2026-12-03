"""The ground frame: a photo taken at an angle, warped so its stalls are rectangles again.

From a drone at an angle the stall grid is foreshortened. Dividers are no longer square to the
row lines (one stall leans like a parallelogram), and both families of lines converge towards
vanishing points (stalls shrink with distance). The rotation in `frame.make_frame` cannot undo
either, so the paint proposer finds nothing in an empty lot shot like that, and only cars (which
`angled.car_stalls` turns into stalls) in a full one.

This module undoes both from the paint alone:

1. The two strongest line directions in the paint are the dividers and the row lines.
2. Each family's vanishing point is fitted to its segments (a point at infinity when they are
   parallel, as from straight above).
3. The line through both vanishing points is the horizon; sending it to infinity makes each
   family parallel again (projective rectification).
4. A shear and scale then turn dividers vertical and row lines horizontal, with stalls about
   as many pixels as on the photo.

The result is a `GroundFrame` with the same interface as `frame.Frame`, so the row finder in
`rows.py` runs unchanged on it. When the lines are square and parallel already (a photo from
straight above) the proposer keeps the plain rotation, so those results are unchanged.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import cv2
import numpy as np

from .lines import SEGMENT_FRAC, _distinct_offsets

FAMILY_TOL_DEG = 10.0
"""A segment joins a direction family within this of its peak. Wider than `lines.ANGLE_TOL_DEG`
because perspective fans a family out across the photo."""
MIN_SECOND_SHARE = 0.08
"""The row-line family must carry at least this share of the divider family's paint length."""
MIN_FAMILY_SEGMENTS = 6
VP_FIT_TOL_DEG = 2.5
"""A segment agrees with a vanishing point when it points at it within this angle."""
SQUARE_TOL_DEG = 6.0
"""Families this close to square, with no perspective worth undoing, keep the plain rotation."""
FAR_VP = 25.0
"""A vanishing point farther than this many photo sizes is taken as at infinity."""
MIN_DEPTH_RATIO = 1.25
"""Perspective below this near/far scale change across the photo is left alone (a photo from
straight above, or fitting noise on parallel lines)."""
MAX_DEPTH_RATIO = 5.0
"""The largest near/far scale change the rectification may apply across the photo. Beyond it
the horizon is too close (or the fit is wrong) and the photo keeps the plain rotation."""
MIN_PROJECTIVE_DEPTH = 1e-6
MIN_BASIS_DETERMINANT = 1e-6

MAX_GROWTH = 3.0
"""The warped canvas may be at most this many times the photo's area."""


@dataclass(frozen=True)
class GroundFrame:
    """Projective photo -> frame map with the `frame.Frame` interface."""

    homography: np.ndarray  # 3 x 3, photo px -> frame px
    inverse_h: np.ndarray  # 3 x 3, frame px -> photo px
    size: tuple[int, int]
    photo_size: tuple[int, int]
    rotation_deg: float
    """The dividers' photo direction turned to vertical, used only for rough car sizes."""

    @staticmethod
    def _apply(h: np.ndarray, pts: np.ndarray) -> np.ndarray:
        pts = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
        hom = np.hstack([pts, np.ones((len(pts), 1))]) @ h.T
        depth = hom[:, 2:3]
        return np.divide(
            hom[:, :2],
            depth,
            out=np.full_like(hom[:, :2], np.nan),
            where=np.isfinite(hom).all(axis=1, keepdims=True) & (depth > MIN_PROJECTIVE_DEPTH),
        )

    def to_frame(self, pts: np.ndarray) -> np.ndarray:
        return self._apply(self.homography, pts)

    def to_photo(self, pts: np.ndarray) -> np.ndarray:
        return self._apply(self.inverse_h, pts)

    def warp(self, image: np.ndarray) -> np.ndarray:
        return cv2.warpPerspective(image, self.homography, self.size, flags=cv2.INTER_NEAREST)

    def in_photo(self, pts: np.ndarray, margin: float = 0.0) -> np.ndarray:
        p = self.to_photo(pts)
        w, h = self.photo_size
        return (
            (p[:, 0] >= margin)
            & (p[:, 0] <= w - margin)
            & (p[:, 1] >= margin)
            & (p[:, 1] <= h - margin)
        )


def _angles(segs: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    dx = segs[:, 2] - segs[:, 0]
    dy = segs[:, 3] - segs[:, 1]
    return np.degrees(np.arctan2(dy, dx)) % 180.0, np.hypot(dx, dy)


def _diff(a: np.ndarray | float, b: float) -> np.ndarray:
    return np.abs((np.asarray(a) - b + 90.0) % 180.0 - 90.0)


def families(segs: np.ndarray) -> tuple[np.ndarray, np.ndarray] | None:
    """The two strongest line directions' segments, strongest first, or None."""
    if len(segs) < 2 * MIN_FAMILY_SEGMENTS:
        return None
    angle, length = _angles(segs)
    hist, _ = np.histogram(angle, bins=180, range=(0.0, 180.0), weights=length)
    k = 7
    smooth = np.convolve(np.concatenate([hist[-k:], hist, hist[:k]]), np.ones(k), mode="same")
    smooth = smooth[k:-k]
    first = float(np.argmax(smooth)) + 0.5
    away = _diff(np.arange(180) + 0.5, first) > 2.5 * FAMILY_TOL_DEG
    if not away.any():
        return None
    masked = np.where(away, smooth, 0.0)
    second = float(np.argmax(masked)) + 0.5
    if masked.max() < MIN_SECOND_SHARE * smooth.max():
        return None
    out = []
    for peak in (first, second):
        member = _diff(angle, peak) <= FAMILY_TOL_DEG
        if member.sum() < MIN_FAMILY_SEGMENTS:
            return None
        out.append(segs[member])
    return out[0], out[1]


def _lines(segs: np.ndarray) -> np.ndarray:
    a = np.hstack([segs[:, :2], np.ones((len(segs), 1))])
    b = np.hstack([segs[:, 2:4], np.ones((len(segs), 1))])
    lines = np.cross(a, b)
    return lines / np.linalg.norm(lines[:, :2], axis=1, keepdims=True)


def _points_at(segs: np.ndarray, vp: np.ndarray) -> np.ndarray:
    """Angle (degrees) between each segment and the line from its middle to ``vp``."""
    mid = (segs[:, :2] + segs[:, 2:4]) / 2.0
    if abs(vp[2]) < 1e-12:
        to = np.broadcast_to(vp[:2], mid.shape)
    else:
        to = vp[:2] / vp[2] - mid
    seg_ang = np.degrees(np.arctan2(segs[:, 3] - segs[:, 1], segs[:, 2] - segs[:, 0]))
    to_ang = np.degrees(np.arctan2(to[:, 1], to[:, 0]))
    return np.abs((seg_ang - to_ang + 90.0) % 180.0 - 90.0)


def vanishing_point(segs: np.ndarray) -> np.ndarray | None:
    """Homogeneous vanishing point of a family (segments in normalized coordinates), fitted
    by least squares on the segments' lines, weighted by length, with outliers dropped."""
    keep = np.ones(len(segs), bool)
    length = np.hypot(segs[:, 2] - segs[:, 0], segs[:, 3] - segs[:, 1])
    vp = None
    for _ in range(4):
        if keep.sum() < MIN_FAMILY_SEGMENTS:
            return vp
        lines = _lines(segs[keep]) * length[keep, None]
        _, _, vt = np.linalg.svd(lines)
        vp = vt[-1]
        new = _points_at(segs, vp) <= VP_FIT_TOL_DEG
        if (new == keep).all():
            break
        keep = new
    return vp


def _direction(vp: np.ndarray, at: np.ndarray) -> np.ndarray:
    """Unit direction of a family at point ``at`` (towards or away from its vanishing point)."""
    d = vp[:2] if abs(vp[2]) < 1e-12 else vp[:2] / vp[2] - at
    return d / (np.linalg.norm(d) + 1e-12)


def ground_frame(segs: np.ndarray, stroke: float, width: int, height: int) -> GroundFrame | None:
    """A ground frame for a photo taken at an angle, or None when the plain rotation suits it
    (square, parallel lines) or the paint does not show the grid clearly enough."""
    fams = families(segs)
    if fams is None or min(width, height) <= 0:
        return None
    side = float(max(width, height))
    # Normalized coordinates (about -1..1) keep the fits well conditioned.
    norm = np.array([[2 / side, 0, -width / side], [0, 2 / side, -height / side], [0, 0, 1]])

    def to_norm(s: np.ndarray) -> np.ndarray:
        a = s[:, :2] * 2 / side - [width / side, height / side]
        b = s[:, 2:4] * 2 / side - [width / side, height / side]
        return np.hstack([a, b])

    vps = []
    for fam in fams:
        vp = vanishing_point(to_norm(fam))
        if vp is None:
            return None
        if abs(vp[2]) > 1e-12 and np.linalg.norm(vp[:2] / vp[2]) > FAR_VP:
            vp = np.array([vp[0], vp[1], 0.0])
        magnitude = np.linalg.norm(vp)
        if not math.isfinite(magnitude) or magnitude <= MIN_PROJECTIVE_DEPTH:
            return None
        vps.append(vp / magnitude)
    v1, v2 = vps

    d1, d2 = _direction(v1, np.zeros(2)), _direction(v2, np.zeros(2))
    between = math.degrees(math.acos(min(1.0, abs(float(d1 @ d2)))))

    # Send the horizon (the line through both vanishing points) to infinity.
    horizon = np.cross(v1, v2)
    proj = np.eye(3)
    depth_ratio = 1.0
    if abs(horizon[2]) > 1e-12 and np.linalg.norm(horizon[:2]) > 1e-9 * abs(horizon[2]):
        proj[2] = horizon / horizon[2]
        corners = np.array([[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]], dtype=np.float64)
        corners[:, 0] *= width / side
        corners[:, 1] *= height / side
        w = corners @ proj[2]
        if (w <= MIN_PROJECTIVE_DEPTH).any():
            return None
        depth_ratio = float(w.max() / w.min())
        if depth_ratio > MAX_DEPTH_RATIO:
            return None
    if abs(between - 90.0) <= SQUARE_TOL_DEG and depth_ratio < MIN_DEPTH_RATIO:
        return None  # from straight above: the plain rotation does
    if depth_ratio < MIN_DEPTH_RATIO:
        proj = np.eye(3)  # sheared but hardly converging: an affine frame is steadier
    # After rectification both vanishing points are at infinity: their images are directions.
    r1, r2 = proj @ v1, proj @ v2
    n1, n2 = np.linalg.norm(r1[:2]), np.linalg.norm(r2[:2])
    if min(n1, n2) <= MIN_PROJECTIVE_DEPTH:
        return None
    e1, e2 = r1[:2] / n1, r2[:2] / n2
    if abs(np.linalg.det(np.column_stack([e1, e2]))) <= MIN_BASIS_DETERMINANT:
        return None

    # Which family is the dividers: the one with more separate parallel lines.
    seg_n = [to_norm(f) for f in fams]

    def rectified(s: np.ndarray) -> np.ndarray:
        a = GroundFrame._apply(proj, s[:, :2])
        b = GroundFrame._apply(proj, s[:, 2:4])
        out = np.hstack([a, b])
        return out[np.isfinite(out).all(axis=1)]

    counts = []
    for s, e in zip(seg_n, (e1, e2), strict=True):
        phi = math.degrees(math.atan2(e[1], e[0])) % 180.0
        counts.append(_distinct_offsets(rectified(s), phi, 2 * (2 * stroke + 2) / side, 0.0))
    div, row = (e1, e2) if counts[0] >= counts[1] else (e2, e1)
    if row[0] < 0:
        row = -row
    if div[1] < 0:
        div = -div
    basis = np.column_stack([row, div])
    if np.linalg.det(basis) < 0:  # keep the frame unmirrored, so outlines stay clockwise
        div = -div
        basis = np.column_stack([row, div])
    affine = np.eye(3)
    affine[:2, :2] = np.linalg.inv(basis)

    full = affine @ proj @ norm
    corners_px = np.array([[0, 0], [width, 0], [width, height], [0, height]], dtype=np.float64)
    warped = GroundFrame._apply(full, corners_px)
    if not np.isfinite(warped).all():
        return None
    area = cv2.contourArea(warped.astype(np.float32))
    if not math.isfinite(area) or area <= 0:
        return None
    scale = math.sqrt(width * height / area)
    warped *= scale
    lo = warped.min(axis=0)
    size = np.ceil(warped.max(axis=0) - lo).astype(int)
    if size[0] * size[1] > MAX_GROWTH * width * height:
        return None
    place = np.array([[scale, 0, -lo[0]], [0, scale, -lo[1]], [0, 0, 1]])
    homography = place @ full
    homography /= homography[2, 2]
    turn = 90.0 - math.degrees(math.atan2(div[1], div[0]))
    return GroundFrame(
        homography,
        np.linalg.inv(homography),
        (int(size[0]), int(size[1])),
        (width, height),
        turn,
    )


def long_segments(segs: np.ndarray, side: int) -> np.ndarray:
    """Segments long enough to vote on directions (as `lines.segments` keeps them)."""
    if len(segs) == 0:
        return segs
    length = np.hypot(segs[:, 2] - segs[:, 0], segs[:, 3] - segs[:, 1])
    return segs[length >= SEGMENT_FRAC * side]
