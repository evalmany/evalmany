"""Versioned judge templates, copied from the shared specification."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from importlib.resources import files
from typing import TYPE_CHECKING, Any, Generic, Literal, TypedDict, TypeVar

from trialkit.core.internal import utf16_order
from trialkit.core.util import canonical_json, describe_value, trim_text

from ._evidence import EVIDENCE_FIELDS
from ._frozen import freeze
from ._text import check_well_formed

if TYPE_CHECKING:
    # A type checker reads the default of this type variable, so `Metric(template)` in an app needs
    # no annotation. Python 3.11 has no defaults for `TypeVar`, and the package has no dependency
    # on `typing_extensions`: at run time this is a plain type variable, as in `trialkit.core`.
    from typing_extensions import TypeVar as _TypeVarWithDefault

    EvidenceT = _TypeVarWithDefault("EvidenceT", default=Mapping[str, object])
else:
    EvidenceT = TypeVar("EvidenceT")

_PLACEHOLDER = re.compile(r"\{\{([^{}]*)\}\}")
_COMMON_NAMES = ("input", "output", "expected", "rubric", "context")
# The keys of a template, in the order of `JudgeTemplate`.
_TEMPLATE_KEYS = (
    "id",
    "version",
    "description",
    "system",
    "user",
    "output",
    "schema",
    "requires",
    "labels",
    "evidence",
    "rubric",
    "passRule",
    "choices",
)
# What `data.get` gives for a field that is not there; a message shows it as `undefined`, as in
# TypeScript.
_MISSING: Any = object()


@dataclass(frozen=True, slots=True)
class JudgeTemplate:
    id: str
    version: str
    description: str
    system: str
    user: str
    output: Literal["verdict", "choice", "matches", "grade"]
    schema: Mapping[str, Any]
    requires: Sequence[str] = field(default_factory=list)
    labels: Sequence[str] = field(default_factory=list)
    # Metric templates also declare evidence fields, rubric requirement, optional pass_rule, and
    # choice label scores.
    evidence: Sequence[str] | None = None
    rubric: Literal["optional", "required"] | None = None
    pass_rule: Literal["required"] | None = None
    choices: Mapping[str, float] | None = None


@dataclass(frozen=True, slots=True)
class Metric(Generic[EvidenceT]):
    """A metric template, for `metric_judge`. `Metric(load_template(data))` makes one of your own.

    `EvidenceT` is a `TypedDict` with the evidence fields of the template, so that an editor shows
    what the metric reads. It has no key for `spans`: a metric that names that field grades the
    spans that the trial recorded. A type checker does not check an evidence function against it:
    `metric_judge` checks the fields at run time.
    """

    template: JudgeTemplate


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


def _check_keys(data: Mapping[str, Any]) -> None:
    """Refuse the first key, in UTF-16 order, that is no field of a template: a misspelled
    `labels` is an error, not a template without labels. The words are the same in TypeScript.
    """
    unknown = sorted(
        (key for key in data if key not in _TEMPLATE_KEYS), key=lambda key: utf16_order(str(key))
    )
    if unknown:
        names = f"{', '.join(_TEMPLATE_KEYS[:-1])} and {_TEMPLATE_KEYS[-1]}"
        raise TypeError(
            f"judge template must have only the keys {names}, got the key "
            f"{describe_value(unknown[0])}"
        )


# The keys of a prompt, in the order that the checks of its text run.
PROMPT_PARTS = ("system", "user")


def prompt_texts(where: str, prompt: Mapping[Any, Any]) -> dict[str, str]:
    """The `system` and `user` text of a prompt as a copy, or its first problem as a `TypeError`
    that begins with `where`: the prompt has no key but `system` and `user`, and both are strings
    that are not blank. The message names the first other key in UTF-16 order, as `load_template`
    does for a template. The caller checks that `prompt` is a mapping, and the placeholders, which
    depend on the metric. The words are the same in TypeScript.
    """
    unknown = sorted(
        (key for key in prompt if key not in PROMPT_PARTS), key=lambda key: utf16_order(str(key))
    )
    if unknown:
        raise TypeError(
            f"{where} must have only the keys system and user, "
            f"got the key {describe_value(unknown[0])}"
        )
    texts: dict[str, str] = {}
    for part in PROMPT_PARTS:
        value = prompt.get(part, _MISSING)
        if not isinstance(value, str) or not trim_text(value):
            shown = "undefined" if value is _MISSING else describe_value(value)
            raise TypeError(f"{where}.{part} must be a nonblank string, got {shown}")
        check_well_formed(f"{where}.{part}", value)
        texts[part] = value
    return texts


def load_template(data: Mapping[str, Any] | JudgeTemplate) -> JudgeTemplate:
    """Validate template data or a `JudgeTemplate` and return a frozen `JudgeTemplate`."""
    if isinstance(data, JudgeTemplate):
        data = _as_data(data)
    if not isinstance(data, Mapping):
        raise TypeError(f"judge template must be an object, got {describe_value(data)}")
    _check_keys(data)
    output = data.get("output", _MISSING)
    if output not in ("verdict", "choice", "matches", "grade"):
        raise TypeError(
            'judge template "output" must be "verdict", "choice", "matches" or "grade", '
            f"got {_shown(output)}"
        )
    schema = data.get("schema", _MISSING)
    if not isinstance(schema, Mapping):
        raise TypeError(f'judge template "schema" must be an object, got {_shown(schema)}')
    fields: dict[str, str] = {}
    _check_schema(schema, output)
    for key in ("id", "version", "description", "system", "user"):
        value = data.get(key, _MISSING)
        if not isinstance(value, str):
            raise TypeError(f'judge template "{key}" must be a string, got {_shown(value)}')
        check_well_formed(f'judge template "{key}"', value)
        fields[key] = value
    for key, pattern in (("id", r"[A-Za-z0-9_-]+"), ("version", r"[A-Za-z0-9._-]+")):
        if re.fullmatch(pattern, fields[key]) is None:
            raise TypeError(
                f'judge template "{key}" must match /^{pattern}$/, '
                f"got {describe_value(fields[key])}"
            )
    evidence = _evidence(data) if "evidence" in data else None
    if output == "matches" and evidence is not None:
        raise TypeError(
            'judge template "matches" is for classifier_judge, not a metric with "evidence"'
        )
    for part in ("system", "user"):
        _check_placeholders(fields, output, part, evidence)
    requires, labels = _metadata(data, output, (fields["system"], fields["user"]))
    pass_rule = _pass_rule(data, output, evidence)
    rubric, choices = _metric_fields(data, output, evidence, labels)
    return JudgeTemplate(
        id=fields["id"],
        version=fields["version"],
        description=fields["description"],
        system=fields["system"],
        user=fields["user"],
        output=output,
        schema=freeze(schema),
        requires=freeze(list(requires)),
        labels=freeze(list(labels)),
        evidence=None if evidence is None else freeze(list(evidence)),
        rubric=rubric,
        pass_rule=pass_rule,
        choices=None if choices is None else freeze(choices),
    )


def _as_data(template: JudgeTemplate) -> dict[str, Any]:
    data: dict[str, Any] = {
        "id": template.id,
        "version": template.version,
        "description": template.description,
        "system": template.system,
        "user": template.user,
        "output": template.output,
        "schema": template.schema,
        "requires": list(template.requires),
        "labels": list(template.labels),
    }
    if template.evidence is not None:
        data["evidence"] = list(template.evidence)
    if template.rubric is not None:
        data["rubric"] = template.rubric
    if template.pass_rule is not None:
        data["passRule"] = template.pass_rule
    if template.choices is not None:
        data["choices"] = dict(template.choices)
    return data


@dataclass(frozen=True, slots=True)
class PlaceholderProblem:
    """What is wrong with the placeholders of one prompt.

    `unknown` is a placeholder that the prompt may not have, and `known` lists the ones that it may
    have, in the order of the template. `missing` is one that the prompt must have and lacks.
    """

    kind: Literal["unknown", "missing"]
    name: str
    known: tuple[str, ...]


def placeholder_problem(
    text: str, output: str, part: str, evidence: tuple[str, ...] | None
) -> PlaceholderProblem | None:
    """The first problem of the placeholders of `system` or `user`, or None.

    A placeholder that the part does not know comes first. A metric template (it has `evidence`)
    also needs each placeholder that it declares: every evidence field in `user`, and
    `{{rubric}}`, and `{{choices}}` for `choice`, in `system`. The caller words the message.
    """
    known = _known_placeholders(output, part, evidence)
    names = _PLACEHOLDER.findall(text)
    unknown = next((name for name in names if name not in known), None)
    if unknown is not None:
        return PlaceholderProblem("unknown", unknown, known)
    missing = None if evidence is None else next((n for n in known if n not in names), None)
    return None if missing is None else PlaceholderProblem("missing", missing, known)


def placeholder_list(names: tuple[str, ...]) -> str:
    """The placeholders as a message lists them: `{{rubric}}, {{choices}}`."""
    return ", ".join(f"{{{{{name}}}}}" for name in names)


def _check_placeholders(
    fields: Mapping[str, str], output: str, part: str, evidence: tuple[str, ...] | None
) -> None:
    problem = placeholder_problem(fields[part], output, part, evidence)
    if problem is None:
        return
    template = f"{fields['id']}@{fields['version']}"
    if problem.kind == "unknown":
        names = placeholder_list(problem.known)
        hint = (
            f"A {output} template knows {names}"
            if evidence is None
            else f'This metric template knows {names} in "{part}"'
        )
        raise TypeError(
            f'judge template {template}: unknown placeholder {{{{{problem.name}}}}} in "{part}". '
            f"{hint}"
        )
    raise TypeError(
        f'judge template {template}: "{part}" has no {{{{{problem.name}}}}} placeholder'
    )


def _known_placeholders(
    output: str, part: str, evidence: tuple[str, ...] | None
) -> tuple[str, ...]:
    if evidence is None:
        return (*_COMMON_NAMES, "choices") if output in ("choice", "matches") else _COMMON_NAMES
    if part == "user":
        return evidence
    return ("rubric", "choices") if output == "choice" else ("rubric",)


def _evidence(data: Mapping[str, Any]) -> tuple[str, ...]:
    fields = _names(data, "evidence")
    if not fields:
        raise TypeError('judge template "evidence" must name at least one field')
    other = next((name for name in fields if name not in EVIDENCE_FIELDS), None)
    if other is not None:
        names = f"{', '.join(EVIDENCE_FIELDS[:-1])} or {EVIDENCE_FIELDS[-1]}"
        raise TypeError(
            f'judge template "evidence" can only name {names}, got {describe_value(other)}'
        )
    # A metric judge reads the target together with its conversation.
    if "target" in fields:
        position = fields.index("target")
        if position == 0 or fields[position - 1] != "conversation":
            raise TypeError(
                'judge template "evidence" must name conversation right before target, '
                f"got {describe_value(list(fields))}"
            )
    if (
        "mcp" in fields
        and "conversation" in fields
        and fields.index("conversation") > fields.index("mcp")
    ):
        raise TypeError(
            'judge template "evidence" must name conversation before mcp, '
            f"got {describe_value(list(fields))}"
        )
    # A pairwise template shows both responses: it names responseA and responseB, or neither.
    if ("responseA" in fields) != ("responseB" in fields):
        raise TypeError(
            'judge template "evidence" must name responseA and responseB together, '
            f"got {describe_value(list(fields))}"
        )
    return fields


def _pass_rule(
    data: Mapping[str, Any], output: str, evidence: tuple[str, ...] | None
) -> Literal["required"] | None:
    value = data.get("passRule", _MISSING)
    if value is _MISSING:
        return None
    if value != "required" or output != "choice" or evidence is None:
        raise TypeError(
            'judge template "passRule" must be "required" in a choice template with '
            f'"evidence", got {_shown(value)}'
        )
    return "required"


def _metric_fields(
    data: Mapping[str, Any],
    output: str,
    evidence: tuple[str, ...] | None,
    labels: tuple[str, ...],
) -> tuple[Literal["optional", "required"] | None, dict[str, float] | None]:
    """`rubric` and `choices`, which only a metric template (one with `evidence`) has."""
    misplaced_choices = 'judge template "choices" needs a choice template with "evidence"'
    if evidence is None:
        if "rubric" in data:
            raise TypeError('judge template "rubric" needs a template with "evidence"')
        if "choices" in data:
            raise TypeError(misplaced_choices)
        return None, None
    rubric = data.get("rubric", _MISSING)
    if rubric not in ("optional", "required"):
        raise TypeError(
            f'judge template "rubric" must be "optional" or "required", got {_shown(rubric)}'
        )
    if output == "choice":
        return rubric, _choices(data.get("choices", _MISSING), labels)
    if "choices" in data:
        raise TypeError(misplaced_choices)
    return rubric, None


def _choices(value: object, labels: tuple[str, ...]) -> dict[str, float]:
    """The scores of the labels of a choice metric template, as a copy."""
    entries = list(value.items()) if isinstance(value, Mapping) else []
    if (
        not entries
        or [label for label, _ in entries] != list(labels)
        or not all(_is_score(score) for _, score in entries)
    ):
        raise TypeError(
            'judge template "choices" must map each label of "labels", in order, '
            f"to a score from 0 to 1, got {_shown(value)}"
        )
    return dict(entries)


def _is_score(value: object) -> bool:
    return isinstance(value, int | float) and not isinstance(value, bool) and 0 <= value <= 1


def _shown(value: object) -> str:
    return "undefined" if value is _MISSING else describe_value(value)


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


def compares_two_responses(template: JudgeTemplate) -> bool:
    """True for a template that shows `responseA` and `responseB`: `pairwise_judge` takes it."""
    return "responseA" in (template.evidence or ())


def use_pairwise(judge: str, template: JudgeTemplate) -> TypeError:
    """The error of a judge that got a template that compares two responses. Raise it."""
    return TypeError(
        f"{judge}: template {template.id}@{template.version} compares two responses, "
        "so use pairwise_judge"
    )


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
attacks_v1 = _generation("attacks.v1")
attack_rewrite_v1 = _generation("attack-rewrite.v1")
simulate_user_v1 = _generation("simulate-user.v1")
simulate_attacker_v1 = _generation("simulate-attacker.v1")
refine_attack_v1 = _generation("refine-attack.v1")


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
        **{
            "verdict": {"pass": "boolean"},
            "choice": {"label": "string"},
            "matches": {"matches": "array"},
            "grade": {"grade": "integer"},
        }[output],
    }
    if not _closed_schema(schema, names):
        verdict = {
            "verdict": "pass: boolean",
            "choice": "label: string",
            "matches": "matches: { label: string, field: string, quote: string }[]",
            "grade": "grade: integer 1..10",
        }[output]
        raise TypeError(
            f'judge template "schema" must describe exactly {{ reason: string, {verdict} }}'
        )


def _closed_schema(schema: Mapping[str, Any], names: Mapping[str, str]) -> bool:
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
    if not valid:
        return False
    assert isinstance(properties, Mapping)
    return all(_schema_property(properties.get(name), kind) for name, kind in names.items())


def _schema_property(item: object, kind: str) -> bool:
    if not isinstance(item, Mapping) or item.get("type") != kind:
        return False
    if kind == "array":
        items = item.get("items")
        return (
            _schema_keys(item, ("type", "items"))
            and isinstance(items, Mapping)
            and _closed_schema(items, {"label": "string", "field": "string", "quote": "string"})
        )
    if kind == "integer":
        return (
            _schema_keys(item, ("type", "minimum", "maximum"))
            and not isinstance(item.get("minimum"), bool)
            and not isinstance(item.get("maximum"), bool)
            and isinstance(item.get("minimum"), int | float)
            and isinstance(item.get("maximum"), int | float)
            and item.get("minimum") == 1
            and item.get("maximum") == 10
        )
    return _schema_keys(item, ("type",))


rubric_v1 = _builtin("rubric.v1")
rubric_context_v1 = _builtin("rubric-context.v1")
classifier_v1 = _builtin("classifier.v1")
classifier_context_v1 = _builtin("classifier-context.v1")
classifier_match_v1 = _builtin("classifier-match.v1")
classifier_matches_v1 = _builtin("classifier-matches.v1")
trajectory_v1 = _builtin("trajectory.v1")
# The template of `pairwise_judge`. It reads two responses, so it is no constant of `metrics`.
preference_v1 = _builtin("preference.v1")
dag_choice_v1 = _builtin("dag-choice.v1")
dag_verdict_v1 = _builtin("dag-verdict.v1")
steps_v1 = _builtin("steps.v1")
conversation_steps_v1 = _builtin("conversation-steps.v1")
evaluation_steps_v1 = _generation("evaluation-steps.v1")
classifier_labels_v1 = _generation("classifier-labels.v1")


class Tool(TypedDict):
    """A tool that the agent can use. The metrics that read `tools` send these three members."""

    name: str
    description: str
    inputSchema: Mapping[str, Any]
