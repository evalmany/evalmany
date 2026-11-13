"""Versioned judge templates, copied from the shared specification."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from importlib.resources import files
from typing import Any, Literal

from trialkit.core.util import canonical_json, describe_value

from ._frozen import freeze

_PLACEHOLDER = re.compile(r"\{\{([^{}]*)\}\}")


@dataclass(frozen=True, slots=True)
class JudgeTemplate:
    id: str
    version: str
    description: str
    system: str
    user: str
    output: Literal["verdict", "choice"]
    schema: Mapping[str, Any]
    requires: Sequence[str] = field(default_factory=list)
    labels: Sequence[str] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class GenerationTemplate:
    """A prompt for a call that does not grade an output: a file of `spec/generation-templates`."""

    id: str
    version: str
    description: str
    placeholders: tuple[str, ...]
    system: str
    user: str
    schema: Mapping[str, Any]


def load_template(data: Mapping[str, Any] | JudgeTemplate) -> JudgeTemplate:
    if isinstance(data, JudgeTemplate):
        data = {
            "id": data.id,
            "version": data.version,
            "description": data.description,
            "system": data.system,
            "user": data.user,
            "output": data.output,
            "schema": data.schema,
            "requires": list(data.requires),
            "labels": list(data.labels),
        }
    if not isinstance(data, Mapping):
        raise TypeError(f"judge template must be an object, got {describe_value(data)}")
    output = data.get("output")
    if output not in ("verdict", "choice"):
        raise TypeError('judge template "output" must be "verdict" or "choice"')
    schema = data.get("schema")
    if not isinstance(schema, Mapping):
        raise TypeError('judge template "schema" must be an object')
    fields: dict[str, str] = {}
    _check_schema(schema, output)
    for key in ("id", "version", "description", "system", "user"):
        value = data.get(key)
        if not isinstance(value, str):
            raise TypeError(f'judge template "{key}" must be a string, got {describe_value(value)}')
        fields[key] = value
    for key, pattern in (("id", r"[A-Za-z0-9_-]+"), ("version", r"[A-Za-z0-9._-]+")):
        if re.fullmatch(pattern, fields[key]) is None:
            raise TypeError(
                f'judge template "{key}" must match {pattern}, got {describe_value(fields[key])}'
            )
    known = {"input", "output", "expected", "rubric", "context"}
    if output == "choice":
        known.add("choices")
    for part in ("system", "user"):
        for placeholder in _PLACEHOLDER.findall(fields[part]):
            if placeholder not in known:
                raise TypeError(
                    f"judge template {fields['id']}@{fields['version']}: "
                    f'unknown placeholder {{{{{placeholder}}}}} in "{part}"'
                )
    requires, labels = _metadata(data, output, (fields["system"], fields["user"]))
    return JudgeTemplate(
        id=fields["id"],
        version=fields["version"],
        description=fields["description"],
        system=fields["system"],
        user=fields["user"],
        output=output,
        schema=dict(schema),
        requires=freeze(list(requires)),
        labels=freeze(list(labels)),
    )


def render(
    template: JudgeTemplate | GenerationTemplate, values: Mapping[str, str]
) -> tuple[str, str]:
    def fill(match: re.Match[str]) -> str:
        key = match.group(1)
        if key not in values:
            raise ValueError(f"no value for the placeholder {{{{{key}}}}}")
        return values[key]

    return _PLACEHOLDER.sub(fill, template.system), _PLACEHOLDER.sub(fill, template.user)


def has_placeholder(template: JudgeTemplate, name: str) -> bool:
    return any(name in _PLACEHOLDER.findall(part) for part in (template.system, template.user))


def _builtin(name: str) -> JudgeTemplate:
    template = load_template(
        json.loads(
            files(__name__.rpartition(".")[0]).joinpath(f"{name}.json").read_text(encoding="utf-8")
        )
    )
    return replace(template, schema=freeze(template.schema))


def _generation(name: str) -> GenerationTemplate:
    data = json.loads(
        files(__name__.rpartition(".")[0]).joinpath(f"{name}.json").read_text(encoding="utf-8")
    )
    return GenerationTemplate(
        id=data["id"],
        version=data["version"],
        description=data["description"],
        placeholders=tuple(data["placeholders"]),
        system=data["system"],
        user=data["user"],
        schema=freeze(data["schema"]),
    )


cases_v1 = _generation("cases.v1")


def check_label(subject: str, label: object) -> None:
    """A label is text that `canonical_json` can write, because a judge records its labels.

    JavaScript objects do not keep the order of integer-like keys, so these are refused too.
    """
    if not isinstance(label, str):
        raise TypeError(f"{subject}: labels must be strings, got {describe_value(label)}")
    if re.fullmatch(r"(?:0|[1-9][0-9]*)", label):
        raise TypeError(
            f"{subject}: integer-like label {describe_value(label)} is not supported; "
            "use a text label"
        )
    try:
        canonical_json(label)
    except TypeError as error:
        raise TypeError(
            f"{subject}: the label {describe_value(label)} cannot be written as JSON"
        ) from error


def _metadata(
    data: Mapping[str, Any], output: str, parts: tuple[str, str]
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    requires = _names(data, "requires")
    other = next((name for name in requires if name != "expected"), None)
    if other is not None:
        raise TypeError(
            f'judge template "requires" can only name expected, got {describe_value(other)}'
        )
    if requires and not any("expected" in _PLACEHOLDER.findall(part) for part in parts):
        raise TypeError(
            'judge template "requires" names expected, but has no {{expected}} placeholder'
        )
    labels = _names(data, "labels")
    if labels:
        if output != "choice" or not any("choices" in _PLACEHOLDER.findall(part) for part in parts):
            raise TypeError('judge template "labels" needs a choice template with {{choices}}')
        for label in labels:
            check_label('judge template "labels"', label)
    return requires, labels


def _names(data: Mapping[str, Any], key: str) -> tuple[str, ...]:
    value = data.get(key, [])
    if (
        not isinstance(value, list)
        or not all(isinstance(name, str) for name in value)
        or len(set(value)) != len(value)
    ):
        raise TypeError(
            f'judge template "{key}" must be an array of distinct strings, '
            f"got {describe_value(value)}"
        )
    return tuple(value)


def _schema_keys(node: Mapping[str, Any], structural: tuple[str, ...]) -> bool:
    metadata = ("description", "title", "$comment", "$schema", "$id")
    return all(
        key in structural or (key in metadata and isinstance(value, str))
        for key, value in node.items()
    )


def _check_schema(schema: Mapping[str, Any], output: str) -> None:
    names = {
        "reason": "string",
        "pass" if output == "verdict" else "label": "boolean" if output == "verdict" else "string",
    }
    properties = schema.get("properties")
    required = schema.get("required")
    valid = (
        schema.get("type") == "object"
        and schema.get("additionalProperties") is False
        and isinstance(properties, Mapping)
        and len(properties) == len(names)
        and isinstance(required, list)
        and len(required) == len(names)
        and all(name in required for name in names)
        and _schema_keys(schema, ("type", "properties", "required", "additionalProperties"))
    )
    if valid:
        assert isinstance(properties, Mapping)
        for name, kind in names.items():
            item = properties.get(name)
            if (
                not isinstance(item, Mapping)
                or item.get("type") != kind
                or not _schema_keys(item, ("type",))
            ):
                valid = False
                break
    if not valid:
        verdict = "pass: boolean" if output == "verdict" else "label: string"
        raise TypeError(
            f'judge template "schema" must describe exactly {{ reason: string, {verdict} }}'
        )


rubric_v1 = _builtin("rubric.v1")
rubric_v2 = _builtin("rubric.v2")
classifier_v1 = _builtin("classifier.v1")
classifier_v2 = _builtin("classifier.v2")
trajectory_v1 = _builtin("trajectory.v1")
rag_faithfulness_v1 = _builtin("rag-faithfulness.v1")
rag_answer_relevance_v1 = _builtin("rag-answer-relevance.v1")
rag_context_sufficiency_v1 = _builtin("rag-context-sufficiency.v1")
rag_context_relevance_v1 = _builtin("rag-context-relevance.v1")
rag_context_ranking_v1 = _builtin("rag-context-ranking.v1")
rag_reference_coverage_v1 = _builtin("rag-reference-coverage.v1")
context_alignment_v1 = _builtin("context-alignment.v1")
citation_grounding_v1 = _builtin("citation-grounding.v1")
agent_task_completion_v1 = _builtin("agent-task-completion.v1")
agent_tool_appropriateness_v1 = _builtin("agent-tool-appropriateness.v1")
agent_step_efficiency_v1 = _builtin("agent-step-efficiency.v1")
agent_plan_quality_v1 = _builtin("agent-plan-quality.v1")
agent_plan_adherence_v1 = _builtin("agent-plan-adherence.v1")
conversation_consistency_v1 = _builtin("conversation-consistency.v1")
conversation_role_adherence_v1 = _builtin("conversation-role-adherence.v1")
conversation_knowledge_retention_v1 = _builtin("conversation-knowledge-retention.v1")
conversation_role_adherence_all_v1 = _builtin("conversation-role-adherence-all.v1")
conversation_turn_relevance_v1 = _builtin("conversation-turn-relevance.v1")
conversation_completeness_v1 = _builtin("conversation-completeness.v1")
conversation_goal_accuracy_v1 = _builtin("conversation-goal-accuracy.v1")
conversation_topic_adherence_v1 = _builtin("conversation-topic-adherence.v1")
summary_quality_v1 = _builtin("summary-quality.v1")
instruction_following_v1 = _builtin("instruction-following.v1")
