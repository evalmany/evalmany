"""`read_template` reads the template files that `readTemplate` reads, with the same results."""

from __future__ import annotations

import asyncio
import builtins
import json
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import EvalCase, TrialContext
from trialkit.judge import (
    JudgeTemplate,
    Metric,
    ModelReply,
    ModelRequest,
    from_function,
    load_template,
    metric_judge,
)
from trialkit.judge.metrics import faithfulness_v1
from trialkit.judge.yaml import read_template

FOLDER = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "read-template-files"
FILES: dict[str, dict[str, Any]] = json.loads((FOLDER / "expected.json").read_text("utf-8"))[
    "files"
]


def _as_json(template: JudgeTemplate) -> dict[str, Any]:
    """The template as the corpus writes it: the fields that it has, as plain JSON."""
    fields = asdict(template)
    present = {key: value for key, value in fields.items() if value is not None}
    loaded: dict[str, Any] = json.loads(json.dumps(present))
    return loaded


def test_corpus_lists_every_file() -> None:
    assert set(FILES) == {file.name for file in FOLDER.iterdir() if file.suffix == ".yaml"}


@pytest.mark.parametrize("name", list(FILES))
def test_shared_corpus(name: str) -> None:
    fixture = FILES[name]
    file = FOLDER / name
    if "error" in fixture:
        error = fixture["error"]
        with pytest.raises(TypeError) as caught:
            read_template(file)
        where = f"{file}:{error['line']}" if "line" in error else str(file)
        assert str(caught.value) == f"{where}: {error['reason']}"
    else:
        loaded = read_template(file)
        assert _as_json(loaded) == fixture["template"]
        # The result is what `load_template` makes of the same data.
        assert loaded == load_template(fixture["template"])


def test_the_error_of_load_template_is_the_cause_of_a_template_that_it_refuses() -> None:
    with pytest.raises(TypeError) as caught:
        read_template(FOLDER / "version-number.yaml")
    assert isinstance(caught.value.__cause__, TypeError)
    assert str(caught.value.__cause__) == FILES["version-number.yaml"]["error"]["reason"]


def test_a_missing_cases_package_names_the_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    original = builtins.__import__

    def missing(name: str, *args: Any, **kwargs: Any) -> Any:
        if name == "trialkit.cases":
            raise ModuleNotFoundError("No module named 'trialkit.cases'", name="trialkit.cases")
        return original(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", missing)
    with pytest.raises(ImportError, match=r"^read_template requires trialkit-cases; pip install"):
        read_template(FOLDER / "metric.yaml")


def test_a_metric_from_a_template_file_sends_the_text_of_the_file() -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text='{"reason": "Polite.", "pass": true}', model="fake")

    metric: Metric[Any] = Metric(read_template(FOLDER / "metric.yaml"))
    judge: Any = metric_judge(metric, model=from_function("fake:judge", reply))
    evidence = {"request": "Can I pay later?", "answer": "Yes, thank you for asking."}
    score = asyncio.run(
        judge.score(EvalCase("c", "input"), evidence, TrialContext("c", 1, lambda *_: None))
    )
    assert (judge.name, judge.version) == ("polite-answer", "polite-answer@1:reply2")
    assert score.passed
    assert score.data["judge"]["template"] == "polite-answer@1"
    system, user = requests[0].messages[0].content, requests[0].messages[1].content
    assert "The answer is polite." in system
    assert user == (
        "<request>\nCan I pay later?\n</request>\n\n"
        "<answer>\nYes, thank you for asking.\n</answer>\n\n"
        "Assess the evidence. Reply with the JSON object only."
    )


def test_the_system_and_user_text_of_a_file_is_the_prompt_of_a_built_in_metric() -> None:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text='{"reason": "Supported.", "pass": true}', model="fake")

    mine = read_template(FOLDER / "faithfulness-strict.yaml")
    judge: Any = metric_judge(
        faithfulness_v1,
        model=from_function("fake:judge", reply),
        prompt={"system": mine.system, "user": mine.user},
    )
    evidence = {
        "request": "Which plan includes phone support?",
        "sources": ["Pro includes phone support."],
        "answer": "The Pro plan.",
    }
    score = asyncio.run(
        judge.score(EvalCase("c", "input"), evidence, TrialContext("c", 1, lambda *_: None))
    )
    # The metric stays faithfulness@1: only its system and user text came from the file.
    assert judge.version == "faithfulness@1:reply2"
    assert score.data["judge"]["template"] == "faithfulness@1"
    assert score.data["judge"]["promptSource"] == "override"
    system, user = requests[0].messages[0].content, requests[0].messages[1].content
    assert system == mine.system.replace("{{rubric}}", "(none)")
    assert user == (
        "<request>\nWhich plan includes phone support?\n</request>\n\n"
        '<sources>\n[{"id":1,"text":"Pro includes phone support."}]\n</sources>\n\n'
        "<answer>\nThe Pro plan.\n</answer>"
    )
