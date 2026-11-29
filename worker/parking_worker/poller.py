"""Long-poll loop. Run with `python -m parking_worker.poller`."""

from __future__ import annotations

import logging
import threading
from pathlib import Path

from parking_core.interfaces import Aligner, LayoutProposer, SpaceScorer
from parking_core.models import AlignedOutline, CarBox, Cutoffs, SpaceScore
from parking_core.settings import Adapters, Settings, build_adapters, get_settings

from .aligners import build_aligner
from .cpu_quota import limit_threads_to_quota
from .handler import ProcessResult, process_message
from .proposals import ProposalResult, is_proposal_message, process_proposal
from .scorers import build_scorer

log = logging.getLogger(__name__)


def run_once(
    adapters: Adapters,
    aligner: Aligner,
    scorer: SpaceScorer,
    cutoffs: Cutoffs,
    wait_seconds: int = 10,
    proposer: LayoutProposer | None = None,
) -> ProcessResult | ProposalResult | None:
    """Receive at most one message and process it. None when the queue was empty.

    Layout proposer jobs share the queue with photo jobs and are told apart by `kind`."""
    messages = adapters.queue.receive(max_messages=1, wait_seconds=wait_seconds)
    if not messages:
        return None
    msg = messages[0]
    if is_proposal_message(msg.body):
        return process_proposal(msg, adapters, proposer)
    return process_message(msg, adapters, aligner, scorer, cutoffs)


def run_forever(
    adapters: Adapters,
    aligner: Aligner,
    scorer: SpaceScorer,
    cutoffs: Cutoffs,
    stop: threading.Event | None = None,
    proposer: LayoutProposer | None = None,
) -> None:
    stop = stop or threading.Event()
    log.info("Worker polling (model %s)", scorer.model_version)
    while not stop.is_set():
        try:
            result = run_once(adapters, aligner, scorer, cutoffs, proposer=proposer)
        except Exception:  # queue/network hiccup: never kill the loop
            log.exception("Poll iteration failed")
            stop.wait(1.0)
            continue
        if result is None:
            stop.wait(0.2)  # the memory queue does not block; avoid a busy loop


def build_worker(settings: Settings, adapters: Adapters) -> tuple[Aligner, SpaceScorer]:
    """The aligner and scorer the worker runs with, its threads sized to the CPU quota.

    The limit goes last: importing ultralytics sets OpenCV to 0 threads, and the YOLO
    detector's warm-up predict at load resets torch to a count of the host's cores."""
    aligner, scorer = build_aligner(settings, adapters), build_scorer(settings)
    limit_threads_to_quota()
    return aligner, scorer


class LazyScorer:
    """`build_scorer`, run on the first photo scored. The Lambda worker starts cold for most
    Find stalls runs, and the proposer has its own model (`SegCars`), so loading ACPDS and the
    box YOLO up front would only make the admin wait for models the run never uses."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._scorer: SpaceScorer | None = None

    @property
    def scorer(self) -> SpaceScorer:
        if self._scorer is None:
            self._scorer = build_scorer(self.settings)
            limit_threads_to_quota()  # after the models' warm-up, as in build_worker
            log.info("Scorer ready (model %s)", self._scorer.model_version)
        return self._scorer

    @property
    def loaded(self) -> bool:
        return self._scorer is not None

    @property
    def model_version(self) -> str:
        return self.scorer.model_version

    @property
    def last_detections(self) -> list[CarBox]:
        return self.scorer.last_detections

    @property
    def car_detector(self) -> object | None:
        return getattr(self.scorer, "car_detector", None)

    def score(self, image: bytes, outlines: list[AlignedOutline]) -> list[SpaceScore]:
        return self.scorer.score(image, outlines)


def build_layout_proposer(settings: Settings, scorer: SpaceScorer) -> LayoutProposer:
    """The layout proposer. With the vision models it sees cars through YOLO with masks, loaded
    on the first Find stalls (`SegCars`: a car's mask gives its angle on a photo taken at an
    angle), or through the scorer's box detector when the mask weights are missing. With the
    stub scorer it uses painted lines only. A `LazyScorer` is only loaded here in that middle
    case, where the proposer needs its detector."""
    from .proposer import SegCars, build_proposer

    if (
        settings.detector != "stub"
        and (Path(settings.models_dir) / settings.yolo_seg_weights).is_file()
    ):
        return build_proposer(settings, SegCars(settings))
    return build_proposer(settings, getattr(scorer, "car_detector", None))


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    settings = get_settings()
    adapters = build_adapters(settings)
    aligner, scorer = build_worker(settings, adapters)
    proposer = build_layout_proposer(settings, scorer)
    run_forever(adapters, aligner, scorer, settings.cutoffs, proposer=proposer)


if __name__ == "__main__":
    main()
