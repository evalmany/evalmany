"""Creation-time validation, immutable settings and shared prompt text for judge factories."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal

from trialkit.core import EvalCase
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value, trim_text

from ._model import ModelClient
from ._reply import check_temperature, is_model_client
from ._templates import (
    JudgeTemplate,
    check_label,
    compares_two_responses,
    has_placeholder,
    use_pairwise,
)
from ._text import check_well_formed


@dataclass(frozen=True, slots=True, kw_only=True)
class Pickers:
    """Evidence selection, independent of the grading client."""

    judge: str
    input: Callable[[Any], str | None] | None = None
    output: Callable[[Any], str | None] | None = None
    context: Callable[[EvalCase[Any, Any], Any], str | None] | None = None
    expected: str | Callable[[Any], str | None] | None = None
    pass_label: Callable[[str], bool] | None = None
    expected_labels: Callable[[Any], str | Sequence[str]] | None = None


@dataclass(frozen=True, slots=True, kw_only=True)
class Options(Pickers):
    name: str
    model: ModelClient
    rubric: str
    template: JudgeTemplate
    temperature: float | None = None
    choices: Mapping[str, float] | None = None
    match: Literal["one", "all"] | None = None


def check_rubric(judge: str, rubric: object) -> None:
    if not isinstance(rubric, str) or not trim_text(rubric):
        raise TypeError(f"{judge}: rubric must be a non-empty string, got {describe_value(rubric)}")
    check_well_formed(f"{judge}: rubric", rubric)


def check_name(judge: str, name: object) -> None:
    if not isinstance(name, str) or not name:
        raise TypeError(f"{judge}: name must be a non-empty string, got {describe_value(name)}")
    check_well_formed(f"{judge}: name", name)


def check_model(judge: str, model: object) -> None:
    if not is_model_client(model):
        raise misuse(
            TypeError(
                f"{judge}: model must be a ModelClient (an id and a generate function), "
                f"got {describe_value(model)}"
            )
        )


def check_function(judge: str, option: str, value: object) -> None:
    """A picker or rule that is not `None` must be callable."""
    if value is not None and not callable(value):
        raise TypeError(f"{judge}: {option} must be a function, got {describe_value(value)}")


def choices_text(labels: Iterable[str]) -> str:
    """The labels as the system prompt lists them, one for each line."""
    return "\n".join(f"- {canonical_json(label)}" for label in labels)


def check_options(options: Options) -> None:
    name = options.judge
    check_rubric(name, options.rubric)
    check_name(name, options.name)
    check_model(name, options.model)
    check_pickers(options)
    check_temperature(name, options.temperature)


def check_pickers(options: Pickers) -> None:
    name = options.judge
    for key in ("input", "output", "context", "pass_label", "expected_labels"):
        check_function(name, key, getattr(options, key))
    if (
        options.expected is not None
        and not isinstance(options.expected, str)
        and not callable(options.expected)
    ):
        raise TypeError(f"{name}: expected must be a string or a function")
    if isinstance(options.expected, str):
        check_well_formed(f"{name}: expected", options.expected)


def check_template_kind(options: Options, template: JudgeTemplate) -> None:
    name = options.judge
    version = f"{template.id}@{template.version}"
    if compares_two_responses(template):
        raise use_pairwise(name, template)
    if template.evidence is not None:
        raise TypeError(f"{name}: template {version} is a metric template, so use metric_judge")
    kind = "verdict" if options.choices is None else "choice"
    if options.match is not None:
        kind = "matches"
    if template.output != kind:
        raise TypeError(
            f'{name}: template {version} has output "{template.output}", but {name} needs "{kind}"'
        )


def check_contract(options: Options, template: JudgeTemplate) -> None:
    name = options.judge
    version = f"{template.id}@{template.version}"
    context = has_placeholder(template, "context")
    if name == "trajectory_judge" and context:
        raise TypeError(
            f"{name}: template {version} has {{{{context}}}}, "
            "but this judge does not accept a context option. "
            "Use a verdict template without {{context}}, for example trajectory_v1"
        )
    if options.context is not None and not context:
        raise TypeError(
            f"{name}: template {version} has no {{{{context}}}} placeholder, "
            "so the context option has no effect. Use a template with {{context}}, "
            "for example rubric_context_v1 or classifier_context_v1"
        )
    if options.context is None and context and options.match is None:
        raise TypeError(
            f"{name}: template {version} has {{{{context}}}}, so set the context option"
        )
    if options.expected is not None and not has_placeholder(template, "expected"):
        raise TypeError(
            f"{name}: template {version} has no {{{{expected}}}} placeholder, "
            "so the expected option has no effect"
        )
    if (
        "expected" in template.requires
        and isinstance(options.expected, str)
        and not trim_text(options.expected)
    ):
        raise TypeError(f"{name}: template {version} requires a nonblank expected reference")
    if template.labels and tuple(options.choices or ()) != tuple(template.labels):
        raise TypeError(
            f"{name}: template {version} requires labels "
            f"{describe_value(list(template.labels))} in that order"
        )
    if options.pass_label is not None and options.expected_labels is not None:
        raise TypeError(f"{name}: pass_label and expected_labels cannot be used together")


def read_choices(choices: Mapping[str, float]) -> dict[str, float]:
    if not isinstance(choices, Mapping) or not choices:
        raise TypeError("classifier_judge: choices needs at least one label")
    scores: dict[str, float] = {}
    for label, value in choices.items():
        check_label("classifier_judge", label)
        if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 1:
            raise ValueError(
                f"classifier_judge: the score of {describe_value(label)} must be from 0 to 1, "
                f"got {describe_value(value)}"
            )
        scores[label] = value
    return scores


def resolve_pass_by_label(
    judge: str, choices: Mapping[str, float] | None, pass_label: Callable[[Any], bool] | None
) -> dict[str, bool] | None:
    """Ask `pass_label` about every label once. Without it, a label passes at a score of 0.5."""
    if choices is None:
        return None
    passed: dict[str, bool] = {}
    for label, score in choices.items():
        value = pass_label(label) if pass_label is not None else score >= 0.5
        if not isinstance(value, bool):
            raise TypeError(
                f"{judge}: pass_label must return a boolean for label "
                f"{describe_value(label)}, got {describe_value(value)}"
            )
        passed[label] = value
    return passed
