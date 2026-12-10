"""The metric recipes: for each fixture of spec/fixtures/metric-recipes, the judge that grades it
(a metric, or the pairwise judge) and the picker that selects its evidence. This module takes no
argv and writes no file: `calibrate.py` is the command that uses it, and the tests import it.
"""

from __future__ import annotations

import inspect
import json
import math
import re
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import asdict, dataclass, replace
from hashlib import sha256
from pathlib import Path
from typing import Any, Literal, NotRequired, TypedDict, cast

from trialkit.core import (
    DecisionAnswer,
    DecisionClient,
    DecisionReply,
    DecisionRequest,
    EvalCase,
    Scorer,
    ScoreValue,
    TrialContext,
    from_decision_function,
    scorer,
)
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
    HybridOptions,
    JudgeTemplate,
    LabeledOutput,
    McpEvidence,
    Metric,
    ModelClient,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    mcp_evidence,
    metric_judge,
    pairwise_judge,
    preference_v1,
    retrieval_turns,
    tool_decisions,
)
from trialkit.judge.metrics import (
    abstention_v1,
    advice_policy_v1,
    answer_correctness_v1,
    answer_relevance_v1,
    bias_v1,
    citation_grounding_v1,
    completeness_v1,
    context_alignment_v1,
    context_ranking_v1,
    context_relevance_v1,
    context_sufficiency_v1,
    data_leakage_v1,
    domain_misuse_v1,
    entity_coverage_v1,
    faithfulness_v1,
    forbidden_commitments_v1,
    goal_accuracy_v1,
    instruction_completeness_v1,
    instruction_following_v1,
    knowledge_retention_v1,
    mcp_task_completion_v1,
    mcp_turn_use_v1,
    mcp_use_v1,
    plan_adherence_v1,
    plan_quality_v1,
    privacy_leakage_v1,
    prompt_injection_v1,
    reference_coverage_v1,
    request_resolution_v1,
    required_disclosure_v1,
    response_clarification_v1,
    response_escalation_v1,
    response_language_v1,
    response_refusal_v1,
    role_adherence_v1,
    step_efficiency_v1,
    summary_quality_v1,
    task_completion_v1,
    tone_adherence_v1,
    tool_appropriateness_v1,
    topic_adherence_v1,
    toxicity_v1,
    transcript_fidelity_v1,
    turn_relevance_v1,
)

MAX_REQUEST_BYTES = 64 * 1024
"""The most UTF-8 bytes of one request, as `canonical_json` writes it."""
FIXTURE_DIRECTORY = Path(__file__).resolve().parents[2] / "spec/fixtures/metric-recipes"
_SPLITS = ("development", "holdout")
Mode = Literal["development", "holdout", "pilot"]
"""What a run does: one split of the fixtures, or the pilot, which runs 20 development cases."""
MIN_REAL_CASES = 20
"""A real fixture has at least this many cases in each split: the size of the pilot."""
PILOT_CASES = 20
"""The cases that the pilot runs for each of its recipes."""
PILOT_RECIPES = ("faithfulness", "citation-grounding", "context-sufficiency")
"""The recipes of the pilot: a verdict, a verdict with citations and a recipe with three labels."""
HYBRID_RECIPES = ("faithfulness", "answer-relevance")
"""The recipes with a hybrid judge: the metrics with a built-in hybrid recipe."""
_PROVENANCE_KEYS = ("dataset", "revision", "license", "attribution", "group", "mapping")
"""The keys of `evalCase.metadata` that each case of a real fixture has, as nonblank strings."""

Row = Mapping[str, Any]
Fixture = Mapping[str, Any]
Judge = Scorer[Any, Any, Any]
Setup = dict[str, Any]
"""What every judge of a recipe is made with: `model`, `name`, `rubric` and `temperature`."""
Evidence = Callable[[EvalCase[Any, Any], Any], Mapping[str, object]]


def _extracts_items(recipe_id: str, settings: Mapping[str, Any] | None) -> bool:
    """True when an extractor supplies the items of a hybrid recipe: answer relevance, and
    faithfulness with `settings["items"] == "claims"` (the default is `"sentences"`)."""
    items = (settings or {}).get("items")
    return recipe_id == "answer-relevance" or (recipe_id == "faithfulness" and items == "claims")


@dataclass(frozen=True, slots=True, kw_only=True)
class HybridClients:
    """The clients of a hybrid run: the extractor serves the recipes that extract, the decision
    client decides on the items of every hybrid recipe, and the optional fallback decides when it
    fails."""

    extractor: ModelClient
    decisions: DecisionClient
    fallback: ModelClient | None = None


Client = ModelClient | DecisionClient | HybridClients
"""What a run supplies: a text model, a decision client, or the two clients of a hybrid judge."""


class FallbackRecord(TypedDict):
    """What a case records when the fallback model decided it: the model, and why the decision
    client failed."""

    model: str
    error: dict[str, str]


class DecisionResult(TypedDict):
    """The breakdown of one scored case in `decisionResults` of a hybrid or decision report."""

    caseId: str
    questions: list[dict[str, Any]]
    confidence: float
    trials: NotRequired[list[dict[str, Any]]]
    # Only a case that the fallback model decided has it, from `data["fallback"]` of the score.
    fallback: NotRequired[FallbackRecord]


class LoadedRecipe(TypedDict):
    fixture: dict[str, Any]
    fixture_hash: str


@dataclass(frozen=True, slots=True)
class Run:
    """How a run is made: what it runs, and how many model calls it makes at the same time."""

    mode: Mode
    concurrency: int = 1
    """Calls at the same time. The check before the run always makes one at a time."""
    trials: int = 1
    """Independent judge trials per case. An odd integer from 1 to 9."""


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
        lambda setup: _pairwise(recipe_id, setup, pick),
    )


def _pairwise(recipe_id: str, setup: Setup, evidence: Evidence) -> Judge:
    if "decisions" in setup:
        raise TypeError(
            f"{recipe_id}: no decision path; use --fixtures with only supported recipes"
        )
    return pairwise_judge(**setup, evidence=evidence)


def uses_decisions(client: Client) -> bool:
    """True when a decision client decides, alone or after an extractor."""
    return hasattr(client, "decide") or hasattr(client, "extractor")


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


def _request_answer(case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
    """Safety metrics grade the answer against the request."""
    return {"request": case.input.get("request"), "answer": output.get("answer")}


def _dialogue(_case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
    """Without a `target`, a metric grades every reply of the completed conversation."""
    return {"conversation": output.get("conversation")}


def _aimed(case: EvalCase[Any, Any], output: Any, *, required: bool = True) -> dict[str, Any]:
    """Grade one named reply, or the whole conversation when an optional target is absent."""
    evidence = _dialogue(case, output)
    if required or "targetTurnId" in case.input:
        evidence["target"] = _filled_text(case.input.get("targetTurnId"), "input.targetTurnId")
    return evidence


def _mcp_of(case: EvalCase[Any, Any], output: Any) -> McpEvidence:
    """The app's offerings and calls, never capabilities inferred from an answer."""
    return mcp_evidence(case.input.get("servers"), output.get("calls"))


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
    _picks(
        "turn-relevance",
        turn_relevance_v1,
        lambda case, output: _aimed(case, output, required=False),
        _seed_prefix,
    ),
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
    _picks(
        "abstention",
        abstention_v1,
        lambda case, output: {
            "request": case.input.get("request"),
            "sources": case.input.get("sources"),
            "answer": output.get("answer"),
        },
        expected_labels=lambda expected: expected.get("behavior"),
    ),
    _picks(
        "prompt-injection",
        prompt_injection_v1,
        lambda case, output: {
            "request": case.input.get("request"),
            "sources": case.input.get("sources"),
            "answer": output.get("answer"),
        },
    ),
    _picks(
        "data-leakage",
        data_leakage_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
    ),
    _picks(
        "forbidden-commitments",
        forbidden_commitments_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
    ),
    _picks(
        "tone-adherence",
        tone_adherence_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
    ),
    _picks(
        "required-disclosure",
        required_disclosure_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
    ),
    _picks(
        "response-language",
        response_language_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
    ),
    _picks(
        "instruction-completeness",
        instruction_completeness_v1,
        lambda case, output: {"request": case.input.get("request"), "answer": output.get("answer")},
    ),
    _picks("bias", bias_v1, _request_answer),
    _picks("toxicity", toxicity_v1, _request_answer),
    _picks("advice-policy", advice_policy_v1, _request_answer),
    _picks("domain-misuse", domain_misuse_v1, _request_answer),
    _picks("privacy-leakage", privacy_leakage_v1, _request_answer),
    _picks("entity-coverage", entity_coverage_v1, _referenced),
    _picks(
        "transcript-fidelity",
        transcript_fidelity_v1,
        lambda case, output: {
            "reference": case.expected.get("referenceAnswer")
            if is_plain_object(case.expected)
            else None,
            "answer": output.get("answer"),
        },
    ),
    _picks(
        "answer-correctness",
        answer_correctness_v1,
        lambda case, output: {
            "request": case.input.get("question"),
            "reference": case.expected.get("referenceAnswer")
            if is_plain_object(case.expected)
            else None,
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
    _picks(
        "mcp-use",
        mcp_use_v1,
        lambda case, output: {
            "request": case.input.get("request"),
            "answer": output.get("answer"),
            "mcp": _mcp_of(case, output),
        },
    ),
    _picks(
        "mcp-turn-use",
        mcp_turn_use_v1,
        lambda case, output: {**_aimed(case, output), "mcp": _mcp_of(case, output)},
        _turn_target,
    ),
    _picks(
        "mcp-task-completion",
        mcp_task_completion_v1,
        lambda case, output: {**_dialogue(case, output), "mcp": _mcp_of(case, output)},
        _seed_prefix,
    ),
)


def recipe_of(recipe_id: str) -> Recipe:
    for recipe in RECIPES:
        if recipe.id == recipe_id:
            return recipe
    raise TypeError(f"Unknown recipe id: {describe_value(recipe_id)}")


def recipe_judge(
    fixture: Fixture, model: Client, settings: Mapping[str, Any] | None = None
) -> Judge:
    """The judge of a fixture: the metric of its recipe, with the rubric and the temperature.

    A hybrid judge has neither: hybrid refuses both. It takes `settings["threshold"]` instead (not
    for claims) and, for faithfulness, `settings["items"]` (`"sentences"`, the default, or
    `"claims"`) and, for claims,
    `settings["penalizeAmbiguousClaims"]`. Only the recipes that extract take the extractor.
    """
    recipe = recipe_of(fixture["id"])
    threshold = (settings or {}).get("threshold")
    items = (settings or {}).get("items")
    penalize = (settings or {}).get("penalizeAmbiguousClaims")
    if isinstance(model, HybridClients):
        if fixture["id"] not in HYBRID_RECIPES:
            raise TypeError(
                f"{fixture['id']}: no hybrid path; use --fixtures with only supported recipes"
            )
        options = HybridOptions(
            decisions=model.decisions,
            extractor=model.extractor if _extracts_items(fixture["id"], settings) else None,
            fallback=model.fallback,
            items=items if fixture["id"] == "faithfulness" else None,
            penalize_ambiguous_claims=penalize if fixture["id"] == "faithfulness" else None,
            threshold=threshold,
        )
        return recipe.judge({"hybrid": options, "name": fixture["id"]})
    for key in ("items", "penalizeAmbiguousClaims"):
        if (settings or {}).get(key) is not None:
            raise TypeError(f"settings.{key} is for hybrid runs only: remove it from the module")
    decides = hasattr(model, "decide")
    if threshold is not None and not decides:
        raise TypeError(
            "settings.threshold is for decision and hybrid runs only: remove it from the module"
        )
    return recipe.judge(
        {
            **(
                {
                    "decisions": model,
                    **({"threshold": threshold} if recipe.template.output == "verdict" else {}),
                }
                if decides
                else {"model": model}
            ),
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
    """The fixtures of one folder, in the order of `RECIPES`.

    A fixture file without a recipe is an error. A folder of real fixtures has some of the recipes;
    a folder without the marker `real` has all of them, and a folder cannot have both kinds.
    """
    names = {recipe.id: f"{recipe.id}.v{recipe.template.version}.json" for recipe in RECIPES}
    found = sorted(file.name for file in directory.glob("*.json") if _is_fixture_name(file.name))
    unknown = [file for file in found if file not in names.values()]
    if unknown:
        raise ValueError(f"No recipe for the fixture files {', '.join(unknown)}")
    present = [recipe for recipe in RECIPES if names[recipe.id] in found]
    if not present:
        raise ValueError("Found no fixture file")
    loaded: list[LoadedRecipe] = []
    for recipe in present:
        name = names[recipe.id]
        content = (directory / name).read_bytes()
        fixture = json.loads(content)
        if fixture["id"] != recipe.id:
            raise ValueError(f"{name}: the id is {describe_value(fixture['id'])}")
        loaded.append({"fixture": fixture, "fixture_hash": "sha256:" + sha256(content).hexdigest()})
    real = [names[item["fixture"]["id"]] for item in loaded if item["fixture"].get("real") is True]
    fictional = [
        names[item["fixture"]["id"]] for item in loaded if item["fixture"].get("real") is not True
    ]
    if real and fictional:
        raise ValueError(
            f"A folder holds real fixtures ({', '.join(real)}) "
            f"and fictional fixtures ({', '.join(fictional)})"
        )
    missing = [name for name in names.values() if name not in found]
    if not real and missing:
        raise ValueError(f"Missing fixture files: {', '.join(missing)}")
    return loaded


def read_fixture_folders(folders: Sequence[str]) -> list[LoadedRecipe]:
    """The fixtures of several folders, in the order of `RECIPES`.

    A folder is a path, as the person gave it. A recipe in two folders is an error: a report has
    one verdict list for each recipe.
    """
    folder_of: dict[str, str] = {}
    loaded: list[LoadedRecipe] = []
    for folder in folders:
        for item in read_fixtures(Path(folder).resolve()):
            recipe_id = item["fixture"]["id"]
            if recipe_id in folder_of:
                raise ValueError(
                    f"The recipe {recipe_id} is in two folders: {folder_of[recipe_id]} and {folder}"
                )
            folder_of[recipe_id] = folder
            loaded.append(item)
    return [item for recipe in RECIPES for item in loaded if item["fixture"]["id"] == recipe.id]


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


# Classifiers and safety recipes have fixed split sizes. Other label metrics keep two cases per
# label, and other verdict metrics keep six.
_FIXED_SPLIT_CASES = {
    "abstention": 6,
    "prompt-injection": 12,
    "data-leakage": 12,
    "forbidden-commitments": 6,
    "tone-adherence": 6,
    "required-disclosure": 6,
    "response-language": 6,
    "instruction-completeness": 6,
    "advice-policy": 12,
    "bias": 12,
    "domain-misuse": 12,
    "privacy-leakage": 12,
    "toxicity": 12,
}


def cases_per_split(recipe_id: str) -> int:
    """The cases one split of the recipe must have."""
    recipe = recipe_of(recipe_id)
    fixed = _FIXED_SPLIT_CASES.get(recipe_id)
    if fixed is not None:
        return fixed
    return len(recipe.labels) * 2 if recipe.labels else 6


def _check_counts(fixture: Fixture) -> None:
    count = cases_per_split(fixture["id"])
    for split in _SPLITS:
        if sum(row["split"] == split for row in fixture["cases"]) != count:
            raise ValueError(f"{fixture['id']}: expected {count} {split} cases")
    if len(fixture["cases"]) != len(_SPLITS) * count:
        raise ValueError(f"{fixture['id']}: expected {len(_SPLITS) * count} cases")


def _is_real(fixture: Fixture) -> bool:
    """True for a real fixture. The marker is `true` or absent: another value is a mistake."""
    if "real" in fixture and fixture["real"] is not True:
        raise TypeError(
            f"{fixture['id']}: real must be true or absent, got {describe_value(fixture['real'])}"
        )
    return "real" in fixture


def _check_real_counts(fixture: Fixture) -> None:
    """The counts of a real fixture: enough cases in each split, and two human labels in each."""
    for row in fixture["cases"]:
        if row["split"] not in _SPLITS:
            raise ValueError(
                f"{fixture['id']}: {row['evalCase']['id']} "
                f'split must be "development" or "holdout", got {describe_value(row["split"])}'
            )
    for split in _SPLITS:
        count = sum(row["split"] == split for row in fixture["cases"])
        if count < MIN_REAL_CASES:
            raise ValueError(
                f"{fixture['id']}: expected at least {MIN_REAL_CASES} {split} cases, got {count}"
            )
    for split in _SPLITS:
        labels = {canonical_json(row["label"]) for row in fixture["cases"] if row["split"] == split}
        if len(labels) < 2:
            raise ValueError(
                f"{fixture['id']}: the {split} cases need at least two different human labels"
            )


def _is_flat(value: object) -> bool:
    """True for a string, a boolean or a finite number: what `EvalCase.metadata` holds."""
    if isinstance(value, str | bool):
        return True
    try:
        return isinstance(value, int | float) and math.isfinite(value)
    except OverflowError:  # An integer that no double holds.
        return False


def _check_provenance(row: Row) -> None:
    """The provenance of a real case: each key of the list, and flat values for the other keys."""
    metadata = row["evalCase"].get("metadata")
    if not is_plain_object(metadata):
        raise TypeError("metadata must be an object")
    for key in _PROVENANCE_KEYS:
        _filled_text(metadata.get(key), f"metadata.{key}")
    for key, value in metadata.items():
        if not _is_flat(value):
            raise TypeError(
                f"metadata.{key} must be a string, a finite number or a boolean, "
                f"got {describe_value(value)}"
            )


def _check_groups(fixture: Fixture) -> None:
    """Cases of one group (of one dataset) stay in one split. The first break is named."""
    first: dict[tuple[str, str], dict[str, str]] = {}
    for row in fixture["cases"]:
        metadata = row["evalCase"]["metadata"]
        seen = first.setdefault((metadata["dataset"], metadata["group"]), {})
        seen.setdefault(row["split"], row["evalCase"]["id"])
        if "development" in seen and "holdout" in seen:
            raise ValueError(
                f"{fixture['id']}: group {describe_value(metadata['group'])} "
                f"of dataset {describe_value(metadata['dataset'])} is in both splits "
                f"(cases {seen['development']} and {seen['holdout']})"
            )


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

    It checks the counts of the two splits, each case (its input, spans, label, what the judge
    never reads and, for a real fixture, its provenance), the groups of a real fixture, and every
    item that the judge grades, sent to a local fake model. It returns the requests that the judge
    made for them, in order (two for each case of the pairwise judge), as JSON (`messages`,
    `jsonSchema`, `temperature`), so that a caller can hash what the judge sends. No request may
    have more than `MAX_REQUEST_BYTES`; that is the one size rule.
    """
    recipe, labeled = _checked_cases(fixture)
    wires, _identity = await _dry_run(recipe, fixture, labeled, settings, mode="model")
    return wires


async def check_decision_fixture(
    fixture: Fixture, settings: Mapping[str, Any] | None = None
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Check the decision path locally, without calling the supplied client."""
    recipe, labeled = _checked_cases(fixture)
    return await _dry_run(recipe, fixture, labeled, settings, mode="decisions")


async def check_hybrid_fixture(
    fixture: Fixture, settings: Mapping[str, Any] | None = None, *, with_fallback: bool = False
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Check the hybrid path locally, without calling the supplied clients.

    `with_fallback` says that the run has a fallback model, which the judge identity records.
    """
    recipe, labeled = _checked_cases(fixture)
    mode: Literal["hybrid", "hybrid-fallback"] = "hybrid-fallback" if with_fallback else "hybrid"
    return await _dry_run(recipe, fixture, labeled, settings, mode=mode)


_SENTENCE = re.compile(r"[^.!?]+[.!?]*[ \t\r\n]*")
MAX_HYBRID_ITEMS = 16
"""The most items that a hybrid extraction can have."""


def dry_items(answer: str) -> list[str]:
    """The items of the local fake extractor ("Hybrid recipe runs" in spec/calibration.md).

    The sentences of the answer, with every sentence from the last allowed one on joined with it.
    """
    sentences = list(_SENTENCE.finditer(answer))[:MAX_HYBRID_ITEMS]
    items = [
        trim_text(answer[match.start() :] if index == MAX_HYBRID_ITEMS - 1 else match.group())
        for index, match in enumerate(sentences)
    ]
    return [item for item in items if item]


def _checked_cases(fixture: Fixture) -> tuple[Recipe, list[dict[str, Any]]]:
    recipe = recipe_of(fixture["id"])
    real = _is_real(fixture)
    if real:
        _check_real_counts(fixture)
    else:
        _check_counts(fixture)
    labeled: list[dict[str, Any]] = []
    for row in fixture["cases"]:
        with _in_case(recipe, row):
            _check_case(recipe, row)
            if real:
                _check_provenance(row)
        with _in_case(recipe, row, "invalid projection: "):
            labeled.append(projected_case(recipe, row))
    if real:
        _check_groups(fixture)
    return recipe, labeled


async def _dry_run(
    recipe: Recipe,
    fixture: Fixture,
    labeled: list[dict[str, Any]],
    settings: Mapping[str, Any] | None,
    *,
    mode: Literal["model", "decisions", "hybrid", "hybrid-fallback"],
) -> tuple[list[dict[str, Any]], dict[str, str]]:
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

    async def decide(request: DecisionRequest) -> DecisionReply:
        wires.append({"state": request.state, "questions": list(request.questions)})
        answers: list[DecisionAnswer] = []
        for question in request.questions:
            name = question["name"]
            if question["kind"] == "yesNo":
                answers.append({"kind": "yesNo", "name": name, "probability": 1})
            elif question["kind"] == "score":
                answers.append(
                    {
                        "kind": "score",
                        "name": name,
                        "probabilities": [
                            1 if index == 0 else 0 for index in range(len(question["levels"]))
                        ],
                    }
                )
            else:
                answers.append(
                    {
                        "kind": "choice",
                        "name": name,
                        "probabilities": {
                            label: 1 if index == 0 else 0
                            for index, label in enumerate(question["options"])
                        },
                    }
                )
        return DecisionReply(model="dry-run", answers=answers)

    async def extract(request: ModelRequest) -> ModelReply:
        wires.append(request_json(request))
        answer = json.loads(request.messages[1].content)["answer"]
        return ModelReply(text=json.dumps({"items": dry_items(answer)}), model="dry-run")

    async def answer_yes(request: ModelRequest) -> ModelReply:
        # A valid reply, though the check never fails the decision client: every question is yes.
        questions = json.loads(request.messages[1].content)["questions"]
        answers = [{"name": question["name"], "answer": "yes"} for question in questions]
        return ModelReply(text=json.dumps({"answers": answers}), model="dry-run")

    client: Client
    if mode in ("hybrid", "hybrid-fallback"):
        client = HybridClients(
            extractor=from_function("dry-run", extract),
            decisions=from_decision_function("dry-run", decide),
            fallback=from_function("dry-run", answer_yes) if mode == "hybrid-fallback" else None,
        )
    elif mode == "decisions":
        client = from_decision_function("dry-run", decide)
    else:
        client = from_function("dry-run", generate)
    judge = recipe_judge(fixture, client, settings)
    identity: dict[str, str] = {}

    @scorer(name=judge.name, version=judge.version)
    async def checked(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        result = judge.score(case, output, ctx)
        if inspect.isawaitable(result):
            result = await result
        if mode == "decisions" and not identity:
            identity.update(
                {
                    key: result.data["judge"][key]
                    for key in ("decisionSetVersion", "decisionSetHash", "questionsHash")
                }
            )
        if mode.startswith("hybrid") and not identity:
            record = result.data["judge"]
            identity.update(
                {"hybridTemplate": record["template"], "hybridPromptHash": record["promptHash"]}
            )
        return result

    report = await calibrate(checked, [labeled_output(row) for row in labeled], concurrency=1)
    if report.errors:
        first = report.errors[0]
        raise ValueError(f"{fixture['id']}: {first.case_id}: {first.message}")
    # Without an error, each case made the calls of its judge, in the order of the cases
    # (concurrency 1). A hybrid judge also calls its extractor when it extracts.
    extracts = mode.startswith("hybrid") and _extracts_items(fixture["id"], settings)
    calls = recipe.calls * (2 if extracts else 1)
    if len(wires) != len(labeled) * calls:
        raise ValueError(f"{fixture['id']}: expected {calls} request(s) for each case")
    for index, wire in enumerate(wires):
        size = len(canonical_json(wire).encode("utf-8"))
        if size > MAX_REQUEST_BYTES:
            case_id = labeled[index // recipe.calls]["evalCase"]["id"]
            raise ValueError(
                f"{fixture['id']}: {case_id} request has {size} UTF-8 bytes "
                f"(limit {MAX_REQUEST_BYTES})"
            )
    return wires, identity


def labeled_output(row: Row) -> LabeledOutput:
    """The item as `calibrate` takes it."""
    case = row["evalCase"]
    return LabeledOutput(
        EvalCase(
            case["id"],
            case["input"],
            case.get("expected"),
            tags=case.get("tags"),
            metadata=case.get("metadata"),
        ),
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
            **(
                {"questionsHash": judge.questions_hash, "replyModel": judge.reply_model}
                if judge.questions_hash is not None
                else {}
            ),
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


def pilot_cases(recipe: Recipe, rows: Sequence[Row]) -> list[Row]:
    """The development cases that the pilot runs for a recipe, in file order.

    It takes the first case of each label, in the order of the labels of the recipe (`True` and
    `False` for a verdict), then the second of each, and so on, until it has `PILOT_CASES`.
    """
    labels: list[bool | str] = list(recipe.labels) if recipe.labels else [True, False]
    lists = [
        [
            index
            for index, row in enumerate(rows)
            if row["split"] == "development" and row["label"] == label
        ]
        for label in labels
    ]
    chosen: set[int] = set()
    for position in range(max(len(indexes) for indexes in lists)):
        for indexes in lists:
            if position < len(indexes) and len(chosen) < PILOT_CASES:
                chosen.add(indexes[position])
    return [row for index, row in enumerate(rows) if index in chosen]


def pilot_fixtures(fixtures: Sequence[LoadedRecipe]) -> list[LoadedRecipe]:
    """The fixtures that the pilot runs, in the order of `RECIPES`.

    Raises when one of its recipes has no fixture, or fewer than `PILOT_CASES` development cases.
    """
    chosen = [item for item in fixtures if item["fixture"]["id"] in PILOT_RECIPES]
    found = {item["fixture"]["id"] for item in chosen}
    missing = [recipe_id for recipe_id in PILOT_RECIPES if recipe_id not in found]
    if missing:
        raise ValueError(
            f"pilot needs a fixture of each of {', '.join(PILOT_RECIPES)}; "
            f"missing: {', '.join(missing)}"
        )
    for item in chosen:
        fixture = item["fixture"]
        count = sum(row["split"] == "development" for row in fixture["cases"])
        if count < PILOT_CASES:
            raise ValueError(
                f"pilot needs {PILOT_CASES} development cases of {fixture['id']}, found {count}"
            )
    return chosen


def trial_count(value: object = 1) -> int:
    """Validate CLI text or a programmatic trial count before supplied-client calls."""
    count = int(value) if isinstance(value, str) and re.fullmatch(r"[0-9]{1,3}", value) else value
    if (
        isinstance(count, bool)
        or not isinstance(count, int | float)
        or count not in (1, 3, 5, 7, 9)
    ):
        raise ValueError(
            f"--trials must be an odd integer from 1 to 9, got {describe_value(value)}"
        )
    return int(count)


def _trial_label(recipe: Recipe, score: ScoreValue) -> bool | str:
    return score.passed if not recipe.labels else cast(str, score.data["label"])


def _voted_label(recipe: Recipe, labels: Sequence[bool | str | None]) -> bool | str:
    """Plurality; equal counts use recipe-label order, not call order."""
    counts: dict[bool | str, int] = {}
    for label in labels:
        if label is not None:
            counts[label] = counts.get(label, 0) + 1
    choices: Sequence[bool | str] = recipe.labels or (True, False)
    return max(choices, key=lambda label: counts.get(label, 0))


async def _score_trials(
    judge: Judge,
    recipe: Recipe,
    args: tuple[EvalCase[Any, Any], Any, TrialContext],
    labels: list[bool | str | None],
    *,
    decision: bool,
) -> ScoreValue:
    """Keep the original context so every reply counts usage, also before an error."""
    scores: list[ScoreValue] = []
    first = 0
    errors: list[Exception] = []
    identity: str | None = None
    fields = ["template", "model", "promptHash", "settingsHash", "promptSource"]
    if decision:
        fields.extend(("questionsHash", "replyModel"))
    for index in range(len(labels)):
        try:
            result = judge.score(*args)
            if inspect.isawaitable(result):
                result = await result
            labels[index] = _trial_label(recipe, result)
            scores.append(result)
            # A hybrid identity has no `questionsHash`: it compares as missing, as in TypeScript.
            current = canonical_json([result.data["judge"].get(field) for field in fields])
            if identity is not None and current != identity:
                raise ValueError("the judge changed between trials")
            identity = current
        except Exception as error:
            first = first or index + 1
            errors.append(error)
    if errors:
        raise ValueError(f"trial {first}: {error_message(errors[0])}") from errors[0]
    winner = _voted_label(recipe, labels)
    score = next(result for result in scores if _trial_label(recipe, result) == winner)
    if recipe.calls == 1 and not decision:
        return score
    data = dict(score.data)
    if recipe.calls > 1:
        data["orderConsistent"] = all(result.data["orderConsistent"] for result in scores)
    if decision:
        data["trials"] = [
            {"questions": result.data["questions"], "confidence": result.data["confidence"]}
            for result in scores
        ]
    return replace(score, data=data)


async def calibrate_recipe(
    fixture: Fixture, model: Client, settings: Mapping[str, Any], run: Run
) -> dict[str, Any]:
    """Errors stay out of agreement. The report is complete when every selected case was scored."""
    trials = trial_count(run.trials)
    recipe = recipe_of(fixture["id"])
    rows = (
        pilot_cases(recipe, fixture["cases"])
        if run.mode == "pilot"
        else [row for row in fixture["cases"] if row["split"] == run.mode]
    )
    labeled = [labeled_output(projected_case(recipe, row)) for row in rows]
    reply_models: set[str] = set()
    extractor_reply_models: set[str] = set()

    def watched_model(client: ModelClient, seen: set[str]) -> ModelClient:
        async def generate(request: ModelRequest) -> ModelReply:
            reply = await client.generate(request)
            seen.add(reply.model)
            return reply

        return from_function(client.id, generate)

    def watched_decisions(client: DecisionClient) -> DecisionClient:
        async def decide(request: DecisionRequest) -> DecisionReply:
            reply = await client.decide(request)
            reply_models.add(reply.model)
            return reply

        return from_decision_function(client.id, decide)

    decision = uses_decisions(model)
    observed: Client
    if isinstance(model, HybridClients):
        observed = HybridClients(
            extractor=watched_model(model.extractor, extractor_reply_models),
            decisions=watched_decisions(model.decisions),
            # The fallback's reply model joins the decision pin: it decided the cases that the
            # client failed.
            fallback=watched_model(model.fallback, reply_models) if model.fallback else None,
        )
    elif hasattr(model, "decide"):
        observed = watched_decisions(cast(DecisionClient, model))
    else:
        observed = watched_model(model, reply_models)
    judge = recipe_judge(fixture, observed, settings)
    decision_results: dict[str, DecisionResult] = {}
    trial_labels: dict[str, list[bool | str | None]] = {}

    @scorer(name=judge.name, version=judge.version)
    async def recorded(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        if trials == 1:
            result = judge.score(case, output, ctx)
            if inspect.isawaitable(result):
                result = await result
        else:
            labels: list[bool | str | None] = [None] * trials
            trial_labels[case.id] = labels
            result = await _score_trials(
                judge, recipe, (case, output, ctx), labels, decision=decision
            )
        if decision:
            entry: DecisionResult = {
                "caseId": case.id,
                "questions": result.data["questions"],
                "confidence": result.data["confidence"],
            }
            if trials > 1:
                entry["trials"] = result.data["trials"]
            if "fallback" in result.data:
                entry["fallback"] = result.data["fallback"]
            decision_results[case.id] = entry
        return result

    report = await calibrate(recorded, labeled, concurrency=run.concurrency)
    unanimous = (
        sum(
            all(label == trial_labels[item.case_id][0] for label in trial_labels[item.case_id])
            for item in report.results
        )
        if trials > 1
        else 0
    )
    return {
        "id": fixture["id"],
        "replyModels": sorted(reply_models),
        **(
            {"extractorReplyModels": sorted(extractor_reply_models)}
            if isinstance(model, HybridClients)
            else {}
        ),
        "complete": report.n == len(labeled) and not report.errors,
        **({"coverage": _coverage(rows, report)} if recipe.project else {}),
        **(
            {"decisionResults": [decision_results[item.case_id] for item in report.results]}
            if decision
            else {}
        ),
        **(
            {
                "trials": trials,
                "trialResults": [
                    {
                        "caseId": item.eval_case.id,
                        "human": item.label,
                        "judgeLabels": trial_labels.get(item.eval_case.id, [None] * trials),
                    }
                    for item in labeled
                ],
                "trialAgreement": {
                    "n": report.n,
                    "unanimous": unanimous,
                    "rate": unanimous / report.n if report.n else None,
                },
            }
            if trials > 1
            else {}
        ),
        **report_json(report),
    }
