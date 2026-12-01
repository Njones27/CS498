"""The small interfaces that make local and cloud interchangeable (HDD §3.2).

Every implementation lives in `parking_core.adapters`. Application code (API, worker,
seed) depends only on these Protocols and gets concrete objects from
`parking_core.settings.build_adapters`.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime
from typing import Protocol

from .models import (
    AlignedOutline,
    CarBox,
    ClaimResult,
    Closure,
    Crop,
    DraftContents,
    DraftMeta,
    JobStatus,
    LayoutVersion,
    Lot,
    LotState,
    Message,
    ObjectInfo,
    ParkingSpace,
    Principal,
    ProposalRun,
    ProposalStatus,
    ProposedStall,
    PublishedLayout,
    Snapshot,
    SpaceObservation,
    SpaceScore,
    SpaceStatus,
    StateOverride,
    Viewpoint,
)


class ObjectStore(Protocol):
    def put(
        self, key: str, data: bytes, content_type: str, cache_control: str | None = None
    ) -> None: ...
    def get(self, key: str) -> bytes: ...
    def exists(self, key: str) -> bool: ...
    def head(self, key: str) -> ObjectInfo | None:
        """Size and content type of the stored object; None if it does not exist."""
        ...

    def presign_put(
        self,
        key: str,
        content_type: str,
        expires_seconds: int = 300,
        cache_control: str | None = None,
    ) -> str:
        """URL the *browser* can PUT to. Signed with the public endpoint when configured."""
        ...

    def presign_get(
        self, key: str, expires_seconds: int = 3600, cache_control: str | None = None
    ) -> str: ...

    def delete(self, key: str) -> None:
        """Remove the object. Deleting a key that does not exist is not an error."""
        ...


class JobQueue(Protocol):
    def send(self, body: str) -> None: ...
    def receive(self, max_messages: int = 1, wait_seconds: int = 10) -> list[Message]: ...
    def delete(self, receipt: str) -> None: ...
    def release(self, receipt: str, delay_seconds: int = 0) -> None:
        """Hand a received message back early: it is delivered again after `delay_seconds`
        instead of after the queue's whole visibility timeout."""
        ...


class Repository(Protocol):
    # Lots and layouts
    def put_lot(self, lot: Lot) -> None: ...
    def put_unpublished_lot(self, lot: Lot) -> bool:
        """Set seed metadata only when the lot has no published version."""
        ...

    def put_lot_if_absent(self, lot: Lot) -> bool:
        """Conditional create: writes the lot only if no lot with its id exists yet.
        Returns False, writing nothing, when the id is taken."""
        ...

    def get_lot(self, lot_id: str) -> Lot | None: ...
    def list_lots(self) -> list[Lot]:
        """All lots (published or not). DynamoDB: Query GSI1 with PK = keys.LOTS_INDEX_PK."""
        ...

    def put_spaces(self, spaces: Iterable[ParkingSpace]) -> None: ...
    def list_spaces(self, lot_id: str) -> list[ParkingSpace]: ...
    def put_viewpoint(self, viewpoint: Viewpoint) -> None: ...
    def update_viewpoint(self, lot_id: str, view_id: str, /, **fields: object) -> bool:
        """Set only these fields of an existing viewpoint, leaving the others as stored, so two
        writers of different fields (a draft save and a reference photo upload) cannot undo each
        other. False if the viewpoint does not exist."""
        ...

    def get_viewpoint(self, lot_id: str, view_id: str) -> Viewpoint | None: ...
    def list_viewpoints(self, lot_id: str) -> list[Viewpoint]: ...
    def put_layout_version(self, layout: LayoutVersion) -> None: ...
    def list_layout_versions(self, lot_id: str) -> list[LayoutVersion]: ...
    def get_layout_version(self, lot_id: str, version: int) -> LayoutVersion | None: ...
    def publish_layout(
        self,
        lot_id: str,
        layout: LayoutVersion,
        *,
        expected_draft: DraftMeta | None = None,
        updated_draft: DraftMeta | None = None,
    ) -> None:
        """Write the LayoutVersion item and move currentLayoutVersion in one transaction.
        Raises LookupError if the lot does not exist."""
        ...

    def get_published_layout(
        self, lot_id: str, version: int | None = None
    ) -> PublishedLayout | None:
        """The lot's current layout snapshot from the object store; None if unpublished."""
        ...

    # Snapshots and jobs
    def put_snapshot(self, snapshot: Snapshot) -> None: ...
    def get_snapshot(self, image_id: str) -> Snapshot | None: ...
    def list_snapshots(self, lot_id: str, limit: int = 50) -> list[Snapshot]:
        """Newest capture time first (GSI1)."""
        ...

    def get_latest_snapshot(self, lot_id: str) -> Snapshot | None: ...
    def transition_job(
        self,
        image_id: str,
        from_states: set[JobStatus],
        to_state: JobStatus,
        **fields: object,
    ) -> bool:
        """Conditional update: succeeds only if the job is currently in `from_states`.
        Extra fields (error, attempts, finished, model_version, ...) are written with it."""
        ...

    # Duplicate detection (HDD §4.3)
    def claim_hash(
        self, sha256: str, image_id: str, claimed_at: datetime | None = None
    ) -> ClaimResult:
        """Conditional put on HASH#sha256 (stamped with `claimed_at`, default now).
        On conflict returns the original image id and when it was claimed."""
        ...

    def takeover_hash(
        self,
        sha256: str,
        old_image_id: str,
        new_image_id: str,
        claimed_at: datetime | None = None,
    ) -> bool:
        """Re-point an existing claim; succeeds only if it still points at `old_image_id`."""
        ...

    def release_hash(self, sha256: str, image_id: str) -> bool:
        """Delete the claim; succeeds only if it still points at `image_id`."""
        ...

    # Observations and status
    def put_observations(self, observations: Iterable[SpaceObservation]) -> None: ...
    def list_observations(self, image_id: str) -> list[SpaceObservation]: ...
    def put_detections(self, image_id: str, detections: list[CarBox]) -> None:
        """Store every detection on one photo (overwrites). DynamoDB: one IMG#/DET# item."""
        ...

    def get_detections(self, image_id: str) -> list[CarBox]:
        """The photo's stored detections; [] when none were stored."""
        ...

    def update_status_if_newer(self, status: SpaceStatus) -> bool:
        """Conditional write: only when `status.supersedes` the stored one (HDD §4.1 step 7):
        an older observedAt, or the same one from an older layout version."""
        ...

    def get_statuses(self, lot_id: str) -> list[SpaceStatus]: ...

    # Closures (read side used by status; CRUD arrives in wave 2)
    def put_closure(self, closure: Closure) -> None: ...
    def list_closures(self, lot_id: str) -> list[Closure]: ...

    # Admin state overrides (shown over the cameras; a closure still wins)
    def put_override(self, override: StateOverride) -> None: ...
    def list_overrides(self, lot_id: str) -> list[StateOverride]: ...
    def get_lot_state(self, lot_id: str) -> LotState:
        """Statuses, closures and overrides for a lot, read together in one query."""
        ...

    # Draft layout (US-07 #7). Draft metadata selects one coherent generation.
    def get_draft_meta(self, lot_id: str) -> DraftMeta | None: ...
    def put_draft_meta(self, meta: DraftMeta, expected_revision: int | None) -> bool:
        """Conditional write on `revision`: succeeds only if the stored item's revision equals
        `expected_revision`, or, when that is None, only if no draft meta exists yet."""
        ...

    def get_draft_contents(self, meta: DraftMeta) -> DraftContents: ...
    def replace_draft(
        self, meta: DraftMeta, contents: DraftContents, expected: DraftMeta | None
    ) -> bool:
        """Replace the entire draft only if the expected generation is still current."""
        ...

    def delete_space(self, lot_id: str, space_id: str) -> None:
        """Remove a SPACE# item. Only for never-published spaces; the caller enforces that."""
        ...

    # Layout proposer runs (HDD §4.6): the latest run per viewpoint.
    def put_proposal_run(self, run: ProposalRun) -> None:
        """Store `run` as its viewpoint's latest run, replacing any earlier one."""
        ...

    def replace_proposal_run(self, run: ProposalRun, expected_run_id: str | None) -> bool:
        """Install the queued run only if the current one is still the expected run."""
        ...

    def get_proposal_run(self, lot_id: str, view_id: str) -> ProposalRun | None: ...

    def transition_proposal_run(
        self,
        lot_id: str,
        view_id: str,
        run_id: str,
        from_statuses: Iterable[ProposalStatus],
        to_status: ProposalStatus,
        **fields: object,
    ) -> bool:
        """Conditional update: only if the stored run is `run_id` and its status is one of
        `from_statuses`. `fields` are other `ProposalRun` fields to set. False otherwise
        (no run, a newer run replaced it, or another worker moved it on)."""
        ...


class AuthVerifier(Protocol):
    def verify(self, token: str) -> Principal | None:
        """None for a malformed/invalid token; Principal(expired=True) for an expired one."""
        ...


class Aligner(Protocol):
    def align(self, image: bytes, viewpoint: Viewpoint) -> list[AlignedOutline]:
        """Map the viewpoint's outlines onto this photo. Raises AlignmentError on mismatch."""
        ...


class SpaceScorer(Protocol):
    model_version: str
    last_detections: list[CarBox]
    """Every detection (any class) on the photo passed to the last `score` call, as photo
    fractions. A debug view for the admin overlay: only car classes feed car overlap."""

    def score(self, image: bytes, outlines: list[AlignedOutline]) -> list[SpaceScore]: ...


class LayoutProposer(Protocol):
    """Proposes stall outlines from one photo (HDD §4.6): painted stall lines and parked
    cars, fitted into rows of evenly spaced stalls."""

    model_version: str

    def propose(self, image: bytes, crop: Crop | None = None) -> list[ProposedStall]:
        """Stalls on the photo, looking only inside ``crop`` when given (the part that shows
        the lot); outlines are fractions of the whole photo either way."""
        ...
