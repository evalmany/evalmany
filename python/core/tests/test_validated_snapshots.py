"""Validation stores the first data snapshot, not a second read."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import ScoreValue, TrialContext, run_eval, scorer
from python.core.tests.support import MemoryReporter, asynctest, scripted_eval


class ChangingDict(dict[str, Any]):
    def __init__(self) -> None:
        super().__init__({"x": 1})
        self.reads = 0

    def __getitem__(self, key: str) -> Any:
        self.reads += 1
        return 1 if self.reads == 1 else float("inf")


@pytest.mark.parametrize("location", ["scorer", "check", "attach"])
@asynctest
async def test_first_validated_snapshot(location: str) -> None:
    data = ChangingDict()
    reporter = MemoryReporter()

    @scorer(name="data", version="1")
    def rich(*_: Any) -> ScoreValue:
        return ScoreValue(1, passed=True, data=data if location == "scorer" else None)

    def task(_: str, ctx: TrialContext) -> str:
        if location == "attach":
            ctx.attach("data", data)
        return "right"

    definition, _ = scripted_eval(
        {"a": ["pass"]},
        task=task,
        scorers=[rich],
        checks=[
            SimpleNamespace(name="data", evaluate=lambda _: ScoreValue(1, passed=True, data=data))
        ]
        if location == "check"
        else [],
    )
    result = await run_eval(definition, reporters=[reporter])
    assert result.reporter_errors == ()
    assert result.summary.ok
    if location == "scorer":
        stored = result.cases[0].trials[0].scores[0].data
    elif location == "check":
        stored = result.checks[0].data
    else:
        stored = next(a.value for a in result.cases[0].trials[0].attachments if a.name == "data")
    assert stored == {"x": 1}
    assert data.reads == 1
