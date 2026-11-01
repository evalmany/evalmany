"""Small helpers that the modules of trialkit.core share."""

from __future__ import annotations

import json
import math
from collections.abc import Mapping

from trialkit.core.hashing import canonical_json

_MAX_DESCRIBED = 200
_MAX_DEPTH = 32


def describe_value(value: object) -> str:
    """The JSON text of any value, clipped to 200 characters, for an error message or a reason.

    A number has the text that ECMAScript gives it (`3`, not `3.0`; `NaN`; `Infinity`), so that a
    message is the same in TypeScript and in Python. A value that has no JSON text (a class
    instance, for example) gives its `repr`. The function never raises, whatever the value is: a
    cycle, an object whose `repr` raises.
    """
    text = _json_text(value)
    return text if len(text) <= _MAX_DESCRIBED else text[:_MAX_DESCRIBED] + "…"


def js_number(value: int | float) -> str:
    """The text of a number as ECMAScript prints it: `3` for `3.0`, `NaN`, `Infinity`."""
    if isinstance(value, float):
        if math.isnan(value):
            return "NaN"
        if math.isinf(value):
            return "Infinity" if value > 0 else "-Infinity"
    return canonical_json(value)


def _json_text(value: object) -> str:
    try:
        return _encode(value, 0)
    except Exception:
        try:
            return repr(value)
        except Exception:
            return "[unprintable value]"


def _encode(value: object, depth: int) -> str:
    if depth > _MAX_DEPTH:
        raise ValueError("a value that is nested too deep, or that has a cycle")
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float):
        return js_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list | tuple):
        return "[" + ",".join(_encode(item, depth + 1) for item in value) + "]"
    if isinstance(value, Mapping):
        members = (
            f"{json.dumps(str(key), ensure_ascii=False)}:{_encode(item, depth + 1)}"
            for key, item in value.items()
        )
        return "{" + ",".join(members) + "}"
    return repr(value)
