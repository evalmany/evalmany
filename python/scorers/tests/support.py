"""What the tests of the scorers share: spec fixtures, a trial context and a scorer runner."""

from __future__ import annotations

import asyncio
import inspect
import json
from collections.abc import Awaitable
from pathlib import Path
from typing import Any

from trialkit.core import EvalCase, Scorer, ScoreValue, TrialContext

FIXTURES = Path(__file__).resolve().parents[3] / "spec" / "fixtures"


def read_fixture(name: str) -> Any:
    """The shared fixture `spec/fixtures/<name>`, parsed."""
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def context(case_id: str = "case-1") -> TrialContext:
    """A trial context that records nothing."""
    return TrialContext(case_id, 1, lambda *_: None)


def score_case(
    scorer: Scorer[Any, Any, Any],
    case: EvalCase[Any, Any],
    output: Any,
    ctx: TrialContext | None = None,
) -> ScoreValue:
    """Runs a scorer on one output and one case. An async scorer is run to its result."""
    result = scorer.score(case, output, ctx or context())
    if not inspect.isawaitable(result):
        return result

    async def resolve(awaitable: Awaitable[ScoreValue]) -> ScoreValue:
        return await awaitable

    return asyncio.run(resolve(result))


def score(
    scorer: Scorer[Any, Any, Any],
    output: Any,
    expected: Any = None,
    ctx: TrialContext | None = None,
) -> ScoreValue:
    """Runs a scorer on one output and one expected value."""
    return score_case(scorer, EvalCase(id="case-1", input="input", expected=expected), output, ctx)
