"""Both languages assemble the prompts pinned in spec."""

from __future__ import annotations

import asyncio
import json
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import EvalCase, TrialContext
from trialkit.judge import (
    ModelReply,
    ModelRequest,
    classifier_judge,
    classifier_v1,
    classifier_v2,
    from_function,
    rubric_judge,
    rubric_v1,
    rubric_v2,
    trajectory_v1,
)

ROOT = Path(__file__).resolve().parents[3]
ROWS = json.loads((ROOT / "spec/fixtures/judge-prompts/cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("row", ROWS, ids=lambda row: f"{row['kind']}@{row['version']}")
def test_assembled_prompt(row: dict[str, Any]) -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        text = (
            '{"reason":"r","pass":true}'
            if row["kind"] == "rubric"
            else '{"reason":"r","label":"good"}'
        )
        return ModelReply(text=text, model="fake")

    options: dict[str, Any] = {"model": from_function("fake:judge", reply), "rubric": row["rubric"]}
    if row["context"] is not None:
        options["context"] = lambda _case, _output: row["context"]
    judge: Any = (
        rubric_judge(**options)
        if row["kind"] == "rubric"
        else classifier_judge(**options, choices=row["choices"])
    )
    result = asyncio.run(
        judge.score(
            EvalCase("case", row["input"], row["expected"]),
            row["output"],
            TrialContext("case", 1, lambda *_: None),
        )
    )
    assert judge.version == f"{row['kind']}@{row['version']}"
    assert requests[0].messages[0].content == row["system"]
    assert requests[0].messages[1].content == row["user"]
    assert result.data["judge"]["promptHash"] == row["promptHash"]


def test_shipped_templates_equal_spec() -> None:
    for template in (rubric_v1, rubric_v2, classifier_v1, classifier_v2, trajectory_v1):
        path = ROOT / "spec/judge-templates" / f"{template.id}.v{template.version}.json"
        assert asdict(template) == json.loads(path.read_text(encoding="utf-8"))
