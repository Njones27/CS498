"""Admin reference photo endpoints (US-08)."""

from __future__ import annotations

import contextlib
import hashlib
import logging
from datetime import timedelta

from fastapi import APIRouter
from parking_core import keys
from parking_core.images import IMMUTABLE_CACHE_CONTROL, make_display_image
from parking_core.interfaces import ObjectStore, Repository
from parking_core.layouts import read_version

from ..deps import AdaptersDep, AdminDep, NowDep, SettingsDep, error
from ..image_size import image_size
from ..reference_schemas import (
    ReferenceCompleteRequest,
    ReferenceCompleteResponse,
    ReferenceImageInfo,
    ReferenceUploadRequest,
    ReferenceUploadSlot,
)
from ..schemas import ErrorResponse
from ..upload_validation import validate_photo_type_and_size

router = APIRouter(prefix="/admin/lots/{lot_id}/views/{view_id}/reference", tags=["admin"])

log = logging.getLogger(__name__)

_AUTH = {401: {"model": ErrorResponse}, 403: {"model": ErrorResponse}}


@router.post(
    "",
    response_model=ReferenceUploadSlot,
    status_code=201,
    responses={
        **_AUTH,
        404: {"model": ErrorResponse},
        422: {
            "model": ErrorResponse,
            "description": "too_large | unsupported_type | validation_error",
        },
    },
    summary="Reserve a reference photo upload slot; returns presigned PUT URL",
)
def request_reference_upload(
    lot_id: str,
    view_id: str,
    body: ReferenceUploadRequest,
    admin: AdminDep,
    adapters: AdaptersDep,
    settings: SettingsDep,
    now: NowDep,
) -> ReferenceUploadSlot:
    repo = adapters.repository
    if repo.get_lot(lot_id) is None:
        raise error(404, "not_found", "Lot not found")
    vp = repo.get_viewpoint(lot_id, view_id)
    if vp is None:
        raise error(404, "not_found", "Viewpoint not found")

    validate_photo_type_and_size(body.content_type, body.size_bytes, settings)

    key = keys.reference_staging_key(lot_id, view_id, body.sha256)
    ttl = settings.upload_url_ttl_seconds
    upload_url = adapters.object_store.presign_put(
        key,
        body.content_type,
        expires_seconds=ttl,
        cache_control=IMMUTABLE_CACHE_CONTROL,
    )
    return ReferenceUploadSlot(upload_url=upload_url, expires_at=now + timedelta(seconds=ttl))


@router.post(
    "/complete",
    response_model=ReferenceCompleteResponse,
    status_code=200,
    responses={
        **_AUTH,
        404: {"model": ErrorResponse},
        409: {
            "model": ErrorResponse,
            "description": (
                "missing_object: file was never uploaded | hash_mismatch | "
                "too_large: the stored file is over the size limit | "
                "unsupported_type: the stored file is not a readable JPEG or PNG"
            ),
        },
    },
    summary="Confirm the reference photo arrived and record its size, read from the file",
)
def complete_reference_upload(
    lot_id: str,
    view_id: str,
    body: ReferenceCompleteRequest,
    admin: AdminDep,
    adapters: AdaptersDep,
    settings: SettingsDep,
    now: NowDep,
) -> ReferenceCompleteResponse:
    repo = adapters.repository
    if repo.get_lot(lot_id) is None:
        raise error(404, "not_found", "Lot not found")
    vp = repo.get_viewpoint(lot_id, view_id)
    if vp is None:
        raise error(404, "not_found", "Viewpoint not found")

    key = keys.reference_image_key(lot_id, view_id, body.sha256)
    staging_key = keys.reference_staging_key(lot_id, view_id, body.sha256)
    store = adapters.object_store
    upload_key = staging_key
    info = store.head(staging_key)
    if info is None:
        upload_key = key
        info = store.head(key)
    if info is None:
        raise error(409, "missing_object", "The photo has not finished uploading")

    # A presigned PUT cannot cap the body, so the reserved size proves nothing: check the stored
    # object before reading it. The whole object is then at most max_upload_bytes.
    def _reject(code: str, message: str) -> None:
        if upload_key != key:
            with contextlib.suppress(Exception):
                store.delete(upload_key)
        raise error(409, code, message)

    if info.size_bytes > settings.max_upload_bytes:
        _reject("too_large", settings.too_large_message)
    media_type = info.content_type.split(";", 1)[0].strip().lower()
    if media_type not in settings.allowed_upload_types:
        _reject("unsupported_type", "Photos must be JPEG or PNG")

    data = store.get(upload_key)
    actual_hash = hashlib.sha256(data).hexdigest()
    if actual_hash != body.sha256:
        _reject("hash_mismatch", "Uploaded file does not match its hash")
    # The outlines and the worker's aligner depend on these, so they come from the file.
    size = image_size(data, media_type)
    if size is None:
        _reject("unsupported_type", "Photos must be JPEG or PNG")
    width, height = size
    if upload_key != key:
        if not store.exists(key):
            store.put(key, data, media_type, cache_control=IMMUTABLE_CACHE_CONTROL)
        with contextlib.suppress(Exception):
            store.delete(upload_key)
    previous_key = vp.reference_image_key

    # Only the photo fields: a draft save running now writes the outlines, and neither write may
    # put back the other's old value. Stalls rejected on the old photo don't apply to this one.
    # A crop carries over only when the admin saved it for future uploads.
    photo_fields: dict[str, object] = {
        "reference_image_key": key,
        "image_width": width,
        "image_height": height,
        "rejected_stalls": [],
    }
    if not vp.keep_crop:
        photo_fields["crop"] = None
    if not repo.update_viewpoint(lot_id, view_id, **photo_fields):
        raise error(404, "not_found", "Viewpoint not found")
    if previous_key is not None and previous_key != key:
        delete_replaced_reference(repo, store, lot_id, previous_key)

    url_key = key
    display = make_display_image(data)
    if display is not None:
        display_key = keys.display_image_key(key)
        try:
            if not store.exists(display_key):
                store.put(
                    display_key,
                    display.data,
                    display.content_type,
                    cache_control=IMMUTABLE_CACHE_CONTROL,
                )
            url_key = display_key
        except Exception:
            log.warning("Could not write display copy for reference photo %s", key, exc_info=True)

    url = store.presign_get(url_key, cache_control=IMMUTABLE_CACHE_CONTROL)
    return ReferenceCompleteResponse(
        view_id=view_id,
        reference_image=ReferenceImageInfo(url=url, width=width, height=height),
    )


def delete_replaced_reference(repo: Repository, store: ObjectStore, lot_id: str, key: str) -> None:
    """Delete the reference photo a new upload replaced, once the new one is stored and the
    viewpoint points at it, so replaced photos do not pile up in the bucket.

    A photo that any published version of the lot names is kept: the worker aligns lot photos
    against the version they were queued with, and restoring a version brings its photos back
    into the draft. Best effort, since the new photo is already in place: a failure is logged
    and the old object is left behind.
    """
    try:
        for version in repo.list_layout_versions(lot_id):
            if any(v.reference_image_key == key for v in read_version(store, version).viewpoints):
                return
        store.delete(key)
        store.delete(keys.display_image_key(key))
    except Exception:
        log.warning("Could not delete replaced reference photo %s", key, exc_info=True)
