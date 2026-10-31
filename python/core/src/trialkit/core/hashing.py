import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from decimal import Decimal
from typing import Any

_CASE_FIELDS = ("id", "input", "expected", "tags", "metadata", "skip", "xfail")


def canonical_json(value: Any) -> str:
    """JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in
    RFC 8785 (JCS). It gives the same bytes as `canonicalJson` in @trialkit/core."""
    if value is None or isinstance(value, bool | str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int | float):
        return _es_number(float(value))
    if isinstance(value, Mapping):
        keys = sorted(value, key=lambda key: str(key).encode("utf-16-be"))
        members = (
            f"{json.dumps(str(key), ensure_ascii=False)}:{canonical_json(value[key])}"
            for key in keys
        )
        return "{" + ",".join(members) + "}"
    if isinstance(value, Sequence):
        return "[" + ",".join(canonical_json(item) for item in value) + "]"
    raise TypeError(f"canonical_json: a {type(value).__name__} is not valid JSON")


def dataset_hash(cases: Sequence[Mapping[str, Any]]) -> str:
    """`sha256:<hex>` of the canonical JSON of the cases. The dataset id is not part of the hash."""
    content = [{field: case[field] for field in _CASE_FIELDS if field in case} for case in cases]
    return "sha256:" + hashlib.sha256(canonical_json(content).encode("utf-8")).hexdigest()


def _es_number(number: float) -> str:
    """ECMAScript Number::toString: the shortest round-trip digits, in plain or exponent form."""
    if not math.isfinite(number):
        raise TypeError(f"canonical_json: {number} is not valid JSON")
    if number == 0:
        return "0"
    sign = "-" if number < 0 else ""
    digits_tuple, exponent = Decimal(repr(abs(number))).normalize().as_tuple()[1:]
    digits = "".join(map(str, digits_tuple))
    assert isinstance(exponent, int)
    k, n = len(digits), len(digits) + exponent  # n: position of the decimal point
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + "0" * -n + digits
    mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{sign}{mantissa}e{'+' if n > 0 else '-'}{abs(n - 1)}"
