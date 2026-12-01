"""The one check for what a scorer or a set check returns."""

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Literal

from trialkit.core._definitions import ScoreValue
from trialkit.core._jsontext import (
    CHECK_DATA_LEVELS,
    SCORER_DATA_LEVELS,
    copy_json,
    describe_value,
    exceeds_doubles,
    json_problem,
)
from trialkit.core._util import error_message

# The value of a scorer is from 0 to 1, as the event schema says. The value of a set check is any
# finite number, as the event schema says. The last number is how many levels of its event hold the
# `data` of the score, for the depth limit (see `_jsontext.py`): a scorer's score is in the
# `scores` of a `TrialCompleted` event, and the score of a set check is in a `CheckCompleted` event.
_RULES: dict[str, tuple[str, Callable[[float], bool], int]] = {
    "unit": ("from 0 to 1", lambda value: 0 <= value <= 1, SCORER_DATA_LEVELS),
    "finite": ("a finite number", math.isfinite, CHECK_DATA_LEVELS),
}


def parse_score(result: object, rule: Literal["unit", "finite"]) -> ScoreValue | str:
    """Checks a score that user code returned.

    A valid score is a `ScoreValue` with a `value` that the rule allows, a `passed` that is a
    boolean, when it has one a `reason` that is a string, and a `data` that is a JSON value (the
    JSON Lines writer writes every event). Returns the score with only its known fields, or a text
    that fits after `returned`, for example `value 2; it must be from 0 to 1`. A scorer and a set
    check go through this one check, so that no result reaches an event that the schema refuses.
    """
    try:
        return _read_score(result, rule)
    except Exception as error:
        return (
            f"an unreadable score ({error_message(error)}); "
            "return readable value, passed and JSON data"
        )


def _read_score(result: object, rule: Literal["unit", "finite"]) -> ScoreValue | str:
    if not isinstance(result, ScoreValue):
        return (
            f"{describe_value(result)}; it must be a ScoreValue(value, passed); "
            "pass is the event field, not the constructor argument"
        )
    text, allows, levels = _RULES[rule]
    value = result.value
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or (isinstance(value, int) and exceeds_doubles(value))
        or not allows(value)
    ):
        return f"value {describe_value(value)}; it must be {text}"
    if not isinstance(result.passed, bool):
        return f"passed {describe_value(result.passed)}; it must be a boolean"
    if result.reason is not None and not isinstance(result.reason, str):
        return f"reason {describe_value(result.reason)}; it must be a string"
    problem = json_problem(result.data, levels)
    if problem is not None:
        return f"data {describe_value(result.data)}; it must be JSON: {problem}"
    return ScoreValue(
        value=value, passed=result.passed, reason=result.reason, data=copy_json(result.data)
    )
