"""Process one queue message (HDD §4.1-4.2). Pure: reused by the Phase 2 Lambda handler."""

from __future__ import annotations

import logging
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from typing import Literal

from parking_core.errors import NotPublishedError, PermanentJobError
from parking_core.images import image_dimensions
from parking_core.interfaces import Aligner, SpaceScorer
from parking_core.keys import layout_snapshot_key
from parking_core.models import (
    CarBox,
    Cutoffs,
    JobMessage,
    JobStatus,
    Message,
    PublishedLayout,
    Snapshot,
    SpaceObservation,
    SpaceStatus,
    touches_photo_edge,
    utcnow,
)
from parking_core.settings import Adapters
from parking_core.state_rules import decide_state
from pydantic import ValidationError

log = logging.getLogger(__name__)

MAX_ATTEMPTS = 3
EXHAUSTED_ERROR = f"Failed after {MAX_ATTEMPTS} attempts"

Outcome = Literal[
    "completed",
    "skipped",
    "deferred",
    "failed_permanent",
    "failed_retryable",
    "failed_exhausted",
]
"""`skipped`: the job is finished or unknown, message dropped. `deferred`: the job exists but
could not be claimed (not queued yet, or another worker holds it); message left for redelivery."""

# A job may be (re)claimed from these states. FAILED is included only for jobs that
# are not finished (a retryable failure awaiting redelivery); see `_claim`.
_CLAIMABLE = {JobStatus.QUEUED, JobStatus.PROCESSING, JobStatus.FAILED}


@dataclass
class ProcessResult:
    image_id: str | None
    outcome: Outcome
    error: str | None = None
    spaces_written: int = 0
    message_kept: bool = False
    """The job reached this outcome but its message was left on the queue on purpose (see
    `_settle`). The poller simply does not delete it; the Lambda entry point has to say so."""


def process_message(
    msg: Message,
    adapters: Adapters,
    aligner: Aligner,
    scorer: SpaceScorer,
    cutoffs: Cutoffs,
    now: Callable[[], datetime] = utcnow,
) -> ProcessResult:
    repo = adapters.repository
    try:
        image_id = JobMessage.model_validate_json(msg.body).image_id
    except ValueError:
        log.error("Dropping malformed job message: %r", msg.body[:200])
        adapters.queue.delete(msg.receipt)
        return ProcessResult(None, "failed_permanent", "Malformed job message")

    snapshot = repo.get_snapshot(image_id)
    if (
        snapshot is not None
        and snapshot.job_status is JobStatus.COMPLETE
        and snapshot.results_pending
    ):
        return _publish_results(msg, adapters, snapshot)
    if snapshot is None or snapshot.finished:
        adapters.queue.delete(msg.receipt)
        return ProcessResult(image_id, "skipped")

    claim = uuid.uuid4().hex
    if not repo.transition_job(
        image_id,
        _CLAIMABLE,
        JobStatus.PROCESSING,
        require_unfinished=True,
        claim_token=claim,
        attempts=msg.receive_count,
    ):
        return ProcessResult(image_id, "deferred", message_kept=True)

    def finish(status: JobStatus, **fields: object) -> bool:
        return repo.transition_job(
            image_id, {JobStatus.PROCESSING}, status, expected_claim=claim, **fields
        )

    started = time.monotonic()
    try:
        observations, layout_version, detections, image_size_px = _run(
            snapshot, claim, adapters, aligner, scorer, cutoffs
        )
        if not repo.put_claimed_score_debug(image_id, claim, observations, detections):
            kept = not _settle(adapters, msg, image_id, False)
            return ProcessResult(image_id, "deferred" if kept else "skipped", message_kept=kept)
        size_fields = (
            {"image_width": image_size_px[0], "image_height": image_size_px[1]}
            if image_size_px is not None
            else {}
        )
        if not finish(
            JobStatus.COMPLETE,
            finished=True,
            results_pending=True,
            error=None,
            completed_at=now(),
            processing_ms=int((time.monotonic() - started) * 1000),
            model_version=scorer.model_version,
            layout_version=layout_version,
            **size_fields,
        ):
            kept = not _settle(adapters, msg, image_id, False)
            return ProcessResult(image_id, "deferred" if kept else "skipped", message_kept=kept)
    except PermanentJobError as exc:
        log.warning("Job %s failed permanently: %s", image_id, exc)
        moved = finish(JobStatus.FAILED, finished=True, error=str(exc), completed_at=now())
        kept = not _settle(adapters, msg, image_id, moved)
        return ProcessResult(image_id, "failed_permanent", str(exc), message_kept=kept)
    except Exception as exc:
        if msg.receive_count >= MAX_ATTEMPTS:
            log.exception("Job %s exhausted retries; last error: %s", image_id, exc)
            moved = finish(
                JobStatus.FAILED, finished=True, error=EXHAUSTED_ERROR, completed_at=now()
            )
            kept = not _settle(adapters, msg, image_id, moved)
            return ProcessResult(image_id, "failed_exhausted", EXHAUSTED_ERROR, message_kept=kept)
        log.warning("Job %s attempt %d failed, will retry: %s", image_id, msg.receive_count, exc)
        moved = finish(JobStatus.FAILED, finished=False, error=str(exc))
        kept = moved or not _settle(adapters, msg, image_id, False)
        return ProcessResult(
            image_id, "failed_retryable" if kept else "skipped", str(exc), message_kept=kept
        )

    completed = snapshot.model_copy(
        update={
            "claim_token": claim,
            "layout_version": layout_version,
        }
    )
    return _publish_results(msg, adapters, completed, observations)


def _publish_results(
    msg: Message,
    adapters: Adapters,
    snapshot: Snapshot,
    observations: list[SpaceObservation] | None = None,
) -> ProcessResult:
    """Publish status after completion. Redelivery resumes a partial publication."""
    repo = adapters.repository
    image_id = snapshot.image_id
    try:
        if observations is None:
            observations = [
                o for o in repo.list_observations(image_id) if o.claim_token == snapshot.claim_token
            ]
        for o in observations:
            repo.update_status_if_newer(
                SpaceStatus(
                    lot_id=snapshot.lot_id,
                    space_id=o.space_id,
                    state=o.state,
                    confidence=o.acpds_score,
                    observed_at=o.capture_time,
                    source_image_id=image_id,
                    view_id=snapshot.view_id,
                    layout_version=snapshot.layout_version,
                )
            )
        repo.transition_job(
            image_id,
            {JobStatus.COMPLETE},
            JobStatus.COMPLETE,
            expected_claim=snapshot.claim_token,
            results_pending=False,
        )
    except Exception as exc:
        log.exception("Could not publish completed job %s; will retry status writes", image_id)
        return ProcessResult(image_id, "failed_retryable", str(exc), message_kept=True)
    adapters.queue.delete(msg.receipt)
    return ProcessResult(image_id, "completed", spaces_written=len(observations))


def _settle(adapters: Adapters, msg: Message, image_id: str, transitioned: bool) -> bool:
    """Delete the message once the job is finished. If our final transition lost a race,
    re-read the job and keep the message unless someone else finished it.
    True when the message was deleted."""
    if not transitioned:
        snapshot = adapters.repository.get_snapshot(image_id)
        if snapshot is not None and (not snapshot.finished or snapshot.results_pending):
            return False
    adapters.queue.delete(msg.receipt)
    return True


def _run(
    snapshot: Snapshot,
    claim: str,
    adapters: Adapters,
    aligner: Aligner,
    scorer: SpaceScorer,
    cutoffs: Cutoffs,
) -> tuple[list[SpaceObservation], int, list[CarBox], tuple[int, int] | None]:
    """Score the photo without writing state before the attempt is committed."""
    repo = adapters.repository
    if repo.get_lot(snapshot.lot_id) is None:
        raise PermanentJobError("Lot not found")
    layout = _load_layout(adapters, snapshot)

    viewpoint = layout.viewpoint(snapshot.view_id)
    if viewpoint is None:
        raise PermanentJobError("Unknown viewpoint")

    try:
        image = adapters.object_store.get(snapshot.s3_key)
    except KeyError as exc:
        raise PermanentJobError("Photo missing from storage") from exc

    # Worker is S3 read-only; record upright original dimensions from headers only, and let the
    # API create the browser-sized display copy lazily when the snapshot is viewed.
    image_size_px = image_dimensions(image)

    outlines = aligner.align(image, viewpoint)  # AlignmentError is a PermanentJobError
    # A stall the reference photo cuts off is outlined only up to the border: never wholly in
    # view, whatever the aligner says, so it is never called Free on the part we can see.
    cut_off = {sid for sid, poly in viewpoint.outlines.items() if touches_photo_edge(poly)}
    outlines = [
        o.model_copy(update={"in_frame": False}) if o.space_id in cut_off else o for o in outlines
    ]
    in_view = set(viewpoint.outlines)
    scores = [
        s.model_copy(update={"in_frame": False}) if s.space_id in cut_off else s
        for s in scorer.score(image, outlines)
        if s.space_id in in_view
    ]  # enforced on the scores too, whatever the scorer reports
    outline_by_id = {o.space_id: o for o in outlines}

    observations: list[SpaceObservation] = []
    for score in scores:
        state = decide_state(score.acpds_score, score.car_overlap, score.in_frame, cutoffs)
        outline = outline_by_id.get(score.space_id)
        observations.append(
            SpaceObservation(
                image_id=snapshot.image_id,
                lot_id=snapshot.lot_id,
                space_id=score.space_id,
                state=state,
                acpds_score=score.acpds_score,
                car_overlap=score.car_overlap,
                in_frame=score.in_frame,
                capture_time=snapshot.capture_time,
                polygon=outline.polygon if outline else None,
                claim_token=claim,
            )
        )
    return observations, layout.version, list(scorer.last_detections), image_size_px


def _load_layout(adapters: Adapters, snapshot: Snapshot) -> PublishedLayout:
    """The layout pinned on the snapshot (a retry keeps its version), else the current one.

    A stored layout that fails validation (e.g. a corner saved as null) is permanent:
    every retry would read the same bytes."""
    try:
        if snapshot.layout_version is not None:
            key = layout_snapshot_key(snapshot.lot_id, snapshot.layout_version)
            if adapters.object_store.exists(key):
                return PublishedLayout.model_validate_json(adapters.object_store.get(key))
        layout = adapters.repository.get_published_layout(snapshot.lot_id)
    except NotPublishedError:
        layout = None
    except ValidationError as exc:
        raise PermanentJobError("Published layout is invalid") from exc
    if layout is None:
        raise PermanentJobError("Lot has no published layout")
    return layout
