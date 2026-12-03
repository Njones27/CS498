"""Publishing re-scores the latest photo against the new version (HDD §4.6): spaces new in the
layout get a state without another upload, and the original snapshot keeps its version."""

from __future__ import annotations

from parking_api.jobs import rescore_latest
from parking_core.models import JobStatus

from .conftest import NOW
from .test_layout import (
    LAYOUT,
    NEW_SPACE,
    add_new_space,
    edit,
    publish_ok,
    run_worker,
    upload_photo,
)


def status_of(client, space_id: str) -> dict | None:
    body = client.get("/lots/test-lot/status").json()
    return next((s for s in body["spaces"] if s["spaceId"] == space_id), None)


def queued(adapters) -> list:
    return [
        s
        for s in adapters.repository.list_snapshots("test-lot")
        if s.job_status is JobStatus.QUEUED
    ]


def test_publish_rescores_the_latest_photo_for_new_spaces(
    client, admin_headers, adapters, settings
):
    original = upload_photo(client, admin_headers, 1)
    assert run_worker(adapters, settings).outcome == "completed"
    v_before = adapters.repository.get_snapshot(original).layout_version
    assert status_of(client, NEW_SPACE["spaceId"]) is None  # not in the layout yet

    edit(client, admin_headers, add_new_space)
    published = publish_ok(client, admin_headers)
    version = published["version"]

    (rescore,) = queued(adapters)
    assert rescore.rescore_of == original and rescore.layout_version == version
    # The admin's page follows the re-score by the ids publish returns.
    assert published["rescoring"] == [rescore.image_id]
    snap = adapters.repository.get_snapshot(original)
    assert (rescore.s3_key, rescore.sha256, rescore.capture_time) == (
        snap.s3_key,
        snap.sha256,
        snap.capture_time,
    )
    assert run_worker(adapters, settings).outcome == "completed"

    new = status_of(client, NEW_SPACE["spaceId"])
    assert new is not None and new["state"] in {"FREE", "OCCUPIED"}
    assert adapters.repository.get_snapshot(original).layout_version == v_before  # US-09 #5
    listed = client.get("/admin/snapshots?lotId=test-lot", headers=admin_headers).json()
    assert {s["rescoreOf"] for s in listed} == {None, original}


def test_rescore_updates_spaces_scored_before(client, admin_headers, adapters, settings):
    upload_photo(client, admin_headers, 1)
    run_worker(adapters, settings)
    publish_ok(client, admin_headers)
    (rescore,) = queued(adapters)
    run_worker(adapters, settings)
    statuses = adapters.repository.get_statuses("test-lot")
    assert statuses and all(s.source_image_id == rescore.image_id for s in statuses)


def test_publish_with_no_processed_photo_queues_nothing(client, admin_headers, adapters):
    upload_photo(client, admin_headers, 1)  # queued, never processed
    before = len(queued(adapters))
    publish_ok(client, admin_headers)
    assert len(queued(adapters)) == before


def test_no_second_rescore_for_the_same_version(client, admin_headers, adapters, settings):
    upload_photo(client, admin_headers, 1)
    run_worker(adapters, settings)
    publish_ok(client, admin_headers)
    run_worker(adapters, settings)
    version = adapters.repository.get_lot("test-lot").current_layout_version
    assert rescore_latest(adapters, "test-lot", version, "a@x.edu", NOW) == []


def test_a_failing_rescore_never_fails_the_publish(
    client, admin_headers, adapters, settings, monkeypatch
):
    upload_photo(client, admin_headers, 1)
    run_worker(adapters, settings)

    def broken(*args, **kwargs):
        raise RuntimeError("queue down")

    monkeypatch.setattr(adapters.queue, "send", broken)
    r = client.post(
        f"{LAYOUT}/publish",
        json={"revision": edit(client, admin_headers, lambda b: None)["revision"]},
        headers=admin_headers,
    )
    assert r.status_code == 201, r.text


def test_rescore_latest_finds_viewpoint_past_50_snapshots_and_handles_partial_failure(
    client, admin_headers, adapters, settings
):
    from datetime import timedelta

    from parking_core.models import Snapshot

    upload_photo(client, admin_headers, 1, view_id="V2")
    assert run_worker(adapters, settings).outcome == "completed"

    # Add 55 newer snapshots for V1 so V2 falls outside the default limit=50 window.
    for i in range(55):
        adapters.repository.put_snapshot(
            Snapshot(
                image_id=f"newer-v1-{i}",
                lot_id="test-lot",
                view_id="V1",
                capture_time=NOW + timedelta(minutes=1, seconds=i),
                sha256=f"{i:064x}",
                s3_key=f"raw/test-lot/V1/{i}.jpg",
                content_type="image/jpeg",
                size_bytes=100,
                uploaded_by="a@x.edu",
                created_at=NOW,
                job_status=JobStatus.COMPLETE if i == 54 else JobStatus.FAILED,
                finished=True,
            )
        )

    # Fail queue send once (for V2) while letting V1 enqueue cleanly.
    calls = {"n": 0}
    orig_send = adapters.queue.send

    def fail_first(body: str) -> None:
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("transient queue error")
        orig_send(body)

    adapters.queue.send = fail_first
    try:
        rescoring = rescore_latest(adapters, "test-lot", 99, "a@x.edu", NOW)
    finally:
        adapters.queue.send = orig_send
    assert len(rescoring) == 1
