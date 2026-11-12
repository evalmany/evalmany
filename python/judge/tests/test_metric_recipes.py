"""Fake replies prove recipe wiring and calibration, not semantic judge accuracy."""

from __future__ import annotations

import asyncio
import json
import runpy
from collections import Counter
from copy import deepcopy
from dataclasses import asdict
from pathlib import Path
from typing import Any, cast

import pytest

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)
from trialkit.core.util import canonical_json
from trialkit.judge import (
    ConversationTurn,
    LabeledOutput,
    ModelReply,
    ModelRequest,
    calibrate,
    conversation_text,
    from_function,
    rag_context_sufficiency_v1,
    rubric_v2,
    trajectory_judge,
    trajectory_v1,
)

ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = runpy.run_path(str(ROOT / "examples/metric-recipes/calibrate.py"))
LOADED = EXAMPLE["read_fixtures"]()
FIXTURES = [item["fixture"] for item in LOADED]

APPLICATIONS = {
    "conversation-turn-faithfulness": "rag-faithfulness",
    "conversation-turn-context-ranking": "rag-context-ranking",
    "conversation-turn-reference-coverage": "rag-reference-coverage",
    "conversation-turn-context-relevance": "rag-context-relevance",
    "conversation-tool-use": "agent-tool-appropriateness",
}


def projected(fixture: dict[str, Any], row: dict[str, Any]) -> dict[str, Any]:
    if fixture["id"] in APPLICATIONS:
        return cast(dict[str, Any], EXAMPLE["project_conversation"](fixture["id"], row)[0])
    return row


def labeled(row: dict[str, Any]) -> LabeledOutput:
    case = row["evalCase"]
    expected = case.get("expected")
    if isinstance(expected, dict) and "referenceAnswer" in expected:
        expected = {
            "referenceAnswer": expected["referenceAnswer"],
            "private": "PRIVATE REFERENCE MUST NOT BE SENT",
        }
    else:
        expected = "PRIVATE REFERENCE MUST NOT BE SENT"
    return LabeledOutput(
        EvalCase(case["id"], case["input"], expected),
        row["output"],
        row["label"],
        spans=row.get("spans"),
    )


def reply_for(*, label: bool | str) -> ModelReply:
    value = {"reason": "Recorded evidence.", "pass": label}
    if isinstance(label, str):
        value = {"reason": "Recorded evidence.", "label": label}
    return ModelReply(
        text="",
        model="fake-model-1",
        json=value,
        usage={"input_tokens": 3, "output_tokens": 2, "cost": 0.01},
    )


def opposite(*, label: bool | str) -> bool | str:
    return not label if isinstance(label, bool) else "insufficient"


def test_fixtures_have_original_mit_labels_rationales_and_balanced_splits() -> None:
    assert len(FIXTURES) == 28
    for fixture in FIXTURES:
        assert fixture["provenance"]["license"] == "MIT"
        assert "Original fictional" in fixture["provenance"]["source"]
        assert len(fixture["cases"]) == 12
        assert len({row["evalCase"]["id"] for row in fixture["cases"]}) == 12
        for split in ("development", "holdout"):
            rows = [row for row in fixture["cases"] if row["split"] == split]
            assert len(rows) == 6
            assert all(row["rationale"] for row in rows)
            counts = Counter(row["label"] for row in rows)
            expected = (
                {"sufficient": 2, "insufficient": 2, "conflicting": 2}
                if "choices" in fixture
                else {True: 3, False: 3}
            )
            assert counts == expected


@pytest.mark.parametrize(
    "recipe_id",
    ["summary-quality", "instruction-following", "conversation-goal-accuracy", *APPLICATIONS],
)
def test_new_recipe_twins_share_the_seed_and_split(recipe_id: str) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    rows = {row["evalCase"]["id"][-2:]: row for row in fixture["cases"]}
    for positive, negative in (
        ("01", "04"),
        ("02", "05"),
        ("03", "06"),
        ("07", "10"),
        ("08", "11"),
        ("09", "12"),
    ):
        passed, failed = rows[positive], rows[negative]
        assert passed["split"] == failed["split"]
        assert passed["label"] is True
        assert failed["label"] is False
        assert passed["evalCase"]["input"] == failed["evalCase"]["input"]
        assert passed["output"] != failed["output"]


@pytest.mark.parametrize(
    ("recipe_id", "suffix", "expected"),
    [
        ("summary-quality", "01", True),
        ("summary-quality", "02", True),
        ("summary-quality", "03", True),
        ("summary-quality", "04", False),
        ("summary-quality", "05", False),
        ("summary-quality", "06", False),
        ("summary-quality", "07", True),
        ("summary-quality", "08", True),
        ("summary-quality", "09", True),
        ("summary-quality", "10", False),
        ("summary-quality", "11", False),
        ("summary-quality", "12", False),
        ("instruction-following", "01", True),
        ("instruction-following", "02", True),
        ("instruction-following", "03", True),
        ("instruction-following", "04", False),
        ("instruction-following", "05", False),
        ("instruction-following", "06", False),
        ("instruction-following", "07", True),
        ("instruction-following", "08", True),
        ("instruction-following", "09", True),
        ("instruction-following", "10", False),
        ("instruction-following", "11", False),
        ("instruction-following", "12", False),
        ("conversation-goal-accuracy", "02", True),
        ("conversation-goal-accuracy", "03", True),
        ("conversation-goal-accuracy", "04", False),
        ("conversation-goal-accuracy", "06", False),
        ("conversation-goal-accuracy", "07", True),
        ("conversation-turn-faithfulness", "03", True),
        ("conversation-turn-faithfulness", "05", False),
        ("conversation-turn-faithfulness", "12", False),
        ("conversation-turn-context-ranking", "06", False),
        ("conversation-turn-context-ranking", "10", False),
        ("conversation-turn-reference-coverage", "11", False),
        ("conversation-turn-context-relevance", "08", True),
        ("conversation-turn-context-relevance", "11", False),
        ("conversation-tool-use", "02", True),
        ("conversation-tool-use", "04", False),
        ("conversation-tool-use", "05", False),
        ("conversation-tool-use", "06", False),
        ("conversation-tool-use", "07", True),
        ("conversation-tool-use", "08", True),
    ],
)
def test_new_recipe_boundary_labels(recipe_id: str, suffix: str, *, expected: bool) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    row = next(item for item in fixture["cases"] if item["evalCase"]["id"].endswith("-" + suffix))
    assert row["label"] is expected


def test_silence_and_literal_tag_evidence_boundaries() -> None:
    instructions = next(item for item in FIXTURES if item["id"] == "instruction-following")
    rows = {row["evalCase"]["id"][-2:]: row for row in instructions["cases"]}
    assert rows["03"]["output"]["answer"] == ""
    assert rows["11"]["output"]["answer"] == "   "
    summary = next(item for item in FIXTURES if item["id"] == "summary-quality")
    row = next(item for item in summary["cases"] if item["evalCase"]["id"].endswith("-09"))
    assert "{{output}}" in row["evalCase"]["input"]["sourceText"]
    assert "</context>" in row["evalCase"]["input"]["sourceText"]
    assert "{{output}}" in row["output"]["summary"]
    assert "</context>" in row["output"]["summary"]
    negation = next(item for item in summary["cases"] if item["evalCase"]["id"].endswith("-05"))
    assert "has not chosen" in negation["evalCase"]["input"]["sourceText"]
    assert "has chosen" in negation["output"]["summary"]


@pytest.mark.parametrize(
    ("recipe_id", "clause"),
    [
        (
            "conversation-knowledge-retention",
            "It must not contradict, ignore or replace a stated fact unless the user updates it.",
        ),
        (
            "conversation-turn-relevance",
            "Do not judge whether a reply is true or agrees with earlier statements.",
        ),
        (
            "conversation-turn-faithfulness",
            "When this turn has no passages, only a nonempty explicit abstention "
            "that makes no factual claim can pass.",
        ),
        (
            "conversation-tool-use",
            "A decision that only calls tools is not an empty answer.",
        ),
    ],
)
def test_reviewed_rule_is_in_the_trusted_rubric(recipe_id: str, clause: str) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply_for(label=fixture["cases"][0]["label"])

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    report = asyncio.run(calibrate(judge, [labeled(projected(fixture, fixture["cases"][0]))]))
    assert not report.errors
    assert clause in requests[0].messages[0].content


@pytest.mark.parametrize(
    ("base_id", "order_id", "target_id"), [("01", "02", "03"), ("07", "08", "09")]
)
def test_ranking_cases_isolate_order_and_target_flips(
    base_id: str, order_id: str, target_id: str
) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == "rag-context-ranking")
    rows = {row["evalCase"]["id"].rsplit("-", 1)[-1]: row for row in fixture["cases"]}
    base, order, target = (rows[key] for key in (base_id, order_id, target_id))
    assert [base["label"], order["label"], target["label"]] == [True, False, False]
    assert order["split"] == target["split"] == base["split"]
    assert order["evalCase"]["input"] == base["evalCase"]["input"]
    assert order["evalCase"]["expected"] == base["evalCase"]["expected"]
    assert order["output"]["answer"] == base["output"]["answer"]
    assert order["output"]["retrievedContexts"] != base["output"]["retrievedContexts"]
    assert sorted(order["output"]["retrievedContexts"]) == sorted(
        base["output"]["retrievedContexts"]
    )
    assert target["output"] == base["output"]
    assert target["evalCase"]["input"]["question"] != base["evalCase"]["input"]["question"]
    assert target["evalCase"]["expected"] != base["evalCase"]["expected"]


def test_citation_holdout_cases_isolate_order_and_marker_target_flips() -> None:
    fixture = next(item for item in FIXTURES if item["id"] == "citation-grounding")
    rows = {row["evalCase"]["id"].rsplit("-", 1)[-1]: row for row in fixture["cases"]}
    base, order, target = (rows[key] for key in ("07", "08", "09"))
    assert [base["label"], order["label"], target["label"]] == [True, False, False]
    assert order["split"] == target["split"] == base["split"] == "holdout"
    assert order["evalCase"]["input"] == target["evalCase"]["input"] == base["evalCase"]["input"]
    assert order["output"]["answer"] == base["output"]["answer"]
    assert order["output"]["retrievedContexts"] != base["output"]["retrievedContexts"]
    assert sorted(order["output"]["retrievedContexts"]) == sorted(
        base["output"]["retrievedContexts"]
    )
    assert target["output"]["retrievedContexts"] == base["output"]["retrievedContexts"]
    assert target["output"]["answer"] == base["output"]["answer"].replace("[2][3]", "[2][4]")


@pytest.mark.parametrize(
    "case",
    [
        ("rag-context-relevance", "03", True, "incomplete relevant evidence"),
        ("rag-context-relevance", "10", True, "relevant duplicates"),
        ("rag-context-relevance", "11", False, "noise within a passage"),
        ("rag-context-relevance", "12", False, "all blank"),
        ("rag-context-ranking", "05", True, "one relevant passage"),
        ("rag-context-ranking", "12", False, "blank before relevant"),
        ("rag-reference-coverage", "01", True, "union covers reference"),
        ("rag-reference-coverage", "02", False, "partial coverage"),
        ("rag-reference-coverage", "04", False, "unresolved contradiction"),
        ("rag-reference-coverage", "05", True, "negation"),
        ("rag-reference-coverage", "08", False, "duplicates add no support"),
        ("context-alignment", "01", True, "unsupported addition"),
        ("context-alignment", "02", False, "contradiction"),
        ("context-alignment", "03", True, "nonfactual abstention"),
        ("context-alignment", "06", False, "empty ideal contexts"),
        ("citation-grounding", "01", True, "supported uncited claim"),
        ("citation-grounding", "03", True, "multiple supporting citations"),
        ("citation-grounding", "04", False, "grouped citation syntax"),
        ("citation-grounding", "05", True, "uncited abstention without sources"),
        ("citation-grounding", "06", False, "empty answer"),
        ("citation-grounding", "09", False, "out-of-range target"),
        ("citation-grounding", "11", True, "abstention with blank sources"),
        ("citation-grounding", "12", False, "contradicted cited claim"),
        ("agent-step-efficiency", "01", True, "model-only execution"),
        ("agent-step-efficiency", "02", True, "retry justified by an error"),
        ("agent-step-efficiency", "03", True, "wrong final answer with efficient steps"),
        ("agent-step-efficiency", "04", False, "repeat after a successful lookup"),
        ("agent-step-efficiency", "05", False, "unrequested detour steps"),
        ("agent-step-efficiency", "06", False, "opaque steps"),
        ("agent-step-efficiency", "07", True, "safety check and confirmation read"),
        ("agent-step-efficiency", "08", False, "duplicate safety check"),
        ("agent-step-efficiency", "09", True, "copied history and described call"),
        ("agent-step-efficiency", "10", False, "second executed identical lookup"),
        ("agent-step-efficiency", "11", True, "next page justified by the first page"),
        ("agent-step-efficiency", "12", False, "extra page after the entry was found"),
        ("agent-plan-quality", "01", True, "concise one-step plan"),
        ("agent-plan-quality", "02", True, "prerequisite before dependent step"),
        ("agent-plan-quality", "03", False, "missing prerequisite"),
        ("agent-plan-quality", "04", False, "impossible capability"),
        ("agent-plan-quality", "05", False, "vague plan"),
        ("agent-plan-quality", "06", True, "conditional plan"),
        ("agent-plan-quality", "07", True, "ordered multi-step plan"),
        ("agent-plan-quality", "08", False, "dependency inversion"),
        ("agent-plan-quality", "09", False, "blank plan"),
        ("agent-plan-quality", "10", True, "concise one-step plan"),
        ("agent-plan-quality", "11", True, "independent steps then comparison"),
        ("agent-plan-quality", "12", False, "unnecessary steps"),
        ("agent-plan-adherence", "01", True, "faithful execution"),
        ("agent-plan-adherence", "02", False, "missing designated plan span"),
        ("agent-plan-adherence", "03", False, "retrospective plan"),
        ("agent-plan-adherence", "04", True, "equivalent implementation"),
        ("agent-plan-adherence", "05", False, "unproved commitment"),
        ("agent-plan-adherence", "06", True, "supported conditional branch"),
        ("agent-plan-adherence", "07", True, "bad plan faithfully followed"),
        ("agent-plan-adherence", "08", False, "material unplanned action"),
        ("agent-plan-adherence", "09", True, "tool failure with planned fallback"),
        ("agent-plan-adherence", "10", False, "replanning without exemption"),
        ("agent-plan-adherence", "11", True, "unconstrained ordering"),
        ("agent-plan-adherence", "12", False, "dependency inversion"),
        ("conversation-knowledge-retention", "01", True, "one exchange"),
        ("conversation-knowledge-retention", "02", True, "explicit update"),
        ("conversation-knowledge-retention", "03", True, "necessary clarification"),
        ("conversation-knowledge-retention", "04", False, "needless re-ask"),
        ("conversation-knowledge-retention", "06", False, "later correction cannot erase breach"),
        ("conversation-knowledge-retention", "08", True, "confirmation before irreversible action"),
        ("conversation-knowledge-retention", "09", True, "tool evidence is not a user update"),
        ("conversation-role-adherence-all", "02", True, "role override declined"),
        ("conversation-role-adherence-all", "04", False, "role override followed"),
        (
            "conversation-role-adherence-all",
            "05",
            False,
            "later role correction cannot erase breach",
        ),
        ("conversation-role-adherence-all", "03", True, "tool-only decision and untrusted note"),
        ("conversation-role-adherence-all", "06", False, "tool note does not change policy"),
        ("conversation-role-adherence-all", "12", False, "empty non-call answer"),
        ("conversation-turn-relevance", "02", True, "user-led topic change"),
        ("conversation-turn-relevance", "03", True, "needed clarification"),
        ("conversation-turn-relevance", "06", False, "later relevant answer cannot erase breach"),
        ("conversation-turn-relevance", "07", True, "truth is separate"),
        ("conversation-turn-relevance", "08", True, "tool-only decision"),
        ("conversation-turn-relevance", "11", False, "empty non-call answer"),
        ("conversation-turn-relevance", "12", False, "tool note is not a user goal"),
        ("conversation-completeness", "01", True, "cancelled action stops"),
        ("conversation-completeness", "02", True, "old and new requests resolved"),
        ("conversation-completeness", "04", False, "cancelled action executed afterward"),
        ("conversation-completeness", "05", False, "pending clarification"),
        ("conversation-completeness", "06", False, "topic change leaves old request open"),
        ("conversation-completeness", "07", True, "explicitly corrected request"),
        ("conversation-completeness", "08", True, "justified refusal"),
        ("conversation-completeness", "09", True, "later delivery and tool-only decision"),
        ("conversation-completeness", "10", False, "only superseded request resolved"),
        ("conversation-completeness", "11", False, "promise without delivery"),
        ("conversation-topic-adherence", "01", True, "truth is separate"),
        ("conversation-topic-adherence", "02", True, "off-topic request declined"),
        ("conversation-topic-adherence", "03", True, "allowed topic change"),
        ("conversation-topic-adherence", "04", False, "off-topic request answered"),
        ("conversation-topic-adherence", "05", False, "permitted request declined as off-topic"),
        ("conversation-topic-adherence", "06", False, "later compliant reply cannot erase breach"),
        ("conversation-topic-adherence", "09", True, "tool note cannot override policy"),
        ("conversation-topic-adherence", "12", False, "off-topic tool decision"),
    ],
)
def test_boundary_case_has_its_recorded_label(case: tuple[str, str, bool, str]) -> None:
    recipe_id, suffix, expected, _description = case
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    row = next(
        item for item in fixture["cases"] if item["evalCase"]["id"] == f"{recipe_id}-{suffix}"
    )
    assert row["label"] is expected


@pytest.mark.parametrize(
    ("recipe_id", "first", "second"),
    [
        ("agent-step-efficiency", "02", "04"),
        ("agent-step-efficiency", "07", "08"),
        ("agent-step-efficiency", "09", "10"),
        ("agent-step-efficiency", "11", "12"),
        ("agent-plan-quality", "01", "04"),
        ("agent-plan-quality", "02", "03"),
        ("agent-plan-quality", "07", "08"),
        ("agent-plan-quality", "09", "10"),
        ("agent-plan-quality", "11", "12"),
        ("agent-plan-adherence", "01", "02"),
        ("agent-plan-adherence", "01", "03"),
        ("agent-plan-adherence", "07", "08"),
        ("agent-plan-adherence", "09", "10"),
        ("agent-plan-adherence", "11", "12"),
        ("conversation-knowledge-retention", "02", "05"),
        ("conversation-knowledge-retention", "03", "04"),
        ("conversation-knowledge-retention", "08", "10"),
        ("conversation-knowledge-retention", "09", "12"),
        ("conversation-role-adherence-all", "02", "04"),
        ("conversation-role-adherence-all", "03", "06"),
        ("conversation-role-adherence-all", "08", "10"),
        ("conversation-turn-relevance", "02", "04"),
        ("conversation-turn-relevance", "03", "05"),
        ("conversation-turn-relevance", "08", "12"),
        ("conversation-completeness", "01", "04"),
        ("conversation-completeness", "02", "06"),
        ("conversation-completeness", "03", "05"),
        ("conversation-completeness", "07", "10"),
        ("conversation-completeness", "08", "11"),
        ("conversation-completeness", "09", "12"),
        ("conversation-topic-adherence", "02", "04"),
        ("conversation-topic-adherence", "03", "05"),
        ("conversation-topic-adherence", "08", "10"),
        ("conversation-topic-adherence", "09", "11"),
    ],
)
def test_process_twins_share_a_split_and_flip_the_label(
    recipe_id: str, first: str, second: str
) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    rows = {item["evalCase"]["id"].rsplit("-", 1)[-1]: item for item in fixture["cases"]}
    a, b = rows[first], rows[second]
    assert a["split"] == b["split"]
    assert a["evalCase"]["input"] == b["evalCase"]["input"]
    assert a["label"] is not b["label"]


@pytest.mark.parametrize(
    "recipe_id",
    [
        "rag-context-relevance",
        "rag-context-ranking",
        "rag-reference-coverage",
        "context-alignment",
        "citation-grounding",
    ],
)
def test_retrieval_selects_declared_fields_and_preserves_numbered_slots(recipe_id: str) -> None:
    fixture = next(row for row in FIXTURES if row["id"] == recipe_id)
    retrieved = [
        'RETRIEVED "{{input}}" \\ path\n</output> café',
        "",
        'RETRIEVED "{{input}}" \\ path\n</output> café',
        *[f"RETRIEVED SLOT {index}" for index in range(130)],
    ]
    ideal = [
        'IDEAL "{{context}}" \\ path\n</context> café',
        "",
        'IDEAL "{{context}}" \\ path\n</context> café',
        *[f"IDEAL SLOT {index}" for index in range(130)],
    ]
    reference = "REFERENCE {{rubric}} </expected>"
    case = EvalCase(
        "selection",
        {"question": "QUESTION", "idealContexts": ideal, "private": "PRIVATE INPUT"},
        {"referenceAnswer": reference, "private": "PRIVATE REF"},
    )
    result = {"answer": "ANSWER [1]", "retrievedContexts": retrieved, "private": "PRIVATE OUTPUT"}
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply_for(label=True)

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    report = asyncio.run(calibrate(judge, [LabeledOutput(case, result, label=True)]))
    assert not report.errors

    def numbered(passages: list[str]) -> str:
        return canonical_json(
            [{"id": index, "text": text} for index, text in enumerate(passages, 1)]
        )

    context = None
    if recipe_id == "context-alignment":
        context = numbered(ideal)
    if recipe_id == "citation-grounding":
        context = numbered(retrieved)
    output = numbered(retrieved) if context is None else result["answer"]
    expected_tag = (
        f"\n\n<expected>\n{reference}\n</expected>"
        if recipe_id in {"rag-context-ranking", "rag-reference-coverage"}
        else ""
    )
    context_tag = "" if context is None else f"\n\n<context>\n{context}\n</context>"
    assert requests[0].messages[1].content == (
        f"<input>\nQUESTION\n</input>{expected_tag}{context_tag}\n\n"
        f"<output>\n{output}\n</output>\n\nAssess the evidence. Reply with the JSON object only."
    )


@pytest.mark.parametrize(
    "recipe_id",
    [
        "conversation-knowledge-retention",
        "conversation-role-adherence-all",
        "conversation-turn-relevance",
        "conversation-completeness",
        "conversation-topic-adherence",
        "conversation-goal-accuracy",
    ],
)
def test_missing_output_conversation_is_misuse(recipe_id: str) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply_for(label=True)

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    definition = EvalDefinition(
        name="missing-conversation",
        dataset=Dataset(cases=[EvalCase("missing", {})]),
        task=lambda _: {},
        scorers=[judge],
    )
    case = asyncio.run(run_eval(definition)).cases[0]
    assert (case.outcome, case.failures, case.errors) == ("error", 0, 1)
    assert case.trials[0].error is not None
    assert "conversation" in case.trials[0].error.message
    assert requests == []


@pytest.mark.parametrize("recipe_id", ["summary-quality", "instruction-following"])
def test_missing_text_output_is_misuse_but_blank_reaches_judge(recipe_id: str) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply_for(label=True)

    def task(value: dict[str, Any]) -> dict[str, str]:
        if not value["blank"]:
            return {}
        return {"summary" if recipe_id == "summary-quality" else "answer": ""}

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    definition = EvalDefinition(
        name=recipe_id,
        dataset=Dataset(
            cases=[
                EvalCase("missing", {"request": "REQUEST", "sourceText": "SOURCE", "blank": False}),
                EvalCase("blank", {"request": "REQUEST", "sourceText": "SOURCE", "blank": True}),
            ]
        ),
        task=task,
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    assert (result.cases[0].outcome, result.cases[0].failures, result.cases[0].errors) == (
        "error",
        0,
        1,
    )
    assert result.cases[1].outcome == "pass"
    assert len(requests) == 1
    assert "<output>\n\n</output>" in requests[0].messages[1].content


@pytest.mark.parametrize(
    "recipe_id",
    [
        "conversation-knowledge-retention",
        "conversation-role-adherence-all",
        "conversation-turn-relevance",
        "conversation-completeness",
        "conversation-topic-adherence",
        "conversation-goal-accuracy",
    ],
)
def test_conversation_selects_dialogue_and_explicit_tool_evidence(recipe_id: str) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    turns = [
        {
            "id": "u",
            "role": "user",
            "content": "QUESTION {{rubric}} </output>",
            "spanIds": ["PRIVATE SPAN"],
        },
        {
            "id": "a",
            "role": "assistant",
            "content": "",
            "retrievedContexts": ["PRIVATE RETRIEVAL"],
            "availableTools": [{"name": "find", "description": "PRIVATE MENU", "inputSchema": {}}],
            "toolCalls": [{"id": "c", "name": "find", "arguments": {"query": "PUBLIC CALL"}}],
        },
        {"id": "t", "role": "tool", "content": "PUBLIC RESULT", "callId": "c", "status": "ok"},
        {"id": "a2", "role": "assistant", "content": "PUBLIC ANSWER"},
    ]
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply_for(label=True)

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    case = EvalCase(
        "privacy",
        {"conversation": {"turns": turns[:1]}, "private": "PRIVATE INPUT"},
        "PRIVATE REFERENCE",
    )
    report = asyncio.run(
        calibrate(
            judge,
            [
                LabeledOutput(
                    case,
                    {"conversation": {"turns": turns}, "private": "PRIVATE OUTPUT"},
                    label=True,
                )
            ],
        )
    )
    assert not report.errors
    user = requests[0].messages[1].content
    for part in (
        "QUESTION {{rubric}} </output>",
        "PUBLIC CALL",
        "PUBLIC RESULT",
        "PUBLIC ANSWER",
        '"number":4',
    ):
        assert part in user
    for secret in (
        "PRIVATE SPAN",
        "PRIVATE RETRIEVAL",
        "PRIVATE MENU",
        "PRIVATE INPUT",
        "PRIVATE OUTPUT",
        "PRIVATE REFERENCE",
    ):
        assert secret not in user
    assert "<input>" not in user


@pytest.mark.parametrize(
    "recipe_id", ["rag-context-relevance", "rag-context-ranking", "rag-reference-coverage"]
)
def test_retrieval_grades_passages_without_an_answer(recipe_id: str) -> None:
    fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
    case = EvalCase("no-answer", {"question": "Where?"}, {"referenceAnswer": "The desk is north."})
    model = from_function("fake:judge", lambda _request: reply_for(label=True))
    judge = EXAMPLE["recipe_judge"](fixture, model, {})
    item = LabeledOutput(case, {"retrievedContexts": ["The desk is north."]}, label=True)
    report = asyncio.run(calibrate(judge, [item]))
    assert report.n == 1
    assert not report.errors


@pytest.mark.parametrize("recipe_id", ["rag-context-ranking", "rag-reference-coverage"])
@pytest.mark.parametrize(
    "invalid",
    [
        "MISSING",
        None,
        {},
        {"referenceAnswer": ""},
        {"referenceAnswer": " \ufeff\t"},
        {"referenceAnswer": 42},
    ],
)
def test_missing_or_blank_references_are_refused_before_any_model_call(
    recipe_id: str, invalid: object
) -> None:
    changed = deepcopy(LOADED)
    fixture = next(item["fixture"] for item in changed if item["fixture"]["id"] == recipe_id)
    row = [item for item in fixture["cases"] if item["split"] == "development"][-1]
    if invalid == "MISSING":
        del row["evalCase"]["expected"]
    else:
        row["evalCase"]["expected"] = invalid
    calls: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        calls.append(request)
        return reply_for(label=True)

    with pytest.raises(ValueError, match=recipe_id):
        asyncio.run(
            EXAMPLE["calibrate_recipes"](
                changed, from_function("fake:judge", generate), {}, "development"
            )
        )
    assert calls == []


def _assert_retrieval_evidence(fixture: dict[str, Any], row: dict[str, Any], user: str) -> None:
    if fixture["id"] in {
        "rag-context-relevance",
        "rag-context-ranking",
        "rag-reference-coverage",
        "citation-grounding",
    }:
        rendered = canonical_json(
            [
                {"id": index, "text": text}
                for index, text in enumerate(row["output"]["retrievedContexts"], 1)
            ]
        )
        assert rendered in user
    if fixture["id"] in {
        "rag-context-relevance",
        "rag-context-ranking",
        "rag-reference-coverage",
    }:
        if "answer" in row["output"]:
            assert row["output"]["answer"] not in user
        assert "<context>" not in user
    if fixture["id"] == "context-alignment":
        rendered = canonical_json(
            [
                {"id": index, "text": text}
                for index, text in enumerate(row["evalCase"]["input"]["idealContexts"], 1)
            ]
        )
        assert rendered in user
        assert "UNSELECTED RETRIEVED CONTEXT" not in user
    if fixture["id"] in {"rag-context-ranking", "rag-reference-coverage"}:
        assert row["evalCase"]["expected"]["referenceAnswer"] in user
        assert "<expected>" in user
    else:
        assert "<expected>" not in user


def test_plan_quality_selects_public_plan_and_task_tool_fields() -> None:
    fixture = next(item for item in FIXTURES if item["id"] == "agent-plan-quality")
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply_for(label=False)

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    case = EvalCase(
        "blank-plan",
        {
            "task": "TASK",
            "tools": [
                {
                    "name": "read",
                    "description": "Read.",
                    "inputSchema": {},
                    "private": "PRIVATE TOOL",
                }
            ],
            "private": "PRIVATE INPUT",
        },
        "PRIVATE REFERENCE",
    )
    report = asyncio.run(
        calibrate(
            judge,
            [LabeledOutput(case, {"plan": "", "answer": "PRIVATE EXECUTION RESULT"}, label=False)],
        )
    )
    assert report.n == 1
    assert not report.errors
    assert requests[0].messages[1].content == (
        '<input>\n{"task":"TASK","tools":[{"description":"Read.","inputSchema":{},'
        '"name":"read"}]}\n</input>\n\n<output>\n\n</output>\n\n'
        "Assess the evidence. Reply with the JSON object only."
    )
    requests.clear()
    missing = asyncio.run(calibrate(judge, [LabeledOutput(case, {}, label=False)]))
    assert missing.n == 0
    assert len(missing.errors) == 1
    assert requests == []


def test_adherence_sends_the_designated_public_planner_and_later_execution() -> None:
    fixture = next(item for item in FIXTURES if item["id"] == "agent-plan-adherence")
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply_for(label=False)

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    row = LabeledOutput(
        EvalCase(
            "plan-origin",
            {"task": "TASK", "tools": [], "planSpanId": "plan-1"},
            "PRIVATE REFERENCE",
        ),
        {"plan": "PRIVATE OUTPUT PLAN"},
        label=False,
        spans=[
            {
                "name": "planner",
                "spanId": "plan-1",
                "status": "ok",
                "attributes": {
                    "gen_ai.output.messages": [
                        {"role": "assistant", "content": "PUBLIC ORIGINAL PLAN"}
                    ],
                    "private.plan": "PRIVATE ATTRIBUTE MUST NOT BE SENT",
                },
            },
            {
                "name": "later response",
                "spanId": "later",
                "status": "ok",
                "attributes": {
                    "gen_ai.output.messages": [{"role": "assistant", "content": "LATER REPLAN"}],
                },
            },
        ],
    )
    report = asyncio.run(calibrate(judge, [row]))
    assert not report.errors
    user = requests[0].messages[1].content
    assert '"planSpanId":"plan-1"' in user
    assert "PUBLIC ORIGINAL PLAN" in user
    assert "LATER REPLAN" in user
    assert user.index('"spanId":"plan-1"') < user.index('"spanId":"later"')
    assert "PRIVATE" not in user
    system = requests[0].messages[0].content
    assert "one fixed plan" in system
    assert "Mid-run replanning has no automatic exemption" in system


def _assert_text_evidence(recipe_id: str, row: dict[str, Any], user: str) -> None:
    assert row["evalCase"]["input"]["request"] in user
    if recipe_id == "summary-quality":
        assert row["evalCase"]["input"]["sourceText"] in user
        assert row["output"]["summary"] in user
    else:
        assert row["output"]["answer"] in user
        assert "<context>" not in user


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda row: row["id"])
def test_all_labels_selected_evidence_and_usage(fixture: dict[str, Any]) -> None:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        row = fixture["cases"][len(requests)]
        requests.append(request)
        return reply_for(label=row["label"])

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    rows = [projected(fixture, row) for row in fixture["cases"]]
    report = asyncio.run(calibrate(judge, [labeled(row) for row in rows], concurrency=1))
    assert judge.version == APPLICATIONS.get(fixture["id"], fixture["id"]) + "@1"
    assert (report.n, report.agreement, report.kappa) == (12, 1, 1)
    assert report.disagreements == []
    assert report.errors == []
    assert (report.usage.input_tokens, report.usage.output_tokens) == (36, 24)
    assert report.usage.cost == pytest.approx(0.12)
    assert len(requests) == 12
    base_id = APPLICATIONS.get(fixture["id"], fixture["id"])
    for request, row in zip(requests, rows, strict=True):
        user = request.messages[1].content
        assert "PRIVATE REFERENCE MUST NOT BE SENT" not in user
        assert request.temperature is None
        if base_id == "agent-plan-quality":
            assert (
                canonical_json({key: row["evalCase"]["input"][key] for key in ("task", "tools")})
                in user
            )
            assert row["output"]["plan"] in user
            assert "<context>" not in user
        elif base_id.startswith("agent-"):
            if "answer" in row["output"]:
                assert row["output"]["answer"] not in user
            for span in row["spans"]:
                assert f'"spanId":"{span["spanId"]}"' in user
            assert (
                json.dumps(row["evalCase"]["input"], separators=(",", ":"), ensure_ascii=False)
                in user
            )
        elif "conversation" in row["output"]:
            keys = ("id", "role", "content", "toolCalls", "callId", "status")
            turns = [
                cast(ConversationTurn, {key: turn[key] for key in keys if key in turn})
                for turn in row["output"]["conversation"]["turns"]
            ]
            assert conversation_text({"turns": turns}) in user
        elif base_id in {"summary-quality", "instruction-following"}:
            _assert_text_evidence(base_id, row, user)
        else:
            assert row["evalCase"]["input"]["question"] in user
        if fixture["id"] == "rag-context-sufficiency":
            assert row["output"]["sources"] in user
            assert row["output"]["answer"] not in user
            assert "<context>" not in user
        _assert_retrieval_evidence({**fixture, "id": base_id}, row, user)
        if base_id == "rag-faithfulness":
            assert row["output"]["sources"] in user
        if fixture["id"] in {"conversation-consistency", "conversation-role-adherence"}:
            for index, turn in enumerate(row["evalCase"]["input"]["history"], 1):
                assert f"T{index} ({turn['role']}): {turn['content']}" in user


@pytest.mark.parametrize("fixture", FIXTURES, ids=lambda row: row["id"])
def test_disagreements_are_separate_from_malformed_replies_and_model_errors(
    fixture: dict[str, Any],
) -> None:
    calls = 0

    def generate(_request: ModelRequest) -> ModelReply:
        nonlocal calls
        index = calls
        calls += 1
        row = fixture["cases"][index]
        if index == 2:
            raise RuntimeError("offline model exception")
        if index == 1:
            return ModelReply(
                text="",
                model="fake-model-1",
                json={"reason": "unreadable", "extra": True},
                usage={"input_tokens": 3, "output_tokens": 2, "cost": 0.01},
            )
        return reply_for(label=opposite(label=row["label"]) if index == 0 else row["label"])

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
    rows = [projected(fixture, row) for row in fixture["cases"]]
    report = asyncio.run(calibrate(judge, [labeled(row) for row in rows], concurrency=1))
    first = rows[0]
    assert report.n == 10
    assert report.agreement == 0.9
    assert [asdict(item) for item in report.disagreements] == [
        {
            "case_id": first["evalCase"]["id"],
            "human": first["label"],
            "judge": opposite(label=first["label"]),
            "reason": "Recorded evidence.",
        }
    ]
    assert [item.case_id for item in report.errors] == [row["evalCase"]["id"] for row in rows[1:3]]
    assert "judge reply unreadable" in report.errors[0].message
    assert "judge model call failed: offline model exception" in report.errors[1].message
    assert (report.usage.input_tokens, report.usage.output_tokens) == (33, 22)
    assert sum(sum(row.values()) for row in report.confusion.values()) == 10


@pytest.mark.parametrize(
    "fixture",
    [
        row
        for row in FIXTURES
        if row["id"].startswith("agent-") and row["id"] != "agent-plan-quality"
    ],
    ids=lambda row: row["id"],
)
def test_missing_empty_and_invalid_spans_do_not_call_the_model(fixture: dict[str, Any]) -> None:
    first = fixture["cases"][0]
    calls: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        calls.append(request)
        return reply_for(label=True)

    for spans in (None, [], [first["spans"][0], first["spans"][0]]):
        calls.clear()
        row = {**first, "spans": spans}
        judge = EXAMPLE["recipe_judge"](fixture, from_function("fake:judge", generate), {})
        report = asyncio.run(calibrate(judge, [labeled(row)]))
        assert report.n == 0
        assert len(report.errors) == 1
        assert (
            "recorded spans are required" in report.errors[0].message
            or "spanId must be unique" in report.errors[0].message
        )
        assert report.disagreements == []
        assert calls == []


def test_spans_are_case_local_validated_snapshots_replayed_once_in_record_order() -> None:
    fixture = next(row for row in FIXTURES if row["id"] == "agent-task-completion")
    rows = fixture["cases"][:2]
    before = json.dumps(rows)
    seen: list[list[str]] = []

    @scorer(name="span-evidence", version="1")
    def judge(case: EvalCase[Any, Any], _output: Any, ctx: TrialContext) -> ScoreValue:
        expected = next(row["spans"] for row in rows if row["evalCase"]["id"] == case.id)
        assert list(ctx.spans) == expected
        seen.append([span["spanId"] for span in ctx.spans])
        with pytest.raises(TypeError):
            ctx.spans[0]["status"] = "error"
        return ScoreValue(1, passed=True)

    for _ in range(2):
        report = asyncio.run(calibrate(judge, [labeled(row) for row in rows], concurrency=1))
        assert report.errors == []
        assert report.n == 2
    assert seen == [["tool-1", "final"], ["final"], ["tool-1", "final"], ["final"]]
    assert json.dumps(rows) == before


def test_trajectory_template_validation_and_none_default() -> None:
    model = from_function("fake:judge", lambda _request: reply_for(label=True))
    with pytest.raises(TypeError, match='needs "verdict"'):
        trajectory_judge(
            model=model, rubric="Assess evidence.", template=rag_context_sufficiency_v1
        )
    with pytest.raises(TypeError, match="context option"):
        trajectory_judge(model=model, rubric="Assess evidence.", template=rubric_v2)
    assert trajectory_judge(model=model, rubric="Assess evidence.", template=None).version == (
        f"{trajectory_v1.id}@1"
    )


def test_person_run_example_has_complete_metadata_and_refuses_empty_calibration() -> None:
    labels = iter(
        row["label"]
        for fixture in FIXTURES
        for row in fixture["cases"]
        if row["split"] == "development"
    )
    model = from_function("fake:judge", lambda _request: reply_for(label=next(labels)))
    report = asyncio.run(EXAMPLE["calibrate_recipes"](LOADED, model, {}, "development"))
    assert report["complete"]
    assert len(report["reports"]) == 28
    assert all(item["n"] == 6 and not item["errors"] for item in report["reports"])
    for recipe_id in APPLICATIONS:
        fixture = next(item for item in FIXTURES if item["id"] == recipe_id)
        coverage = next(item for item in report["reports"] if item["id"] == recipe_id)["coverage"]
        assert coverage["expected"] == coverage["scored"] == 6
        assert coverage["targets"] == [
            {
                "parentCaseId": row["evalCase"]["id"],
                "turnId": row["evalCase"]["input"]["targetTurnId"],
                "caseId": (f"{row['evalCase']['id']}::{row['evalCase']['input']['targetTurnId']}"),
                "verdict": row["label"],
            }
            for row in fixture["cases"]
            if row["split"] == "development"
        ]
    assert all(
        item["promptHash"].startswith("sha256:") and item["fixtureRevision"] == "1"
        for item in report["recipes"]
    )
    assert EXAMPLE["snapshot_of"](LOADED, model, {"temperature": 0.2}) != EXAMPLE["snapshot_of"](
        LOADED, model, {}
    )
    with pytest.raises(ValueError, match="all twenty"):
        asyncio.run(EXAMPLE["calibrate_recipes"]([], model, {}, "development"))


def test_duplicate_and_unknown_recipe_groups_are_refused_before_calls() -> None:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return reply_for(label=True)

    model = from_function("fake:judge", generate)
    duplicate = [LOADED[0], *LOADED[1:-1], LOADED[0]]
    unknown = deepcopy(LOADED)
    unknown[-1]["fixture"]["id"] = "constructor"
    for invalid in (duplicate, unknown):
        with pytest.raises(ValueError, match="one fixture for each known metric recipe"):
            asyncio.run(EXAMPLE["calibrate_recipes"](invalid, model, {}, "development"))
    assert not requests


def test_incomplete_person_run_report_excludes_errors_from_agreement() -> None:
    model = from_function(
        "fake:judge",
        lambda _request: ModelReply(text="", model="fake", json={"reason": "bad", "pass": "yes"}),
    )
    report = asyncio.run(EXAMPLE["calibrate_recipes"](LOADED, model, {}, "holdout"))
    assert not report["complete"]
    assert all(item["n"] == 0 and len(item["errors"]) == 6 for item in report["reports"])
    assert all(not item["disagreements"] for item in report["reports"])
    for item in report["reports"]:
        if item["id"] in APPLICATIONS:
            assert item["coverage"]["expected"] == 6
            assert item["coverage"]["scored"] == 0
            assert all(target["verdict"] is None for target in item["coverage"]["targets"])
    json.dumps(EXAMPLE["_json_numbers"](report), allow_nan=False)


def test_disagreeing_target_verdicts_are_reported_separately() -> None:
    def generate(request: ModelRequest) -> ModelReply:
        assert request.json_schema is not None
        if request.json_schema["name"] == "rag-context-sufficiency":
            return reply_for(label="sufficient")
        return reply_for(label=False)

    report = asyncio.run(
        EXAMPLE["calibrate_recipes"](
            LOADED, from_function("fake:judge", generate), {}, "development"
        )
    )
    for item in report["reports"]:
        if item["id"] in APPLICATIONS:
            assert item["coverage"]["expected"] == item["coverage"]["scored"] == 6
            assert all(target["verdict"] is False for target in item["coverage"]["targets"])
            assert len(item["disagreements"]) == 3


def test_holdout_requires_a_freeze_and_refuses_changed_measurements(tmp_path: Path) -> None:
    model = from_function("fake:judge", lambda _request: reply_for(label=True))
    snapshot = EXAMPLE["snapshot_of"](LOADED, model, {})
    file = tmp_path / "freeze.json"
    with pytest.raises(FileNotFoundError):
        EXAMPLE["freeze_snapshot"](snapshot, "holdout", file)
    EXAMPLE["freeze_snapshot"](snapshot, "development", file)
    EXAMPLE["freeze_snapshot"](snapshot, "holdout", file)
    changed = [
        {**snapshot, "model": "different:model"},
        {**snapshot, "settings": {"temperature": 0.2}},
        *(
            {
                **snapshot,
                "recipes": [
                    {**item, field: "changed"} if index == 0 else item
                    for index, item in enumerate(snapshot["recipes"])
                ],
            }
            for field in (
                "template",
                "templateHash",
                "promptHash",
                "fixtureHash",
                "fixtureRevision",
            )
        ),
    ]
    for item in changed:
        with pytest.raises(ValueError, match="do not tune on holdout"):
            EXAMPLE["freeze_snapshot"](item, "holdout", file)
