from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import InfrastructureError
from evalmany.core.internal import redact_diagnostic, redact_error

_FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/model-client-diagnostics.json").read_text(
        encoding="utf-8"
    )
)
_KEY = _FIXTURE["apiKey"]
_PREFIX = _FIXTURE["copyPrefixes"]["python"]


@pytest.mark.parametrize("spelling", _FIXTURE["spellings"])
def test_hides_each_spelling_of_the_key(spelling: str) -> None:
    assert redact_diagnostic(f"before {spelling} after", _KEY) == "before [redacted] after"


@pytest.mark.parametrize("row", _FIXTURE["keyLengths"], ids=lambda row: row["key"])
def test_hides_the_key_only_when_it_is_long_enough(row: dict[str, Any]) -> None:
    key = row["key"]
    expected = "id [redacted] end" if row["hidden"] else f"id {key} end"
    assert redact_diagnostic(f"id {key} end", key) == expected


@pytest.mark.parametrize("row", _FIXTURE["urls"])
def test_hides_the_secrets_of_a_url(row: dict[str, Any]) -> None:
    text = redact_diagnostic(f"failed: {row['value']}", "")
    assert not any(secret in text for secret in row["hides"])
    assert "https://" in text


def test_the_marker_does_not_join_its_neighbors_into_the_key() -> None:
    assert redact_diagnostic("a redacted b", "redacted") == "a … b"


@pytest.mark.parametrize("over", [0, 1], ids=["at limit", "over limit"])
def test_bounds_a_clean_cause_chain(over: int) -> None:
    limit = _FIXTURE["maxLinks"]
    error: BaseException = ValueError("end")
    for depth in range(1, limit + over):
        outer = ValueError(f"level {depth}")
        outer.__cause__ = error
        error = outer
    link: BaseException | None = redact_error(error, _KEY)
    if not over:
        assert link is error
    count = 0
    while link is not None:
        count += 1
        link = link.__cause__
    assert count == limit


def test_rebuilds_a_leaking_chain_from_plain_copies_that_name_the_class_in_the_message() -> None:
    original = ValueError(f"leak {_KEY}")
    outer = InfrastructureError("fine")
    outer.__cause__ = original
    safe = redact_error(outer, _KEY)
    assert safe is not outer
    assert isinstance(safe, InfrastructureError)
    assert str(safe) == "fine"
    cause = safe.__cause__
    assert cause is not None
    assert cause is not original
    assert type(cause) is Exception
    assert str(cause) == f"{_PREFIX}leak [redacted]"
    assert cause.__cause__ is None
    assert cause.__context__ is None


def test_a_copy_is_not_linked_to_the_original_through_the_context() -> None:
    try:
        try:
            raise ValueError(f"leak {_KEY}")
        except ValueError as inner:
            raise InfrastructureError("fine") from inner
    except InfrastructureError as error:
        safe = redact_error(error, _KEY)
    seen: list[BaseException] = []
    pending: list[BaseException] = [safe]
    while pending:
        item = pending.pop()
        seen.append(item)
        pending.extend(link for link in (item.__cause__, item.__context__) if link is not None)
    assert not any(_KEY in str(item) for item in seen)
    assert all(item.__traceback__ is None for item in seen)


def test_survives_a_cause_cycle() -> None:
    first = ValueError(f"leak {_KEY}")
    second = ValueError("fine")
    first.__cause__ = second
    second.__cause__ = first
    safe = redact_error(first, _KEY)
    assert str(safe) == f"{_PREFIX}leak [redacted]"
    assert safe.__cause__ is not None
    assert safe.__cause__.__cause__ is safe


class _Endless(Exception):
    """A cause property that makes a new error on every read."""

    @property
    def __cause__(self) -> BaseException:  # type: ignore[override]
        return _Endless(f"leak {_KEY}")


def test_stops_at_the_link_limit_when_a_cause_keeps_making_new_errors() -> None:
    safe: BaseException | None = redact_error(_Endless(f"leak {_KEY}"), _KEY)
    count = 0
    while safe is not None:
        count += 1
        assert str(safe).endswith(": leak [redacted]")
        safe = safe.__cause__
    assert count == _FIXTURE["maxLinks"]
