"""The sample that `RunStarted` records (`spec/run-files.md`). The reader and `compare_runs` share
this check, so a run whose sample is not valid never stands in for a valid one."""

from __future__ import annotations

from typing import TypeGuard

from trialkit.cli._history.types import SampleRecord
from trialkit.cli._model._counts import safe_count
from trialkit.core.internal import json_text
from trialkit.core.util import is_plain_object


class InvalidSample(ValueError):
    """A `RunStarted.sample` that breaks the contract."""


def recorded_sample(sample: object, size: object, run_id: str) -> SampleRecord:
    """The valid sample of a run. `size` is `dataset.size` of the run. A run without a sample
    does not call this function.

    Raises `InvalidSample` when `cases`, `seed`, `total` or `ids` break the contract: `total` must
    equal `size`, and `ids` must hold the smaller of `cases` and `total` distinct ids. A JSON
    `null` is not a sample.
    """
    if is_plain_object(sample):
        cases, seed, ids, total = (sample.get(name) for name in ("cases", "seed", "ids", "total"))
        if (
            safe_count(cases)
            and cases > 0
            and safe_count(total)
            and total > 0
            and safe_count(size)
            and total == size
            and isinstance(seed, str)
            and _well_formed(seed)
            and _valid_ids(ids, int(min(cases, total)))
        ):
            return {"cases": int(cases), "seed": seed, "total": int(total), "ids": list(ids)}
    raise InvalidSample(f"RunStarted: invalid sample in run {json_text(run_id)}")


def _well_formed(seed: str) -> bool:
    """A non-empty string that has UTF-8 bytes: no unpaired surrogate."""
    try:
        seed.encode()
    except UnicodeEncodeError:
        return False
    return seed != ""


def _valid_ids(ids: object, size: int) -> TypeGuard[list[str]]:
    if not isinstance(ids, list) or len(ids) != size:
        return False
    seen: set[str] = set()
    for case_id in ids:
        if not isinstance(case_id, str) or case_id == "" or case_id in seen:
            return False
        seen.add(case_id)
    return True
