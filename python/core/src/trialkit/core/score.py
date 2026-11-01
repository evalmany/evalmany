"""The one check for what a scorer or a set check returns."""

from __future__ import annotations

import math
from collections.abc import Callable
from typing import Literal

from trialkit.core.definitions import ScoreValue
from trialkit.core.util import describe_value

# The value of a scorer is from 0 to 1, as the event schema says. The value of a set check is any
# finite number, as the event schema says.
_RULES: dict[str, tuple[str, Callable[[float], bool]]] = {
    "unit": ("from 0 to 1", lambda value: 0 <= value <= 1),
    "finite": ("a finite number", math.isfinite),
}


def parse_score(result: object, rule: Literal["unit", "finite"]) -> ScoreValue | str:
    """Checks a score that user code returned.

    A valid score is a `ScoreValue` with a `value` that the rule allows, a `passed` that is a
    boolean and, when it has one, a `reason` that is a string. Returns the score with only its
    known fields, or a text that fits after `returned`, for example `value 2; it must be from 0
    to 1`. A scorer and a set check go through this one check, so that no result reaches an event
    that the schema refuses.
    """
    if not isinstance(result, ScoreValue):
        return f"{describe_value(result)}; it must be a ScoreValue"
    text, allows = _RULES[rule]
    value = result.value
    if isinstance(value, bool) or not isinstance(value, int | float) or not allows(value):
        return f"value {describe_value(value)}; it must be {text}"
    if not isinstance(result.passed, bool):
        return f"passed {describe_value(result.passed)}; it must be a boolean"
    if result.reason is not None and not isinstance(result.reason, str):
        return f"reason {describe_value(result.reason)}; it must be a string"
    return ScoreValue(value=value, passed=result.passed, reason=result.reason, data=result.data)
