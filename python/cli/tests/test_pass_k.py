"""The `aggregate` block of `spec/fixtures/pass-at-k.json`, through the pass@k summary of a run."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

from trialkit.cli._history.types import HistoryRun, RunPolicy
from trialkit.cli._rates import summarize_pass_k

ROOT = Path(__file__).resolve().parents[3]
AGGREGATE = json.loads((ROOT / "spec/fixtures/pass-at-k.json").read_text(encoding="utf-8"))[
    "aggregate"
]
POLICY = cast("RunPolicy", {"trials": 5, "verdict": "all", "earlyStop": False, "errorRetries": 0})


def fixture_run() -> HistoryRun:
    """A run with the cases of the fixture: five trials each, and no early stop."""
    cases = [
        {
            **item,
            "caseId": str(index),
            "tags": [],
            "errors": 1 if item["outcome"] == "error" else 0,
        }
        for index, item in enumerate(AGGREGATE["cases"])
    ]
    return cast("HistoryRun", {"policy": POLICY, "cases": cases})


def test_the_mean_is_over_the_verdict_cases_that_have_k_counted_trials() -> None:
    summary = summarize_pass_k(fixture_run(), AGGREGATE["k"])

    assert {key: summary[key] for key in ("included", "excluded", "passAtK", "passHatK")} == {
        key: AGGREGATE[key] for key in ("included", "excluded", "passAtK", "passHatK")
    }


def test_each_case_keeps_its_own_estimate_and_a_case_that_does_not_count_has_none() -> None:
    cases: list[dict[str, Any]] = summarize_pass_k(fixture_run(), AGGREGATE["k"])["cases"]

    assert [(case["caseId"], case["passAtK"], case["passHatK"]) for case in cases] == [
        ("0", 0.9, 0.3),
        ("1", 1, 1),
        ("2", 0, 0),
        ("3", None, None),  # one counted trial: fewer than k
        ("4", None, None),  # the case ended in error
        ("5", None, None),  # the case is a known failure
    ]


def test_no_case_counts_when_k_is_more_than_the_trials_of_each_case() -> None:
    summary = summarize_pass_k(fixture_run(), 6)

    assert (summary["included"], summary["excluded"]) == (0, AGGREGATE["included"] + 1)
    assert (summary["passAtK"], summary["passHatK"]) == (None, None)
    assert summary["reason"]
