"""Shared judge reply, option and template contracts; no provider calls."""

from __future__ import annotations

import asyncio
import copy
import json
import re
from collections.abc import Callable
from dataclasses import asdict, dataclass, replace
from enum import StrEnum
from functools import partial
from pathlib import Path
from typing import Any, cast

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    TrialContext,
    run_eval,
)
from evalmany.core._errors import error_class
from evalmany.core.util import canonical_json, sha256_hex
from evalmany.judge import (
    ModelClient,
    ModelReply,
    ModelRequest,
    _templates,
    classifier_judge,
    classifier_v1,
    from_function,
    load_template,
    metric_judge,
    pairwise_judge,
    rubric_judge,
    rubric_v1,
    trajectory_judge,
)
from evalmany.judge._judge import _read
from evalmany.judge._reply import read_object
from evalmany.judge.metrics import faithfulness_v1
from python.judge.tests.support import score_judge as _score

ROOT = Path(__file__).resolve().parents[3]
REPLIES = json.loads((ROOT / "spec/fixtures/judge-replies.json").read_text(encoding="utf-8"))
OPTIONS = json.loads((ROOT / "spec/fixtures/judge-options.json").read_text(encoding="utf-8"))
# The template kinds of the `contracts` rows. The built-in metric templates are metric templates,
# which these judges refuse, so each kind is a generic template with the fields that its row tests.
CONTRACT_TEMPLATES = {
    "requires-expected": load_template(replace(rubric_v1, requires=["expected"])),
    "no-expected": load_template(
        replace(
            rubric_v1,
            user="<input>\n{{input}}\n</input>\n\n<output>\n{{output}}\n</output>\n\n"
            "Assess the evidence. Reply with the JSON object only.",
        )
    ),
    "fixed-labels": load_template(
        replace(classifier_v1, labels=["sufficient", "insufficient", "conflicting"])
    ),
}


def _model(*, label: str | None = None) -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        fields = {"reason": "r", "pass": True} if label is None else {"reason": "r", "label": label}
        return ModelReply(text=json.dumps(fields), model="fake")

    return from_function("fake:judge", reply), requests


@pytest.mark.parametrize("kind", ["verdict", "choice"])
def test_shared_replies(kind: str) -> None:
    for row in REPLIES[kind]:
        reply = ModelReply(text=row.get("text", ""), model="fake", json=row.get("json"))
        choices = {"neutral": 0.5} if kind == "choice" else None
        if "error" in row:
            with pytest.raises(InfrastructureError) as caught:
                _read(reply, choices, None)
            assert row["error"] in str(caught.value), row["id"]
        else:
            value, passed, reason, label = _read(reply, choices, None)
            assert reason == row.get("reason", "r"), row["id"]
            if kind == "verdict":
                assert passed is row["pass"], row["id"]
            else:
                assert (value, label) == (row["value"], row["label"]), row["id"]


@pytest.mark.parametrize("row", REPLIES["object"], ids=lambda row: row["id"])
def test_shared_object_comparison(row: dict[str, Any]) -> None:
    if "error" in row:
        with pytest.raises(InfrastructureError) as caught:
            read_object(row["text"], row["json"], "judge")
        assert str(caught.value) == f"judge reply unreadable: {row['error']}"
    else:
        assert read_object(row["text"], row["json"], "judge") == json.loads(row["text"])


@pytest.mark.parametrize("text", ["", '{"pass":true,"reason":"fine"}'])
def test_reply_accepts_str_enum_keys_with_or_without_text(text: str) -> None:
    class Field(StrEnum):
        REASON = "reason"
        PASS = "pass"

        def __str__(self) -> str:
            raise AssertionError("reply readers must not stringify structured keys")

    reply = ModelReply(text=text, model="fake", json={Field.REASON: "fine", Field.PASS: True})
    assert _read(reply, None, None) == (1, True, "fine", None)


def test_reply_rejects_duplicate_normalized_keys() -> None:
    class Alias(str):
        def __hash__(self) -> int:
            return 0 if str.__hash__(self) != 0 else 1

    structured = {"reason": "fine", Alias("reason"): "fine"}
    assert len(structured) == 2
    with pytest.raises(InfrastructureError) as caught:
        read_object('{"reason":"fine","pass":true}', structured, "judge")
    assert str(caught.value) == "judge reply unreadable: text and structured output must match"


def test_reply_does_not_traverse_a_mismatched_structured_subtree() -> None:
    nodes: list[object] = []
    nodes.extend([nodes, nodes])
    with pytest.raises(InfrastructureError) as caught:
        read_object('{"reason":"fine","pass":true}', {"reason": nodes, "pass": True}, "judge")
    assert str(caught.value) == "judge reply unreadable: text and structured output must match"


def test_different_reason_diagnostic_does_not_print_payloads() -> None:
    text = '{"reason":"fine","pass":true}'
    structured = {"reason": "private" * 1_000, "pass": True}
    with pytest.raises(InfrastructureError) as caught:
        read_object(text, structured, "judge")
    assert str(caught.value) == "judge reply unreadable: text and structured output must match"


@pytest.mark.parametrize("key", ["rubrics", "temperatures"])
def test_shared_scalar_options(key: str) -> None:
    for row in OPTIONS[key]:
        model, requests = _model()
        options: dict[str, Any] = {"model": model, "rubric": "r"}
        options["rubric" if key == "rubrics" else "temperature"] = row["value"]
        makers: tuple[Callable[..., Scorer[Any, Any, Any]], ...] = (
            rubric_judge,
            partial(classifier_judge, choices={"yes": 1}),
            trajectory_judge,
            partial(metric_judge, faithfulness_v1),
            pairwise_judge,
        )
        for make in makers:
            if "error" in row:
                with pytest.raises((TypeError, ValueError)) as caught:
                    make(**options)
                assert row["error"] in str(caught.value), row["id"]
            else:
                make(**options)
        assert not requests


@pytest.mark.parametrize("row", OPTIONS["choices"], ids=lambda row: row["id"])
def test_shared_choices(row: dict[str, Any]) -> None:
    model, requests = _model(label=row.get("labels", ["unused"])[0])
    if "error" in row:
        with pytest.raises((TypeError, ValueError)) as caught:
            classifier_judge(model=model, rubric="r", choices=row["value"])
        assert row["error"] in str(caught.value)
        if "cause" in row:
            assert isinstance(caught.value.__cause__, TypeError)
            assert row["cause"] in str(caught.value.__cause__)
        assert not requests
    else:
        _score(classifier_judge(model=model, rubric="r", choices=row["value"]))
        assert (
            "\n".join(f"- {json.dumps(label)}" for label in row["labels"])
            in requests[0].messages[0].content
        )


@pytest.mark.parametrize("row", OPTIONS["references"], ids=lambda row: row["id"])
def test_shared_references(row: dict[str, Any]) -> None:
    model, requests = _model()
    picks: list[Any] = []

    def pick(value: Any) -> str:
        picks.append(value)
        return str(value["answer"])

    options: dict[str, Any] = {"model": model, "rubric": "r"}
    if row.get("picked"):
        options["expected"] = pick
    if "fixed" in row:
        options["expected"] = row["fixed"]
    _score(rubric_judge(**options), expected=row.get("value"))
    assert len(picks) == row["calls"]
    assert f"<expected>\n{row['text']}\n</expected>" in requests[0].messages[1].content


@pytest.mark.parametrize("row", OPTIONS["defaultText"], ids=lambda row: row["id"])
def test_shared_default_text(row: dict[str, Any]) -> None:
    model, requests = _model()
    judge = rubric_judge(model=model, rubric="r")
    if "error" in row:
        with pytest.raises(TypeError) as caught:
            _score(judge, output=row["value"])
        assert row["error"] in str(caught.value)
        assert error_class(caught.value) == "error"
        assert not requests
    else:
        _score(judge, output=row["value"])
        assert f"<output>\n{row['text']}\n</output>" in requests[0].messages[1].content
        if "hashText" in row:
            hashed = rubric_judge(
                model=model, rubric="r", template=replace(rubric_v1, system="{{input}}")
            )
            result = _score(hashed, input=row["value"])
            assert result.data["judge"]["promptHash"] == "sha256:" + sha256_hex(row["hashText"])
            assert requests[-1].messages[0].content == row["value"]


@pytest.mark.parametrize("row", OPTIONS["contracts"], ids=lambda row: row["id"])
def test_shared_template_contracts(row: dict[str, Any]) -> None:
    model, requests = _model()
    options: dict[str, Any] = {"model": model, "rubric": "r"}
    if "fixed" in row:
        options["expected"] = row["fixed"]
    make: Callable[..., Scorer[Any, Any, Any]]
    options["template"] = CONTRACT_TEMPLATES[row["template"]]
    if row["template"] == "fixed-labels":
        options["choices"] = row["choices"]
        make = classifier_judge
    else:
        make = rubric_judge
    if "creationError" in row:
        with pytest.raises((TypeError, ValueError)) as caught:
            make(**options)
        assert row["creationError"] in str(caught.value)
        assert not requests
        return
    judge = make(**options)
    if row["template"] == "fixed-labels":
        return
    if "error" in row:
        with pytest.raises(TypeError) as caught:
            _score(judge, expected=row.get("expected"))
        assert row["error"] in str(caught.value)
        assert error_class(caught.value) == "error"
        assert not requests
    else:
        assert _score(judge, expected=row.get("expected")).passed


@pytest.mark.parametrize("row", OPTIONS["passRuleLast"], ids=lambda row: row["id"])
def test_shared_pass_rule_runs_last(row: dict[str, Any]) -> None:
    model, requests = _model()
    asked: list[str] = []

    def pass_label(label: str) -> bool:
        asked.append(label)
        raise RuntimeError("the pass rule ran")

    options: dict[str, Any] = {
        "model": model,
        "rubric": "r",
        "choices": {"yes": 1, "no": 0},
        "pass_label": pass_label,
        **row.get("options", {}),
    }
    if "expectedLabels" in options:
        options["expected_labels"] = options.pop("expectedLabels")
    if "template" in row:
        options["template"] = CONTRACT_TEMPLATES["fixed-labels"]
    with pytest.raises((TypeError, ValueError)) as caught:
        classifier_judge(**options)
    assert row["error"] in str(caught.value)
    assert not asked
    assert not requests


@pytest.mark.parametrize("row", OPTIONS["settings"], ids=lambda row: row["id"])
def test_shared_settings_provenance(row: dict[str, Any]) -> None:
    settings = row["settings"]
    kind = row.get("judge", "classifier")
    model, _requests = _model(label="ok" if kind == "classifier" else None)
    picks: list[str] = []

    def passed(label: str) -> bool:
        picks.append(label)
        return bool(settings["passByLabel"][label])

    options: dict[str, Any] = {
        "model": model,
        "rubric": "r",
        "temperature": settings["temperature"],
    }
    ctx = TrialContext("c", 1, lambda *_: None)
    judge: Scorer[Any, Any, Any]
    if kind == "classifier":
        if row.get("custom"):
            options["pass_label"] = passed
        judge = classifier_judge(**options, choices=settings["choices"])
    elif kind == "trajectory":
        judge = trajectory_judge(**options)
        ctx.span({"name": "chat", "spanId": "s", "status": "ok", "attributes": {}})
    else:
        judge = rubric_judge(**options)
    if row.get("custom"):
        assert picks == list(settings["choices"])
    result = _score(judge, ctx=ctx)
    for key, value in settings.items():
        assert result.data["judge"][key] == value
    assert "sha256:" + sha256_hex(canonical_json(settings)) == row["settingsHash"]
    assert result.data["judge"]["settingsHash"] == row["settingsHash"]
    if row.get("custom"):
        assert picks == list(settings["choices"])


@pytest.mark.parametrize("key", ["input", "output", "expected", "context"])
@pytest.mark.parametrize("value", [None, 42])
def test_picker_results_fail_before_call(key: str, value: Any) -> None:
    model, requests = _model()

    def pick(*_args: Any) -> Any:
        return value

    options: dict[str, Any] = {"model": model, "rubric": "r", key: pick}
    judge = rubric_judge(**options)
    with pytest.raises(TypeError) as caught:
        _score(judge, expected="reference")
    assert key in str(caught.value)
    assert error_class(caught.value) == "error"
    assert not requests


def test_empty_template_and_unsatisfiable_schema_fail_early() -> None:
    model, _requests = _model()
    with pytest.raises(TypeError, match="output"):
        rubric_judge(model=model, rubric="r", template=cast("Any", {}))
    with pytest.raises(TypeError, match="schema"):
        load_template(
            {
                "id": "custom",
                "version": "1",
                "description": "custom",
                "system": "{{rubric}}",
                "user": "{{output}}",
                "output": "verdict",
                "schema": {"type": "object", "required": ["score"]},
            }
        )


def test_empty_name_fails_at_creation() -> None:
    model, _requests = _model()
    with pytest.raises(TypeError, match="name must be a non-empty string"):
        rubric_judge(model=model, rubric="r", name="")


def test_builtin_templates_are_deeply_frozen_but_copyable() -> None:
    for value in vars(_templates).values():
        template = value.template if isinstance(value, _templates.Metric) else value
        if not isinstance(template, _templates.JudgeTemplate):
            continue
        with pytest.raises(TypeError):
            template.schema["properties"]["reason"]["description"] = "changed"
        with pytest.raises(TypeError):
            template.schema["required"].append("extra")
        assert copy.deepcopy(template).schema == template.schema
        path = ROOT / "spec/judge-templates" / f"{template.id}.v{template.version}.json"
        fields = {key: value for key, value in asdict(template).items() if value is not None}
        if "pass_rule" in fields:
            fields["passRule"] = fields.pop("pass_rule")
        assert canonical_json(fields) == canonical_json(
            json.loads(path.read_text(encoding="utf-8"))
        )


def test_trajectory_input_picker_keeps_private_fields_out() -> None:
    model, requests = _model()
    judge: Any = trajectory_judge(model=model, rubric="r", input=lambda value: value["task"])
    ctx = TrialContext("c", 1, lambda *_: None)
    ctx.span({"name": "chat", "spanId": "s", "status": "ok", "attributes": {}})
    asyncio.run(
        judge.score(EvalCase("c", {"task": "public task", "private": "secret"}), "ignored", ctx)
    )
    assert "<input>\npublic task\n</input>" in requests[0].messages[1].content
    assert "secret" not in requests[0].messages[1].content


def test_unrenderable_trajectory_is_misuse() -> None:
    model, requests = _model()

    def task(_input: str, ctx: TrialContext) -> str:
        ctx.span(
            {
                "name": "chat",
                "spanId": "s",
                "status": "ok",
                "attributes": {"gen_ai.output.messages": "\ud83d"},
            }
        )
        return "a"

    definition = EvalDefinition(
        name="trajectory",
        dataset=Dataset(cases=[EvalCase("c", "q")]),
        task=task,
        scorers=[trajectory_judge(model=model, rubric="r")],
    )
    result = asyncio.run(run_eval(definition))
    assert result.cases[0].outcome == "error"
    assert "trajectory" in (result.cases[0].reason or "")
    assert not requests


def test_suggests_running_the_task_when_a_judge_has_no_case_input() -> None:
    model, requests = _model()
    judge = rubric_judge(model=model, rubric="r")
    with pytest.raises(
        TypeError,
        match=r"test-form eval call eval_run\(\) with a non-null input before scoring",
    ):
        _score(judge, input=None)
    assert not requests


@dataclass
class _NotJson:
    text: str = "private"


_CYCLE: dict[str, Any] = {}
_CYCLE["self"] = _CYCLE


@pytest.mark.parametrize("value", [None, {1, 2}, _NotJson(), float("nan"), b"bytes", _CYCLE])
def test_non_json_default_text_is_misuse(value: Any) -> None:
    model, requests = _model()
    judge = rubric_judge(model=model, rubric="r")
    with pytest.raises(TypeError, match="add an explicit output picker") as caught:
        _score(judge, output=value)
    assert error_class(caught.value) == "error"
    assert not requests


@pytest.mark.parametrize(
    ("url", "id"),
    [
        ("http://127.0.0.1:8000/v1", "127.0.0.1:8000:m"),
        ("http://127.0.0.1/v1", "127.0.0.1:m"),
        ("http://[::1]:8000/v1", "[::1]:8000:m"),
    ],
)
def test_ip_literal_server_ids(url: str, id: str) -> None:
    from evalmany.judge import openai_model

    assert openai_model(base_url=url, api_key="fake", model="m").id == id


@pytest.mark.parametrize("row", OPTIONS["creationOrder"], ids=lambda row: row["id"])
def test_shared_creation_check_order(row: dict[str, Any]) -> None:
    model, requests = _model()
    from evalmany.judge import metrics

    templates = {
        "preferenceV1": _templates.preference_v1,
        "faithfulnessV1": metrics.faithfulness_v1.template,
        "rubricV1": _templates.rubric_v1,
        "rubricContextV1": _templates.rubric_context_v1,
    }
    options: dict[str, Any] = {
        "model": model,
        "rubric": "r",
        "template": templates[row["template"]],
        **row.get("options", {}),
    }
    if row.get("context"):
        options["context"] = lambda *_: "context"
    make: Callable[..., Scorer[Any, Any, Any]] = rubric_judge
    if row["judge"] == "classifier":
        make = classifier_judge
        options["choices"] = {"yes": 1}
    with pytest.raises((TypeError, ValueError)) as caught:
        make(**options)
    expected = row["error"]
    for camel, snake in (
        ("pairwiseJudge", "pairwise_judge"),
        ("metricJudge", "metric_judge"),
        ("classifierJudge", "classifier_judge"),
        ("rubricContextV1", "rubric_context_v1"),
        ("classifierContextV1", "classifier_context_v1"),
    ):
        expected = expected.replace(camel, snake)
    assert expected in str(caught.value)
    assert not requests


@pytest.mark.parametrize("row", OPTIONS["ownText"], ids=lambda row: row["id"])
def test_shared_judge_owned_text(row: dict[str, Any]) -> None:
    model, requests = _model()
    if row.get("metric"):
        with pytest.raises(TypeError) as caught:
            metric_judge(faithfulness_v1, model=model, **row["options"])
        assert row["error"] in str(caught.value)
        assert error_class(caught.value) == "error"
        assert not requests
        return
    for make in (rubric_judge, classifier_judge, trajectory_judge):
        options = {"model": model, "rubric": "r", **row["options"]}
        if make is classifier_judge:
            options["choices"] = {"yes": 1}
        with pytest.raises(TypeError) as caught:
            make(**options)
        assert row["error"] in str(caught.value)
        assert error_class(caught.value) == "error"
    assert not requests


@pytest.mark.parametrize("row", OPTIONS["templates"], ids=lambda row: row["id"])
def test_shared_template_metadata(row: dict[str, Any]) -> None:
    base = _templates.rubric_v1 if row["base"] == "verdict" else _templates.classifier_v1
    data = {
        name: getattr(base, name)
        for name in ("id", "version", "description", "system", "user", "output", "schema")
    }
    data.update(row["patch"])
    if isinstance(row["patch"].get("schema"), dict):
        data["schema"] = {**base.schema, **row["patch"]["schema"]}
    if "omit" in row:
        del data[row["omit"]]
    with pytest.raises(TypeError) as caught:
        load_template(data)
    assert str(caught.value) == row["error"]


@pytest.mark.parametrize(
    ("part", "text", "name"),
    [
        ("user", "{{request}} {{input}}", "{{input}}"),
        ("user", "{{request}} {{rubric}}", "{{rubric}}"),
        ("system", "{{rubric}} {{request}}", "{{request}}"),
        ("system", "{{rubric}} {{choices}}", "{{choices}}"),
    ],
)
def test_metric_template_knows_only_its_declared_placeholders(
    part: str, text: str, name: str
) -> None:
    metric = replace(
        _templates.rubric_v1, evidence=("request",), rubric="optional", user="{{request}}"
    )
    assert list(load_template(metric).evidence or ()) == ["request"]
    changed = replace(metric, system=text) if part == "system" else replace(metric, user=text)
    with pytest.raises(TypeError, match=re.escape(f'unknown placeholder {name} in "{part}".')):
        load_template(changed)


def test_custom_template_metadata_drives_contracts() -> None:
    model, requests = _model()
    template = replace(_templates.rubric_v1, id="custom-reference", requires=("expected",))
    judge = rubric_judge(model=model, rubric="r", template=template)
    with pytest.raises(TypeError, match="requires a nonblank expected"):
        _score(judge)
    assert not requests
    assert _score(judge, expected="reference").passed
    labeled = replace(_templates.classifier_v1, id="custom-labels", labels=("a", "b"))
    with pytest.raises(TypeError, match="requires labels"):
        classifier_judge(model=model, rubric="r", template=labeled, choices={"yes": 1})


def test_loaded_template_owns_its_metadata() -> None:
    base = _templates.classifier_v1
    data: dict[str, Any] = {
        name: getattr(base, name)
        for name in ("id", "version", "description", "system", "user", "output", "schema")
    }
    data.update(id="own", requires=["expected"], labels=["a", "b"])
    before = copy.deepcopy(data)
    template = load_template(data)
    assert data == before
    data["requires"].append("other")
    data["labels"].append("c")
    assert list(template.requires) == ["expected"]
    assert list(template.labels) == ["a", "b"]
