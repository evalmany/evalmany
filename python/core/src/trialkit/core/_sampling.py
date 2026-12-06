"""Case sampling: which cases of a dataset a run keeps. `spec/sampling.md` is the contract."""

from __future__ import annotations

import hashlib
from collections.abc import Sequence
from fractions import Fraction
from typing import Any, TypedDict

from trialkit.core._definitions import EvalCase
from trialkit.core._jsontext import utf16_order


class SampleOptions(TypedDict):
    """The option `sample`: keep at most `cases` cases, chosen by `seed`.

    `cases` is an integer from 1 to 9007199254740991. `seed` is a non-empty string. The same seed
    keeps the same cases of the same dataset, in both languages.
    """

    cases: int
    seed: str


# The largest integer that JavaScript counts exactly: one limit in both languages.
MAX_SAMPLE_CASES = 2**53 - 1

# A case sorts by its hash. The order of the id breaks a tie, as `spec/sampling.md` says.
_Rank = tuple[bytes, bytes, str]


def select_cases(
    cases: Sequence[EvalCase[Any, Any]], rule: SampleOptions | None
) -> Sequence[EvalCase[Any, Any]]:
    """The cases that `rule` keeps, in the order of `cases`: `cases` itself when it keeps them all.

    Cases with one set of tags form a stratum. Each stratum keeps a case before any stratum
    keeps a second one, and the extra slots go to the largest strata first.
    """
    if rule is None or len(cases) <= rule["cases"]:
        return cases
    seed = rule["seed"]
    strata: dict[frozenset[str], list[_Rank]] = {}
    for case in cases:
        digest = hashlib.sha256(f"{seed}\n{case.id}".encode()).digest()
        strata.setdefault(frozenset(case.tags), []).append((digest, utf16_order(case.id), case.id))
    groups = sorted((sorted(group) for group in strata.values()), key=lambda group: group[0])
    kept = {group[0][2] for group in groups[: rule["cases"]]}
    if len(groups) < rule["cases"]:
        kept.update(_extra_ids(groups, rule["cases"] - len(groups)))
    return tuple(case for case in cases if case.id in kept)


def _extra_ids(groups: Sequence[Sequence[_Rank]], count: int) -> list[str]:
    """The ids that fill `count` more slots by the method of highest averages.

    The slot `n` of a stratum (the `n`-th case after its first) has the priority `size / n`.
    Equal priorities go to the stratum that ranks first.
    """
    slots = [
        (-Fraction(len(group), slot), rank, group[slot][2])
        for rank, group in enumerate(groups)
        for slot in range(1, min(len(group), count + 1))
    ]
    slots.sort()
    return [case_id for _, _, case_id in slots[:count]]
