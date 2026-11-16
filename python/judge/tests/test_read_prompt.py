"""`read_prompt` reads the prompt files that `readPrompt` reads, with the same results."""

from __future__ import annotations

import asyncio
import builtins
import json
from pathlib import Path
from typing import Any, assert_type

import pytest

from trialkit.core import Dataset, EvalCase, EvalDefinition, TrialContext, run_eval
from trialkit.core.util import sha256_hex
from trialkit.judge import (
    LabeledOutput,
    ModelClient,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    metric_judge,
)
from trialkit.judge.metrics import faithfulness_v2
from trialkit.judge.yaml import read_prompt

FOLDER = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "read-prompt-files"
FILES: dict[str, dict[str, Any]] = json.loads((FOLDER / "expected.json").read_text("utf-8"))[
    "files"
]

RUBRIC = "Treat a price as a factual claim."
EVIDENCE: dict[str, Any] = {
    "request": "Which plan includes phone support?",
    "sources": ["Pro includes phone support."],
    "answer": "The Pro plan.",
}
# What the judge sends for faithfulness.yaml, with this rubric and this evidence.
SYSTEM = (
    "You grade whether a support answer follows from its sources.\n\n"
    "Rubric:\nTreat a price as a factual claim."
)
USER = (
    "<question>\nWhich plan includes phone support?\n</question>\n\n"
    '<sources>\n[{"id":1,"text":"Pro includes phone support."}]\n</sources>\n\n'
    "<answer>\nThe Pro plan.\n</answer>\n\n"
    "Reply with the JSON object only."
)


def _fake_model() -> tuple[ModelClient, list[ModelRequest]]:
    """A judge model that passes every answer, and the requests that it got."""
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text='{"reason": "Supported.", "pass": true}', model="fake")

    return from_function("fake:judge", reply), requests


def _sent(requests: list[ModelRequest]) -> tuple[str, str]:
    return requests[0].messages[0].content, requests[0].messages[1].content


def test_corpus_lists_every_file() -> None:
    assert set(FILES) == {file.name for file in FOLDER.iterdir() if file.suffix == ".yaml"}


@pytest.mark.parametrize("name", list(FILES))
def test_shared_corpus(name: str) -> None:
    fixture = FILES[name]
    file = FOLDER / name
    if "error" in fixture:
        error = fixture["error"]
        with pytest.raises(TypeError) as caught:
            read_prompt(file)
        where = f"{file}:{error['line']}" if "line" in error else str(file)
        assert str(caught.value) == f"{where}: {error['reason']}"
    else:
        # The exact text, byte for byte, and no other key.
        assert read_prompt(file) == fixture["prompt"]


def test_a_path_can_be_a_string() -> None:
    file = FOLDER / "faithfulness.yaml"
    assert read_prompt(str(file)) == FILES["faithfulness.yaml"]["prompt"]


def test_the_error_of_the_prompt_check_is_the_cause_of_a_prompt_that_it_refuses() -> None:
    with pytest.raises(TypeError) as caught:
        read_prompt(FOLDER / "missing-user.yaml")
    assert isinstance(caught.value.__cause__, TypeError)
    assert str(caught.value.__cause__) == FILES["missing-user.yaml"]["error"]["reason"]


def test_a_file_with_crlf_line_breaks_is_the_same_prompt_so_a_checkout_keeps_the_hash(
    tmp_path: Path,
) -> None:
    # A Windows checkout with `core.autocrlf` writes CRLF. The text must not change with it.
    lf = (FOLDER / "faithfulness.yaml").read_bytes()
    crlf = lf.replace(b"\n", b"\r\n")
    assert crlf != lf
    (tmp_path / "faithfulness.yaml").write_bytes(crlf)
    assert read_prompt(tmp_path / "faithfulness.yaml") == FILES["faithfulness.yaml"]["prompt"]


def test_a_missing_cases_package_names_the_extra(monkeypatch: pytest.MonkeyPatch) -> None:
    original = builtins.__import__

    def missing(name: str, *args: Any, **kwargs: Any) -> Any:
        if name == "trialkit.cases":
            raise ModuleNotFoundError("No module named 'trialkit.cases'", name="trialkit.cases")
        return original(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", missing)
    with pytest.raises(ImportError, match=r"^read_prompt requires trialkit-cases; pip install"):
        read_prompt(FOLDER / "faithfulness.yaml")


def test_the_text_of_a_prompt_file_goes_through_a_run_and_is_recorded_as_an_override() -> None:
    model, requests = _fake_model()
    judge = metric_judge(
        faithfulness_v2,
        model=model,
        rubric=RUBRIC,
        prompt=read_prompt(FOLDER / "faithfulness.yaml"),
    )

    async def task(question: str, _ctx: TrialContext) -> dict[str, Any]:
        return {**EVIDENCE, "request": question}

    definition = EvalDefinition(
        name="support",
        dataset=Dataset(id="support", cases=[EvalCase("phone", EVIDENCE["request"])]),
        task=task,
        scorers=[judge],
    )
    score = asyncio.run(run_eval(definition)).cases[0].trials[0].scores[0]
    assert score.passed
    assert len(requests) == 1
    assert _sent(requests) == (SYSTEM, USER)
    # The metric stays faithfulness@2. The source says that the text came from the caller.
    assert score.data["judge"]["template"] == "faithfulness@2"
    assert score.data["judge"]["promptSource"] == "override"
    assert score.data["judge"]["promptHash"] == "sha256:" + sha256_hex(SYSTEM)


def test_the_final_line_break_of_a_text_is_part_of_the_prompt() -> None:
    def send(name: str) -> tuple[tuple[str, str], str]:
        model, requests = _fake_model()
        judge: Any = metric_judge(
            faithfulness_v2, model=model, rubric=RUBRIC, prompt=read_prompt(FOLDER / name)
        )
        ctx = TrialContext("c", 1, lambda *_: None)
        score = asyncio.run(judge.score(EvalCase("c", "input"), EVIDENCE, ctx))
        return _sent(requests), score.data["judge"]["promptHash"]

    stripped, stripped_hash = send("faithfulness.yaml")
    kept, kept_hash = send("keep-final-newline.yaml")
    assert stripped == (SYSTEM, USER)
    assert kept == (SYSTEM + "\n", USER + "\n")
    assert kept_hash == "sha256:" + sha256_hex(SYSTEM + "\n")
    assert kept_hash != stripped_hash


def test_a_prompt_with_a_placeholder_that_the_metric_does_not_have_is_refused_when_made() -> None:
    model, requests = _fake_model()
    # The file is a valid prompt: only the metric knows which placeholders it needs.
    prompt = read_prompt(FOLDER / "other-metric.yaml")
    with pytest.raises(TypeError) as caught:
        metric_judge(faithfulness_v2, model=model, prompt=prompt)
    assert str(caught.value) == (
        "metric_judge: faithfulness@2: prompt.user has the unknown placeholder {{input}}; "
        "this metric knows {{request}}, {{sources}}, {{answer}} in user"
    )
    assert requests == []


def test_calibrate_reports_the_judge_with_the_source_override() -> None:
    model, _requests = _fake_model()
    judge = metric_judge(
        faithfulness_v2,
        model=model,
        rubric=RUBRIC,
        prompt=read_prompt(FOLDER / "faithfulness.yaml"),
    )
    labeled = [LabeledOutput(EvalCase("phone", EVIDENCE["request"]), EVIDENCE, label=True)]
    report = asyncio.run(calibrate(judge, labeled))
    assert report.errors == []
    assert report.judge is not None
    assert (report.judge.template, report.judge.prompt_source) == ("faithfulness@2", "override")
    assert report.judge.prompt_hash == "sha256:" + sha256_hex(SYSTEM)


def test_the_result_is_what_the_prompt_option_takes_so_a_call_needs_no_cast() -> None:
    prompt = read_prompt(FOLDER / "faithfulness.yaml")
    # mypy checks both lines of this test: `prompt` takes a `Mapping[str, str]`, and a result of
    # `dict[str, Any]`, as `read_yaml_mapping` gives, would not be a `dict[str, str]`.
    assert_type(prompt, dict[str, str])
    model, _requests = _fake_model()
    assert metric_judge(faithfulness_v2, model=model, prompt=prompt).name == "faithfulness"
