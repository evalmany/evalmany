"""metric_judge: the shared evidence fixture, creation checks and the shared judge engine.

No test calls a model: a fake client records the requests, and a misuse row must leave it unused.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from pathlib import Path
from types import MappingProxyType
from typing import Any, cast

import pytest

import trialkit.judge as trialkit_judge
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    ScoreValue,
    TrialContext,
    run_eval,
)
from trialkit.core.errors import error_class
from trialkit.core.util import canonical_json, sha256_hex
from trialkit.judge import (
    JudgeTemplate,
    LabeledOutput,
    Metric,
    ModelClient,
    ModelReply,
    ModelRequest,
    calibrate,
    classifier_judge,
    context_ranking_v2,
    context_sufficiency_v2,
    faithfulness_v2,
    from_function,
    instruction_following_v2,
    load_template,
    metric_judge,
    plan_quality_v2,
    rubric_judge,
    rubric_v1,
    task_completion_v2,
    trajectory_judge,
)
from trialkit.judge._evidence import EVIDENCE_FIELDS

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/metric-evidence.json").read_text(encoding="utf-8"))
CASE_ID: str = FIXTURE["caseId"]
FN = "metric_judge"
EVIDENCE = {"request": "q", "answer": "a", "sources": ["s"]}

VALID = [(block, row) for block in FIXTURE["fields"] for row in block["valid"]]
INVALID = [(block, row) for block in FIXTURE["fields"] for row in block["invalid"]]


def _ids(rows: list[tuple[dict[str, Any], dict[str, Any]]]) -> list[str]:
    return [f"{block['field']}: {row['why']}" for block, row in rows]


def _nested(levels: int) -> dict[str, Any]:
    """An object in an object, each under the key `k`, with the innermost object empty."""
    value: dict[str, Any] = {}
    for _ in range(levels - 1):
        value = {"k": value}
    return value


def _revive(value: Any) -> Any:
    """The value of a fixture: JSON cannot write NaN, so `{"$number": "NaN"}` stands for it, and
    `{"$nested": {"levels": N, "of": "objects"}}` stands for an object with N levels.
    """
    if isinstance(value, list):
        return [_revive(item) for item in value]
    if not isinstance(value, dict):
        return value
    if len(value) == 1 and "$number" in value:
        return float(value["$number"])
    if len(value) == 1 and "$nested" in value:
        assert value["$nested"]["of"] == "objects"
        return _nested(value["$nested"]["levels"])
    return {key: _revive(item) for key, item in value.items()}


def _metric(reference: str) -> Metric[Any]:
    """The built-in metric that a row names: `<id>@<version>` is the constant `<id>_v<version>`."""
    identifier, version = reference.split("@")
    metric: Metric[Any] = getattr(trialkit_judge, f"{identifier.replace('-', '_')}_v{version}")
    return metric


def test_the_fixture_has_a_block_for_each_evidence_field_and_rows_of_each_kind() -> None:
    # `spans` is no key of the evidence: a metric that names it grades the spans of the trial.
    assert EVIDENCE_FIELDS[-1] == "spans"
    assert sorted(block["field"] for block in FIXTURE["fields"]) == sorted(EVIDENCE_FIELDS[:-1])
    for block in FIXTURE["fields"]:
        assert block["valid"], f"valid rows of {block['field']}"
        assert block["invalid"], f"invalid rows of {block['field']}"
    assert {_metric(row["metric"]).template.output for row in FIXTURE["metrics"]} == {
        "verdict",
        "choice",
    }
    assert any(row["rubric"] is not None for row in FIXTURE["metrics"])
    assert any(row.get("spans") for row in FIXTURE["metrics"])
    assert any(row.get("picker") for row in FIXTURE["misuse"])
    # A trial without spans: no `spans` key, and an empty list.
    assert any(
        "spans" not in row and _grades_spans(_metric(row["metric"])) for row in FIXTURE["misuse"]
    )
    assert any(row.get("spans") == [] for row in FIXTURE["misuse"])
    assert FIXTURE["rubric"]


def _model(*, label: str | None = None) -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        fields = {"reason": "r", "pass": True} if label is None else {"reason": "r", "label": label}
        return ModelReply(text=json.dumps(fields), model="fake")

    return from_function("fake:judge", reply), requests


def _score(
    judge: Any,
    output: Any,
    case: EvalCase[Any, Any] | None = None,
    spans: Sequence[Any] = (),
) -> ScoreValue:
    """Scores the output as a trial that recorded `spans` first."""
    ctx = TrialContext(CASE_ID, 1, lambda *_: None)
    for span in spans:
        ctx.span(span)
    return cast(
        "ScoreValue",
        asyncio.run(judge.score(case or EvalCase(CASE_ID, "input"), output, ctx)),
    )


def _grades_spans(metric: Metric[Any]) -> bool:
    return "spans" in (metric.template.evidence or ())


def _trial_spans(metric: Metric[Any]) -> list[Any]:
    """The spans of the trial that the fixture shares, for a metric that grades spans."""
    return FIXTURE["spans"] if _grades_spans(metric) else []


def _prompt(requests: list[ModelRequest]) -> tuple[str, str]:
    return requests[0].messages[0].content, requests[0].messages[1].content


def _evidence_of(block: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    """The evidence of a row: its block's evidence with the value of the row in the field, or
    without the field when the row is `absent`.
    """
    evidence = dict(block["evidence"])
    if row.get("absent"):
        del evidence[block["field"]]
    else:
        evidence[block["field"]] = _revive(row["value"])
    return evidence


@pytest.mark.parametrize(("block", "row"), VALID, ids=_ids(VALID))
def test_valid_field_value_becomes_its_text(block: dict[str, Any], row: dict[str, Any]) -> None:
    model, requests = _model()
    field = block["field"]
    metric = _metric(block["metric"])
    evidence = _evidence_of(block, row)
    assert _score(metric_judge(metric, model=model), evidence, spans=_trial_spans(metric)).passed
    user = _prompt(requests)[1]
    assert f"<{field}>\n{row['text']}\n</{field}>" in user
    # The row of a target also has the text of the conversation, which ends at the target.
    if "conversation" in row:
        assert f"<conversation>\n{row['conversation']}\n</conversation>" in user


@pytest.mark.parametrize(("block", "row"), INVALID, ids=_ids(INVALID))
def test_invalid_field_value_is_misuse_before_the_call(
    block: dict[str, Any], row: dict[str, Any]
) -> None:
    model, requests = _model()
    metric = _metric(block["metric"])
    with pytest.raises(TypeError) as caught:
        _score(
            metric_judge(metric, model=model), _evidence_of(block, row), spans=_trial_spans(metric)
        )
    assert str(caught.value) == row["error"].replace("{fn}", FN)
    assert error_class(caught.value) == "error"
    assert not requests


@pytest.mark.parametrize("row", FIXTURE["metrics"], ids=lambda row: row["why"])
def test_prompt_hashes_and_settings(row: dict[str, Any]) -> None:
    metric = _metric(row["metric"])
    choices = metric.template.choices
    model, requests = _model(label=None if choices is None else next(iter(choices)))
    options: dict[str, Any] = {} if row["rubric"] is None else {"rubric": row["rubric"]}
    result = _score(
        metric_judge(metric, model=model, **options), row["evidence"], spans=row.get("spans", [])
    )
    assert _prompt(requests) == (row["system"], row["user"])
    assert requests[0].json_schema == {"name": metric.template.id, "schema": metric.template.schema}
    assert requests[0].temperature is None
    recorded = result.data["judge"]
    assert recorded["promptHash"] == row["promptHash"]
    assert {key: recorded[key] for key in row["settings"]} == row["settings"]
    assert recorded["settingsHash"] == row["settingsHash"]
    assert "sha256:" + sha256_hex(canonical_json(row["settings"])) == row["settingsHash"]


@pytest.mark.parametrize("row", FIXTURE["misuse"], ids=lambda row: row["why"])
def test_evidence_misuse_is_an_error_before_the_call(row: dict[str, Any]) -> None:
    model, requests = _model()
    picked: list[str] = []

    def pick(case: EvalCase[Any, Any], _output: Any) -> Mapping[str, object]:
        picked.append(case.id)
        return {}

    if row.get("picker"):
        judge = metric_judge(_metric(row["metric"]), model=model, evidence=pick)
        case = EvalCase(CASE_ID, "input", row.get("expected"))
        output: Any = "the reply"
    else:
        judge = metric_judge(_metric(row["metric"]), model=model)
        case = EvalCase(CASE_ID, "input")
        output = _revive(row["evidence"])
    with pytest.raises(TypeError) as caught:
        _score(judge, output, case, spans=row.get("spans", []))
    assert str(caught.value) == row["error"].replace("{fn}", FN)
    assert error_class(caught.value) == "error"
    assert not requests
    assert not picked


@pytest.mark.parametrize("row", FIXTURE["rubric"], ids=lambda row: row["why"])
def test_rubric_refusals_at_creation(row: dict[str, Any]) -> None:
    model, requests = _model()
    with pytest.raises(TypeError) as caught:
        metric_judge(_metric(row["metric"]), model=model, rubric=row["rubric"])
    assert str(caught.value) == row["error"].replace("{fn}", FN)
    assert not requests


def test_every_metric_of_spec_has_a_metric_constant_with_its_template() -> None:
    files = sorted((ROOT / "spec/judge-templates/metrics").glob("*.json"))
    assert files
    for path in files:
        data = json.loads(path.read_text(encoding="utf-8"))
        metric = _metric(f"{data['id']}@{data['version']}")
        assert isinstance(metric, Metric)
        assert (metric.template.id, metric.template.version) == (data["id"], data["version"])
        assert list(metric.template.evidence or ()) == data["evidence"]
        assert metric.template.rubric == data["rubric"]


def test_a_tuple_of_sources_is_an_array() -> None:
    model, requests = _model()
    judge = metric_judge(faithfulness_v2, model=model)
    for sources in (["a", "b"], ("a", "b")):
        _score(judge, {**EVIDENCE, "sources": sources})
    assert requests[0].messages[1].content == requests[1].messages[1].content
    assert '[{"id":1,"text":"a"},{"id":2,"text":"b"}]' in requests[1].messages[1].content


def test_any_mapping_is_evidence() -> None:
    model, requests = _model()
    evidence = MappingProxyType({**EVIDENCE, "sources": []})
    assert _score(metric_judge(faithfulness_v2, model=model), evidence).passed
    assert "<sources>\n[]\n</sources>" in _prompt(requests)[1]


def test_the_picker_makes_the_evidence_and_the_output_is_not_read() -> None:
    model, requests = _model()
    seen: list[tuple[str, Any]] = []

    def pick(case: EvalCase[Any, Any], output: Any) -> Mapping[str, object]:
        seen.append((case.id, output))
        return {"request": case.input["question"], "answer": output, "sources": ["s1", "s2"]}

    judge = metric_judge(faithfulness_v2, model=model, evidence=pick)
    _score(judge, "The reply.", EvalCase(CASE_ID, {"question": "Why?"}))
    assert seen == [(CASE_ID, "The reply.")]
    user = _prompt(requests)[1]
    assert "<request>\nWhy?\n</request>" in user
    assert "<answer>\nThe reply.\n</answer>" in user
    assert '[{"id":1,"text":"s1"},{"id":2,"text":"s2"}]' in user


def test_a_picker_result_that_is_not_a_mapping_is_misuse() -> None:
    model, requests = _model()
    forgot_to_return: Any = lambda _case, _output: None  # noqa: E731
    judge = metric_judge(faithfulness_v2, model=model, evidence=forgot_to_return)
    with pytest.raises(TypeError) as caught:
        _score(judge, "the reply")
    assert str(caught.value) == (
        f"{FN}: faithfulness@2: the evidence must be an object for case {CASE_ID}, got null"
    )
    assert error_class(caught.value) == "error"
    assert not requests


def _ranking_evidence(case: Any, output: Any) -> Mapping[str, object]:
    """The evidence of `context_ranking_v2`; the `expected` of the case is the reference."""
    return {
        "request": case.input["question"],
        "sources": output["passages"],
        "reference": case.expected["referenceAnswer"],
    }


def test_a_reference_comes_from_the_picker_or_from_the_output() -> None:
    model, requests = _model()
    judge = metric_judge(context_ranking_v2, model=model, evidence=_ranking_evidence)
    case = EvalCase(CASE_ID, {"question": "Why?"}, {"referenceAnswer": "Because."})
    assert _score(judge, {"passages": ["p1"]}, case).passed
    assert "<reference>\nBecause.\n</reference>" in _prompt(requests)[1]
    # Without a picker the output is the evidence: it holds the reference, and the case needs no
    # `expected`.
    own = metric_judge(context_ranking_v2, model=model)
    assert _score(own, {"request": "Why?", "sources": ["p1"], "reference": "Because."}).passed


def test_name_defaults_to_the_template_id_and_version_names_the_metric() -> None:
    model, _requests = _model()
    judge = metric_judge(faithfulness_v2, model=model)
    assert (judge.name, judge.version) == ("faithfulness", "faithfulness@2")
    renamed = metric_judge(faithfulness_v2, model=model, name="grounded")
    assert (renamed.name, renamed.version) == ("grounded", "faithfulness@2")


def test_temperature_is_sent_and_recorded_only_when_given() -> None:
    model, requests = _model()
    default = _score(metric_judge(faithfulness_v2, model=model), EVIDENCE)
    explicit = _score(metric_judge(faithfulness_v2, model=model, temperature=0), EVIDENCE)
    assert [request.temperature for request in requests] == [None, 0]
    assert default.data["judge"]["temperature"] is None
    assert explicit.data["judge"]["temperature"] == 0
    assert default.data["judge"]["settingsHash"] != explicit.data["judge"]["settingsHash"]


def test_rubric_changes_the_prompt_hash_and_not_the_settings_hash() -> None:
    model, _requests = _model()
    without = _score(metric_judge(faithfulness_v2, model=model), EVIDENCE).data["judge"]
    with_rubric = _score(
        metric_judge(faithfulness_v2, model=model, rubric="Be strict."), EVIDENCE
    ).data["judge"]
    assert without["promptHash"] != with_rubric["promptHash"]
    assert without["settingsHash"] == with_rubric["settingsHash"]


def test_a_required_rubric_is_used() -> None:
    model, requests = _model()
    judge = metric_judge(instruction_following_v2, model=model, rubric="1. Be brief.")
    assert _score(judge, {"request": "q", "answer": "a"}).passed
    assert "1. Be brief." in _prompt(requests)[0]


def test_your_own_metric() -> None:
    model, requests = _model()
    template = replace(faithfulness_v2.template, id="grounding", version="1")
    judge = metric_judge(Metric(load_template(template)), model=model)
    assert (judge.name, judge.version) == ("grounding", "grounding@1")
    assert _score(judge, EVIDENCE).passed
    assert requests[0].json_schema is not None
    assert requests[0].json_schema["name"] == "grounding"


@pytest.mark.parametrize(
    ("label", "value", "passed"),
    [("sufficient", 1, True), ("insufficient", 0, False), ("conflicting", 0, False)],
)
def test_a_label_metric_scores_the_label_and_passes_it_at_half(
    label: str, value: float, *, passed: bool
) -> None:
    model, _requests = _model(label=label)
    judge = metric_judge(context_sufficiency_v2, model=model)
    result = _score(judge, {"request": "q", "sources": ["s"]})
    assert (result.value, result.passed, result.data["label"]) == (value, passed, label)


def test_pass_label_is_asked_once_per_label_at_creation_and_recorded() -> None:
    model, _requests = _model(label="conflicting")
    asked: list[str] = []

    def pass_label(label: str) -> bool:
        asked.append(label)
        return label != "insufficient"

    judge = metric_judge(context_sufficiency_v2, model=model, pass_label=pass_label)
    assert asked == ["sufficient", "insufficient", "conflicting"]
    result = _score(judge, {"request": "q", "sources": ["s"]})
    assert asked == ["sufficient", "insufficient", "conflicting"]
    recorded = result.data["judge"]
    by_label = {"sufficient": True, "insufficient": False, "conflicting": True}
    assert (result.value, result.passed) == (0, True)
    assert recorded["passByLabel"] == by_label
    settings = {
        "choices": {"sufficient": 1, "insufficient": 0, "conflicting": 0},
        "evidence": "fields@1",
        "passByLabel": by_label,
        "temperature": None,
    }
    assert recorded["settingsHash"] == "sha256:" + sha256_hex(canonical_json(settings))


def test_pass_label_must_return_a_boolean() -> None:
    model, requests = _model()
    not_a_boolean: Any = lambda _label: "yes"  # noqa: E731
    with pytest.raises(TypeError) as caught:
        metric_judge(context_sufficiency_v2, model=model, pass_label=not_a_boolean)
    assert str(caught.value) == (
        f'{FN}: pass_label must return a boolean for label "sufficient", got "yes"'
    )
    assert not requests


def test_the_pass_rule_runs_after_every_other_check() -> None:
    model, _requests = _model()
    asked: list[str] = []

    def pass_label(label: str) -> bool:
        asked.append(label)
        raise RuntimeError("the pass rule ran")

    with pytest.raises(ValueError, match="temperature must be a number from 0 to 2"):
        metric_judge(context_sufficiency_v2, model=model, temperature=3, pass_label=pass_label)
    assert not asked


_BAD_METRIC = f'{FN}: metric must be a Metric (for example faithfulness_v2), got "faithfulness"'
_NOT_A_METRIC = f"{FN}: template rubric@1 is not a metric template: it declares no evidence"
_BAD_NAME = f'{FN}: name must be a non-empty string, got ""'
_BAD_MODEL = f"{FN}: model must be a ModelClient"
_BAD_EVIDENCE = f"{FN}: evidence must be a function, got 5"
_BAD_PASS_LABEL = f"{FN}: pass_label must be a function, got 5"
_BAD_TEMPERATURE = f"{FN}: temperature must be a number from 0 to 2, got 3"
_BAD_RUBRIC = f'{FN}: rubric must be a non-empty string, got " "'
_NO_RUBRIC = f"{FN}: instruction-following@2 requires a rubric"
_NO_LABELS = f"{FN}: template faithfulness@2 has no labels, so the pass_label option has no effect"
_PASS: Callable[[str], bool] = lambda _label: True  # noqa: E731


@pytest.mark.parametrize(
    ("options", "message"),
    [
        pytest.param({"metric": "faithfulness"}, _BAD_METRIC, id="metric"),
        pytest.param({"metric": Metric(rubric_v1)}, _NOT_A_METRIC, id="template"),
        pytest.param({"name": ""}, _BAD_NAME, id="name"),
        pytest.param({"model": "not a model"}, _BAD_MODEL, id="model"),
        pytest.param({"evidence": 5}, _BAD_EVIDENCE, id="evidence"),
        pytest.param({"pass_label": 5}, _BAD_PASS_LABEL, id="pass_label"),
        pytest.param({"temperature": 3}, _BAD_TEMPERATURE, id="temperature"),
        pytest.param({"rubric": " "}, _BAD_RUBRIC, id="rubric"),
        pytest.param({"pass_label": _PASS}, _NO_LABELS, id="pass_label_without_labels"),
        # A call with two mistakes names the first one of this list.
        pytest.param({"metric": "faithfulness", "name": ""}, _BAD_METRIC, id="metric_before_name"),
        pytest.param({"name": "", "model": 1}, _BAD_NAME, id="name_before_model"),
        pytest.param({"model": 1, "evidence": 5}, _BAD_MODEL, id="model_before_evidence"),
        pytest.param({"evidence": 5, "pass_label": 5}, _BAD_EVIDENCE, id="evidence_before_pass"),
        pytest.param({"pass_label": 5, "temperature": 3}, _BAD_PASS_LABEL, id="pass_before_temp"),
        pytest.param({"temperature": 3, "rubric": " "}, _BAD_TEMPERATURE, id="temp_before_rubric"),
        pytest.param(
            {"metric": instruction_following_v2, "temperature": 3},
            _BAD_TEMPERATURE,
            id="temp_before_required_rubric",
        ),
        pytest.param(
            {"rubric": " ", "pass_label": _PASS}, _BAD_RUBRIC, id="rubric_before_pass_label"
        ),
        pytest.param(
            {"metric": instruction_following_v2, "pass_label": _PASS},
            _NO_RUBRIC,
            id="required_rubric_before_pass_label",
        ),
    ],
)
def test_creation_checks_name_the_option_and_run_in_one_order(
    options: dict[str, Any], message: str
) -> None:
    model, requests = _model()
    arguments: dict[str, Any] = {"metric": faithfulness_v2, "model": model, **options}
    with pytest.raises((TypeError, ValueError)) as caught:
        metric_judge(**arguments)
    assert str(caught.value) == message
    assert not requests


_GENERIC: dict[str, Callable[[JudgeTemplate, ModelClient], Scorer[Any, Any, Any]]] = {
    "rubric_judge": lambda template, model: rubric_judge(
        model=model, rubric="r", template=template
    ),
    "trajectory_judge": lambda template, model: trajectory_judge(
        model=model, rubric="r", template=template
    ),
    "classifier_judge": lambda template, model: classifier_judge(
        model=model, rubric="r", template=template, choices={"yes": 1, "no": 0}
    ),
}


@pytest.mark.parametrize("judge", list(_GENERIC))
@pytest.mark.parametrize("metric", [faithfulness_v2, context_sufficiency_v2])
def test_the_generic_judges_refuse_a_metric_template_at_creation(
    judge: str, metric: Metric[Any]
) -> None:
    model, requests = _model()
    template = metric.template
    with pytest.raises(TypeError) as caught:
        _GENERIC[judge](template, model)
    assert str(caught.value) == (
        f"{judge}: template {template.id}@{template.version} is a metric template, "
        "so use metric_judge"
    )
    assert not requests


def test_a_metric_is_not_a_template_of_a_generic_judge() -> None:
    model, requests = _model()
    with pytest.raises(TypeError):
        rubric_judge(model=model, rubric="r", template=cast("Any", faithfulness_v2))
    assert not requests


def test_an_unreadable_reply_is_an_error_and_keeps_its_usage() -> None:
    model = from_function(
        "fake:judge",
        lambda _: ModelReply(
            text="not json", model="fake", usage={"input_tokens": 7, "output_tokens": 2}
        ),
    )
    judge = metric_judge(
        faithfulness_v2,
        model=model,
        evidence=lambda _case, output: {**EVIDENCE, "answer": output},
    )
    definition = EvalDefinition(
        name="e", dataset=Dataset(cases=[EvalCase("c", "q")]), task=lambda _: "a", scorers=[judge]
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.usage is not None
    assert trial.usage.input_tokens == 7


def test_a_failed_model_call_is_an_infrastructure_error() -> None:
    cause = ValueError("down")

    def fail(_request: ModelRequest) -> ModelReply:
        raise cause

    judge = metric_judge(faithfulness_v2, model=from_function("fake:judge", fail))
    with pytest.raises(InfrastructureError, match="judge model call failed") as caught:
        _score(judge, EVIDENCE)
    assert caught.value.__cause__ is cause


def test_the_picker_form_in_an_eval_ends_a_case_without_expected_in_error() -> None:
    model, requests = _model()
    judge = metric_judge(context_ranking_v2, model=model, evidence=_ranking_evidence)
    definition = EvalDefinition(
        name="ranking",
        dataset=Dataset(
            cases=[
                EvalCase("with", {"question": "q"}, {"referenceAnswer": "ref"}),
                EvalCase("without", {"question": "q"}),
            ]
        ),
        task=lambda _: {"passages": ["p1", "p2"]},
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    # `without` ends in `error`, not `fail`: the metric refuses before the picker reads `expected`.
    outcomes = {case.case_id: case.outcome for case in result.cases}
    assert outcomes == {"with": "pass", "without": "error"}
    assert len(requests) == 1


def _row_of(metric: str) -> dict[str, Any]:
    """The row of the fixture with whole prompts for the metric."""
    return next(row for row in FIXTURE["metrics"] if row["metric"] == metric)


def _agent_definition(row: dict[str, Any], *, record_spans: bool) -> tuple[Any, list[ModelRequest]]:
    """An eval of `task_completion_v2` whose task records the spans of the row, or none."""
    model, requests = _model()

    async def task(_input: Any, ctx: TrialContext) -> str:
        for span in row["spans"] if record_spans else []:
            ctx.span(span)
        return "Done."

    judge = metric_judge(
        task_completion_v2, model=model, evidence=lambda _case, _output: row["evidence"]
    )
    definition = EvalDefinition(
        name="agent",
        dataset=Dataset(cases=[EvalCase(CASE_ID, "input")]),
        task=task,
        scorers=[judge],
    )
    return definition, requests


def test_the_spans_that_the_task_recorded_are_graded_in_the_definition_form() -> None:
    row = _row_of("task-completion@2")
    definition, requests = _agent_definition(row, record_spans=True)
    assert [case.outcome for case in asyncio.run(run_eval(definition)).cases] == ["pass"]
    assert _prompt(requests)[1] == row["user"]


def test_a_task_that_recorded_no_span_ends_in_error_before_the_call() -> None:
    definition, requests = _agent_definition(_row_of("task-completion@2"), record_spans=False)
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert trial.outcome == "error"
    assert trial.error is not None
    assert trial.error.message == f"{FN}: task-completion@2: recorded spans are required"
    assert not requests


def test_calibrate_replays_the_spans_of_a_labeled_output_for_a_metric_that_grades_them() -> None:
    row = _row_of("task-completion@2")
    model, requests = _model()
    judge = metric_judge(task_completion_v2, model=model)
    labeled = [
        LabeledOutput(EvalCase("with", "input"), row["evidence"], label=True, spans=row["spans"]),
        LabeledOutput(EvalCase("without", "input"), row["evidence"], label=True),
    ]
    report = asyncio.run(calibrate(judge, labeled))
    assert (report.n, report.agreement) == (1, 1.0)
    assert [(error.case_id, error.message) for error in report.errors] == [
        ("without", f"{FN}: task-completion@2: recorded spans are required")
    ]
    assert [request.messages[1].content for request in requests] == [row["user"]]


def test_spans_that_cannot_be_rendered_are_misuse_before_the_call() -> None:
    row = _row_of("task-completion@2")
    model, requests = _model()
    lone_surrogate = {
        "name": "chat",
        "spanId": "s",
        "status": "ok",
        "attributes": {"gen_ai.output.messages": "\ud83d"},
    }
    judge = metric_judge(task_completion_v2, model=model)
    with pytest.raises(TypeError) as caught:
        _score(judge, row["evidence"], spans=[lone_surrogate])
    assert str(caught.value).startswith(
        f"{FN}: task-completion@2: recorded spans cannot be rendered: "
    )
    assert error_class(caught.value) == "error"
    assert not requests


def _cyclic_schema() -> dict[str, Any]:
    schema: dict[str, Any] = {"type": "object"}
    schema["self"] = schema
    return schema


@pytest.mark.parametrize(
    "schema",
    [_cyclic_schema(), {"type": "object", "default": {1, 2}}],
    ids=["a schema that refers to itself", "a schema that holds a set"],
)
def test_a_schema_with_no_named_cause_is_only_not_a_json_object(schema: dict[str, Any]) -> None:
    model, requests = _model()
    judge = metric_judge(plan_quality_v2, model=model)
    tool = {"name": "readShelf", "description": "Read.", "inputSchema": schema}
    evidence = {"request": "Report the count.", "tools": [tool], "plan": "1. Read it."}
    with pytest.raises(TypeError) as caught:
        _score(judge, evidence)
    place = "evidence.tools[0].inputSchema"
    assert str(caught.value).startswith(
        f"{FN}: plan-quality@2: {place} must be a JSON object for case {CASE_ID}, got "
    )
    assert error_class(caught.value) == "error"
    assert not requests
