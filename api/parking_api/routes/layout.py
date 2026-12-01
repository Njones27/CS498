"""Admin draft layout: load and save the editable copy of a lot's layout (brief §4.1)."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter
from parking_core import keys
from parking_core.images import IMMUTABLE_CACHE_CONTROL
from parking_core.interfaces import ObjectStore
from parking_core.layouts import (
    SnapshotMissingError,
    StaleRevisionError,
    ValidationFailedError,
    ValidationReport,
    current_published,
    list_versions,
    load_draft,
    publish_draft,
    published_space_ids,
    restore_version,
    validate_draft,
)
from parking_core.models import (
    DraftContents,
    DraftMeta,
    LayoutVersion,
    Lot,
    OutlineReview,
    ParkingSpace,
    Rect,
    Schematic,
    Viewpoint,
)

from ..deps import AdaptersDep, AdminDep, NowDep, error
from ..jobs import rescore_latest
from ..layout_schemas import (
    DraftErrorResponse,
    DraftLayout,
    DraftLayoutUpdate,
    DraftRect,
    DraftSchematic,
    DraftSpace,
    DraftViewpoint,
    LayoutVersionOut,
    OutlineReviewOut,
    PublishRequest,
    ReferenceImageOut,
    StaleRevisionResponse,
    ValidationFailedResponse,
)
from ..schemas import ErrorResponse

router = APIRouter(prefix="/admin/lots/{lot_id}/layout", tags=["admin"])

_AUTH = {401: {"model": ErrorResponse}, 403: {"model": ErrorResponse}}

STALE_MESSAGE = "This draft changed in another window. Reload to see the latest."
VALIDATION_FAILED_MESSAGE = "Fix the errors in the validation report before publishing."
SNAPSHOT_MISSING_MESSAGE = (
    "A published version of this lot is missing from storage, so the draft can't be changed "
    "safely. Ask an operator to restore it."
)


def _space_out(s: ParkingSpace) -> DraftSpace:
    return DraftSpace(
        space_id=s.space_id,
        label=s.label,
        type=s.space_type,
        rect=DraftRect(x=s.rect.x, y=s.rect.y, w=s.rect.w, h=s.rect.h),
        retired=s.retired,
        skew_deg=s.skew_deg or None,
        unsynced=s.unsynced,
    )


def _viewpoint_out(v: Viewpoint, store: ObjectStore) -> DraftViewpoint:
    reference = None
    if v.reference_image_key is not None:
        display_key = keys.display_image_key(v.reference_image_key)
        try:
            photo_key = display_key if store.exists(display_key) else v.reference_image_key
        except Exception:
            photo_key = v.reference_image_key
        reference = ReferenceImageOut(
            url=store.presign_get(photo_key, cache_control=IMMUTABLE_CACHE_CONTROL),
            width=v.image_width,
            height=v.image_height,
        )
    return DraftViewpoint(
        view_id=v.view_id,
        name=v.name,
        reference_image=reference,
        outlines={sid: list(poly) for sid, poly in v.outlines.items()},
        outline_review={
            sid: OutlineReviewOut(
                source=r.source, status=r.status, evidence=r.evidence, new_space=r.new_space
            )
            for sid, r in v.outline_review.items()
        },
        rejected_stalls=[list(poly) for poly in v.rejected_stalls],
        crop=v.crop,
        keep_crop=v.keep_crop,
    )


def draft_out(
    meta: DraftMeta, spaces: list[ParkingSpace], views: list[Viewpoint], store: ObjectStore
) -> DraftLayout:
    """Spaces and viewpoints sorted by id, so every adapter returns the same order."""
    return DraftLayout(
        lot_id=meta.lot_id,
        revision=meta.revision,
        based_on_version=meta.based_on_version,
        updated_at=meta.updated_at,
        updated_by=meta.updated_by,
        schematic=DraftSchematic(
            width=meta.schematic.width,
            height=meta.schematic.height,
            north_deg=meta.schematic.north_deg,
            rotation_deg=meta.schematic.rotation_deg,
        ),
        spaces=[_space_out(s) for s in sorted(spaces, key=lambda s: s.space_id)],
        viewpoints=[_viewpoint_out(v, store) for v in sorted(views, key=lambda v: v.view_id)],
    )


def _require_lot(adapters: AdaptersDep, lot_id: str) -> Lot:
    lot = adapters.repository.get_lot(lot_id)
    if lot is None:
        raise error(404, "not_found", "Lot not found")
    return lot


def _load_admin_draft(adapters, lot_id, now):
    try:
        return load_draft(adapters.repository, _require_lot(adapters, lot_id), now)
    except SnapshotMissingError:
        raise error(500, "snapshot_missing", SNAPSHOT_MISSING_MESSAGE) from None
    except StaleRevisionError:
        raise error(409, "stale_revision", STALE_MESSAGE) from None


@router.get(
    "/draft",
    response_model=DraftLayout,
    responses={
        **_AUTH,
        404: {"model": ErrorResponse},
        409: {"model": StaleRevisionResponse},
        500: {"model": ErrorResponse, "description": "snapshot_missing"},
    },
    summary="The lot's editable draft layout",
)
def get_draft(lot_id: str, admin: AdminDep, adapters: AdaptersDep, now: NowDep) -> DraftLayout:
    draft = _load_admin_draft(adapters, lot_id, now)
    return draft_out(draft.meta, draft.spaces, draft.viewpoints, adapters.object_store)


@router.put(
    "/draft",
    response_model=DraftLayout,
    responses={
        **_AUTH,
        404: {"model": ErrorResponse},
        409: {"model": ErrorResponse, "description": "stale_revision"},
        422: {
            "model": DraftErrorResponse,
            "description": "cannot_delete_published_space or validation_error",
        },
        500: {"model": ErrorResponse, "description": "snapshot_missing"},
    },
    summary="Save the draft layout; drivers see nothing until it is published",
)
def put_draft(
    lot_id: str, body: DraftLayoutUpdate, admin: AdminDep, adapters: AdaptersDep, now: NowDep
) -> DraftLayout:
    repo, store = adapters.repository, adapters.object_store
    for _ in range(5):
        draft = _load_admin_draft(adapters, lot_id, now)
        meta = draft.meta
        if body.revision != meta.revision:
            raise error(409, "stale_revision", STALE_MESSAGE)

        stored_spaces = {s.space_id for s in draft.spaces}
        removed = stored_spaces - {s.space_id for s in body.spaces}
        try:
            locked = sorted(removed & published_space_ids(repo, store, lot_id)) if removed else []
        except SnapshotMissingError:
            raise error(500, "snapshot_missing", SNAPSHOT_MISSING_MESSAGE) from None
        if locked:
            raise error(
                422,
                "cannot_delete_published_space",
                f"Published spaces can't be deleted. Retire them instead: {', '.join(locked)}",
                spaceIds=locked,
            )
        stored_views = {v.view_id: v for v in draft.viewpoints}
        missing_views = sorted(set(stored_views) - {v.view_id for v in body.viewpoints})
        if missing_views:
            raise error(
                422, "validation_error", f"Viewpoints can't be removed: {', '.join(missing_views)}"
            )

        saved = _saved_meta(meta, body.schematic, admin.email, now)
        spaces = [
            ParkingSpace(
                lot_id=lot_id,
                space_id=s.space_id,
                label=s.label,
                space_type=s.type,
                rect=Rect(x=s.rect.x, y=s.rect.y, w=s.rect.w, h=s.rect.h),
                retired=s.retired,
                skew_deg=s.skew_deg or None,
                unsynced=s.unsynced,
            )
            for s in body.spaces
        ]
        viewpoints = []
        for v in body.viewpoints:
            edits = {
                "name": v.name,
                "outlines": v.outlines,
                "outline_review": {
                    sid: OutlineReview(
                        source=r.source, status=r.status, evidence=r.evidence, new_space=r.new_space
                    )
                    for sid, r in v.outline_review.items()
                },
            }
            # A client that doesn't send the list (an editor tab from before it existed) keeps it.
            if "rejected_stalls" in v.model_fields_set:
                edits["rejected_stalls"] = v.rejected_stalls
            for name in ("crop", "keep_crop"):
                if name in v.model_fields_set:
                    edits[name] = getattr(v, name)
            current = stored_views.get(v.view_id)
            fields = (
                current.model_dump(by_alias=False)
                if current
                else {"lot_id": lot_id, "view_id": v.view_id}
            )
            viewpoints.append(Viewpoint.model_validate(fields | edits))
        if repo.replace_draft(saved, DraftContents(spaces=spaces, viewpoints=viewpoints), meta):
            return draft_out(saved, spaces, viewpoints, store)
    raise error(409, "stale_revision", STALE_MESSAGE)


def _saved_meta(meta: DraftMeta, schematic: DraftSchematic, email: str, now: datetime) -> DraftMeta:
    return meta.model_copy(
        update={
            "revision": meta.revision + 1,
            "schematic": Schematic(
                width=schematic.width,
                height=schematic.height,
                north_deg=schematic.north_deg,
                rotation_deg=schematic.rotation_deg,
            ),
            "updated_at": now,
            "updated_by": email,
        }
    )


def _version_out(v: LayoutVersion) -> LayoutVersionOut:
    return LayoutVersionOut(
        version=v.version, published_by=v.published_by, published_at=v.published_at
    )


@router.post(
    "/draft/validate",
    response_model=ValidationReport,
    responses={
        **_AUTH,
        404: {"model": ErrorResponse},
        409: {"model": StaleRevisionResponse},
        500: {"model": ErrorResponse, "description": "snapshot_missing"},
    },
    summary="Check the saved draft for errors and warnings, compared with the published layout",
)
def validate(lot_id: str, admin: AdminDep, adapters: AdaptersDep, now: NowDep) -> ValidationReport:
    repo = adapters.repository
    draft = _load_admin_draft(adapters, lot_id, now)
    try:
        return validate_draft(draft, current_published(repo, lot_id))
    except SnapshotMissingError:
        raise error(500, "snapshot_missing", SNAPSHOT_MISSING_MESSAGE) from None


@router.post(
    "/publish",
    status_code=201,
    response_model=LayoutVersionOut,
    responses={
        **_AUTH,
        404: {"model": ErrorResponse},
        409: {
            "model": ValidationFailedResponse | StaleRevisionResponse,
            "description": "validation_failed (with the report) or stale_revision",
        },
        500: {"model": ErrorResponse, "description": "snapshot_missing"},
    },
    summary="Validate the saved draft and publish it as the next version",
)
def publish(
    lot_id: str, body: PublishRequest, admin: AdminDep, adapters: AdaptersDep, now: NowDep
) -> LayoutVersionOut:
    lot = _require_lot(adapters, lot_id)
    try:
        version = publish_draft(
            adapters.repository, adapters.object_store, lot, body.revision, admin.email, now
        )
    except SnapshotMissingError:
        raise error(500, "snapshot_missing", SNAPSHOT_MISSING_MESSAGE) from None
    except StaleRevisionError:
        raise error(409, "stale_revision", STALE_MESSAGE) from None
    except ValidationFailedError as exc:
        raise error(
            409,
            "validation_failed",
            VALIDATION_FAILED_MESSAGE,
            report=exc.report.model_dump(mode="json"),
        ) from None
    # Spaces new in this version get a state from the latest photo, without another upload.
    rescoring = rescore_latest(adapters, lot_id, version.version, admin.email, now)
    return _version_out(version).model_copy(update={"rescoring": rescoring or []})


@router.get(
    "/versions",
    response_model=list[LayoutVersionOut],
    responses={**_AUTH, 404: {"model": ErrorResponse}},
    summary="Published versions, newest first",
)
def versions(lot_id: str, admin: AdminDep, adapters: AdaptersDep) -> list[LayoutVersionOut]:
    _require_lot(adapters, lot_id)
    return [_version_out(v) for v in list_versions(adapters.repository, lot_id)]


@router.post(
    "/versions/{version}/restore",
    response_model=DraftLayout,
    responses={
        **_AUTH,
        404: {"model": ErrorResponse},
        409: {"model": ErrorResponse, "description": "stale_revision"},
        500: {"model": ErrorResponse, "description": "snapshot_missing"},
    },
    summary="Replace the draft with a published version's contents; publish to make it live",
)
def restore(
    lot_id: str, version: int, admin: AdminDep, adapters: AdaptersDep, now: NowDep
) -> DraftLayout:
    repo, store = adapters.repository, adapters.object_store
    lot = _require_lot(adapters, lot_id)
    try:
        draft = restore_version(repo, store, lot, version, admin.email, now)
    except SnapshotMissingError:
        raise error(500, "snapshot_missing", SNAPSHOT_MISSING_MESSAGE) from None
    except LookupError:
        raise error(404, "not_found", "Version not found") from None
    except StaleRevisionError:
        raise error(409, "stale_revision", STALE_MESSAGE) from None
    return draft_out(draft.meta, draft.spaces, draft.viewpoints, store)
