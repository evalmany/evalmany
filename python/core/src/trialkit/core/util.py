"""Utilities for trialkit packages and custom scorers.

Core uses these functions itself. Other trialkit packages and your own scorers can use them instead
of private copies, so no package needs its own. They use only the standard library. `trialkit.core`
does not export them: import them from `trialkit.core.util`. This module is the twin of
`@trialkit/core/util` in TypeScript, and `canonical_json` gives the same bytes in both languages.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping
from decimal import Decimal
from typing import Any, TypeGuard

__all__ = [
    "canonical_json",
    "describe_value",
    "error_message",
    "is_plain_object",
    "js_number",
    "sha256_hex",
]

_MAX_DESCRIBED = 200
_MAX_DEPTH = 32


def canonical_json(value: Any) -> str:
    """JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
    RFC 8785 (JCS). It gives the same bytes as `canonicalJson` in @trialkit/core/util, so dataset
    hashes compare.

    Equal values give equal text, whatever their key order. Accepts JSON values only: dicts and
    other mappings with string keys, lists and tuples, strings, finite numbers, booleans and None.
    Anything else, a lone surrogate included, raises a TypeError.
    """
    if value is None or isinstance(value, bool):
        return json.dumps(value)
    if isinstance(value, str):
        return _string(value)
    if isinstance(value, int | float):
        return _es_number(value)
    if isinstance(value, Mapping):
        if not is_plain_object(value):
            raise TypeError("canonical_json: object keys must be strings")
        keys = sorted(value, key=_utf16)
        return "{" + ",".join(f"{_string(key)}:{canonical_json(value[key])}" for key in keys) + "}"
    if isinstance(value, list | tuple):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    raise TypeError(f"canonical_json: a {type(value).__name__} is not a JSON value")


def sha256_hex(text: str) -> str:
    """The SHA-256 of the UTF-8 bytes of the text: 64 lowercase hex digits, with no prefix.

    A lone surrogate cannot be encoded, so it raises a `UnicodeEncodeError`.
    """
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def describe_value(value: object) -> str:
    """The JSON text of any value, clipped to 200 characters, for an error message or a reason.

    A number has the text that ECMAScript gives it (`3`, not `3.0`; `NaN`; `Infinity`), so that a
    message is the same in TypeScript and in Python. A value that has no JSON text (a class
    instance, for example) gives its `repr`. The function never raises, whatever the value is: a
    cycle, an object whose `repr` raises.
    """
    text = _json_text(value)
    return text if len(text) <= _MAX_DESCRIBED else text[:_MAX_DESCRIBED] + "…"


def error_message(error: object) -> str:
    """The message of a raised error, for a message about it: `str(error)`.

    An error whose message is empty (`TimeoutError()`) gives its class name. A value that is not an
    exception gives `describe_value(value)`, and so does an error whose `__str__` raises. The
    function never raises, whatever the value is. Write `f"fetch failed: {error_message(error)}"`,
    not `str(error)`: it never gives an empty text.
    """
    try:
        if isinstance(error, BaseException):
            return str(error) or type(error).__name__
    except Exception:
        return describe_value(error)
    return describe_value(error)


def is_plain_object(value: object) -> TypeGuard[Mapping[str, Any]]:
    """True for a JSON object: a `dict`, or another mapping, whose keys are all strings.

    It is what `json.loads` gives for an object, and what `canonical_json` writes as one. It is
    `False` for a list, a string, a class instance (also a dataclass) and every other value, and
    for a mapping that has a key that is not a string.
    """
    return isinstance(value, Mapping) and all(isinstance(key, str) for key in value)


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


def _utf16(text: str) -> bytes:
    try:
        return text.encode("utf-16-be")
    except UnicodeEncodeError:
        raise TypeError("canonical_json: a string has a lone surrogate") from None


def _string(text: str) -> str:
    _utf16(text)
    return json.dumps(text, ensure_ascii=False)


def _es_number(number: int | float) -> str:
    """ECMAScript Number::toString: the shortest round-trip digits, in plain or exponent form."""
    try:
        double = float(number)
    except OverflowError:
        raise TypeError(f"canonical_json: {number} is too large for a JSON number") from None
    if not math.isfinite(double):
        raise TypeError(f"canonical_json: {number} is not valid JSON")
    if double == 0:
        return "0"
    # repr gives the shortest round-trip digits; Decimal(str) parses them exactly, whatever the
    # decimal context is.
    _, digit_tuple, exponent = Decimal(repr(abs(double))).as_tuple()
    assert isinstance(exponent, int)
    all_digits = "".join(map(str, digit_tuple))
    digits = all_digits.rstrip("0")
    exponent += len(all_digits) - len(digits)
    sign = "-" if double < 0 else ""
    k, n = len(digits), len(digits) + exponent  # n: position of the decimal point
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * -n + digits
    mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{sign}{mantissa}e{'+' if n > 0 else '-'}{abs(n - 1)}"
