"""Request/response schemas. This file plus the routes define contract/openapi.json."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from parking_core.models import CamelModel, ClosureReason, SpaceState, SpaceType
from pydantic import AwareDatetime, Field

JobStatusOut = Literal["UPLOAD_PENDING", "QUEUED", "PROCESSING", "COMPLETE", "FAILED", "EXPIRED"]
"""JobStatus values plus the derived EXPIRED (UPLOAD_PENDING older than 15 minutes)."""


class ErrorResponse(CamelModel):
    error: str = Field(description="Machine-readable code, e.g. duplicate, session_expired")
    message: str
    original_image_id: str | None = Field(default=None, description="Set on 409 duplicate")
    uploaded_at: datetime | None = Field(default=None, description="Set on 409 duplicate")
    details: list[dict[str, object]] | None = Field(
        default=None, description="Pydantic error list on 422 validation_error"
    )


class HealthResponse(CamelModel):
    status: Literal["ok"] = "ok"


# --- auth -------------------------------------------------------------------


class LoginRequest(CamelModel):
    email: str
    password: str


class LoginResponse(CamelModel):
    token: str
    expires_at: datetime
    email: str
    groups: list[str]


class AuthConfigResponse(CamelModel):
    """How the web app signs in: the dev form posts to /auth/login, `cognito` goes to the user
    pool's own endpoint in `region` as `userPoolClientId`."""

    mode: Literal["dev", "cognito"]
    region: str | None = None
    user_pool_client_id: str | None = None


# --- public lots ------------------------------------------------------------


class LotSummary(CamelModel):
    free: int
    occupied: int
    unknown: int
    closed: int
    total: int = Field(
        description="Active spaces minus closed ones; the denominator of openPercent"
    )
    open_percent: int | None = Field(
        description="round(free / total * 100), or null when hasRecentData is false or total is 0"
    )
    is_stale: bool = Field(description="Some nonclosed space is past the lot's allowed data age")
    has_recent_data: bool = Field(
        description="At least one nonclosed space has a fresh observation"
    )
    last_observed_at: datetime | None = Field(
        default=None,
        description=(
            "Newest observation of any nonclosed space, fresh or not (the photo's capture "
            "time); null when no nonclosed space has ever been observed"
        ),
    )


class LotListItem(CamelModel):
    """Only lots with a published layout appear; layoutVersion is therefore never null."""

    lot_id: str
    name: str
    location: str
    stale_after_minutes: int
    layout_version: int
    summary: LotSummary


class LotInfo(CamelModel):
    lot_id: str
    name: str
    location: str
    stale_after_minutes: int


class RectOut(CamelModel):
    x: float
    y: float
    w: float
    h: float


class SchematicSpace(CamelModel):
    space_id: str
    label: str
    type: SpaceType = Field(description="ParkingSpace.spaceType in the published layout JSON")
    rect: RectOut
    skew_deg: float | None = Field(
        default=None,
        exclude_if=lambda v: not v,
        description="Angled parking: degrees the stall's sides lean from square (absent if square)",
    )


class SchematicOut(CamelModel):
    width: float
    height: float
    north_deg: float | None = Field(
        default=None,
        exclude_if=lambda v: v is None,
        description="Which way north is on the map: degrees clockwise from map-up; absent if unset",
    )
    rotation_deg: float | None = Field(
        default=None,
        exclude_if=lambda v: not v,
        description="Map shown turned this many degrees clockwise; absent when shown as laid out",
    )


class LayoutOut(CamelModel):
    version: int
    schematic: SchematicOut
    spaces: list[SchematicSpace]


class ViewpointOut(CamelModel):
    view_id: str
    name: str


class LotDetail(CamelModel):
    lot: LotInfo
    layout: LayoutOut
    viewpoints: list[ViewpointOut]


class ClosureInfo(CamelModel):
    reason: ClosureReason
    ends_at: datetime | None


class OverrideInfo(CamelModel):
    state: SpaceState
    ends_at: datetime | None
    note: str


class SpaceStatusOut(CamelModel):
    space_id: str
    state: SpaceState
    observed_at: datetime | None = Field(description="Capture time of the photo behind this state")
    score: float | None = Field(description="ACPDS occupied score, for tooltips and admin views")
    stale: bool
    source: Literal["camera", "admin", "closure"] | None = Field(
        default=None,
        description="What decided the state: an active closure, an admin override, or the "
        "readings of every viewpoint fused (null when nothing has been seen)",
    )
    views: list[str] = Field(
        default_factory=list, description="Viewpoints whose latest readings agree with the state"
    )
    closure: ClosureInfo | None
    override: OverrideInfo | None = Field(
        default=None, description="The admin override in effect (not while closed)"
    )


class StatusCounts(CamelModel):
    free: int
    occupied: int
    unknown: int
    closed: int


class LotStatusOut(CamelModel):
    lot_id: str
    last_observed_at: datetime | None
    is_stale: bool
    processing: bool = Field(
        description="A snapshot for this lot is QUEUED or PROCESSING (US-11 #5)"
    )
    no_observations: bool = Field(
        description="No space has any observation yet; show 'No observations yet' (US-01 #5)"
    )
    layout_version: int
    spaces: list[SpaceStatusOut]
    counts: StatusCounts


# --- admin uploads ----------------------------------------------------------


class UploadRequest(CamelModel):
    """Accepted types and the 50 MB cap are fixed in the contract (HDD §10); the matching
    settings exist for the presign policy and must agree with these."""

    lot_id: str
    view_id: str
    capture_time: AwareDatetime
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    content_type: Literal["image/jpeg", "image/png"]
    size_bytes: int = Field(gt=0)


class UploadSlot(CamelModel):
    image_id: str
    upload_url: str
    expires_at: datetime


class UploadCompleteResponse(CamelModel):
    image_id: str
    job_status: JobStatusOut


# --- admin snapshots --------------------------------------------------------


class SnapshotOut(CamelModel):
    image_id: str
    lot_id: str
    view_id: str
    capture_time: datetime
    job_status: JobStatusOut
    attempts: int
    finished: bool
    processing_ms: int | None
    model_version: str | None
    error: str | None
    layout_version: int | None
    created_at: datetime
    rescore_of: str | None = Field(
        default=None,
        description="Set on a re-score after a publish: the snapshot whose photo this scores again",
    )


class CarBoxOut(CamelModel):
    cls_name: str = Field(
        description="Detector class, e.g. car, truck, bus, or a non-car class such as cell phone"
    )
    conf: float
    box: list[float] = Field(
        min_length=4, max_length=4, description="[x1, y1, x2, y2] as fractions of the photo size"
    )


class ObservationOut(CamelModel):
    space_id: str
    state: SpaceState
    acpds_score: float | None
    car_overlap: float | None
    in_frame: bool
    polygon: list[tuple[float, float]] | None = Field(
        description="Aligned outline on this photo as [x, y] fractions; null on older observations"
    )


class SnapshotDetail(SnapshotOut):
    observations: list[ObservationOut]
    detections: list[CarBoxOut] = Field(
        description="Every detection on the photo, any class (debug view; only car, truck and bus "
        "count towards car overlap)"
    )
    photo_url: str | None = Field(
        description="Presigned URL for the photo (display copy when available); null when missing"
    )
    width: int | None = Field(
        default=None,
        description="Original photo width in pixels, so overlays align when photoUrl is resized",
    )
    height: int | None = Field(
        default=None,
        description="Original photo height in pixels, so overlays align when photoUrl is resized",
    )
