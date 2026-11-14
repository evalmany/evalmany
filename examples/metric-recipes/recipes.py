"""The metric recipes. One table says which template each recipe uses, which evidence it selects and
how a fixture of it is projected and checked. This module takes no argv and writes no file:
`calibrate.py` is the command that uses it, and the tests import it.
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
    answer_relevance_v2,
    calibrate,
    citation_grounding_v2,
    completeness_v2,
    context_alignment_v2,
    context_ranking_v2,
    context_relevance_v2,
    context_sufficiency_v2,
    faithfulness_v2,
    from_function,
    goal_accuracy_v2,
    instruction_following_v2,
    knowledge_retention_v2,
    metric_judge,
    plan_adherence_v2,
    plan_quality_v2,
    reference_coverage_v2,
    retrieval_turns,
    role_adherence_v2,
    step_efficiency_v2,
    summary_quality_v2,
    task_completion_v2,
    tool_appropriateness_v2,
    tool_decisions,
    topic_adherence_v2,
    turn_relevance_v2,
)

MAX_REQUEST_BYTES = 64 * 1024
"""The most UTF-8 bytes of one request, as `canonical_json` writes it."""
FIXTURE_DIRECTORY = Path(__file__).resolve().parents[2] / "spec/fixtures/metric-recipes"
_SPLITS = ("development", "holdout")
_CASES_PER_SPLIT = 6

Row = Mapping[str, Any]
Fixture = Mapping[str, Any]
Judge = Scorer[Any, Any, Any]
Common = dict[str, Any]


class LoadedRecipe(TypedDict):
    fixture: dict[str, Any]
    fixture_hash: str


@dataclass(frozen=True, slots=True)
class Recipe:
    id: str
    """The id of the fixture file, and the name of the judge."""
    template: JudgeTemplate
    judge: Callable[[Common, Fixture], Judge]
    """Selects the evidence that the judge sends, and makes the judge."""
    project: Callable[[Row], dict[str, Any]] | None = None
    """Only a turn recipe has it: the child case of the decision that `input.targetTurnId` names."""
    check: Callable[[Row], None] | None = None
    """Checks what the judge never reads, such as the seed of a conversation. Raises a problem."""


# --- The evidence that a judge selects ---------------------------------------------------------


def _filled_text(value: object, name: str) -> str:
    """A nonblank text, or misuse: the recipe cannot grade a blank one."""
    if not isinstance(value, str) or trim_text(value) == "":
        raise misuse(TypeError(f"{name} must be a nonblank string"))
    return value


def _reference_answer(value: object) -> str | None:
    if not is_plain_object(value):
        return None
    reference = value.get("referenceAnswer")
    return reference if isinstance(reference, str) else None


# --- The judges ---------------------------------------------------------------------------------


def _field(value: Any, name: str) -> Any:
    # A non-object input has no fields; the judge then refuses the missing value as misuse.
    return value.get(name) if is_plain_object(value) else None


def _question(value: Any) -> Any:
    return _field(value, "question")


def _faithfulness(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        faithfulness_v2,
        **common,
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": output.get("retrievedContexts"),
            "answer": output.get("answer"),
        },
    )


def _answer_relevance(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        answer_relevance_v2,
        **common,
        evidence=lambda case, output: {
            "request": _question(case.input),
            "answer": output.get("answer"),
        },
    )


def _sufficiency(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        context_sufficiency_v2,
        **common,
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": output.get("retrievedContexts"),
        },
    )


def _context_relevance(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        context_relevance_v2,
        **common,
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": output.get("retrievedContexts"),
        },
    )


def _against_reference(metric: Metric[Any]) -> Callable[[Common, Fixture], Judge]:
    """Ranking and coverage grade the retrieved passages against a factual reference answer."""

    def judge(common: Common, _fixture: Fixture) -> Judge:
        return metric_judge(
            metric,
            **common,
            evidence=lambda case, output: {
                "request": _question(case.input),
                "reference": _reference_answer(case.expected),
                "sources": output.get("retrievedContexts"),
            },
        )

    return judge


def _alignment(common: Common, _fixture: Fixture) -> Judge:
    """Alignment grades the answer against curated ideal contexts, not retrieved passages."""
    return metric_judge(
        context_alignment_v2,
        **common,
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": _field(case.input, "idealContexts"),
            "answer": output.get("answer"),
        },
    )


def _citations(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        citation_grounding_v2,
        **common,
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": output.get("retrievedContexts"),
            "answer": output.get("answer"),
        },
    )


def _task_completion(common: Common, _fixture: Fixture) -> Judge:
    # Task completion, tool appropriateness, step efficiency and plan adherence also grade the spans
    # that the trial recorded: `calibrate` replays the `spans` of each case, so no evidence field
    # names them.
    return metric_judge(
        task_completion_v2,
        **common,
        evidence=lambda case, _output: {
            "request": _field(case.input, "task"),
            "successCriteria": _field(case.input, "successCriteria"),
        },
    )


def _with_tools(metric: Metric[Any]) -> Callable[[Common, Fixture], Judge]:
    """Tool appropriateness and step efficiency grade the spans against the task and its tools."""

    def judge(common: Common, _fixture: Fixture) -> Judge:
        return metric_judge(
            metric,
            **common,
            evidence=lambda case, _output: {
                "request": _field(case.input, "task"),
                "tools": _field(case.input, "tools"),
            },
        )

    return judge


def _plan_quality(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        plan_quality_v2,
        **common,
        evidence=lambda case, output: {
            "request": _field(case.input, "task"),
            "tools": _field(case.input, "tools"),
            "plan": output.get("plan"),
        },
    )


def _plan_adherence(common: Common, _fixture: Fixture) -> Judge:
    """The plan is the public planner response in the recorded span that `planSpanId` names."""
    return metric_judge(
        plan_adherence_v2,
        **common,
        evidence=lambda case, _output: {
            "request": _field(case.input, "task"),
            "tools": _field(case.input, "tools"),
            "planSpanId": _field(case.input, "planSpanId"),
        },
    )


def _whole_conversation(metric: Metric[Any]) -> Callable[[Common, Fixture], Judge]:
    """Grades the completed conversation of the output, without a `target`."""

    def judge(common: Common, _fixture: Fixture) -> Judge:
        return metric_judge(
            metric,
            **common,
            evidence=lambda _case, output: {"conversation": output.get("conversation")},
        )

    return judge


def _one_reply(metric: Metric[Any]) -> Callable[[Common, Fixture], Judge]:
    """Grades the one reply that `input.targetTurnId` names, as the `target` of the metric."""

    def judge(common: Common, _fixture: Fixture) -> Judge:
        return metric_judge(
            metric,
            **common,
            evidence=lambda case, output: {
                "conversation": output.get("conversation"),
                "target": _filled_text(_field(case.input, "targetTurnId"), "input.targetTurnId"),
            },
        )

    return judge


def _summary(common: Common, _fixture: Fixture) -> Judge:
    def evidence(case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
        # The source is one text. A blank one is misuse: the recipe cannot grade against nothing.
        source = _filled_text(_field(case.input, "sourceText"), "input.sourceText")
        return {
            "request": _field(case.input, "request"),
            "sources": [source],
            "answer": output.get("summary"),
        }

    return metric_judge(summary_quality_v2, **common, evidence=evidence)


def _instructions(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        instruction_following_v2,
        **common,
        evidence=lambda case, output: {
            "request": _field(case.input, "request"),
            "answer": output.get("answer"),
        },
    )


# --- Turn recipes: the child case of the decision that the target names -------------------------


def _completed(row: Row) -> Any:
    """The completed conversation. The judge package refuses a value that is not a valid one."""
    return row["output"].get("conversation")


def _decision_of(row: Row, found: Sequence[Mapping[str, Any]]) -> Mapping[str, Any]:
    """The decision that `input.targetTurnId` names, among the evidence that the package made."""
    target = row["evalCase"]["input"].get("targetTurnId")
    decision = next((evidence for evidence in found if evidence["turnId"] == target), None)
    if decision is None:
        raise ValueError("no matching conversation targets")
    return decision


def _references_of(expected: object) -> dict[str, str]:
    """`expected.turns[turnId].referenceAnswer` of each turn. The package refuses a turn without."""
    turns = expected.get("turns") if is_plain_object(expected) else None
    if not is_plain_object(turns):
        return {}
    return {
        turn_id: reference
        for turn_id, turn in turns.items()
        if (reference := _reference_answer(turn)) is not None
    }


def _retrieval_child(row: Row, found: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """The child case of a retrieval turn: question, answer, own passages and reference."""
    turn = _decision_of(row, found)
    case: dict[str, Any] = {
        "id": f"{row['evalCase']['id']}::{turn['turnId']}",
        "input": {"question": turn["request"]},
    }
    if "reference" in turn:
        case["expected"] = {"referenceAnswer": turn["reference"]}
    output = {"answer": turn["answer"], "retrievedContexts": list(turn["sources"])}
    return {**row, "evalCase": case, "output": output, "spans": []}


def _retrieval_turn(row: Row) -> dict[str, Any]:
    """A retrieval turn for the metrics that grade the answer or the passages alone."""
    return _retrieval_child(row, retrieval_turns(_completed(row)))


def _referenced_turn(row: Row) -> dict[str, Any]:
    """A retrieval turn with the reference of its turn, for ranking and coverage."""
    references = _references_of(row["evalCase"].get("expected"))
    return _retrieval_child(row, retrieval_turns(_completed(row), references))


def _tool_child(row: Row) -> dict[str, Any]:
    """The child case of a tool decision, also one without a call: a task, its menu and spans."""
    decision = _decision_of(row, tool_decisions(_completed(row), row.get("spans") or []))
    case = {
        "id": f"{row['evalCase']['id']}::{decision['turnId']}",
        "input": {"task": decision["request"], "tools": decision["tools"]},
    }
    return {**row, "evalCase": case, "output": {}, "spans": decision["spans"]}


# --- Checks of what a judge never reads ---------------------------------------------------------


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
    _seed_prefix(row)
    _filled_text(row["evalCase"]["input"].get("targetTurnId"), "input.targetTurnId")


# --- The table ----------------------------------------------------------------------------------


def _conversation(recipe_id: str, metric: Metric[Any]) -> Recipe:
    """A whole-conversation recipe grades the completed `output.conversation`, every reply of it."""
    return Recipe(recipe_id, metric.template, _whole_conversation(metric), check=_seed_prefix)


def _targeted(recipe_id: str, metric: Metric[Any]) -> Recipe:
    """A targeted recipe grades the reply that `input.targetTurnId` names, as the `target`."""
    return Recipe(recipe_id, metric.template, _one_reply(metric), check=_turn_target)


def _turns(
    recipe_id: str,
    template: JudgeTemplate,
    judge: Callable[[Common, Fixture], Judge],
    project: Callable[[Row], dict[str, Any]],
) -> Recipe:
    """A turn recipe applies a recipe of the same template to the decision that the target names."""
    return Recipe(recipe_id, template, judge, project=project, check=_turn_target)


RECIPES: tuple[Recipe, ...] = (
    Recipe("faithfulness", faithfulness_v2.template, _faithfulness),
    Recipe("answer-relevance", answer_relevance_v2.template, _answer_relevance),
    Recipe("context-sufficiency", context_sufficiency_v2.template, _sufficiency),
    Recipe("context-relevance", context_relevance_v2.template, _context_relevance),
    Recipe("context-ranking", context_ranking_v2.template, _against_reference(context_ranking_v2)),
    Recipe(
        "reference-coverage",
        reference_coverage_v2.template,
        _against_reference(reference_coverage_v2),
    ),
    Recipe("context-alignment", context_alignment_v2.template, _alignment),
    Recipe("citation-grounding", citation_grounding_v2.template, _citations),
    Recipe("task-completion", task_completion_v2.template, _task_completion),
    Recipe(
        "tool-appropriateness",
        tool_appropriateness_v2.template,
        _with_tools(tool_appropriateness_v2),
    ),
    Recipe("step-efficiency", step_efficiency_v2.template, _with_tools(step_efficiency_v2)),
    Recipe("plan-quality", plan_quality_v2.template, _plan_quality),
    Recipe("plan-adherence", plan_adherence_v2.template, _plan_adherence),
    _conversation("knowledge-retention", knowledge_retention_v2),
    _conversation("role-adherence", role_adherence_v2),
    _conversation("turn-relevance", turn_relevance_v2),
    _conversation("completeness", completeness_v2),
    _conversation("goal-accuracy", goal_accuracy_v2),
    _conversation("topic-adherence", topic_adherence_v2),
    _targeted("conversation-turn-knowledge-retention", knowledge_retention_v2),
    _targeted("conversation-turn-role-adherence", role_adherence_v2),
    _turns(
        "conversation-turn-faithfulness",
        faithfulness_v2.template,
        _faithfulness,
        _retrieval_turn,
    ),
    _turns(
        "conversation-turn-context-ranking",
        context_ranking_v2.template,
        _against_reference(context_ranking_v2),
        _referenced_turn,
    ),
    _turns(
        "conversation-turn-reference-coverage",
        reference_coverage_v2.template,
        _against_reference(reference_coverage_v2),
        _referenced_turn,
    ),
    _turns(
        "conversation-turn-context-relevance",
        context_relevance_v2.template,
        _context_relevance,
        _retrieval_turn,
    ),
    _turns(
        "conversation-tool-use",
        tool_appropriateness_v2.template,
        _with_tools(tool_appropriateness_v2),
        _tool_child,
    ),
    Recipe("summary-quality", summary_quality_v2.template, _summary),
    Recipe("instruction-following", instruction_following_v2.template, _instructions),
)


def recipe_of(recipe_id: str) -> Recipe:
    for recipe in RECIPES:
        if recipe.id == recipe_id:
            return recipe
    raise TypeError(f"Unknown recipe id: {describe_value(recipe_id)}")


def recipe_judge(
    fixture: Fixture, model: ModelClient, settings: Mapping[str, Any] | None = None
) -> Judge:
    """Select only the fields that the recipe names."""
    recipe = recipe_of(fixture["id"])
    common: Common = {
        "model": model,
        "name": fixture["id"],
        "rubric": fixture["rubric"],
        "temperature": (settings or {}).get("temperature"),
    }
    return recipe.judge(common, fixture)


def projected_case(recipe: Recipe, row: Row) -> dict[str, Any]:
    """The case that the judge of `recipe` grades for `row`: its child case, or the case itself."""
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


def _check_input(row: Row) -> None:
    """Every recipe reads fields of the input, so the input of a case is an object."""
    if not is_plain_object(row["evalCase"].get("input")):
        raise TypeError("input must be an object")


def _check_spans(row: Row) -> None:
    """A case has its spans as a list, or none: null and a missing field both mean none."""
    if row.get("spans") is not None and not isinstance(row["spans"], list):
        raise TypeError("spans must be an array")


def _check_label(recipe: Recipe, row: Row) -> None:
    label = row["label"]
    if recipe.template.output == "verdict":
        if not isinstance(label, bool):
            raise TypeError("needs a boolean label")
        return
    labels = list(recipe.template.labels)
    if not isinstance(label, str) or label not in labels:
        raise TypeError(f"needs a label from {describe_value(labels)}, got {describe_value(label)}")


def _check_counts(fixture: Fixture) -> None:
    for split in _SPLITS:
        if sum(row["split"] == split for row in fixture["cases"]) != _CASES_PER_SPLIT:
            raise ValueError(f"{fixture['id']}: expected six {split} cases")
    if len(fixture["cases"]) != len(_SPLITS) * _CASES_PER_SPLIT:
        raise ValueError(f"{fixture['id']}: expected twelve cases")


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

    It checks the counts of the two splits, that each input is an object, each label, what the judge
    never reads, and every case that the judge grades, sent to a local fake model. It returns the
    requests that the judge made for them, as JSON (`messages`, `jsonSchema`, `temperature`), so
    that a caller can hash what the judge sends. No request may have more than `MAX_REQUEST_BYTES`;
    that is the one size rule.
    """
    recipe = recipe_of(fixture["id"])
    _check_counts(fixture)
    labeled: list[dict[str, Any]] = []
    for row in fixture["cases"]:
        with _in_case(recipe, row):
            _check_input(row)
            _check_spans(row)
            _check_label(recipe, row)
            if recipe.check is not None:
                recipe.check(row)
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
    if len(wires) != len(labeled):
        raise ValueError(f"{fixture['id']}: expected one request for each case")
    for wire, row in zip(wires, labeled, strict=True):
        size = len(canonical_json(wire).encode("utf-8"))
        if size > MAX_REQUEST_BYTES:
            raise ValueError(
                f"{fixture['id']}: {row['evalCase']['id']} request has {size} UTF-8 bytes "
                f"(limit {MAX_REQUEST_BYTES})"
            )
    return wires


def labeled_output(row: Row) -> LabeledOutput:
    """The case as `calibrate` takes it."""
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
    return {
        "n": report.n,
        "agreement": _number(report.agreement),
        "kappa": _number(report.kappa),
        "confusion": report.confusion,
        "results": [
            {"caseId": item.case_id, "human": item.human, "judge": item.judge}
            for item in report.results
        ],
        "disagreements": [
            {
                "caseId": item.case_id,
                "human": item.human,
                "judge": item.judge,
                **({} if item.reason is None else {"reason": item.reason}),
            }
            for item in report.disagreements
        ],
        "errors": [{"caseId": item.case_id, "message": item.message} for item in report.errors],
        "usage": _usage(report),
    }


def _coverage(rows: Sequence[Row], report: CalibrationReport) -> dict[str, Any]:
    """One verdict for each graded target: the label of the judge, or null after an error."""
    judged = {item.case_id: item.judge for item in report.results}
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
