"""Admin photo overlay: snapshot detail with outlines, detections and a photo URL,
plus the test-only object route that serves the photo locally."""

from __future__ import annotations

from fastapi.testclient import TestClient
from parking_api.main import create_app
from parking_core.models import CarBox, JobStatus, SpaceObservation, SpaceState
from parking_core.settings import Settings

from .conftest import NOW
from .test_api import upload

BOX = CarBox(cls_name="car", conf=0.88, box=(0.1, 0.2, 0.3, 0.45))
STRAY = CarBox(cls_name="cell phone", conf=0.41, box=(0.7, 0.7, 0.95, 0.99))  # non-car class
POLYGON = [(0.1, 0.2), (0.25, 0.2), (0.25, 0.4), (0.1, 0.4)]


def complete(adapters, image_id: str) -> None:
    """What the worker writes on success, without running it."""
    repo = adapters.repository
    assert repo.transition_job(image_id, {JobStatus.QUEUED}, JobStatus.PROCESSING)
    repo.put_observations(
        [
            SpaceObservation(
                image_id=image_id,
                lot_id="test-lot",
                space_id="A-01",
                state=SpaceState.OCCUPIED,
                acpds_score=0.92,
                car_overlap=0.8,
                capture_time=NOW,
                polygon=POLYGON,
            ),
            SpaceObservation(
                image_id=image_id,
                lot_id="test-lot",
                space_id="A-02",
                state=SpaceState.UNKNOWN,
                acpds_score=0.5,
                car_overlap=0.0,
                capture_time=NOW,
            ),
        ]
    )
    repo.put_detections(image_id, [BOX, STRAY])
    assert repo.transition_job(
        image_id, {JobStatus.PROCESSING}, JobStatus.COMPLETE, finished=True, model_version="fake"
    )


def test_detail_has_outlines_detections_and_photo(client, admin_headers, adapters):
    data = (
        b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
        b"\xff\xc0\x00\x0b\x08\x00\x0a\x00\x0a\x01\x01\x11\x00 a jpeg\xff\xd9"
    )
    image_id = upload(client, admin_headers, data=data)
    assert client.post(f"/admin/uploads/{image_id}/complete", headers=admin_headers).is_success
    complete(adapters, image_id)

    r = client.get(f"/admin/snapshots/{image_id}", headers=admin_headers)
    assert r.status_code == 200
    detail = r.json()
    assert detail["jobStatus"] == "COMPLETE"
    assert detail["detections"] == [
        {"clsName": "car", "conf": 0.88, "box": [0.1, 0.2, 0.3, 0.45]},
        {"clsName": "cell phone", "conf": 0.41, "box": [0.7, 0.7, 0.95, 0.99]},
    ]
    obs = {o["spaceId"]: o for o in detail["observations"]}
    assert obs["A-01"]["polygon"] == [list(p) for p in POLYGON]
    assert "carBoxes" not in obs["A-01"]
    assert obs["A-02"]["polygon"] is None

    photo_url = detail["photoUrl"]
    assert photo_url.startswith("/api/_test/objects/raw/test-lot/V1/")
    photo = client.get(photo_url.removeprefix("/api"))
    assert photo.status_code == 200
    assert photo.content == data
    assert photo.headers["content-type"] == "image/jpeg"
    assert photo.headers["x-content-type-options"] == "nosniff"


def test_detail_without_a_stored_photo_has_no_url(client, admin_headers):
    r = client.post(
        "/admin/uploads",
        json={
            "lotId": "test-lot",
            "viewId": "V1",
            "captureTime": NOW.isoformat(),
            "sha256": "b" * 64,
            "contentType": "image/png",
            "sizeBytes": 10,
        },
        headers=admin_headers,
    )
    image_id = r.json()["imageId"]  # slot issued, nothing PUT yet
    detail = client.get(f"/admin/snapshots/{image_id}", headers=admin_headers).json()
    assert detail["photoUrl"] is None
    assert detail["detections"] == [] and detail["observations"] == []


def test_test_object_route_serves_bytes_and_404s(client, adapters):
    adapters.object_store.put("raw/x/V1/img.png", b"\x89PNG data", "image/png")
    r = client.get("/_test/objects/raw/x/V1/img.png")
    assert r.status_code == 200
    assert r.content == b"\x89PNG data" and r.headers["content-type"] == "image/png"
    r = client.get("/_test/objects/raw/x/V1/missing.png")
    assert r.status_code == 404 and r.json()["error"] == "not_found"


def test_test_object_route_absent_outside_test(adapters):
    adapters.object_store.put("raw/x/V1/img.png", b"data", "image/png")
    s = Settings(app_env="local", _env_file=None)  # type: ignore[call-arg]
    r = TestClient(create_app(s, adapters)).get("/_test/objects/raw/x/V1/img.png")
    assert r.status_code == 404


class BrokenStore:
    """An object store whose S3 calls fail (a storage hiccup)."""

    def __init__(self, inner) -> None:
        self.inner = inner

    def __getattr__(self, name):
        return getattr(self.inner, name)

    def head(self, key: str):
        raise RuntimeError("S3 unavailable")


def test_detail_survives_a_storage_failure(client, admin_headers, adapters, caplog):
    image_id = upload(client, admin_headers)
    adapters.object_store = BrokenStore(adapters.object_store)
    r = client.get(f"/admin/snapshots/{image_id}", headers=admin_headers)
    assert r.status_code == 200
    assert r.json()["photoUrl"] is None
    assert "Photo URL unavailable" in caplog.text


def test_detail_prefers_display_copy_and_returns_original_dimensions(
    client, admin_headers, adapters
):
    import hashlib
    import io

    from parking_core import keys
    from parking_core.models import Cutoffs
    from parking_worker.aligners import IdentityAligner
    from parking_worker.poller import run_once
    from parking_worker.scorers import StubScorer
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (3000, 2000), color=(20, 80, 140)).save(buf, format="JPEG")
    real_bytes = buf.getvalue()
    sha = hashlib.sha256(real_bytes).hexdigest()

    image_id = upload(client, admin_headers, data=real_bytes, sha=sha)
    assert client.post(f"/admin/uploads/{image_id}/complete", headers=admin_headers).is_success
    result = run_once(adapters, IdentityAligner(), StubScorer(), Cutoffs())
    assert result is not None and result.outcome == "completed"

    detail = client.get(f"/admin/snapshots/{image_id}", headers=admin_headers).json()
    snap = adapters.repository.get_snapshot(image_id)
    assert snap is not None
    disp_key = keys.display_image_key(snap.s3_key)
    assert detail["photoUrl"] == f"/api/_test/objects/{disp_key}"
    assert (detail["width"], detail["height"]) == (3000, 2000)

    photo = client.get(detail["photoUrl"].removeprefix("/api"))
    assert photo.status_code == 200
    assert photo.headers["content-type"] == "image/webp"
    assert photo.headers["cache-control"] == "public, max-age=31536000, immutable"
    with Image.open(io.BytesIO(photo.content)) as disp_img:
        assert disp_img.size == (2048, 1365)


def test_detail_falls_back_to_original_when_no_display_copy(client, admin_headers, adapters):
    data = (
        b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
        b"\xff\xc0\x00\x0b\x08\x00\x0a\x00\x0a\x01\x01\x11\x00 old photo\xff\xd9"
    )
    image_id = upload(client, admin_headers, data=data)
    assert client.post(f"/admin/uploads/{image_id}/complete", headers=admin_headers).is_success
    snap = adapters.repository.get_snapshot(image_id)
    assert snap is not None
    # Simulate an older undecodable object already stored so no display copy can be generated.
    adapters.object_store.put(snap.s3_key, b"\xff\xd8\xff\xe0 old photo", "image/jpeg")
    complete(adapters, image_id)

    detail = client.get(f"/admin/snapshots/{image_id}", headers=admin_headers).json()
    assert detail["photoUrl"].startswith("/api/_test/objects/raw/test-lot/V1/")
    assert not detail["photoUrl"].endswith(".display.webp")
    assert detail["width"] is None
    assert detail["height"] is None


def test_detail_lazily_creates_display_copy_and_backfills_dimensions_for_old_snapshot(
    client, admin_headers, adapters
):
    import hashlib
    import io

    from parking_core import keys
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (3000, 2000), color=(40, 100, 160)).save(buf, format="JPEG")
    real_bytes = buf.getvalue()
    sha = hashlib.sha256(real_bytes).hexdigest()

    image_id = upload(client, admin_headers, data=real_bytes, sha=sha)
    assert client.post(f"/admin/uploads/{image_id}/complete", headers=admin_headers).is_success
    complete(adapters, image_id)  # simulates an older snapshot with image_width/height = None

    snap = adapters.repository.get_snapshot(image_id)
    assert snap is not None and snap.image_width is None
    disp_key = keys.display_image_key(snap.s3_key)
    assert not adapters.object_store.exists(disp_key)

    first = client.get(f"/admin/snapshots/{image_id}", headers=admin_headers).json()
    assert first["photoUrl"] == f"/api/_test/objects/{disp_key}"
    assert (first["width"], first["height"]) == (3000, 2000)
    assert adapters.object_store.exists(disp_key)

    # Subsequent requests keep returning the display copy and backfilled original dimensions.
    second = client.get(f"/admin/snapshots/{image_id}", headers=admin_headers).json()
    assert second["photoUrl"] == f"/api/_test/objects/{disp_key}"
    assert (second["width"], second["height"]) == (3000, 2000)


def test_detail_falls_back_to_original_if_display_put_fails(
    client, admin_headers, adapters, monkeypatch
):
    import hashlib
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (3000, 2000), color=(40, 100, 160)).save(buf, format="JPEG")
    real_bytes = buf.getvalue()
    sha = hashlib.sha256(real_bytes).hexdigest()

    image_id = upload(client, admin_headers, data=real_bytes, sha=sha)
    assert client.post(f"/admin/uploads/{image_id}/complete", headers=admin_headers).is_success
    complete(adapters, image_id)

    def broken_put(*args, **kwargs):
        raise RuntimeError("S3 put failed")

    monkeypatch.setattr(adapters.object_store, "put", broken_put)
    detail = client.get(f"/admin/snapshots/{image_id}", headers=admin_headers).json()
    assert detail["photoUrl"].startswith("/api/_test/objects/raw/test-lot/V1/")
    assert not detail["photoUrl"].endswith(".display.webp")
    assert (detail["width"], detail["height"]) == (3000, 2000)


def test_detail_uses_original_for_lifecycle_managed_photos(
    client, admin_headers, adapters, monkeypatch
):
    import hashlib
    import io

    from parking_core.keys import display_image_key
    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (64, 32)).save(buf, format="JPEG")
    data = buf.getvalue()
    image_id = upload(client, admin_headers, data=data, sha=hashlib.sha256(data).hexdigest())
    snapshot = adapters.repository.get_snapshot(image_id)
    assert snapshot is not None
    store = adapters.object_store
    display_key = display_image_key(snapshot.s3_key)
    head = store.head

    def expiring_head(key):
        info = head(key)
        if info is not None and key == snapshot.s3_key:
            info.expires_by_lifecycle = True
        return info

    monkeypatch.setattr(store, "head", expiring_head)
    path = f"/admin/snapshots/{image_id}"
    detail = client.get(path, headers=admin_headers).json()
    assert detail["photoUrl"] == f"/api/_test/objects/{snapshot.s3_key}"
    assert not store.exists(display_key)

    store.put(display_key, b"previous display copy", "image/webp")
    assert client.get(path, headers=admin_headers).json()["photoUrl"] == detail["photoUrl"]
    store.delete(snapshot.s3_key)
    assert client.get(path, headers=admin_headers).json()["photoUrl"] is None
