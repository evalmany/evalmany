"""Creation-time validation and immutable settings for judge factories."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any

from trialkit.core import EvalCase
from trialkit.core.util import describe_value, trim_text

from ._model import ModelClient
from ._reply import check_temperature, is_model_client
from ._templates import JudgeTemplate, check_label, has_placeholder


@dataclass(frozen=True, slots=True, kw_only=True)
class Options:
    judge: str
    name: str
    model: ModelClient
    rubric: str
    template: JudgeTemplate
    input: Callable[[Any], str | None] | None = None
    output: Callable[[Any], str | None] | None = None
    context: Callable[[EvalCase[Any, Any], Any], str | None] | None = None
    expected: str | Callable[[Any], str | None] | None = None
    temperature: float | None = None
    choices: Mapping[str, float] | None = None
    pass_label: Callable[[str], bool] | None = None


def check_options(options: Options) -> None:
    name = options.judge
    if not isinstance(options.rubric, str) or not trim_text(options.rubric):
        raise TypeError(
            f"{name}: rubric must be a non-empty string, got {describe_value(options.rubric)}"
        )
    if not isinstance(options.name, str) or not options.name:
        raise TypeError(
            f"{name}: name must be a non-empty string, got {describe_value(options.name)}"
        )
    if not is_model_client(options.model):
        raise TypeError(f"{name}: model must be a ModelClient")
    for key in ("input", "output", "context", "pass_label"):
        value = getattr(options, key)
        if value is not None and not callable(value):
            raise TypeError(f"{name}: {key} must be a function, got {describe_value(value)}")
    if (
        options.expected is not None
        and not isinstance(options.expected, str)
        and not callable(options.expected)
    ):
        raise TypeError(f"{name}: expected must be a string or a function")
    check_temperature(name, options.temperature)


def check_contract(options: Options, template: JudgeTemplate) -> None:
    name = options.judge
    version = f"{template.id}@{template.version}"
    kind = "verdict" if options.choices is None else "choice"
    if template.output != kind:
        raise TypeError(
            f'{name}: template {version} has output "{template.output}", but {name} needs "{kind}"'
        )
    context = has_placeholder(template, "context")
    if name == "trajectory_judge" and context:
        raise TypeError(
            f"{name}: template {version} has {{{{context}}}}, "
            "but this judge does not accept a context option. "
            "Use a verdict template without {{context}}, for example trajectory_v1"
        )
    if context != (options.context is not None):
        raise TypeError(
            f"{name}: template {version} and context option must both have {{{{context}}}}"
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


def resolve_pass_by_label(options: Options) -> dict[str, bool] | None:
    """Ask `pass_label` about every label once. Without it, a label passes at a score of 0.5."""
    if options.choices is None:
        return None
    passed: dict[str, bool] = {}
    for label, score in options.choices.items():
        value = options.pass_label(label) if options.pass_label is not None else score >= 0.5
        if not isinstance(value, bool):
            raise TypeError(
                "classifier_judge: pass_label must return a boolean for label "
                f"{describe_value(label)}, got {describe_value(value)}"
            )
        passed[label] = value
    return passed
