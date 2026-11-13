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
from typing import Any, TypedDict, cast

from trialkit.core import EvalCase, Scorer
from trialkit.core.adapter import misuse
from trialkit.core.util import (
    canonical_json,
    describe_value,
    error_message,
    is_plain_object,
    trim_text,
    validate_spans,
)
from trialkit.judge import (
    CalibrationReport,
    ConversationTurn,
    JudgeTemplate,
    LabeledOutput,
    Metric,
    ModelClient,
    ModelReply,
    ModelRequest,
    agent_plan_adherence_v1,
    agent_plan_quality_v1,
    agent_step_efficiency_v1,
    agent_task_completion_v1,
    agent_tool_appropriateness_v1,
    answer_relevance_v2,
    calibrate,
    citation_grounding_v2,
    context_alignment_v2,
    context_ranking_v2,
    context_relevance_v2,
    context_sufficiency_v2,
    conversation_completeness_v1,
    conversation_consistency_v1,
    conversation_goal_accuracy_v1,
    conversation_knowledge_retention_v1,
    conversation_role_adherence_all_v1,
    conversation_role_adherence_v1,
    conversation_text,
    conversation_topic_adherence_v1,
    conversation_turn_relevance_v1,
    faithfulness_v2,
    from_function,
    instruction_following_v2,
    metric_judge,
    reference_coverage_v2,
    rubric_judge,
    summary_quality_v2,
    trajectory_judge,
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
    project: Callable[[Row], list[dict[str, Any]]] | None = None
    """Only a turn recipe has it: one child case for each assistant decision that it grades."""
    check: Callable[[Row], None] | None = None
    """Checks what the judge never reads, such as the seed of a conversation. Raises a problem."""


# --- The evidence that a judge selects ---------------------------------------------------------


def _filled(value: object) -> bool:
    return isinstance(value, str) and trim_text(value) != ""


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


def _history_text(case: EvalCase[Any, Any], _output: Any) -> str:
    history = case.input.get("history")
    if not isinstance(history, list) or not all(_is_turn(turn) for turn in history):
        raise misuse(TypeError("input.history must be an array of { role, content } turns"))
    return "\n".join(
        f"T{index} ({turn['role']}): {turn['content']}" for index, turn in enumerate(history, 1)
    )


def _is_turn(value: object) -> bool:
    return (
        is_plain_object(value)
        and isinstance(value.get("role"), str)
        and isinstance(value.get("content"), str)
    )


def _is_tool(value: object) -> bool:
    return (
        is_plain_object(value)
        and _filled(value.get("name"))
        and isinstance(value.get("description"), str)
        and is_plain_object(value.get("inputSchema"))
    )


def _process_input(fields: Sequence[str], value: Any) -> str:
    """The canonical JSON of the stated fields of a process input; a bad field is misuse."""
    data = value if is_plain_object(value) else {}
    return canonical_json({field: _process_field(field, data.get(field)) for field in fields})


def _process_field(field: str, value: object) -> object:
    if field in ("task", "planSpanId"):
        return _filled_text(value, f"input.{field}")
    if field == "tools":
        if not isinstance(value, list) or not all(_is_tool(tool) for tool in value):
            raise misuse(
                TypeError("input.tools must be an array of { name, description, inputSchema }")
            )
        return [
            {key: tool[key] for key in ("name", "description", "inputSchema")} for tool in value
        ]
    if not isinstance(value, list) or not value or not all(_filled(item) for item in value):
        raise misuse(
            TypeError("input.successCriteria must be a nonempty array of nonblank strings")
        )
    return value


_TURN_KEYS = ("id", "role", "content", "toolCalls", "callId", "status")


def _selected_turns(conversation: Mapping[str, Any]) -> list[ConversationTurn]:
    """The turns of a conversation with the fields that a judge of a whole conversation grades."""
    return [
        cast(ConversationTurn, {key: turn[key] for key in _TURN_KEYS if key in turn})
        for turn in conversation["turns"]
    ]


def _selected_conversation(conversation: Any) -> str:
    if conversation is None:
        raise misuse(TypeError("output.conversation is required"))
    conversation_text(conversation)
    return conversation_text({"turns": _selected_turns(conversation)})


# --- The judges ---------------------------------------------------------------------------------


def _field(value: Any, name: str) -> Any:
    # A non-object input has no fields; the judge then refuses the missing value as misuse.
    return value.get(name) if is_plain_object(value) else None


def _question(value: Any) -> Any:
    return _field(value, "question")


def _answer(value: Any) -> Any:
    return value.get("answer")


def _metric_options(common: Common) -> dict[str, Any]:
    """What a metric judge takes from a recipe. It takes no template: the metric is the template."""
    return {key: common[key] for key in ("model", "name", "rubric", "temperature")}


def _faithfulness(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        faithfulness_v2,
        **_metric_options(common),
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": output.get("retrievedContexts"),
            "answer": output.get("answer"),
        },
    )


def _answer_relevance(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        answer_relevance_v2,
        **_metric_options(common),
        evidence=lambda case, output: {
            "request": _question(case.input),
            "answer": output.get("answer"),
        },
    )


def _sufficiency(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        context_sufficiency_v2,
        **_metric_options(common),
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": output.get("retrievedContexts"),
        },
    )


def _context_relevance(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        context_relevance_v2,
        **_metric_options(common),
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
            **_metric_options(common),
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
        **_metric_options(common),
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": _field(case.input, "idealContexts"),
            "answer": output.get("answer"),
        },
    )


def _citations(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        citation_grounding_v2,
        **_metric_options(common),
        evidence=lambda case, output: {
            "request": _question(case.input),
            "sources": output.get("retrievedContexts"),
            "answer": output.get("answer"),
        },
    )


def _trajectory(*fields: str) -> Callable[[Common, Fixture], Judge]:
    def judge(common: Common, _fixture: Fixture) -> Judge:
        return trajectory_judge(**common, input=lambda value: _process_input(fields, value))

    return judge


def _plan_quality(common: Common, _fixture: Fixture) -> Judge:
    return rubric_judge(
        **common,
        input=lambda value: _process_input(("task", "tools"), value),
        output=lambda output: output.get("plan"),
    )


def _with_history(common: Common, _fixture: Fixture) -> Judge:
    return rubric_judge(**common, input=_question, output=_answer, context=_history_text)


def _whole_conversation(common: Common, _fixture: Fixture) -> Judge:
    return rubric_judge(
        **common,
        input=lambda _value: "",
        output=lambda output: _selected_conversation(output.get("conversation")),
    )


def _summary(common: Common, _fixture: Fixture) -> Judge:
    def evidence(case: EvalCase[Any, Any], output: Any) -> dict[str, Any]:
        # The source is one text. A blank one is misuse: the recipe cannot grade against nothing.
        source = _filled_text(_field(case.input, "sourceText"), "input.sourceText")
        return {
            "request": _field(case.input, "request"),
            "sources": [source],
            "answer": output.get("summary"),
        }

    return metric_judge(summary_quality_v2, **_metric_options(common), evidence=evidence)


def _instructions(common: Common, _fixture: Fixture) -> Judge:
    return metric_judge(
        instruction_following_v2,
        **_metric_options(common),
        evidence=lambda case, output: {
            "request": _field(case.input, "request"),
            "answer": output.get("answer"),
        },
    )


# --- Turn recipes: one child case for each graded decision --------------------------------------


def _prefix_text(conversation: Mapping[str, Any], end: int) -> str:
    """The numbered dialogue before the decision at `end`, with the fields that a judge reads."""
    turns = _selected_turns({"turns": conversation["turns"][:end]})
    return canonical_json(
        {"turns": [{**turn, "number": index} for index, turn in enumerate(turns, 1)]}
    )


def _validate_call_spans(call: Mapping[str, Any], spans: Sequence[Mapping[str, Any]]) -> None:
    expected = canonical_json(call["arguments"])
    found = False
    for span in spans:
        attributes = span["attributes"]
        if attributes.get("gen_ai.tool.call.id") != call["id"]:
            continue
        found = True
        if (
            attributes.get("gen_ai.operation.name") != "execute_tool"
            or attributes.get("gen_ai.tool.name") != call["name"]
            or "gen_ai.tool.call.arguments" not in attributes
            or canonical_json(attributes["gen_ai.tool.call.arguments"]) != expected
        ):
            raise ValueError(f"tool span {span['spanId']} conflicts with its call {call['id']}")
    if not found:
        raise ValueError(f"tool call {call['id']} needs a mapped span")


def _validate_call_mappings(
    decision: Mapping[str, Any],
    results: Sequence[Mapping[str, Any]],
    spans: Sequence[Mapping[str, Any]],
) -> None:
    calls = decision.get("toolCalls", [])
    for call in calls:
        _validate_call_spans(call, spans)
    for span in spans:
        attributes = span["attributes"]
        if (
            attributes.get("gen_ai.operation.name") == "execute_tool"
            or "gen_ai.tool.call.id" in attributes
        ) and not any(call["id"] == attributes.get("gen_ai.tool.call.id") for call in calls):
            raise ValueError(f"tool span {span['spanId']} conflicts with its call mapping")
    for result in results:
        if not any(
            span["spanId"] in result["spanIds"]
            and span["attributes"].get("gen_ai.tool.call.id") == result["callId"]
            for span in spans
        ):
            raise ValueError(f"tool result {result['id']} needs a mapped call span")


def _mapped_spans(
    turns: list[dict[str, Any]], spans: list[dict[str, Any]], index: int
) -> list[dict[str, Any]]:
    """The spans of the decision at `index` and of the results of its calls, in recorded order."""
    decision = turns[index]
    if not decision.get("spanIds"):
        raise ValueError("decision needs mapped spans")
    call_ids = {call["id"] for call in decision.get("toolCalls", [])}
    results = [turn for turn in turns if turn["role"] == "tool" and turn["callId"] in call_ids]
    if any(not turn.get("spanIds") for turn in results):
        raise ValueError("tool results need mapped spans")
    ids = set(decision["spanIds"])
    for turn in results:
        ids.update(turn["spanIds"])
    if any(
        turn["role"] == "assistant"
        and turn is not decision
        and ids.intersection(turn.get("spanIds", []))
        for turn in turns
    ):
        raise ValueError("decision span mappings must not overlap")
    selected = [span for span in spans if span["spanId"] in ids]
    if len(selected) != len(ids):
        raise ValueError("mapped span is missing")
    _validate_call_mappings(decision, results, selected)
    return [
        {key: value for key, value in span.items() if key != "parentSpanId" or value in ids}
        for span in selected
    ]


def _recorded_spans(row: Row) -> list[dict[str, Any]]:
    spans = row.get("spans")
    if not isinstance(spans, list) or not spans:
        raise ValueError("decision needs recorded spans")
    validate_spans(spans)
    return spans


def _decisions(
    row: Row, marked: Callable[[Mapping[str, Any]], bool]
) -> tuple[Mapping[str, Any], list[tuple[int, dict[str, Any]]]]:
    """The decisions that a turn recipe grades: the `marked` ones, or the named target."""
    conversation = row["output"].get("conversation")
    if conversation is None:
        raise TypeError("output.conversation is required")
    conversation_text(conversation)
    target = row["evalCase"]["input"].get("targetTurnId")
    targets = [
        (index, turn)
        for index, turn in enumerate(conversation["turns"])
        if turn["role"] == "assistant" and marked(turn) and (target is None or target == turn["id"])
    ]
    if not targets:
        raise ValueError("no matching conversation targets")
    return conversation, targets


def _turn_reference(expected: object, turn_id: str) -> str:
    turns = expected.get("turns") if is_plain_object(expected) else None
    reference = _reference_answer(turns.get(turn_id) if is_plain_object(turns) else None)
    if reference is None or trim_text(reference) == "":
        raise ValueError(f"turn {turn_id} needs a non-blank expected.turns referenceAnswer")
    return reference


def _retrieval_turns(
    *, answer: bool = False, reference: bool = False
) -> Callable[[Row], list[dict[str, Any]]]:
    """The decisions with a retrieval snapshot, each as a question with its own passages."""

    def project(row: Row) -> list[dict[str, Any]]:
        conversation, targets = _decisions(row, lambda turn: "retrievedContexts" in turn)
        children = []
        for index, turn in targets:
            contexts = turn["retrievedContexts"]
            case: dict[str, Any] = {
                "id": f"{row['evalCase']['id']}::{turn['id']}",
                "input": {"question": _prefix_text(conversation, index)},
            }
            if reference:
                expected = _turn_reference(row["evalCase"].get("expected"), turn["id"])
                case["expected"] = {"referenceAnswer": expected}
            output: dict[str, Any] = {"retrievedContexts": contexts}
            if answer:
                output["answer"] = turn["content"]
            children.append({**row, "evalCase": case, "output": output, "spans": []})
        return children

    return project


def _tool_decisions(row: Row) -> list[dict[str, Any]]:
    """Every decision, also one without a call, as a task, its tool menu and its own spans."""
    conversation, targets = _decisions(row, lambda _turn: True)
    children = []
    for index, turn in targets:
        if "availableTools" not in turn:
            raise ValueError("decision needs availableTools")
        case = {
            "id": f"{row['evalCase']['id']}::{turn['id']}",
            "input": {"task": _prefix_text(conversation, index), "tools": turn["availableTools"]},
        }
        spans = _mapped_spans(conversation["turns"], _recorded_spans(row), index)
        children.append({**row, "evalCase": case, "output": {}, "spans": spans})
    return children


# --- Checks of what a judge never reads ---------------------------------------------------------


def _seed_prefix(row: Row) -> None:
    """`input.conversation` is the exact prefix of the completed `output.conversation`."""
    complete = row["output"].get("conversation")
    _selected_conversation(complete)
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


def _tool_mappings(row: Row) -> None:
    """A tool decision outside the target must still map its spans, or the transcript is unsound."""
    _turn_target(row)
    turns = row["output"]["conversation"]["turns"]
    spans = _recorded_spans(row)
    for index, turn in enumerate(turns):
        if turn["role"] == "assistant" and turn["id"] != row["evalCase"]["input"]["targetTurnId"]:
            _mapped_spans(turns, spans, index)


# --- The table ----------------------------------------------------------------------------------


def _agent(recipe_id: str, template: JudgeTemplate, *fields: str) -> Recipe:
    """An agent recipe grades the recorded spans, and sends only the stated fields of the input."""
    return Recipe(recipe_id, template, _trajectory(*fields))


def _conversation(recipe_id: str, template: JudgeTemplate) -> Recipe:
    """A whole-conversation recipe grades every decision of the completed `output.conversation`."""
    return Recipe(recipe_id, template, _whole_conversation, check=_seed_prefix)


def _turns(
    recipe_id: str,
    template: JudgeTemplate,
    judge: Callable[[Common, Fixture], Judge],
    project: Callable[[Row], list[dict[str, Any]]],
) -> Recipe:
    """A turn recipe applies a recipe of the same template to each decision, as a child case."""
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
    _agent("agent-task-completion", agent_task_completion_v1, "task", "successCriteria"),
    _agent("agent-tool-appropriateness", agent_tool_appropriateness_v1, "task", "tools"),
    _agent("agent-step-efficiency", agent_step_efficiency_v1, "task", "tools"),
    Recipe("agent-plan-quality", agent_plan_quality_v1, _plan_quality),
    _agent("agent-plan-adherence", agent_plan_adherence_v1, "task", "tools", "planSpanId"),
    Recipe("conversation-consistency", conversation_consistency_v1, _with_history),
    Recipe("conversation-role-adherence", conversation_role_adherence_v1, _with_history),
    _conversation("conversation-knowledge-retention", conversation_knowledge_retention_v1),
    _conversation("conversation-role-adherence-all", conversation_role_adherence_all_v1),
    _conversation("conversation-turn-relevance", conversation_turn_relevance_v1),
    _conversation("conversation-completeness", conversation_completeness_v1),
    _conversation("conversation-goal-accuracy", conversation_goal_accuracy_v1),
    _conversation("conversation-topic-adherence", conversation_topic_adherence_v1),
    _turns(
        "conversation-turn-faithfulness",
        faithfulness_v2.template,
        _faithfulness,
        _retrieval_turns(answer=True),
    ),
    _turns(
        "conversation-turn-context-ranking",
        context_ranking_v2.template,
        _against_reference(context_ranking_v2),
        _retrieval_turns(reference=True),
    ),
    _turns(
        "conversation-turn-reference-coverage",
        reference_coverage_v2.template,
        _against_reference(reference_coverage_v2),
        _retrieval_turns(reference=True),
    ),
    _turns(
        "conversation-turn-context-relevance",
        context_relevance_v2.template,
        _context_relevance,
        _retrieval_turns(),
    ),
    Recipe(
        "conversation-tool-use",
        agent_tool_appropriateness_v1,
        _trajectory("task", "tools"),
        project=_tool_decisions,
        check=_tool_mappings,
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
        "template": recipe.template,
        "temperature": (settings or {}).get("temperature"),
    }
    return recipe.judge(common, fixture)


def projected_cases(recipe: Recipe, row: Row) -> list[dict[str, Any]]:
    """The cases that the judge of `recipe` grades for `row`: its children, or the case itself."""
    return recipe.project(row) if recipe.project else [dict(row)]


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
            labeled.extend(projected_cases(recipe, row))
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
    labeled = [labeled_output(child) for row in rows for child in projected_cases(recipe, row)]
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
