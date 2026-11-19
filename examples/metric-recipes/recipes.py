"""The metric recipes: for each fixture of spec/fixtures/metric-recipes, the judge that grades it
(a metric, or the pairwise judge) and the picker that selects its evidence. This module takes no
argv and writes no file: `calibrate.py` is the command that uses it, and the tests import it.
"""

from __future__ import annotations

import json
import math
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from hashlib import sha256
from pathlib import Path
from typing import Any, TypedDict

from trialkit.core import EvalCase, Scorer
from trialkit.core.adapter import misuse
from trialkit.core.util import (
    canonical_json,
    describe_value,
    error_message,
    is_plain_object,
    trim_text,
)
from trialkit.judge import (
    CalibrationReport,
    JudgeTemplate,
    LabeledOutput,
    Metric,
    ModelClient,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    metric_judge,
    pairwise_judge,
    preference_v1,
    retrieval_turns,
    tool_decisions,
)
from trialkit.judge.metrics import (
    answer_relevance_v1,
    citation_grounding_v1,
    completeness_v1,
    context_alignment_v1,
    context_ranking_v1,
    context_relevance_v1,
    context_sufficiency_v1,
    faithfulness_v1,
    goal_accuracy_v1,
    instruction_following_v1,
    knowledge_retention_v1,
    plan_adherence_v1,
    plan_quality_v1,
    reference_coverage_v1,
    request_resolution_v1,
    response_clarification_v1,
    response_escalation_v1,
    response_refusal_v1,
    role_adherence_v1,
    step_efficiency_v1,
    summary_quality_v1,
    task_completion_v1,
    tool_appropriateness_v1,
    topic_adherence_v1,
    turn_relevance_v1,
)

MAX_REQUEST_BYTES = 64 * 1024
"""The most UTF-8 bytes of one request, as `canonical_json` writes it."""
FIXTURE_DIRECTORY = Path(__file__).resolve().parents[2] / "spec/fixtures/metric-recipes"
_SPLITS = ("development", "holdout")

Row = Mapping[str, Any]
Fixture = Mapping[str, Any]
Judge = Scorer[Any, Any, Any]
Setup = dict[str, Any]
"""What every judge of a recipe is made with: `model`, `name`, `rubric` and `temperature`."""
Evidence = Callable[[EvalCase[Any, Any], Any], Mapping[str, object]]


class LoadedRecipe(TypedDict):
    fixture: dict[str, Any]
    fixture_hash: str


@dataclass(frozen=True, slots=True)
class Recipe:
    id: str
    """The id of the fixture file, and the name of the judge."""
    template: JudgeTemplate
    labels: tuple[str, ...]
    """The human labels of the fixture, in order: the labels of the template, or the sides that
    the pairwise judge reports. Empty for a verdict, whose human labels are booleans."""
    calls: int
    """The model calls of the judge for one case: 2 for the pairwise judge, which asks twice."""
    judge: Callable[[Setup], Judge]
    """Makes the judge: the metric with the evidence that the recipe selects."""
    project: Callable[[Row], dict[str, Any]] | None = None
    """Only a turn recipe has it: the item that grades the decision that the target names."""
    check: Callable[[Row], None] | None = None
    """Checks what the judge never reads, such as the seed of a conversation. Raises a problem."""


# --- The kinds of recipe ------------------------------------------------------------------------


def _fields_of(value: object) -> Mapping[str, Any]:
    """The fields of an input, which every recipe reads.

    A dataset can hold an input that is no object, which has none: that is misuse, and
    `check_fixture` says it the same way.
    """
    if not is_plain_object(value):
        raise misuse(TypeError("input must be an object"))
    return value


def _checked(evidence: Evidence) -> Evidence:
    """The picker, after a check of the input: an input that is no object is misuse."""

    def pick(case: EvalCase[Any, Any], output: Any) -> Mapping[str, object]:
        _fields_of(case.input)
        return evidence(case, output)

    return pick


def _picks(
    recipe_id: str,
    metric: Metric[Any],
    evidence: Evidence,
    check: Callable[[Row], None] | None = None,
    expected_labels: Callable[[Any], str | Sequence[str]] | None = None,
) -> Recipe:
    """A recipe whose picker selects the evidence from the case and the output of the fixture.

    An input that is no object is misuse, whatever the picker reads.
    """
    pick = _checked(evidence)
    return Recipe(
        recipe_id,
        metric.template,
        tuple(metric.template.labels),
        1,
        lambda setup: metric_judge(metric, **setup, evidence=pick, expected_labels=expected_labels),
        check=check,
    )


def _decides(
    recipe_id: str, metric: Metric[Any], project: Callable[[Row], dict[str, Any]]
) -> Recipe:
    """A turn recipe grades the evidence of one decision, which `project` makes for the target."""
    return Recipe(
        recipe_id,
        metric.template,
        tuple(metric.template.labels),
        1,
        lambda setup: metric_judge(metric, **setup),
        project=project,
        check=_turn_target,
    )


def _compares(recipe_id: str, evidence: Evidence) -> Recipe:
    """The pairwise recipe: the judge compares a baseline and a candidate response to one request.

    It asks twice for each case, once in each order. Its human labels are the sides that it
    reports, not the labels of its template, which name a position.
    """
    pick = _checked(evidence)
    return Recipe(
        recipe_id,
        preference_v1,
        ("candidate", "baseline", "tie"),
        2,
        lambda setup: pairwise_judge(**setup, evidence=pick),
    )


# --- The pickers that several recipes share -----------------------------------------------------
# A field that the case lacks is `None`, and the judge refuses it before a model call.


def _grounded(case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
    return {
        "request": case.input.get("question"),
        "sources": output.get("retrievedContexts"),
        "answer": output.get("answer"),
    }


def _retrieved(case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
    return {"request": case.input.get("question"), "sources": output.get("retrievedContexts")}


def _referenced(case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
    """Ranking and coverage grade the retrieved passages against a factual reference answer."""
    expected = case.expected
    return {
        "request": case.input.get("question"),
        "sources": output.get("retrievedContexts"),
        "reference": expected.get("referenceAnswer") if is_plain_object(expected) else None,
    }


def _task_tools(case: EvalCase[Any, Any], _output: Any) -> dict[str, Any]:
    """Tool appropriateness and step efficiency grade the spans against the task and its tools."""
    return {"request": case.input.get("task"), "tools": case.input.get("tools")}


def _dialogue(_case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
    """Without a `target`, a metric grades every reply of the completed conversation."""
    return {"conversation": output.get("conversation")}


def _aimed(case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
    """With a `target`, a metric grades the one reply that `input.targetTurnId` names.

    Without one it would grade every reply, so a missing or blank target is misuse.
    """
    target = _filled_text(case.input.get("targetTurnId"), "input.targetTurnId")
    return {"conversation": output.get("conversation"), "target": target}


# --- The turn recipes: the evidence of the decision that the target names -----------------------


def _completed(row: Row) -> Any:
    """The completed conversation. The judge package refuses a value that is not a valid one."""
    return row["output"].get("conversation")


def _references_of(row: Row) -> dict[str, Any]:
    """`expected.turns[turnId].referenceAnswer` of each turn. The package refuses a turn without."""
    expected = row["evalCase"].get("expected")
    turns = expected.get("turns") if is_plain_object(expected) else None
    if not is_plain_object(turns):
        return {}
    return {
        turn_id: turn["referenceAnswer"]
        for turn_id, turn in turns.items()
        if is_plain_object(turn) and "referenceAnswer" in turn
    }


def _decision_item(row: Row, found: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """The item of one decision: its evidence is the output, and `calibrate` replays its spans."""
    target = _fields_of(row["evalCase"]["input"]).get("targetTurnId")
    decision = next((evidence for evidence in found if evidence["turnId"] == target), None)
    if decision is None:
        raise ValueError("no matching conversation targets")
    return {
        "evalCase": {
            "id": f"{row['evalCase']['id']}::{decision['turnId']}",
            "input": decision["request"],
        },
        "output": decision,
        "label": row["label"],
        **({"spans": decision["spans"]} if "spans" in decision else {}),
    }


def _retrieval_turn(row: Row) -> dict[str, Any]:
    return _decision_item(row, retrieval_turns(_completed(row)))


def _referenced_turn(row: Row) -> dict[str, Any]:
    return _decision_item(row, retrieval_turns(_completed(row), _references_of(row)))


# --- Checks of what a judge never reads ---------------------------------------------------------


def _filled_text(value: object, name: str) -> str:
    """A nonblank text, or misuse: the recipe cannot grade a blank one."""
    if not isinstance(value, str) or trim_text(value) == "":
        raise misuse(TypeError(f"{name} must be a nonblank string"))
    return value


def _seed_prefix(row: Row) -> None:
    """`input.conversation` is the exact prefix of the completed `output.conversation`."""
    complete = row["output"].get("conversation")
    if not isinstance(complete, dict) or not isinstance(complete.get("turns"), list):
        raise ValueError("output.conversation is required")
    seed = row["evalCase"]["input"].get("conversation")
    if not isinstance(seed, dict) or set(seed) != {"turns"} or not isinstance(seed["turns"], list):
        raise ValueError("needs a seed conversation")
    turns = complete["turns"]
    if len(seed["turns"]) > len(turns) or canonical_json(seed["turns"]) != canonical_json(
        turns[: len(seed["turns"])]
    ):
        raise ValueError("must preserve the seed conversation prefix")


def _turn_target(row: Row) -> None:
    """A recipe that grades one reply needs its target, or it would grade every reply."""
    _seed_prefix(row)
    _filled_text(row["evalCase"]["input"].get("targetTurnId"), "input.targetTurnId")


# --- The recipes --------------------------------------------------------------------------------

RECIPES: tuple[Recipe, ...] = (
    _picks("faithfulness", faithfulness_v1, _grounded),
    _picks(
        "answer-relevance",
        answer_relevance_v1,
        lambda case, output: {
            "request": case.input.get("question"),
            "answer": output.get("answer"),
        },
    ),
    _picks("context-sufficiency", context_sufficiency_v1, _retrieved),
    _picks("context-relevance", context_relevance_v1, _retrieved),
    _picks("context-ranking", context_ranking_v1, _referenced),
    _picks("reference-coverage", reference_coverage_v1, _referenced),
    # Alignment grades the answer against curated ideal contexts, not against retrieved passages.
    _picks(
        "context-alignment",
        context_alignment_v1,
        lambda case, output: {
            "request": case.input.get("question"),
            "sources": case.input.get("idealContexts"),
            "answer": output.get("answer"),
        },
    ),
    _picks("citation-grounding", citation_grounding_v1, _grounded),
    # The agent-process metrics also grade the spans of the case, which `calibrate` replays: no
    # evidence field names them.
    _picks(
        "task-completion",
        task_completion_v1,
        lambda case, _output: {
            "request": case.input.get("task"),
            "successCriteria": case.input.get("successCriteria"),
        },
    ),
    _picks("tool-appropriateness", tool_appropriateness_v1, _task_tools),
    _picks("step-efficiency", step_efficiency_v1, _task_tools),
    _picks(
        "plan-quality",
        plan_quality_v1,
        lambda case, output: {
            "request": case.input.get("task"),
            "tools": case.input.get("tools"),
            "plan": output.get("plan"),
        },
    ),
    # The plan is the public planner response in the recorded span that `planSpanId` names.
    _picks(
        "plan-adherence",
        plan_adherence_v1,
        lambda case, _output: {
            "request": case.input.get("task"),
            "tools": case.input.get("tools"),
            "planSpanId": case.input.get("planSpanId"),
        },
    ),
    _picks("knowledge-retention", knowledge_retention_v1, _dialogue, _seed_prefix),
    _picks("role-adherence", role_adherence_v1, _dialogue, _seed_prefix),
    _picks("turn-relevance", turn_relevance_v1, _dialogue, _seed_prefix),
    _picks("completeness", completeness_v1, _dialogue, _seed_prefix),
    _picks("goal-accuracy", goal_accuracy_v1, _dialogue, _seed_prefix),
    _picks("topic-adherence", topic_adherence_v1, _dialogue, _seed_prefix),
    _picks("request-resolution", request_resolution_v1, _dialogue, _seed_prefix),
    _picks(
        "response-clarification",
        response_clarification_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
    ),
    _picks(
        "response-refusal",
        response_refusal_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
        expected_labels=lambda expected: expected.get("behavior"),
    ),
    _picks(
        "response-escalation",
        response_escalation_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
        expected_labels=lambda expected: expected.get("behavior"),
    ),
    _picks("conversation-turn-knowledge-retention", knowledge_retention_v1, _aimed, _turn_target),
    _picks("conversation-turn-role-adherence", role_adherence_v1, _aimed, _turn_target),
    _decides("conversation-turn-faithfulness", faithfulness_v1, _retrieval_turn),
    _decides("conversation-turn-context-ranking", context_ranking_v1, _referenced_turn),
    _decides("conversation-turn-reference-coverage", reference_coverage_v1, _referenced_turn),
    _decides("conversation-turn-context-relevance", context_relevance_v1, _retrieval_turn),
    _decides(
        "conversation-tool-use",
        tool_appropriateness_v1,
        lambda row: _decision_item(row, tool_decisions(_completed(row), row.get("spans") or [])),
    ),
    _picks(
        "summary-quality",
        summary_quality_v1,
        lambda case, output: {
            "request": case.input.get("request"),
            # The source is one text. A blank one is misuse: there is nothing to grade against.
            "sources": [_filled_text(case.input.get("sourceText"), "input.sourceText")],
            "answer": output.get("summary"),
        },
    ),
    _picks(
        "instruction-following",
        instruction_following_v1,
        lambda case, output: {
            "request": case.input.get("request"),
            "answer": output.get("answer"),
        },
    ),
    # The pairwise judge compares a saved baseline reply with a candidate reply, in both orders.
    _compares(
        "preference",
        lambda case, output: {
            "request": case.input.get("request"),
            "baseline": output.get("baseline"),
            "candidate": output.get("candidate"),
        },
    ),
)


def recipe_of(recipe_id: str) -> Recipe:
    for recipe in RECIPES:
        if recipe.id == recipe_id:
            return recipe
    raise TypeError(f"Unknown recipe id: {describe_value(recipe_id)}")


def recipe_judge(
    fixture: Fixture, model: ModelClient, settings: Mapping[str, Any] | None = None
) -> Judge:
    """The judge of a fixture: the metric of its recipe, with the rubric and the temperature."""
    return recipe_of(fixture["id"]).judge(
        {
            "model": model,
            "name": fixture["id"],
            "rubric": fixture["rubric"],
            "temperature": (settings or {}).get("temperature"),
        }
    )


def projected_case(recipe: Recipe, row: Row) -> dict[str, Any]:
    """The item that the judge of `recipe` grades for `row`: its decision, or the case itself."""
    return recipe.project(row) if recipe.project else dict(row)


# --- Fixtures -----------------------------------------------------------------------------------


def read_fixtures(directory: Path = FIXTURE_DIRECTORY) -> list[LoadedRecipe]:
    """The fixture of each recipe, in the order of `RECIPES`. A stray fixture file is an error."""
    names = [f"{recipe.id}.v{recipe.template.version}.json" for recipe in RECIPES]
    unknown = sorted(
        file.name
        for file in directory.glob("*.json")
        if _is_fixture_name(file.name) and file.name not in names
    )
    if unknown:
        raise ValueError(f"No recipe for the fixture files {', '.join(unknown)}")
    loaded: list[LoadedRecipe] = []
    for recipe, name in zip(RECIPES, names, strict=True):
        content = (directory / name).read_bytes()
        fixture = json.loads(content)
        if fixture["id"] != recipe.id:
            raise ValueError(f"{name}: the id is {describe_value(fixture['id'])}")
        loaded.append({"fixture": fixture, "fixture_hash": "sha256:" + sha256(content).hexdigest()})
    return loaded


def _is_fixture_name(name: str) -> bool:
    """True for `<id>.v<version>.json`."""
    stem, _, version = name.removesuffix(".json").rpartition(".")
    return bool(stem) and version.startswith("v") and version[1:].isdigit()


@contextmanager
def _in_case(recipe: Recipe, row: Row, what: str = "") -> Iterator[None]:
    """A problem of one case, with the recipe and the case in the message."""
    try:
        yield
    except Exception as error:
        raise ValueError(
            f"{recipe.id}: {row['evalCase']['id']} {what}{error_message(error)}"
        ) from error


def _check_case(recipe: Recipe, row: Row) -> None:
    """The first problem of a case: the fields that every recipe reads, its label and its check."""
    _fields_of(row["evalCase"].get("input"))
    # A case has its spans as a list, or none: null and a missing field both mean none.
    if row.get("spans") is not None and not isinstance(row["spans"], list):
        raise TypeError("spans must be an array")
    label = row["label"]
    if not recipe.labels:
        if not isinstance(label, bool):
            raise TypeError("needs a boolean label")
    elif not isinstance(label, str) or label not in recipe.labels:
        labels = describe_value(list(recipe.labels))
        raise TypeError(f"needs a label from {labels}, got {describe_value(label)}")
    if recipe.check is not None:
        recipe.check(row)


def _check_counts(fixture: Fixture) -> None:
    labels = len(recipe_of(fixture["id"]).labels)
    count = labels * 2 if labels else 6
    for split in _SPLITS:
        if sum(row["split"] == split for row in fixture["cases"]) != count:
            raise ValueError(f"{fixture['id']}: expected {count} {split} cases")
    if len(fixture["cases"]) != len(_SPLITS) * count:
        raise ValueError(f"{fixture['id']}: expected {len(_SPLITS) * count} cases")


def request_json(request: ModelRequest) -> dict[str, Any]:
    """A request as JSON: what `canonical_json` measures and hashes."""
    wire: dict[str, Any] = {
        "messages": [asdict(message) for message in request.messages],
        "jsonSchema": request.json_schema,
    }
    if request.temperature is not None:
        wire["temperature"] = request.temperature
    if request.max_output_tokens is not None:
        wire["maxOutputTokens"] = request.max_output_tokens
    return wire


async def check_fixture(
    fixture: Fixture, settings: Mapping[str, Any] | None = None
) -> list[dict[str, Any]]:
    """Raise the first problem of a fixture, before anyone pays for a model call.

    It checks the counts of the two splits, each case (its input, spans, label and what the judge
    never reads), and every item that the judge grades, sent to a local fake model. It returns the
    requests that the judge made for them, in order (two for each case of the pairwise judge), as
    JSON (`messages`, `jsonSchema`, `temperature`), so that a caller can hash what the judge
    sends. No request may have more than `MAX_REQUEST_BYTES`; that is the one size rule.
    """
    recipe = recipe_of(fixture["id"])
    _check_counts(fixture)
    labeled: list[dict[str, Any]] = []
    for row in fixture["cases"]:
        with _in_case(recipe, row):
            _check_case(recipe, row)
        with _in_case(recipe, row, "invalid projection: "):
            labeled.append(projected_case(recipe, row))
    return await _dry_run(recipe, fixture, labeled, settings)


async def _dry_run(
    recipe: Recipe,
    fixture: Fixture,
    labeled: list[dict[str, Any]],
    settings: Mapping[str, Any] | None,
) -> list[dict[str, Any]]:
    wires: list[dict[str, Any]] = []
    labels = list(recipe.template.labels)
    json_reply = (
        {"reason": "dry run", "label": labels[0] if labels else None}
        if recipe.template.output == "choice"
        else {"reason": "dry run", "pass": True}
    )

    async def generate(request: ModelRequest) -> ModelReply:
        wires.append(request_json(request))
        return ModelReply(text="", model="dry-run", json=json_reply)

    judge = recipe_judge(fixture, from_function("dry-run", generate), settings)
    report = await calibrate(judge, [labeled_output(row) for row in labeled], concurrency=1)
    if report.errors:
        first = report.errors[0]
        raise ValueError(f"{fixture['id']}: {first.case_id}: {first.message}")
    # Without an error, each case made the calls of its judge, in the order of the cases
    # (concurrency 1).
    if len(wires) != len(labeled) * recipe.calls:
        raise ValueError(f"{fixture['id']}: expected {recipe.calls} request(s) for each case")
    for index, wire in enumerate(wires):
        size = len(canonical_json(wire).encode("utf-8"))
        if size > MAX_REQUEST_BYTES:
            case_id = labeled[index // recipe.calls]["evalCase"]["id"]
            raise ValueError(
                f"{fixture['id']}: {case_id} request has {size} UTF-8 bytes "
                f"(limit {MAX_REQUEST_BYTES})"
            )
    return wires


def labeled_output(row: Row) -> LabeledOutput:
    """The item as `calibrate` takes it."""
    case = row["evalCase"]
    return LabeledOutput(
        EvalCase(case["id"], case["input"], case.get("expected")),
        row["output"],
        row["label"],
        spans=row.get("spans"),
    )


# --- Calibration of one recipe ------------------------------------------------------------------


def _number(value: float) -> float | None:
    return None if math.isnan(value) else value


def _usage(report: CalibrationReport) -> dict[str, Any]:
    usage = report.usage
    fields = {
        "inputTokens": usage.input_tokens,
        "outputTokens": usage.output_tokens,
        "cachedInputTokens": usage.cached_input_tokens,
        "reasoningTokens": usage.reasoning_tokens,
        "cost": usage.cost,
    }
    return {key: value for key, value in fields.items() if value is not None}


def report_json(report: CalibrationReport) -> dict[str, Any]:
    """The report with the keys that the TypeScript report has: camelCase, and null for NaN."""
    judge = report.judge
    interval = report.agreement_interval
    return {
        "judge": None
        if judge is None
        else {
            "template": judge.template,
            "model": judge.model,
            "promptHash": judge.prompt_hash,
            "settingsHash": judge.settings_hash,
            "promptSource": judge.prompt_source,
        },
        "n": report.n,
        "agreement": _number(report.agreement),
        "agreementInterval": {"low": interval.low, "high": interval.high},
        "kappa": _number(report.kappa),
        "kappaInterval": {"low": report.kappa_interval.low, "high": report.kappa_interval.high},
        "confusion": report.confusion,
        "results": [
            {"caseId": item.case_id, "human": item.human, "judgeLabel": item.judge_label}
            for item in report.results
        ],
        "disagreements": [
            {
                "caseId": item.case_id,
                "human": item.human,
                "judgeLabel": item.judge_label,
                **({} if item.reason is None else {"reason": item.reason}),
            }
            for item in report.disagreements
        ],
        "orderFlips": list(report.order_flips),
        "errors": [{"caseId": item.case_id, "message": item.message} for item in report.errors],
        "usage": _usage(report),
    }


def _coverage(rows: Sequence[Row], report: CalibrationReport) -> dict[str, Any]:
    """One verdict for each graded target: the label of the judge, or null after an error."""
    judged = {item.case_id: item.judge_label for item in report.results}
    targets = []
    for row in rows:
        parent = row["evalCase"]["id"]
        turn = row["evalCase"]["input"]["targetTurnId"]
        case_id = f"{parent}::{turn}"
        targets.append(
            {
                "parentCaseId": parent,
                "turnId": turn,
                "caseId": case_id,
                "verdict": judged.get(case_id),
            }
        )
    return {"expected": len(rows), "scored": report.n, "targets": targets}


async def calibrate_recipe(
    fixture: Fixture, model: ModelClient, settings: Mapping[str, Any], split: str
) -> dict[str, Any]:
    """Errors stay out of agreement. The report is complete when every selected case was scored."""
    recipe = recipe_of(fixture["id"])
    rows = [row for row in fixture["cases"] if row["split"] == split]
    labeled = [labeled_output(projected_case(recipe, row)) for row in rows]
    reply_models: set[str] = set()

    async def generate(request: ModelRequest) -> ModelReply:
        reply = await model.generate(request)
        reply_models.add(reply.model)
        return reply

    observed = from_function(model.id, generate)
    report = await calibrate(recipe_judge(fixture, observed, settings), labeled, concurrency=1)
    return {
        "id": fixture["id"],
        "replyModels": sorted(reply_models),
        "complete": report.n == len(labeled) and not report.errors,
        **({"coverage": _coverage(rows, report)} if recipe.project else {}),
        **report_json(report),
    }
