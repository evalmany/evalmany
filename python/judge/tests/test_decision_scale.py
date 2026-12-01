"""Count mapping work at two small sizes; timings are evidence, never test thresholds."""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any, cast

import pytest

from trialkit.core import DecisionRequest
from trialkit.judge import openai_decisions, typesafe_decisions
from trialkit.judge.http import HttpRequest, HttpResponse


@pytest.mark.parametrize("provider", ["openai", "typesafe"])
def test_reverse_order_decision_mapping_has_linear_name_reads(provider: str) -> None:
    measurements: list[tuple[int, int, float]] = []
    for n in (32, 128):
        rounds: list[tuple[int, float]] = []
        for _ in range(3):
            reads = 0

            class Question(dict[str, Any]):
                def __getitem__(self, key: str) -> Any:
                    nonlocal reads
                    if key == "name":
                        reads += 1
                    return super().__getitem__(key)

            questions = [
                Question(kind="yesNo", text="Correct?", name=f"q{index}") for index in range(n)
            ]
            names = [f"q{n - index - 1}" for index in range(n)]
            answers: Any = (
                [{"name": name, "type": "predicate", "probability": 0.75} for name in names]
                if provider == "openai"
                else {name: {"type": "noul", "noul": 0.75} for name in names}
            )
            body = json.dumps({"model": "snapshot", "answers": answers}).encode()

            def transport(request: HttpRequest, *, body: bytes = body) -> HttpResponse:
                return HttpResponse(200, {}, body)

            make = openai_decisions if provider == "openai" else typesafe_decisions
            client = make(api_key="fake", model="m", transport=transport)
            start = time.perf_counter()
            reply = asyncio.run(client.decide(DecisionRequest({}, cast(Any, questions))))
            rounds.append((reads, (time.perf_counter() - start) * 1000))
            assert [answer["name"] for answer in reply.answers] == names
            assert len(reply.answers) == n
        measurements.append((n, rounds[0][0], min(milliseconds for _, milliseconds in rounds)))
    print(provider, measurements)
    for n, reads, _ in measurements:
        assert reads <= 2 * n
