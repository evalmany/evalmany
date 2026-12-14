"""Both languages assemble the prompts pinned in spec."""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

import trialkit.judge as trialkit_judge
import trialkit.judge.metrics as trialkit_metrics
from trialkit.core import EvalCase, TrialContext
from trialkit.core.util import canonical_json, sha256_hex
from trialkit.judge import (
    JudgeTemplate,
    Metric,
    ModelReply,
    ModelRequest,
    classifier_judge,
    from_function,
    metric_judge,
    pairwise_judge,
    rubric_judge,
    trajectory_judge,
)
from trialkit.judge._evidence import EVIDENCE_FIELDS

ROOT = Path(__file__).resolve().parents[3]
ROWS = [
    row
    for filename in ("cases.json", "metric-recipes.json")
    for row in json.loads(
        (ROOT / "spec/fixtures/judge-prompts" / filename).read_text(encoding="utf-8")
    )
]


def _template(path: Path) -> JudgeTemplate:
    """The built-in template of a file of spec, found by its name: a file with no constant is an
    error. A metric (a template with `evidence`) is a constant of `trialkit.judge.metrics` and holds
    its template. Any other template is a constant of `trialkit.judge`, and so is the template that
    compares two responses (it has `responseA`): it has no metric judge.
    """
    name = path.name.removesuffix(".json").replace("-", "_").replace(".v", "_v")
    evidence = json.loads(path.read_text(encoding="utf-8")).get("evidence")
    metric = evidence is not None and "responseA" not in evidence
    constant = getattr(trialkit_metrics if metric else trialkit_judge, name)
    template: JudgeTemplate = constant.template if isinstance(constant, Metric) else constant
    return template


TEMPLATES = tuple(
    _template(path) for path in sorted((ROOT / "spec/judge-templates").glob("*.v*.json"))
)


def test_every_metric_template_has_a_prompt_row_and_no_row_has_another_id_or_version() -> None:
    templates = {
        f"{template.id}@{template.version}"
        for template in TEMPLATES
        if template.evidence is not None
    }
    rows = {
        f"{row['id']}@{row['version']}" for row in ROWS if row["kind"] in ("metric", "pairwise")
    }
    assert rows == templates


def _field_text(field: str, value: Any) -> str:
    """The text that the specification gives a valid value of a field that the caller supplies."""
    if field == "sources":
        return canonical_json(
            [{"id": number, "text": text} for number, text in enumerate(value, 1)]
        )
    if field == "successCriteria":
        return "\n".join(f"{number}. {text}" for number, text in enumerate(value, 1))
    if field == "tools":
        return canonical_json(
            [{key: tool[key] for key in ("name", "description", "inputSchema")} for tool in value]
        )
    if field == "mcp":
        return canonical_json(value)
    return str(value)


def _dialogue_texts(evidence: dict[str, Any], *, with_target: bool) -> dict[str, str]:
    """The text that the specification gives `conversation` and, for a metric with a target,
    `target`: canonical JSON of the turns up to and including the target (all of them without one),
    each with the fields `id`, `role`, `content` and, when it has them, `toolCalls`, `callId` and
    `status`, and its 1-based number. The target is canonical JSON too, or `null`.
    """
    turns = evidence["conversation"]["turns"]
    target = evidence.get("target") if with_target else None
    if target is not None:
        turns = turns[: 1 + next(index for index, turn in enumerate(turns) if turn["id"] == target)]
    keys = ("id", "role", "content", "toolCalls", "callId", "status")
    shown = [
        {**{key: turn[key] for key in keys if key in turn}, "number": number}
        for number, turn in enumerate(turns, 1)
    ]
    texts = {"conversation": canonical_json({"turns": shown})}
    return {**texts, "target": canonical_json(target)} if with_target else texts


def _check_metric_prompt(row: dict[str, Any]) -> None:
    """A row of a metric: `evidence` is the output, and a key that the metric does not read is in it
    too, so no prompt may show its value. A metric that grades spans has the `spans` that its trial
    recorded, and the `transcript` that they become.
    """
    constant = getattr(trialkit_metrics, f"{row['id'].replace('-', '_')}_v{row['version']}")
    assert isinstance(constant, Metric)
    template = constant.template
    label = next(iter(row["choices"] or {}), None)
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        fields = {"reason": "r", "pass": True} if label is None else {"reason": "r", "label": label}
        return ModelReply(text=json.dumps(fields), model="fake")

    judge: Any = metric_judge(
        constant,
        model=from_function("fake:judge", reply),
        rubric=row["rubric"],
        pass_label=(lambda _label: True) if template.pass_rule == "required" else None,
    )
    ctx = TrialContext("case", 1, lambda *_: None)
    for span in row.get("spans") or []:
        ctx.span(span)
    result = asyncio.run(judge.score(EvalCase("case", "input"), row["evidence"], ctx))
    system, user = (message.content for message in requests[0].messages)
    assert judge.version == f"{row['id']}@{row['version']}:reply"
    assert system == row["system"]
    assert user == row["user"]
    assert result.data["judge"]["promptHash"] == row["promptHash"]
    assert requests[0].json_schema == {"name": row["id"], "schema": row["schema"]}
    assert requests[0].temperature is None
    assert row["choices"] == (None if template.choices is None else dict(template.choices))
    declared = template.evidence or ()
    # Only the declared fields are sent: each has its tag, and no other field has one.
    for field in EVIDENCE_FIELDS:
        assert (f"<{field}>" in user) == (field in declared)
    assert ("spans" in declared) == bool(row.get("spans")) == ("transcript" in row)
    undeclared = [value for key, value in row["evidence"].items() if key not in declared]
    assert undeclared, "the row has a key that the metric does not read"
    for value in undeclared:
        assert str(value) not in system
        assert str(value) not in user
    # A key of a tool and an attribute of a span that no prompt may show carry this marker.
    assert "MUST NOT BE SENT" not in system + user
    # A value that looks like a placeholder or a closing tag stays data: the prompt is the template
    # with each value in its slot, in one pass.
    dialogue = ("conversation", "target", "spans")
    texts = {
        field: _field_text(field, row["evidence"][field])
        for field in declared
        if field not in dialogue
    }
    if "conversation" in declared:
        texts.update(_dialogue_texts(row["evidence"], with_target="target" in declared))
    if "spans" in declared:
        texts["spans"] = row["transcript"]
    filled = re.sub(r"\{\{(\w+)\}\}", lambda match: texts.get(match[1], ""), template.user)
    assert row["user"] == filled


def _filled(text: str, texts: dict[str, str]) -> str:
    """The text with each `{{name}}` replaced by its value, in one pass: a value stays as it is."""
    return re.sub(r"\{\{(\w+)\}\}", lambda match: texts.get(match[1], ""), text)


def _check_pairwise_prompt(row: dict[str, Any]) -> None:
    """A row of the pairwise judge: `evidence` is the output, and a key that the judge does not
    read is in it too. The two calls send `system` twice and `users` in order, each with the schema
    of the template and no temperature, and no prompt shows the value of that key.
    """
    template = trialkit_judge.preference_v1
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "r", "label": "tie"})

    judge: Any = pairwise_judge(model=from_function("fake:judge", reply), rubric=row["rubric"])
    ctx = TrialContext("case", 1, lambda *_: None)
    result = asyncio.run(judge.score(EvalCase("case", "input"), row["evidence"], ctx))
    assert judge.version == f"{row['id']}@{row['version']}:reply"
    assert [request.messages[0].content for request in requests] == [row["system"]] * 2
    assert [request.messages[1].content for request in requests] == row["users"]
    for request in requests:
        assert request.json_schema == {"name": row["id"], "schema": row["schema"]}
        assert request.temperature is None
    assert result.data["judge"]["promptHash"] == row["promptHash"]
    assert row["choices"] == dict(template.choices or {})
    evidence = row["evidence"]
    read = ("request", "baseline", "candidate")
    undeclared = [value for key, value in evidence.items() if key not in read]
    assert undeclared, "the row has a key that the judge does not read"
    for value in undeclared:
        assert value not in row["system"] + "".join(row["users"])
    # A value that looks like a placeholder or a closing tag stays data: each prompt is the template
    # with each value in its slot, in one pass. The baseline is response A in the first call.
    for user, (a, b) in zip(
        row["users"], (("baseline", "candidate"), ("candidate", "baseline")), strict=True
    ):
        texts = {"request": evidence["request"], "responseA": evidence[a], "responseB": evidence[b]}
        assert user == _filled(template.user, texts)


@pytest.mark.parametrize("row", ROWS, ids=lambda row: f"{row['kind']}@{row['version']}")
def test_assembled_prompt(row: dict[str, Any]) -> None:
    if row["kind"] == "metric":
        _check_metric_prompt(row)
        return
    if row["kind"] == "pairwise":
        _check_pairwise_prompt(row)
        return
    requests: list[ModelRequest] = []

    def reply(request: ModelRequest) -> ModelReply:
        requests.append(request)
        if "match" in row:
            return ModelReply(text='{"reason":"r","matches":[]}', model="fake")
        text = (
            json.dumps({"reason": "r", "label": next(iter(row["choices"]))})
            if row["kind"] == "classifier"
            else '{"reason":"r","pass":true}'
        )
        return ModelReply(text=text, model="fake")

    options: dict[str, Any] = {"model": from_function("fake:judge", reply), "rubric": row["rubric"]}
    if "match" in row:
        options["match"] = row["match"]
    else:
        options["template"] = next(
            template
            for template in TEMPLATES
            if template.id == row.get("id", row["kind"]) and template.version == row["version"]
        )
    if row["context"] is not None:
        options["context"] = lambda _case, _output: row["context"]
    judge: Any
    if row["kind"] == "trajectory":
        judge = trajectory_judge(**options)
    elif row["kind"] == "classifier":
        judge = classifier_judge(**options, choices=row["choices"])
    else:
        judge = rubric_judge(**options)
    ctx = TrialContext("case", 1, lambda *_: None)
    for span in row.get("spans") or []:
        ctx.span(span)
    result = asyncio.run(
        judge.score(
            EvalCase("case", row["input"], row["expected"]),
            row["output"],
            ctx,
        )
    )
    assert judge.version == f"{row.get('id', row['kind'])}@{row['version']}:reply"
    assert requests[0].messages[0].content == row["system"]
    assert requests[0].messages[1].content == row["user"]
    assert result.data["judge"]["promptHash"] == row["promptHash"]
    if "schema" in row:
        assert requests[0].json_schema == {"name": row["id"], "schema": row["schema"]}
        assert requests[0].temperature is None
        assert "PRIVATE REFERENCE MUST NOT BE SENT" not in row["user"]
        assert "PRIVATE ATTRIBUTE MUST NOT BE SENT" not in row["user"]
        assert "<expected>" not in row["user"]
        assert ("<context>" in row["user"]) == (row["context"] is not None)
    if row.get("untrustedClosingTag"):
        guard = re.search(
            r"A literal placeholder.*?end of the part\.",
            trialkit_metrics.faithfulness_v1.template.system,
        )
        assert guard is not None
        assert guard.group() in requests[0].messages[0].content
    if row.get("transcript"):
        assert row["transcript"] in requests[0].messages[1].content


_PLACEHOLDER = re.compile(r"\{\{([^{}]*)\}\}")
METRICS = [template for template in TEMPLATES if template.evidence is not None]


# The rules that every template of spec follows, whatever its words: where each placeholder goes,
# and the shape of the reply. The words are pinned by the prompt rows of
# spec/fixtures/judge-prompts, which fail for any edit of a text, so no test repeats a sentence.
@pytest.mark.parametrize("template", TEMPLATES, ids=lambda item: f"{item.id}@{item.version}")
def test_a_template_keeps_the_rubric_in_system_and_asks_for_the_reason_before_the_verdict(
    template: JudgeTemplate,
) -> None:
    labelled = template.output in ("choice", "matches")
    assert set(_PLACEHOLDER.findall(template.system)) == (
        {"rubric", "choices"} if labelled else {"rubric"}
    )
    assert not {"rubric", "choices"} & set(_PLACEHOLDER.findall(template.user))
    verdict = {"verdict": "pass", "choice": "label", "matches": "matches", "grade": "grade"}[
        template.output
    ]
    assert list(template.schema["properties"]) == ["reason", verdict]
    assert list(template.schema["required"]) == ["reason", verdict]
    assert template.schema["type"] == "object"
    assert template.schema["additionalProperties"] is False
    assert template.description.strip()


def test_rejects_a_match_schema_that_permits_a_label_without_its_quote() -> None:
    spec = json.loads(
        (ROOT / "spec/judge-templates/classifier-match.v1.json").read_text(encoding="utf-8")
    )
    spec["schema"]["properties"]["matches"]["items"]["required"] = ["label", "field"]
    with pytest.raises(TypeError, match=r"schema.*matches"):
        trialkit_judge.load_template(spec)


@pytest.mark.parametrize("template", METRICS, ids=lambda item: f"{item.id}@{item.version}")
def test_a_metric_template_has_an_evidence_line_and_a_tagged_block_for_each_field_in_order(
    template: JudgeTemplate,
) -> None:
    fields = list(template.evidence or ())
    assert re.findall(r"^- <(\w+)>: ", template.system, re.MULTILINE) == fields
    assert re.findall(r"^<(\w+)>$", template.user, re.MULTILINE) == fields
    assert _PLACEHOLDER.findall(template.user) == fields
    for field in fields:
        assert f"<{field}>\n{{{{{field}}}}}\n</{field}>" in template.user
    # A reference is evidence, not a requirement of the judge.
    assert list(template.requires) == []
    scores = list((template.choices or {}).items())
    assert list(template.labels) == [label for label, _ in scores]
    assert (template.output == "choice") == (template.choices is not None)
    assert all(0 <= score <= 1 for _, score in scores)


# `spec/judge-templates/README.md` says which conversation metrics read a target: four read one
# after the conversation, and two grade the conversation through its end.
@pytest.mark.parametrize(
    ("metric_id", "fields"),
    [
        ("knowledge-retention", ["conversation", "target"]),
        ("role-adherence", ["conversation", "target"]),
        ("topic-adherence", ["conversation", "target"]),
        ("turn-relevance", ["conversation", "target"]),
        ("completeness", ["conversation"]),
        ("goal-accuracy", ["conversation"]),
    ],
)
def test_the_conversation_metrics_read_a_target_or_grade_the_whole_conversation(
    metric_id: str, fields: list[str]
) -> None:
    (template,) = (item for item in METRICS if item.id == metric_id)
    assert list(template.evidence or ()) == fields


def test_shipped_templates_equal_spec() -> None:
    for template in TEMPLATES:
        path = ROOT / "spec/judge-templates" / f"{template.id}.v{template.version}.json"
        fields = {key: value for key, value in asdict(template).items() if value is not None}
        if "pass_rule" in fields:
            fields["passRule"] = fields.pop("pass_rule")
        assert fields == json.loads(path.read_text(encoding="utf-8"))
        packaged = ROOT / "python/judge/src/trialkit/judge" / path.name
        assert packaged.read_bytes() == path.read_bytes()


def test_shipped_templates_have_the_hashes_that_the_shared_fixture_pins() -> None:
    path = ROOT / "spec/fixtures/judge-template-hashes.json"
    pinned = json.loads(path.read_text(encoding="utf-8"))["hashes"]
    found = {}
    for template in TEMPLATES:
        fields = {key: value for key, value in asdict(template).items() if value is not None}
        if "pass_rule" in fields:
            fields["passRule"] = fields.pop("pass_rule")
        found[f"{template.id}@{template.version}"] = "sha256:" + sha256_hex(canonical_json(fields))
    assert found == pinned
