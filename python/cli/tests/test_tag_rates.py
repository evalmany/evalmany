"""Tag-rate intersection and growth through the real comparison model."""

from __future__ import annotations

import json
import time
from collections.abc import Iterator
from pathlib import Path
from typing import cast

from trialkit.cli._history.read import read_history
from trialkit.cli._history.types import CaseRecord, HistoryRun
from trialkit.cli._model.compare import compare_runs
from trialkit.cli._model.types import CompareOptions
from trialkit.cli._render.comparison import render_comparison

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
FIXTURE = json.loads((ROOT / "tag-rates.json").read_text(encoding="utf-8"))


def templates() -> tuple[HistoryRun, HistoryRun]:
    base = read_history([str(ROOT / "histories/gate/base.jsonl")])["runs"][0]
    head = read_history([str(ROOT / "histories/gate/head-configured.jsonl")])["runs"][0]
    return base, head


class CountedTags(list[str]):
    def __init__(self, value: str, meter: dict[str, int]) -> None:
        super().__init__([value])
        self.meter = meter

    def __iter__(self) -> Iterator[str]:
        for item in super().__iter__():
            self.meter["operations"] += 1
            yield item

    def __contains__(self, item: object) -> bool:
        self.meter["operations"] += len(self)
        return super().__contains__(item)


def tagged(count: int, meter: dict[str, int] | None = None) -> tuple[HistoryRun, HistoryRun]:
    base, head = templates()
    template = base["cases"][0]
    before: list[CaseRecord] = []
    after: list[CaseRecord] = []
    for index in range(count):
        tag = f"tag-{index}"
        base_tags = [tag] if meter is None else CountedTags(tag, meter)
        head_tags = [tag] if meter is None else CountedTags(tag, meter)
        before.append({**template, "caseId": f"c{index}", "tags": base_tags})
        after.append({**template, "caseId": f"c{index}", "tags": head_tags})
    return {**base, "cases": before}, {**head, "cases": after}


def test_shared_tags_are_intersected_and_deduplicated() -> None:
    base, head = templates()
    template = base["cases"][0]

    def records(side: str) -> list[CaseRecord]:
        return [
            cast(
                "CaseRecord",
                {
                    **template,
                    "caseId": row["caseId"],
                    "tags": row[f"{side}Tags"],
                    "passes": row[f"{side}Passes"],
                    "failures": 0 if row.get("uncounted") else 3 - row[f"{side}Passes"],
                    **({"outcome": "skip"} if row.get("uncounted") else {}),
                    **(
                        {"inputHash": f"sha256:{('a' if side == 'base' else 'b') * 64}"}
                        if row.get("inputChanged")
                        else {}
                    ),
                },
            )
            for row in FIXTURE["pairs"]
            if row.get(f"{side}Present") is not False
        ]

    result = compare_runs(
        [{**base, "policy": {**base["policy"], "trials": 3}, "cases": records("base")}],
        [{**head, "policy": {**head["policy"], "trials": 3}, "cases": records("head")}],
    )
    tags = result["evals"][0]["tags"]
    for format_ in ("text", "markdown"):
        output = render_comparison(result, format_)
        for expected in FIXTURE["expected"]:
            assert (f"Tag {expected['tag']}" in output) == (
                expected["tag"] in FIXTURE["renderedTags"]
            )
        assert "Tag changed-only" not in output
    assert [row["tag"] for row in tags] == [row["tag"] for row in FIXTURE["expected"]]
    for expected, actual in zip(FIXTURE["expected"], tags, strict=True):
        paired = actual["paired"]
        for name, value in expected.items():
            if name != "tag":
                assert paired[name] == value


def test_only_shared_tag_cases_need_complete_trial_counts() -> None:
    fixture = FIXTURE["completeness"]
    base, head = templates()
    template = base["cases"][0]

    def records(side: str) -> list[CaseRecord]:
        return [
            {
                **template,
                "caseId": row["caseId"],
                "tags": row[f"{side}Tags"],
                "passes": row[f"{side}Trials"],
                "failures": 0,
            }
            for row in fixture["pairs"]
        ]

    for gate_rate in (True, False):
        result = compare_runs(
            [
                {
                    **base,
                    "policy": {**base["policy"], "trials": fixture["trials"]},
                    "cases": records("base"),
                }
            ],
            [
                {
                    **head,
                    "policy": {**head["policy"], "trials": fixture["trials"]},
                    "cases": records("head"),
                }
            ],
            CompareOptions(gate_rate=gate_rate),
        )
        series = result["evals"][0]
        paired = series["rates"]["paired"]
        assert paired["base"] == paired["head"] == 1
        assert (paired["cases"], paired["baseTrials"], paired["headTrials"]) == (4, 9, 11)
        assert paired["change"] is None
        assert "untagged-short" in paired["reason"]
        assert [row["tag"] for row in series["tags"]] == [row["tag"] for row in fixture["expected"]]
        for tag, expected in zip(series["tags"], fixture["expected"], strict=True):
            for name, value in expected.items():
                if name != "tag":
                    assert tag["paired"][name] == value
            assert tag["paired"].get("reason") == expected.get("reason")
        assert result["failureCategories"] == (["coverage"] if gate_rate else [])


def test_tag_membership_work_is_linear() -> None:
    for count in (100, 200):
        meter = {"operations": 0}
        base, head = tagged(count, meter)
        assert len(compare_runs([base], [head])["evals"][0]["tags"]) == count
        assert meter["operations"] <= 20 * count


def best_cpu(count: int) -> float:
    base, head = tagged(count)
    compare_runs([base], [head])
    samples = []
    for _ in range(3):
        start = time.process_time()
        repetitions = 0
        while True:
            assert len(compare_runs([base], [head])["evals"][0]["tags"]) == count
            repetitions += 1
            elapsed = time.process_time() - start
            if elapsed >= 0.1 or repetitions >= 1000:
                break
        samples.append(elapsed / repetitions)
    return min(samples)


def test_tag_rate_cpu_growth() -> None:
    small, large = best_cpu(600), best_cpu(2400)
    print(f"tag rates CPU: 600={small * 1000:.2f} ms, 2400={large * 1000:.2f} ms")
    assert large / small < 8
