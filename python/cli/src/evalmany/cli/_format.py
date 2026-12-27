"""The text of numbers, hashes and outcomes in the reports. The TypeScript command line has the same
functions (`format.ts`), and `to_fixed` rounds like `toFixed`, so the two print the same text.
"""

from __future__ import annotations

import re
from decimal import ROUND_HALF_UP, Context, Decimal
from typing import Any

from evalmany.cli._history.types import CaseRecord, FailEstimate, RateEstimate
from evalmany.cli._util import SEPARATOR, label
from evalmany.core.internal import js_number
from evalmany.core.util import sha256_hex, to_fixed

# A short hash as the reports show it: `sha256:`, 12 hex digits and `…`.
SHORT_HASH = re.compile(r"sha256:[0-9a-f]{12}…")
_HASH = re.compile(r"sha256:[0-9a-f]{64}")
_COMMIT = re.compile(r"[0-9a-f]{8,40}", re.IGNORECASE)
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def percent(fraction: float) -> str:
    """A fraction as a percentage with one decimal: `0.855` is `85.5%`."""
    return f"{to_fixed(fraction * 100, 1)}%"


def plural(count: int, noun: str) -> str:
    """The count and the noun, with an `s` unless the count is 1: `1 case`, `2 cases`."""
    return f"{count} {noun}{'' if count == 1 else 's'}"


def number_text(value: float) -> str:
    """A number with at most 10 significant digits: `String(Number(value.toPrecision(10)))`.

    It rounds the exact value of the double, and a tie goes to the larger magnitude.
    """
    rounded = Context(prec=10, rounding=ROUND_HALF_UP).create_decimal(Decimal(value))
    return js_number(float(rounded))


def policy_value_text(value: Any) -> str:
    """Format a policy value as text; `{"atLeast": 2}` formats as `at least 2`."""
    if isinstance(value, dict):
        return f"at least {js_number(value['atLeast'])}"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float):
        return js_number(value)
    return str(value)


def rate_text(rate: RateEstimate | FailEstimate | None) -> str:
    """The rate and its 95% interval when available, or an en dash without a rate."""
    if rate is None:
        return "\u2013"
    point = percent(rate["rate"])
    interval = interval_text(rate)
    return point if interval is None else f"{point} ({interval})"


def interval_text(rate: RateEstimate | FailEstimate) -> str | None:
    if "low" not in rate or "high" not in rate:
        return None
    return f"{to_fixed(rate['low'] * 100, 1)}\u2013{percent(rate['high'])}"


def commit_text(labels: dict[str, str]) -> str:
    """The commit label, shortened to seven characters when it is a git hash."""
    commit = label(labels, "commit")
    return short_commit(commit) if commit else "\u2013"


def short_commit(commit: str) -> str:
    """A commit shortened to 7 characters when it is a git hash."""
    return commit[:7] if _COMMIT.fullmatch(commit) else commit


def short_hashes(text: str) -> str:
    """`sha256:0123456789ab…`: each `sha256:` hash in the text, cut to its first 12 hex digits."""
    return _HASH.sub(lambda match: f"{match[0][:19]}…", text)


def short_hash(text: str) -> str:
    """`sha256:0123456789ab…`: the hash of a text, cut as `short_hashes` cuts it.

    A lone surrogate is hashed as U+FFFD, as `TextEncoder` writes it.
    """
    return short_hashes(f"sha256:{sha256_hex(_LONE_SURROGATE.sub(chr(0xFFFD), text))}")


def signed_points(fraction: float) -> str:
    """`+8.3` or `-8.3`: a change in percentage points, with one decimal. `0.0` for no change."""
    points = to_fixed(fraction * 100, 1)
    if float(points) == 0:
        return "0.0"
    return f"+{points}" if fraction > 0 else points


def case_text(record: CaseRecord) -> str:
    """`fail (1/3)`: the case outcome, with the passed and the counted trials, and the errors."""
    passes, failures, errors = record["passes"], record["failures"], record["errors"]
    error_text = f", {plural(errors, 'error')}" if errors > 0 else ""
    return f"{record['outcome']} ({passes}/{passes + failures}{error_text})"


def eval_text(name: str, key: list[str]) -> str:
    """`classify · openai:gpt-5.2`: an eval and the values of the `by` labels of its series."""
    return name if not key else f"{name}{SEPARATOR}{SEPARATOR.join(key)}"
