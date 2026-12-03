"""Admin snapshot list, detail and retry (US-06)."""

from __future__ import annotations

import logging
from datetime import datetime

from fastapi import APIRouter, Query
from parking_core import keys
from parking_core.images import IMMUTABLE_CACHE_CONTROL, make_display_image
from parking_core.models import CarBox, JobStatus, Snapshot, effective_status
from parking_core.settings import Adapters, Settings

from ..deps import AdaptersDep, AdminDep, NowDep, SettingsDep, error
from ..jobs import enqueue_job
from ..schemas import CarBoxOut, ErrorResponse, ObservationOut, SnapshotDetail, SnapshotOut

router = APIRouter(prefix="/admin/snapshots", tags=["admin"])
log = logging.getLogger(__name__)


def snapshot_out(s: Snapshot, now: datetime) -> dict[str, object]:
    return {
        "image_id": s.image_id,
        "lot_id": s.lot_id,
        "view_id": s.view_id,
        "capture_time": s.capture_time,
        "job_status": effective_status(s, now),
        "attempts": s.attempts,
        "finished": s.finished,
        "processing_ms": s.processing_ms,
        "model_version": s.model_version,
        "error": s.error,
        "layout_version": s.layout_version,
        "created_at": s.created_at,
        "rescore_of": s.rescore_of,
    }


@router.get(
    "",
    response_model=list[SnapshotOut],
    responses={
        401: {"model": ErrorResponse},
        403: {"model": ErrorResponse},
        404: {"model": ErrorResponse},
    },
    summary="Recent snapshots for a lot, newest capture first",
)
def list_snapshots(
    admin: AdminDep,
    adapters: AdaptersDep,
    now: NowDep,
    lot_id: str = Query(alias="lotId"),
    limit: int = Query(50, ge=1, le=200),
) -> list[SnapshotOut]:
    repo = adapters.repository
    if repo.get_lot(lot_id) is None:
        raise error(404, "not_found", "Lot not found")
    snaps = repo.list_snapshots(lot_id, limit=limit)
    snaps.sort(key=lambda s: s.capture_time, reverse=True)
    return [SnapshotOut(**snapshot_out(s, now)) for s in snaps]


@router.get(
    "/{image_id}",
    response_model=SnapshotDetail,
    responses={
        401: {"model": ErrorResponse},
        403: {"model": ErrorResponse},
        404: {"model": ErrorResponse},
    },
    summary="One snapshot with its observations, car detections and a photo URL",
)
def get_snapshot(
    image_id: str,
    admin: AdminDep,
    adapters: AdaptersDep,
    settings: SettingsDep,
    now: NowDep,
) -> SnapshotDetail:
    repo = adapters.repository
    snap = repo.get_snapshot(image_id)
    if snap is None:
        raise error(404, "not_found", "Snapshot not found")
    observations = [
        ObservationOut(
            space_id=o.space_id,
            state=o.state,
            acpds_score=o.acpds_score,
            car_overlap=o.car_overlap,
            in_frame=o.in_frame,
            polygon=o.polygon,
        )
        for o in repo.list_observations(image_id)
        if snap.claim_token is None or o.claim_token == snap.claim_token
    ]
    url, width, height = snapshot_photo(adapters, settings, snap)
    return SnapshotDetail(
        **snapshot_out(snap, now),
        observations=observations,
        detections=[car_box_out(b) for b in repo.get_detections(image_id)],
        photo_url=url,
        width=width,
        height=height,
    )


def snapshot_photo(
    adapters: Adapters, settings: Settings, snap: Snapshot
) -> tuple[str | None, int | None, int | None]:
    """Presigned GET for the display-size photo (creating it lazily on first view when the
    original is decodable) and the original pixel dimensions, or (None, ...) when unavailable."""
    store = adapters.object_store
    width, height = snap.image_width, snap.image_height
    try:
        info = store.head(snap.s3_key)
        if info is None:
            return None, width, height
        if info.expires_by_lifecycle:
            # S3 ages objects independently. A copy made on first view would outlive its source.
            return store.presign_get(snap.s3_key, cache_control="private, no-store"), width, height

        display_key = keys.display_image_key(snap.s3_key)
        if store.exists(display_key):
            return (
                store.presign_get(display_key, cache_control=IMMUTABLE_CACHE_CONTROL),
                width,
                height,
            )
        if info.size_bytes <= settings.max_upload_bytes:
            display = make_display_image(store.get(snap.s3_key))
            if display is not None:
                if width is None or height is None:
                    width, height = display.original_width, display.original_height
                    try:
                        adapters.repository.transition_job(
                            snap.image_id,
                            {snap.job_status},
                            snap.job_status,
                            image_width=width,
                            image_height=height,
                        )
                    except Exception:
                        log.warning(
                            "Could not persist dimensions for snapshot %s",
                            snap.image_id,
                            exc_info=True,
                        )
                try:
                    store.put(
                        display_key,
                        display.data,
                        display.content_type,
                        cache_control=IMMUTABLE_CACHE_CONTROL,
                    )
                    return (
                        store.presign_get(display_key, cache_control=IMMUTABLE_CACHE_CONTROL),
                        width,
                        height,
                    )
                except Exception:
                    log.warning(
                        "Could not write display copy for snapshot %s",
                        snap.image_id,
                        exc_info=True,
                    )
        return store.presign_get(snap.s3_key, cache_control=IMMUTABLE_CACHE_CONTROL), width, height
    except Exception:
        log.warning("Photo URL unavailable for snapshot %s", snap.image_id, exc_info=True)
        return None, width, height


def car_box_out(box: CarBox) -> CarBoxOut:
    return CarBoxOut(cls_name=box.cls_name, conf=box.conf, box=list(box.box))


@router.post(
    "/{image_id}/retry",
    response_model=SnapshotOut,
    responses={
        401: {"model": ErrorResponse},
        403: {"model": ErrorResponse},
        404: {"model": ErrorResponse},
        409: {
            "model": ErrorResponse,
            "description": "not_retryable: job not finished or not FAILED",
        },
    },
    summary="Requeue a finished, failed job",
)
def retry_snapshot(
    image_id: str, admin: AdminDep, adapters: AdaptersDep, now: NowDep
) -> SnapshotOut:
    repo = adapters.repository
    snap = repo.get_snapshot(image_id)
    if snap is None:
        raise error(404, "not_found", "Snapshot not found")
    not_retryable = error(409, "not_retryable", "Only finished, failed jobs can be retried")
    if not (snap.finished and snap.job_status is JobStatus.FAILED):
        raise not_retryable
    moved = repo.transition_job(
        image_id,
        {JobStatus.FAILED},
        JobStatus.QUEUED,
        finished=False,
        attempts=0,
        error=None,
        queued_at=now,
    )
    if not moved:
        raise not_retryable
    enqueue_job(adapters, image_id)
    updated = repo.get_snapshot(image_id)
    assert updated is not None
    return SnapshotOut(**snapshot_out(updated, now))
