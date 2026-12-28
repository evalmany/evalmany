"""The cases that a comparison covers when a run recorded a case sample."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TypedDict

from evalmany.cli._history.types import CaseRecord, HistoryRun, SampleRecord


class CaseCoverage(TypedDict):
    """The case results of a run that does not cover its dataset: a sample, a filter or a stop."""

    ran: int  # the case results in the run
    planned: int  # the cases that the run planned: its sample, or else the dataset
    total: int  # the cases of the dataset


def case_coverage(run: HistoryRun) -> CaseCoverage | None:
    ran, total = len(run["cases"]), run["dataset"]["size"]
    if ran >= total:
        return None
    sample = run.get("sample")
    return {"ran": ran, "planned": total if sample is None else len(sample["ids"]), "total": total}


def coverage_text(coverage: CaseCoverage) -> str:
    """`1 of 4 cases ran`; for a sample, `sample of 2 of 4 cases`, and what of it ran when not all
    did."""
    ran, planned, total = coverage["ran"], coverage["planned"], coverage["total"]
    if planned == total:
        return f"{ran} of {total} cases ran"
    sample = f"sample of {planned} of {total} cases"
    return f"{ran} of {planned} cases ran, {sample}" if ran < planned else sample


class CaseSampleError(Exception):
    """Two sampled runs chose different cases, so no comparison of them is meaningful."""


@dataclass(frozen=True, slots=True)
class CaseScope:
    """The case records of each side that the comparison uses, and the sample that selected them."""

    base: dict[str, CaseRecord]
    head: dict[str, CaseRecord]
    sample: SampleRecord | None
    base_size: int | None
    head_size: int | None


def sample_scope(base: HistoryRun | None, head: HistoryRun | None, series: str) -> CaseScope:
    """Index the cases in the effective sample. Two completed reduced samples must agree."""
    base_plan = base.get("sample") if base else None
    head_plan = head.get("sample") if head else None
    before, after = _reduced(base_plan), _reduced(head_plan)
    reduced = after or before
    sample = reduced or head_plan or base_plan
    if (
        before is not None
        and after is not None
        and base is not None
        and head is not None
        and base["completed"]
        and head["completed"]
        and before["ids"] != after["ids"]
    ):
        raise CaseSampleError(
            f"cannot compare {series}: different sampled case ids; "
            "use matching lists or run without sampling"
        )
    cohort = set(reduced["ids"]) if reduced is not None else None
    base_scope = None if base is None else reduced or base_plan
    head_scope = None if head is None else reduced or head_plan
    return CaseScope(
        _index_cases(base, cohort),
        _index_cases(head, cohort),
        sample,
        len(base_scope["ids"]) if base_scope is not None else None,
        len(head_scope["ids"]) if head_scope is not None else None,
    )


def _reduced(sample: SampleRecord | None) -> SampleRecord | None:
    return sample if sample is not None and len(sample["ids"]) < sample["total"] else None


def _index_cases(run: HistoryRun | None, ids: set[str] | None) -> dict[str, CaseRecord]:
    return {
        record["caseId"]: record
        for record in (run["cases"] if run is not None else [])
        if ids is None or record["caseId"] in ids
    }
