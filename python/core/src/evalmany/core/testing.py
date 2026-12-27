"""Helpers for the tests of your own scorers, judges and tasks."""

from __future__ import annotations

from evalmany.core._context import TrialContext
from evalmany.core._jsontext import describe_value, whole_number
from evalmany.core._results import Attachment, TokenUsage, detach

__all__ = ["TestTrialContext", "trial_context"]


class TestTrialContext(TrialContext):
    """A trial context with snapshots of what a test recorded."""

    # pytest inspects imported library classes whose names begin with Test.
    __test__ = False

    __slots__ = ()

    @property
    def attachments(self) -> tuple[Attachment, ...]:
        with self._lock:
            return detach(tuple(self._attachments))

    @property
    def usage(self) -> TokenUsage | None:
        with self._lock:
            return self._usage.snapshot() if self._usage.visible() else None

    @property
    def metrics(self) -> dict[str, float]:
        with self._lock:
            return detach(self._metrics)


def trial_context(*, case_id: str = "case", trial: int = 1) -> TestTrialContext:
    """Makes the context to call a scorer or a task by hand, as a unit test does.

    ```python
    ctx = trial_context(case_id="double-charge")
    result = await my_scorer.score(case, output, ctx)
    ```

    The context works as the context of a real trial does, but no run or reporter sees what the
    scorer records on it. A test can read `attachments`, `usage`, `metrics` and `spans`.
    `case_id` is a non-empty string, and `trial` is an integer of 1 or more.
    """
    __tracebackhide__ = True
    if not isinstance(case_id, str) or case_id == "":
        raise TypeError(
            f"trial_context: case_id must be a non-empty string, got {describe_value(case_id)}"
        )
    count = whole_number(trial)
    if count is None or count < 1:
        raise ValueError(
            f"trial_context: trial must be an integer >= 1, got {describe_value(trial)}"
        )
    return TestTrialContext(case_id, count)
