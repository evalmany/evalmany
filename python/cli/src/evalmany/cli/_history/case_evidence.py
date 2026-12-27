"""Reject malformed case results before choosing the comparison cohort."""

from __future__ import annotations

from collections.abc import Sequence

from evalmany.cli._history.types import CaseRecord, SampleRecord
from evalmany.core.internal import json_text


class InvalidCaseEvidence(ValueError):
    """A case result cannot be used as comparison evidence."""


def validate_case_evidence(
    run_id: str, cases: Sequence[CaseRecord], sample: SampleRecord | None
) -> None:
    """Reject repeated results and results outside a no-drop plan."""
    planned = (
        set(sample["ids"]) if sample is not None and len(sample["ids"]) == sample["total"] else None
    )
    seen: set[str] = set()
    for case in cases:
        case_id = case["caseId"]
        if case_id in seen:
            raise InvalidCaseEvidence(
                f"run {json_text(run_id)}: duplicate case result {json_text(case_id)}"
            )
        if planned is not None and case_id not in planned:
            raise InvalidCaseEvidence(
                f"run {json_text(run_id)}: case result {json_text(case_id)} "
                "is outside the no-drop sample"
            )
        seen.add(case_id)
