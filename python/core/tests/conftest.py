"""Checks every event that any test emits against the event schema.

The runner of a test gets one more reporter, which checks each event against
`spec/schemas/events.schema.json`. A test fails at its end when any event was not valid. This holds
for every run in every test, also for a run that has no reporter of its own.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence

import pytest

from python.core.tests.support import event_problems
from trialkit.core import Event, Reporter
from trialkit.core._events import EventBus


class _CheckedBus(EventBus):
    invalid: list[str] = []  # noqa: RUF012 - one list for the test that is running

    def __init__(self, run_id: str, reporters: Sequence[Reporter]) -> None:
        super().__init__(run_id, [*reporters, _Checker()])


class _Checker:
    def on_event(self, event: Event) -> None:
        problems = event_problems(event)
        if problems:
            _CheckedBus.invalid.append(f"{event['type']}: {'; '.join(problems[:3])}")


@pytest.fixture(autouse=True)
def every_event_is_valid(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    _CheckedBus.invalid = []
    monkeypatch.setattr("trialkit.core._run.EventBus", _CheckedBus)
    yield
    assert not _CheckedBus.invalid, f"events that do not match the schema: {_CheckedBus.invalid}"
