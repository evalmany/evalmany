import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from decimal import Decimal
from typing import Any

_CASE_FIELDS = ("id", "input", "expected", "tags", "metadata", "skip", "xfail")


def canonical_json(value: Any) -> str:
    """JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
    RFC 8785 (JCS). It gives the same bytes as `canonicalJson` in @trialkit/core/util.

    Accepts JSON values only: dicts with string keys, lists and tuples, strings, finite numbers,
    booleans and None. Anything else, a lone surrogate included, raises a TypeError."""
    if value is None or isinstance(value, bool):
        return json.dumps(value)
    if isinstance(value, str):
        return _string(value)
    if isinstance(value, int | float):
        return _es_number(value)
    if isinstance(value, Mapping):
        if not all(isinstance(key, str) for key in value):
            raise TypeError("canonical_json: object keys must be strings")
        keys = sorted(value, key=_utf16)
        return "{" + ",".join(f"{_string(key)}:{canonical_json(value[key])}" for key in keys) + "}"
    if isinstance(value, list | tuple):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    raise TypeError(f"canonical_json: a {type(value).__name__} is not a JSON value")


def dataset_hash(cases: Sequence[Mapping[str, Any]]) -> str:
    """`sha256:<hex>` of the canonical JSON of the cases. The dataset id is not part of the hash."""
    content = [{field: case[field] for field in _CASE_FIELDS if field in case} for case in cases]
    return "sha256:" + hashlib.sha256(canonical_json(content).encode("utf-8")).hexdigest()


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
