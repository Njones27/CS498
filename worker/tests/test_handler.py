from __future__ import annotations

import json
import threading
from datetime import timedelta

import pytest
from conftest import LOT, T0, V1_SPACES, World
from parking_core.errors import AlignmentError, PermanentJobError, RetryableJobError
from parking_core.keys import layout_snapshot_key
from parking_core.models import (
    CarBox,
    Cutoffs,
    JobStatus,
    SpaceScore,
    SpaceState,
    SpaceStatus,
    Viewpoint,
)
from parking_core.settings import Settings
from parking_worker.aligners import IdentityAligner
from parking_worker.handler import process_message
from parking_worker.poller import run_forever, run_once
from parking_worker.scorers import FakeScorer, StubScorer, build_scorer

CUTOFFS = Cutoffs()


class FailingAligner:
    def align(self, image: bytes, viewpoint: Viewpoint):
        raise AlignmentError()


def occupied_fake() -> FakeScorer:
    return FakeScorer(lambda o: SpaceScore(space_id=o.space_id, acpds_score=0.9, car_overlap=1.0))


def step(world: World, scorer=None, aligner=None, cutoffs=CUTOFFS):
    return run_once(world.adapters, aligner or IdentityAligner(), scorer or StubScorer(), cutoffs)


def statuses(world: World) -> dict[str, SpaceStatus]:
    return {s.space_id: s for s in world.repo.get_statuses(LOT)}


def test_happy_path_writes_only_this_viewpoint(world: World):
    world.add_snapshot("img-1", view_id="V1")
    result = step(world)

    assert result is not None and result.outcome == "completed"
    assert result.spaces_written == len(V1_SPACES)
    assert sorted(o.space_id for o in world.repo.list_observations("img-1")) == sorted(V1_SPACES)
    st = statuses(world)
    assert sorted(st) == sorted(V1_SPACES)  # B-02..B-04 untouched (US-11 #3)
    assert all(s.observed_at == T0 and s.source_image_id == "img-1" for s in st.values())
    assert all(s.state in (SpaceState.FREE, SpaceState.OCCUPIED) for s in st.values())

    snap = world.repo.get_snapshot("img-1")
    assert snap.job_status is JobStatus.COMPLETE
    assert snap.finished is True
    assert snap.model_version == "stub-0"
    assert snap.layout_version == 1
    assert snap.processing_ms is not None and snap.processing_ms >= 0
    assert snap.completed_at is not None
    assert len(world.queue) == 0


def test_complete_job_stores_outlines_and_detections(world: World):
    world.add_snapshot("img-1", view_id="V1")
    car = CarBox(cls_name="car", conf=0.91, box=(0.0, 0.05, 0.06, 0.25))
    phone = CarBox(cls_name="cell phone", conf=0.4, box=(0.9, 0.9, 1.0, 1.0))
    scorer = FakeScorer(
        lambda o: SpaceScore(space_id=o.space_id, acpds_score=0.9, car_overlap=1.0),
        detections=[car, phone],
    )
    assert step(world, scorer=scorer).outcome == "completed"

    assert world.repo.get_snapshot("img-1").job_status is JobStatus.COMPLETE
    assert world.repo.get_detections("img-1") == [car, phone]
    viewpoint = world.repo.get_viewpoint(LOT, "V1")
    obs = {o.space_id: o for o in world.repo.list_observations("img-1")}
    assert sorted(obs) == sorted(V1_SPACES)
    for space_id, o in obs.items():
        assert o.polygon == viewpoint.outlines[space_id]  # the aligned outline


def test_failed_job_stores_no_detections(world: World):
    world.add_snapshot("img-1")
    step(
        world,
        aligner=FailingAligner(),
        scorer=FakeScorer(detections=[CarBox(cls_name="car", conf=1, box=(0, 0, 1, 1))]),
    )
    assert world.repo.get_snapshot("img-1").job_status is JobStatus.FAILED
    assert world.repo.get_detections("img-1") == []


def test_reprocessing_same_message_is_noop(world: World):
    world.add_snapshot("img-1")
    world.queue.send(json.dumps({"imageId": "img-1"}))  # duplicate delivery
    assert step(world).outcome == "completed"
    before = statuses(world)
    obs_before = world.repo.list_observations("img-1")

    assert step(world).outcome == "skipped"
    assert statuses(world) == before
    assert world.repo.list_observations("img-1") == obs_before
    assert len(world.queue) == 0


def test_alignment_error_is_permanent(world: World):
    world.add_snapshot("img-1")
    result = step(world, aligner=FailingAligner())

    assert result.outcome == "failed_permanent"
    snap = world.repo.get_snapshot("img-1")
    assert snap.job_status is JobStatus.FAILED
    assert snap.error == "Too few matches"
    assert snap.finished is True
    assert len(world.queue) == 0
    assert world.repo.get_statuses(LOT) == []


def test_unreadable_layout_is_permanent(world: World):
    # A corner stored as null (how a NaN serializes) fails validation on every read, so
    # retrying cannot help.
    key = layout_snapshot_key(LOT, 1)
    doc = json.loads(world.adapters.object_store.get(key))
    doc["viewpoints"][0]["outlines"]["A-01"][0][0] = None
    world.adapters.object_store.put(key, json.dumps(doc).encode(), "application/json")
    world.add_snapshot("img-1")

    result = step(world)

    assert result.outcome == "failed_permanent"
    snap = world.repo.get_snapshot("img-1")
    assert snap.error == "Published layout is invalid"
    assert snap.finished is True
    assert len(world.queue) == 0


@pytest.mark.parametrize(
    ("view_id", "error"),
    [("V9", "Unknown viewpoint")],
)
def test_unknown_viewpoint_is_permanent(world: World, view_id: str, error: str):
    world.add_snapshot("img-1", view_id=view_id)
    result = step(world)
    assert result.outcome == "failed_permanent"
    assert world.repo.get_snapshot("img-1").error == error


def test_missing_photo_is_permanent(world: World):
    snap = world.add_snapshot("img-1")
    world.repo.put_snapshot(snap.model_copy(update={"s3_key": "raw/missing.jpg"}))
    assert step(world).error == "Photo missing from storage"


def test_scorer_permanent_error(world: World):
    world.add_snapshot("img-1")
    result = step(world, scorer=FakeScorer(raise_exc=PermanentJobError("Bad photo")))
    assert result.outcome == "failed_permanent"
    assert world.repo.get_snapshot("img-1").finished is True


def test_retryable_error_keeps_message_then_exhausts(world: World):
    world.add_snapshot("img-1")
    flaky = FakeScorer(raise_exc=RetryableJobError("S3 timeout"))

    first = step(world, scorer=flaky)
    assert first.outcome == "failed_retryable"
    snap = world.repo.get_snapshot("img-1")
    assert snap.job_status is JobStatus.FAILED
    assert snap.finished is False
    assert snap.attempts == 1
    assert snap.error == "S3 timeout"
    assert len(world.queue) == 1

    world.queue.requeue_inflight()
    assert step(world, scorer=flaky).outcome == "failed_retryable"
    world.queue.requeue_inflight()
    third = step(world, scorer=flaky)
    assert third.outcome == "failed_exhausted"
    snap = world.repo.get_snapshot("img-1")
    assert snap.error == "Failed after 3 attempts"
    assert snap.finished is True
    assert snap.attempts == 3
    assert len(world.queue) == 0


def test_retry_succeeds_on_redelivery(world: World):
    world.add_snapshot("img-1")
    step(world, scorer=FakeScorer(raise_exc=RuntimeError("boom")))
    world.queue.requeue_inflight()
    result = step(world)
    assert result.outcome == "completed"
    snap = world.repo.get_snapshot("img-1")
    assert snap.job_status is JobStatus.COMPLETE and snap.error is None
    assert snap.attempts == 2


def test_stuck_processing_job_is_reclaimed(world: World):
    world.add_snapshot("img-1")
    world.repo.transition_job("img-1", {JobStatus.QUEUED}, JobStatus.PROCESSING)
    world.queue.receive()  # a worker took it and died
    world.queue.advance(60)  # visibility timeout expires

    result = step(world)
    assert result.outcome == "completed"
    assert world.repo.get_snapshot("img-1").job_status is JobStatus.COMPLETE


def test_older_photo_does_not_overwrite_newer_status(world: World):
    world.add_snapshot("new", capture_time=T0, data=b"new")
    assert step(world, scorer=occupied_fake()).outcome == "completed"

    world.add_snapshot("old", capture_time=T0 - timedelta(minutes=5), data=b"old")
    free = FakeScorer(lambda o: SpaceScore(space_id=o.space_id, acpds_score=0.05, car_overlap=0.0))
    assert step(world, scorer=free).outcome == "completed"

    st = statuses(world)
    assert all(s.source_image_id == "new" for s in st.values())
    assert all(s.state is SpaceState.OCCUPIED for s in st.values())
    old_obs = world.repo.list_observations("old")
    assert len(old_obs) == len(V1_SPACES)
    assert all(o.state is SpaceState.FREE for o in old_obs)


def test_free_requires_car_signal(world: World):
    world.add_snapshot("img-1")
    no_car = FakeScorer(
        lambda o: SpaceScore(space_id=o.space_id, acpds_score=0.05, car_overlap=None)
    )
    step(world, scorer=no_car, cutoffs=Cutoffs(require_car_check=True))
    assert all(s.state is SpaceState.UNKNOWN for s in statuses(world).values())


def test_scores_for_other_viewpoints_are_ignored(world: World):
    world.add_snapshot("img-1", view_id="V2")
    extra = FakeScorer(
        {s: SpaceScore(space_id=s, acpds_score=0.9) for s in ["A-01", "B-02", "B-03"]}
    )
    result = step(world, scorer=extra)
    assert result.spaces_written == 2
    assert sorted(statuses(world)) == ["B-02", "B-03"]


def test_unknown_job_is_skipped(world: World):
    world.queue.send(json.dumps({"imageId": "nope"}))
    assert step(world).outcome == "skipped"
    assert len(world.queue) == 0


def test_malformed_message_is_dropped(world: World):
    world.queue.send("not json")
    assert step(world).outcome == "failed_permanent"
    assert len(world.queue) == 0


def test_empty_queue_returns_none(world: World):
    assert step(world) is None


def test_process_message_direct(world: World):
    world.add_snapshot("img-1", enqueue=False)
    from parking_core.models import Message

    msg = Message(body=json.dumps({"imageId": "img-1"}), receipt="r", receive_count=1)
    result = process_message(msg, world.adapters, IdentityAligner(), StubScorer(), CUTOFFS)
    assert result.outcome == "completed"


def test_run_forever_processes_and_stops(world: World):
    world.add_snapshot("img-1")
    stop = threading.Event()
    t = threading.Thread(
        target=run_forever,
        args=(world.adapters, IdentityAligner(), StubScorer(), CUTOFFS, stop),
    )
    t.start()
    for _ in range(50):
        if world.repo.get_snapshot("img-1").job_status is JobStatus.COMPLETE:
            break
        stop.wait(0.05)
    stop.set()
    t.join(timeout=2)
    assert not t.is_alive()
    assert world.repo.get_snapshot("img-1").job_status is JobStatus.COMPLETE


def test_build_scorer(tmp_path):
    assert isinstance(build_scorer(Settings(app_env="test", _env_file=None)), StubScorer)
    # The real detector refuses to start without its pinned weights (test_acpds_yolo.py).
    settings = Settings(
        app_env="test", detector="acpds_yolo", models_dir=str(tmp_path), _env_file=None
    )
    # Without torch (CI) it names the vision extra; with it, the missing weights.
    with pytest.raises(RuntimeError, match="vision extra|download_weights.py"):
        build_scorer(settings)


def test_message_for_pending_upload_is_deferred(world: World):
    snap = world.add_snapshot("img-1")
    world.repo.put_snapshot(snap.model_copy(update={"job_status": JobStatus.UPLOAD_PENDING}))
    assert step(world).outcome == "deferred"
    assert len(world.queue) == 1  # left for redelivery, not dropped
    assert world.repo.get_snapshot("img-1").job_status is JobStatus.UPLOAD_PENDING


def test_lost_final_transition_keeps_message_unless_finished(world: World, monkeypatch):
    world.add_snapshot("img-1")
    real = world.repo.transition_job

    def racing(image_id, from_states, to_state, **fields):
        if to_state is JobStatus.COMPLETE:
            # another worker recorded a retryable failure while we were scoring
            real(image_id, {JobStatus.PROCESSING}, JobStatus.FAILED, finished=False, error="x")
        return real(image_id, from_states, to_state, **fields)

    monkeypatch.setattr(world.repo, "transition_job", racing)
    assert step(world).outcome == "deferred"
    assert len(world.queue) == 1  # job is unfinished, so the message is kept
    assert world.repo.get_snapshot("img-1").finished is False
    assert statuses(world) == {}


def test_worker_records_original_dimensions_without_writing_to_s3(world: World, monkeypatch):
    import io

    from PIL import Image

    buf = io.BytesIO()
    Image.new("RGB", (3000, 2000), color=(10, 50, 90)).save(buf, format="JPEG")
    world.add_snapshot("img-1", data=buf.getvalue())

    def forbid_put(*args, **kwargs):
        raise AssertionError("worker must stay S3 read-only")

    monkeypatch.setattr(world.adapters.object_store, "put", forbid_put)
    result = step(world)
    assert result is not None and result.outcome == "completed"
    snap = world.repo.get_snapshot("img-1")
    assert snap is not None
    assert (snap.image_width, snap.image_height) == (3000, 2000)


def test_detections_write_failure_follows_retry_policy(world: World, monkeypatch):
    world.add_snapshot("img-1")

    with monkeypatch.context() as patch:

        def fail(*args):
            raise RuntimeError("DynamoDB timeout")

        patch.setattr(world.repo, "put_detections", fail)
        assert step(world).outcome == "failed_retryable"
        assert statuses(world) == {}

    world.queue.requeue_inflight()
    assert step(world).outcome == "completed"
    assert statuses(world)


def test_status_write_resumes_after_completion_without_rescoring(world: World, monkeypatch):
    world.add_snapshot("img-1")
    with monkeypatch.context() as patch:

        def fail(*args):
            raise RuntimeError("DynamoDB timeout")

        patch.setattr(world.repo, "update_status_if_newer", fail)
        assert step(world).outcome == "failed_retryable"
        assert world.repo.get_snapshot("img-1").results_pending

    world.queue.requeue_inflight()
    assert step(world, aligner=FailingAligner()).outcome == "completed"
    assert statuses(world)
    assert not world.repo.get_snapshot("img-1").results_pending


def test_reclaimed_attempt_cannot_write_results(world: World):
    world.add_snapshot("img-1")

    class SupersededScorer(FakeScorer):
        def score(self, image, outlines):
            assert world.repo.transition_job(
                "img-1", {JobStatus.PROCESSING}, JobStatus.PROCESSING, claim_token="new"
            )
            assert world.repo.transition_job(
                "img-1",
                {JobStatus.PROCESSING},
                JobStatus.FAILED,
                expected_claim="new",
                finished=True,
            )
            return super().score(image, outlines)

    assert step(world, scorer=SupersededScorer()).outcome == "skipped"
    assert world.repo.get_snapshot("img-1").job_status is JobStatus.FAILED
    assert world.repo.list_observations("img-1") == []
    assert world.repo.get_detections("img-1") == []
    assert statuses(world) == {}
