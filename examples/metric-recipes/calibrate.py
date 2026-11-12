"""A person supplies a model module and explicitly runs calibration. Never run this in CI."""

from __future__ import annotations

import asyncio
import importlib.util
import json
import math
import re
import sys
from collections.abc import Mapping, Sequence
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path
from typing import Any, TypedDict, cast

from trialkit.core import EvalCase, Scorer
from trialkit.core.util import (
    canonical_json,
    describe_value,
    error_message,
    is_plain_object,
    sha256_hex,
    validate_spans,
)
from trialkit.judge import (
    ConversationTurn,
    LabeledOutput,
    ModelClient,
    ModelReply,
    ModelRequest,
    agent_plan_adherence_v1,
    agent_plan_quality_v1,
    agent_step_efficiency_v1,
    agent_task_completion_v1,
    agent_tool_appropriateness_v1,
    calibrate,
    citation_grounding_v1,
    classifier_judge,
    context_alignment_v1,
    conversation_completeness_v1,
    conversation_consistency_v1,
    conversation_knowledge_retention_v1,
    conversation_role_adherence_all_v1,
    conversation_role_adherence_v1,
    conversation_text,
    conversation_topic_adherence_v1,
    conversation_turn_relevance_v1,
    from_function,
    rag_answer_relevance_v1,
    rag_context_ranking_v1,
    rag_context_relevance_v1,
    rag_context_sufficiency_v1,
    rag_faithfulness_v1,
    rag_reference_coverage_v1,
    rubric_judge,
    trajectory_judge,
)

FIXTURE_DIRECTORY = Path(__file__).resolve().parents[2] / "spec/fixtures/metric-recipes"
_MAX_CONTEXT_BYTES = 64 * 1024
TEMPLATES = {
    "rag-faithfulness": rag_faithfulness_v1,
    "rag-answer-relevance": rag_answer_relevance_v1,
    "rag-context-sufficiency": rag_context_sufficiency_v1,
    "rag-context-relevance": rag_context_relevance_v1,
    "rag-context-ranking": rag_context_ranking_v1,
    "rag-reference-coverage": rag_reference_coverage_v1,
    "context-alignment": context_alignment_v1,
    "citation-grounding": citation_grounding_v1,
    "agent-task-completion": agent_task_completion_v1,
    "agent-tool-appropriateness": agent_tool_appropriateness_v1,
    "agent-step-efficiency": agent_step_efficiency_v1,
    "agent-plan-quality": agent_plan_quality_v1,
    "agent-plan-adherence": agent_plan_adherence_v1,
    "conversation-consistency": conversation_consistency_v1,
    "conversation-role-adherence": conversation_role_adherence_v1,
    "conversation-knowledge-retention": conversation_knowledge_retention_v1,
    "conversation-role-adherence-all": conversation_role_adherence_all_v1,
    "conversation-turn-relevance": conversation_turn_relevance_v1,
    "conversation-completeness": conversation_completeness_v1,
    "conversation-topic-adherence": conversation_topic_adherence_v1,
}


class LoadedRecipe(TypedDict):
    fixture: dict[str, Any]
    fixture_hash: str


def _history_text(case: EvalCase[Any, Any], _output: Any) -> str:
    return "\n".join(
        f"T{index} ({turn['role']}): {turn['content']}"
        for index, turn in enumerate(case.input["history"], 1)
    )


def _numbered(passages: Sequence[str]) -> str:
    return canonical_json([{"id": index, "text": text} for index, text in enumerate(passages, 1)])


def _reference_answer(value: object) -> str | None:
    if not is_plain_object(value):
        return None
    reference = value.get("referenceAnswer")
    return reference if isinstance(reference, str) else None


_CONVERSATION_RECIPES = {
    "conversation-knowledge-retention",
    "conversation-role-adherence-all",
    "conversation-turn-relevance",
    "conversation-completeness",
    "conversation-topic-adherence",
}


def _selected_conversation(conversation: Any) -> str:
    conversation_text(conversation)
    keys = ("id", "role", "content", "toolCalls", "callId", "status")
    turns = [
        cast(ConversationTurn, {key: turn[key] for key in keys if key in turn})
        for turn in conversation["turns"]
    ]
    return conversation_text({"turns": turns})


_PROCESS_RECIPES = {"agent-step-efficiency", "agent-plan-quality", "agent-plan-adherence"}
_TRAJECTORY_RECIPES = {
    "agent-task-completion",
    "agent-tool-appropriateness",
    "agent-step-efficiency",
    "agent-plan-adherence",
}
_ECMA_WHITESPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
    "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def _process_input(recipe_id: str, value: Mapping[str, Any]) -> dict[str, Any]:
    selected = {
        "task": value["task"],
        "tools": [
            {key: tool[key] for key in ("name", "description", "inputSchema")}
            for tool in value["tools"]
        ],
    }
    if recipe_id == "agent-plan-adherence":
        selected["planSpanId"] = value["planSpanId"]
    return selected


def recipe_judge(
    fixture: Mapping[str, Any], model: ModelClient, settings: Mapping[str, Any]
) -> Scorer[Any, Any, Any]:
    """Select only the fields named by each recipe."""
    template = TEMPLATES[fixture["id"]]
    options: dict[str, Any] = {
        "model": model,
        "name": fixture["id"],
        "rubric": fixture["rubric"],
        "template": template,
        "temperature": settings.get("temperature"),
    }
    if fixture["id"] in _TRAJECTORY_RECIPES:
        return trajectory_judge(**options)
    if fixture["id"] in _CONVERSATION_RECIPES:
        return rubric_judge(
            **options,
            input=lambda _value: "",
            output=lambda value: _selected_conversation(value.get("conversation")),
        )
    if fixture["id"] == "agent-plan-quality":
        return rubric_judge(
            **options,
            input=lambda value: canonical_json(_process_input(fixture["id"], value)),
            output=lambda value: value["plan"],
        )
    options["input"] = lambda value: value["question"]
    if fixture["id"] == "rag-context-sufficiency":
        return classifier_judge(
            **options,
            output=lambda value: value["sources"],
            choices={"sufficient": 1, "insufficient": 0, "conflicting": 0},
        )
    if fixture["id"] in {
        "rag-context-relevance",
        "rag-context-ranking",
        "rag-reference-coverage",
    }:
        options["output"] = lambda value: _numbered(value["retrievedContexts"])
        if fixture["id"] != "rag-context-relevance":
            options["expected"] = _reference_answer
        return rubric_judge(**options)
    options["output"] = lambda value: value["answer"]
    if fixture["id"] == "rag-faithfulness":
        options["context"] = lambda _case, output: output["sources"]
    if fixture["id"] == "context-alignment":
        options["context"] = lambda case, _output: _numbered(case.input["idealContexts"])
    if fixture["id"] == "citation-grounding":
        options["context"] = lambda _case, output: _numbered(output["retrievedContexts"])
    if fixture["id"] in {"conversation-consistency", "conversation-role-adherence"}:
        options["context"] = _history_text
    return rubric_judge(**options)


def read_fixtures() -> list[LoadedRecipe]:
    files = sorted(FIXTURE_DIRECTORY.glob("*.json"))
    if len(files) != 20:
        raise ValueError("Expected all twenty metric recipe fixtures")
    loaded: list[LoadedRecipe] = []
    for file in files:
        content = file.read_bytes()
        loaded.append(
            {
                "fixture": json.loads(content),
                "fixture_hash": "sha256:" + sha256(content).hexdigest(),
            }
        )
    return loaded


def snapshot_of(
    fixtures: Sequence[LoadedRecipe], model: ModelClient, settings: Mapping[str, Any]
) -> dict[str, Any]:
    recipes = []
    for item in fixtures:
        fixture = item["fixture"]
        template = TEMPLATES[fixture["id"]]
        choices = "\n".join(
            "- " + json.dumps(label, ensure_ascii=False) for label in fixture.get("choices", {})
        )

        def fill(
            match: re.Match[str], rubric: str = fixture["rubric"], labels: str = choices
        ) -> str:
            return rubric if match[1] == "rubric" else labels

        system = re.sub(r"\{\{(rubric|choices)\}\}", fill, template.system)
        recipes.append(
            {
                "id": fixture["id"],
                "template": f"{template.id}@{template.version}",
                "templateHash": "sha256:" + sha256_hex(canonical_json(asdict(template))),
                "promptHash": "sha256:" + sha256_hex(system),
                "fixtureRevision": fixture["fixtureRevision"],
                "fixtureHash": item["fixture_hash"],
            }
        )
    return {"model": model.id, "settings": dict(settings), "recipes": recipes}


def _labeled(row: Mapping[str, Any], recipe_id: str) -> LabeledOutput:
    case = row["evalCase"]
    selected = (
        _process_input(recipe_id, case["input"]) if recipe_id in _PROCESS_RECIPES else case["input"]
    )
    return LabeledOutput(
        EvalCase(case["id"], selected, case.get("expected")),
        row["output"],
        row["label"],
        spans=row.get("spans"),
    )


async def _calibrate_recipe(
    fixture: Mapping[str, Any], model: ModelClient, settings: Mapping[str, Any], split: str
) -> dict[str, Any]:
    labeled = [_labeled(row, fixture["id"]) for row in fixture["cases"] if row["split"] == split]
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
        **asdict(report),
    }


def _valid_tool(tool: object) -> bool:
    if not is_plain_object(tool):
        return False
    name = tool.get("name")
    return (
        isinstance(name, str)
        and bool(name.strip(_ECMA_WHITESPACE))
        and isinstance(tool.get("description"), str)
        and is_plain_object(tool.get("inputSchema"))
    )


def _validate_process_case(recipe_id: str, row: Mapping[str, Any]) -> None:
    case = row["evalCase"]
    data = case["input"]
    if not is_plain_object(data):
        raise ValueError(f"{recipe_id}: {case['id']} needs a task and tool definitions")
    task, tools = data.get("task"), data.get("tools")
    if (
        not isinstance(task, str)
        or not task.strip(_ECMA_WHITESPACE)
        or not isinstance(tools, list)
        or not all(_valid_tool(tool) for tool in tools)
    ):
        raise ValueError(f"{recipe_id}: {case['id']} needs a task and tool definitions")
    plan_id = data.get("planSpanId")
    if recipe_id == "agent-plan-adherence" and (
        not isinstance(plan_id, str) or not plan_id.strip(_ECMA_WHITESPACE)
    ):
        raise ValueError(f"{recipe_id}: {case['id']} needs a non-blank planSpanId")
    result = row.get("output")
    if not is_plain_object(result) or (
        recipe_id == "agent-plan-quality" and not isinstance(result.get("plan"), str)
    ):
        raise ValueError(f"{recipe_id}: {case['id']} needs an output with a public plan")
    spans = row.get("spans")
    if spans is None:
        spans = []
    if not isinstance(spans, list) or (recipe_id != "agent-plan-quality" and not spans):
        raise ValueError(f"{recipe_id}: {case['id']} needs recorded spans")
    evidence = {
        "input": _process_input(recipe_id, data),
        "output": result["plan"] if recipe_id == "agent-plan-quality" else None,
        "spans": spans,
    }
    size = len(canonical_json(evidence).encode("utf-8"))
    if size > _MAX_CONTEXT_BYTES:
        raise ValueError(
            f"{recipe_id}: {case['id']} evidence has {size} UTF-8 bytes "
            f"(limit {_MAX_CONTEXT_BYTES})"
        )
    try:
        validate_spans(spans)
    except TypeError as error:
        raise ValueError(
            f"{recipe_id}: {case['id']} invalid recorded spans: {error_message(error)}"
        ) from error


def _validate_retrieval_case(recipe_id: str, row: Mapping[str, Any]) -> None:
    if recipe_id in {"rag-context-ranking", "rag-reference-coverage"}:
        reference = _reference_answer(row["evalCase"].get("expected"))
        if reference is None or not reference.strip(_ECMA_WHITESPACE):
            raise ValueError(
                f"{recipe_id}: {row['evalCase']['id']} needs a non-blank expected.referenceAnswer"
            )
    if recipe_id == "context-alignment":
        contexts = row["evalCase"]["input"].get("idealContexts")
    elif recipe_id in {
        "rag-context-relevance",
        "rag-context-ranking",
        "rag-reference-coverage",
        "citation-grounding",
    }:
        contexts = row["output"].get("retrievedContexts")
    else:
        return
    if contexts is not None:
        size = len(_numbered(contexts).encode("utf-8"))
        if size > _MAX_CONTEXT_BYTES:
            raise ValueError(
                f"{recipe_id}: {row['evalCase']['id']} numbered contexts have "
                f"{size} UTF-8 bytes (limit {_MAX_CONTEXT_BYTES})"
            )


def _validate_conversation_case(recipe_id: str, row: Mapping[str, Any]) -> None:
    case = row["evalCase"]
    seed = case["input"].get("conversation")
    complete = row["output"].get("conversation")
    try:
        text = _selected_conversation(complete)
    except TypeError as error:
        raise ValueError(
            f"{recipe_id}: {case['id']} invalid conversation: {error_message(error)}"
        ) from error
    if not isinstance(seed, dict) or set(seed) != {"turns"} or not isinstance(seed["turns"], list):
        raise ValueError(f"{recipe_id}: {case['id']} needs a seed conversation")
    if len(seed["turns"]) > len(complete["turns"]) or canonical_json(
        seed["turns"]
    ) != canonical_json(complete["turns"][: len(seed["turns"])]):
        raise ValueError(f"{recipe_id}: {case['id']} must preserve the seed conversation prefix")
    size = len(canonical_json({"output": json.loads(text)}).encode("utf-8"))
    if size > _MAX_CONTEXT_BYTES:
        raise ValueError(
            f"{recipe_id}: {case['id']} evidence has {size} UTF-8 bytes "
            f"(limit {_MAX_CONTEXT_BYTES})"
        )


def _validate_fixtures(fixtures: Sequence[LoadedRecipe]) -> None:
    if len(fixtures) != 20:
        raise ValueError("Expected all twenty metric recipe fixtures")
    ids = [item["fixture"]["id"] for item in fixtures]
    if len(set(ids)) != len(ids) or any(recipe_id not in TEMPLATES for recipe_id in ids):
        raise ValueError("Expected one fixture for each known metric recipe")
    for item in fixtures:
        fixture = item["fixture"]
        for split in ("development", "holdout"):
            if sum(row["split"] == split for row in fixture["cases"]) != 6:
                raise ValueError(f"{fixture['id']}: expected six {split} cases")
        if len(fixture["cases"]) != 12:
            raise ValueError(f"{fixture['id']}: expected twelve cases")
        for row in fixture["cases"]:
            if fixture["id"] in _CONVERSATION_RECIPES:
                _validate_conversation_case(fixture["id"], row)
            elif fixture["id"] in _PROCESS_RECIPES:
                _validate_process_case(fixture["id"], row)
            else:
                _validate_retrieval_case(fixture["id"], row)


async def calibrate_recipes(
    fixtures: Sequence[LoadedRecipe],
    model: ModelClient,
    settings: Mapping[str, Any],
    split: str,
    *,
    completed: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    _validate_fixtures(fixtures)
    reports = [] if completed is None else completed
    for item in fixtures:
        reports.append(await _calibrate_recipe(item["fixture"], model, settings, split))
    return {
        **snapshot_of(fixtures, model, settings),
        "split": split,
        "complete": all(report["complete"] for report in reports),
        "reports": reports,
    }


def freeze_snapshot(snapshot: Mapping[str, Any], split: str, freeze_path: Path) -> None:
    """Require frozen model, settings, template text and fixture bytes before holdout."""
    if split == "development" and not freeze_path.exists():
        with freeze_path.open("x", encoding="utf-8") as stream:
            json.dump(snapshot, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write("\n")
    frozen = json.loads(freeze_path.read_text(encoding="utf-8"))
    if canonical_json(frozen) != canonical_json(snapshot):
        raise ValueError(
            "Frozen model, settings, templates, prompts or fixtures changed; do not tune on holdout"
        )


def _json_numbers(value: Any) -> Any:
    """Match JSON.stringify's null for undefined agreement and kappa (NaN)."""
    if isinstance(value, float) and value != value:
        return None
    if isinstance(value, dict):
        return {key: _json_numbers(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_json_numbers(item) for item in value]
    return value


def _settings_from(value: object) -> dict[str, Any]:
    if not is_plain_object(value):
        raise TypeError(f"settings must be a JSON object, got {describe_value(value)}")
    settings: dict[str, Any] = {}
    for key, setting in value.items():
        try:
            key.encode("utf-8")
        except UnicodeEncodeError as error:
            raise TypeError(
                f"settings keys must be well-formed strings, got {describe_value(key)}"
            ) from error
        try:
            if isinstance(setting, str):
                setting.encode("utf-8")
                valid = True
            else:
                valid = (
                    setting is None
                    or isinstance(setting, bool)
                    or (isinstance(setting, int | float) and math.isfinite(setting))
                )
        except (OverflowError, UnicodeEncodeError):
            valid = False
        if not valid:
            raise TypeError(
                f"settings.{key} must be a well-formed string, finite number, boolean or null, "
                f"got {describe_value(setting)}"
            )
        settings[key] = setting
    return settings


async def main() -> None:
    if len(sys.argv) != 5 or sys.argv[2] not in ("development", "holdout"):
        raise ValueError(
            "Usage: uv run --no-sync python examples/metric-recipes/calibrate.py "
            "MODEL_MODULE development|holdout FREEZE_JSON REPORT_JSON"
        )
    module_path, split, freeze_name, report_name = sys.argv[1:]
    report_path = Path(report_name)
    # A person selects this module at run time; a static import cannot name their client.
    module_spec = importlib.util.spec_from_file_location("supplied_metric_model", module_path)
    if module_spec is None or module_spec.loader is None:
        raise ValueError(f"Cannot load the supplied model module: {module_path!r}")
    supplied = importlib.util.module_from_spec(module_spec)
    sys.modules[module_spec.name] = supplied
    module_spec.loader.exec_module(supplied)
    settings = _settings_from(supplied.settings)
    model: ModelClient = supplied.model
    # Windows exclusive create can follow a dangling symlink; refuse that entry first.
    if report_path.is_symlink():
        raise FileExistsError(
            f"report_path must not already exist, got {describe_value(report_name)}"
        )
    completed: list[dict[str, Any]] = []
    with report_path.open("x", encoding="utf-8") as stream:
        failure: BaseException | None = None
        snapshot: dict[str, Any] = {}
        try:
            fixtures = read_fixtures()
            _validate_fixtures(fixtures)
            snapshot = snapshot_of(fixtures, model, settings)
            freeze_snapshot(snapshot, split, Path(freeze_name))
            report = await calibrate_recipes(fixtures, model, settings, split, completed=completed)
            if not report["complete"]:
                raise ValueError(
                    "Calibration is incomplete: require full n and zero errors; "
                    "inspect the saved report"
                )
            text = json.dumps(_json_numbers(report), ensure_ascii=False, indent=2, allow_nan=False)
        except BaseException as error:
            failure = error
            record = {
                **snapshot,
                "split": split,
                "error": f"Error: {error_message(error)}",
                "completed": completed,
            }
            text = json.dumps(_json_numbers(record), indent=2, allow_nan=False)
        stream.write(text + "\n")
        stream.flush()
        if failure is not None:
            raise RuntimeError("Calibration failed; inspect the saved failure record") from failure
    print(
        f"Saved {report_name}. Inspect every disagreement. "
        "This is smoke calibration, not accuracy validation."
    )


if __name__ == "__main__":
    asyncio.run(main())
