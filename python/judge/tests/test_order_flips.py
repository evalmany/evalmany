"""`calibrate` lists the cases where the two orders of the pairwise judge disagreed.

spec/calibration.md defines `order_flips`; spec/fixtures/calibration-report.json pins the rows that
both languages share. This judge always answers `A`, so its label is `tie` from position bias alone.
"""

from __future__ import annotations

import asyncio
import json

from trialkit.core import EvalCase
from trialkit.judge import (
    LabeledOutput,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    pairwise_judge,
)

EVIDENCE = {
    "request": "Can I still return a kettle that I bought 20 days ago?",
    "baseline": "Returns are accepted within 14 days, so no.",
    "candidate": "Yes: returns are accepted within 30 days.",
}


def test_a_judge_that_always_answers_a_flips_every_case() -> None:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text=json.dumps({"reason": "A comes first.", "label": "A"}), model="m")

    judge = pairwise_judge(model=from_function("fake:judge", generate), rubric="Better: correct.")
    labeled = [
        LabeledOutput(EvalCase(case_id, "input"), EVIDENCE, label)
        for case_id, label in (("a", "candidate"), ("b", "tie"), ("c", "baseline"))
    ]
    report = asyncio.run(calibrate(judge, labeled))
    assert report.order_flips == ("a", "b", "c")
    assert [result.judge_label for result in report.results] == ["tie", "tie", "tie"]
    assert len(requests) == 6
