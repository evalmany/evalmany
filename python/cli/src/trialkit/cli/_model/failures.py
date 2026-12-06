"""Gate categories and bounded recorded error evidence, shared with the TypeScript CLI."""

from __future__ import annotations

import re
from collections.abc import Iterable, Sequence

from trialkit.cli._history.types import CaseRecord, CheckRecord
from trialkit.cli._model.types import (
    ErrorEvidence,
    EvalComparison,
    FailureCategory,
    GateReasons,
    NotCompared,
)
from trialkit.cli._util import names_order

FAILURE_CATEGORIES: tuple[FailureCategory, ...] = (
    "quality-regression",
    "errors-infrastructure",
    "errors-misuse",
    "errors-unclassified",
    "coverage",
    "cost",
)


def _short_error_message(message: str | None) -> str:
    first = re.split(r"[\r\n\u2028\u2029]", message or "", maxsplit=1)[0]
    cut = re.search(
        r"(?<![A-Za-z0-9+.-])([Hh][Tt][Tt][Pp][Ss]?://)"
        r"([^/\\;?#\u0009-\u000d\u001c-\u0020\u0085\u00a0\u1680\u2000-\u200a"
        r"\u2028\u2029\u202f\u205f\u3000\ufeff]+)|[\\/]",
        first,
    )
    safe = first
    if cut is not None:
        scheme = cut[1] or ""
        authority = cut[2] or ""
        host = authority[authority.rfind("@") + 1 :]
        safe = first[: cut.start()] + scheme + host + "[path]"
    safe = safe or "message not recorded"
    return safe[:200] + "…" if len(safe) > 200 else safe


def case_for_flip(record: CaseRecord) -> CaseRecord:
    """Copy error-bearing fields without changing the input history."""
    detail = record.get("error")
    message = detail.get("message") if detail else None
    reason = record.get("reason") if record["outcome"] == "error" else None
    if message is None and reason is None:
        return record
    safe: CaseRecord = {**record}
    if message is not None and detail is not None:
        safe["error"] = {**detail, "message": _short_error_message(message)}
    if reason is not None:
        safe["reason"] = _short_error_message(reason)
    return safe


def check_for_flip(record: CheckRecord) -> CheckRecord:
    reason = record.get("reason")
    if record["outcome"] != "error" or reason is None:
        return record
    return {**record, "reason": _short_error_message(reason)}


def error_evidence(
    cases: Iterable[CaseRecord], checks: Sequence[CheckRecord]
) -> list[ErrorEvidence]:
    """Use recorded classes only; old histories remain unclassified."""
    errors: list[ErrorEvidence] = []
    for record in sorted(cases, key=lambda item: names_order(item["caseId"])):
        if record["outcome"] != "error":
            continue
        detail = record.get("error", {})
        errors.append(
            {
                "kind": "case",
                "name": record["caseId"],
                "errorClass": detail.get("errorClass", "unclassified"),
                "message": _short_error_message(detail.get("message", record.get("reason"))),
            }
        )
    for check in sorted(checks, key=lambda item: names_order(item["name"])):
        if check["outcome"] != "error":
            continue
        errors.append(
            {
                "kind": "check",
                "name": check["name"],
                "errorClass": check.get("errorClass", "unclassified"),
                "message": _short_error_message(check.get("reason")),
            }
        )
    return errors


def failure_categories(
    failure: GateReasons | None, errors: Sequence[ErrorEvidence]
) -> list[FailureCategory]:
    categories: set[str] = set()
    if failure is not None:
        if failure["cases"] or failure["checks"] or failure["trialPassRate"]:
            categories.add("quality-regression")
        if (
            failure.get("removed")
            or failure.get("missingChecks")
            or failure.get("coverage")
            or failure["stoppedEarly"]
            or "baseStoppedBy" in failure
            or "partialTrials" in failure
            or failure.get("partial")
            or failure.get("basePartial")
        ):
            categories.add("coverage")
        if failure.get("cost"):
            categories.add("cost")
    for error in errors:
        categories.add(f"errors-{error['errorClass']}")
    return [category for category in FAILURE_CATEGORIES if category in categories]


def unpaired_categories(series: NotCompared) -> list[FailureCategory]:
    comparison = series.get("comparison")
    categories = set(
        failure_categories(comparison["failure"] if comparison else None, series["errors"])
    )
    coverage = series["coverage"]
    if (
        series["base"] == "incomplete"
        or series["head"] == "incomplete"
        or "headStoppedBy" in series
        or "baseStoppedBy" in series
        or "headPartial" in series
        or series.get("noComparableCases")
        or (coverage["ratio"] == 0 and not coverage["accepted"])
        or (
            series["base"] == "completed"
            and series["head"] == "none"
            and not series.get("baseNoVerdicts")
            and not series.get("allowedRemoval")
        )
    ):
        categories.add("coverage")
    if "cost" in series:
        categories.add("cost")
    return [category for category in FAILURE_CATEGORIES if category in categories]


def total_categories(series: Sequence[EvalComparison | NotCompared]) -> list[FailureCategory]:
    categories = {category for item in series for category in item["failureCategories"]}
    return [category for category in FAILURE_CATEGORIES if category in categories]
