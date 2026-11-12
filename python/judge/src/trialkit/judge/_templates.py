"""Versioned judge templates, copied from the shared specification."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import asdict, dataclass
from importlib.resources import files
from typing import Any, Literal

from trialkit.core.util import describe_value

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
        data = asdict(data)
    if not isinstance(data, Mapping):
        raise TypeError(f"judge template must be an object, got {describe_value(data)}")
    output = data.get("output")
    if output not in ("verdict", "choice"):
        raise TypeError('judge template "output" must be "verdict" or "choice"')
    schema = data.get("schema")
    if not isinstance(schema, Mapping):
        raise TypeError('judge template "schema" must be an object')
    fields: dict[str, str] = {}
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
    return JudgeTemplate(
        id=fields["id"],
        version=fields["version"],
        description=fields["description"],
        system=fields["system"],
        user=fields["user"],
        output=output,
        schema=dict(schema),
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


def has_context(template: JudgeTemplate) -> bool:
    return any("context" in _PLACEHOLDER.findall(part) for part in (template.system, template.user))


def _builtin(name: str) -> JudgeTemplate:
    return load_template(
        json.loads(
            files(__name__.rpartition(".")[0]).joinpath(f"{name}.json").read_text(encoding="utf-8")
        )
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
        schema=data["schema"],
    )


cases_v1 = _generation("cases.v1")
