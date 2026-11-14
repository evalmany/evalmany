"""`metric_judge`: one judge for the metric templates, with the evidence of the metric."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any

from trialkit.core import EvalCase, Scorer, Span
from trialkit.core.util import describe_value

from ._evidence import EVIDENCE_RULE, read_evidence, reference_needed
from ._judge import Setup, judge_scorer
from ._judge_options import (
    check_function,
    check_model,
    check_name,
    check_rubric,
    choices_text,
    resolve_pass_by_label,
)
from ._model import ModelClient
from ._reply import check_temperature
from ._templates import JudgeTemplate, Metric, load_template, render

_JUDGE = "metric_judge"
_NO_RUBRIC = "(none)"


def _read_metric(metric: object) -> tuple[JudgeTemplate, tuple[str, ...]]:
    """The template of a metric and its evidence fields."""
    if not isinstance(metric, Metric):
        raise TypeError(
            f"{_JUDGE}: metric must be a Metric (for example faithfulness_v2), "
            f"got {describe_value(metric)}"
        )
    template = load_template(metric.template)
    if template.evidence is None:
        raise TypeError(
            f"{_JUDGE}: template {template.id}@{template.version} is not a metric template: "
            "it declares no evidence"
        )
    return template, tuple(template.evidence)


def _check_rubric(template: JudgeTemplate, rubric: str | None) -> None:
    if rubric is not None:
        check_rubric(_JUDGE, rubric)
    elif template.rubric == "required":
        raise TypeError(f"{_JUDGE}: {template.id}@{template.version} requires a rubric")


def _check_pass_label(template: JudgeTemplate, pass_label: object) -> None:
    if pass_label is not None and template.choices is None:
        raise TypeError(
            f"{_JUDGE}: template {template.id}@{template.version} has no labels, "
            "so the pass_label option has no effect"
        )


def _renderer(
    template: JudgeTemplate,
    fields: tuple[str, ...],
    evidence: Callable[[EvalCase[Any, Any], Any], Mapping[str, object]] | None,
    rubric: str | None,
) -> Callable[[EvalCase[Any, Any], Any, Sequence[Span]], tuple[str, str]]:
    """The prompt of a case: the text of each evidence field, the rubric and the labels."""
    version = f"{template.id}@{template.version}"
    needs_reference = "reference" in fields
    fixed = {"rubric": _NO_RUBRIC if rubric is None else rubric}
    if template.choices is not None:
        fixed["choices"] = choices_text(template.choices)

    def prompt(case: EvalCase[Any, Any], output: Any, spans: Sequence[Span]) -> tuple[str, str]:
        source: object = output
        if evidence is not None:
            if needs_reference and case.expected is None:
                raise reference_needed(version, case.id)
            source = evidence(case, output)
        return render(template, {**fixed, **read_evidence(version, fields, source, case.id, spans)})

    return prompt


def metric_judge(  # noqa: PLR0913 - documented options
    metric: Metric[Any],
    *,
    model: ModelClient,
    evidence: Callable[[EvalCase[Any, Any], Any], Mapping[str, object]] | None = None,
    rubric: str | None = None,
    name: str | None = None,
    temperature: float | None = None,
    pass_label: Callable[[str], bool] | None = None,
) -> Scorer[Any, Any, Any]:
    """Grade one property of the evidence with a metric, such as `faithfulness_v2`.

    The metric fixes the evidence fields, how each is rendered and the reply. Without `evidence`,
    the task output is the evidence: a mapping with these fields. With `evidence(case, output)`,
    the mapping that it returns is the evidence. A field that is missing or of the wrong kind is
    misuse, before the model call; the `target` of a conversation metric is the one field that can
    be left out (or `None`), and then every assistant reply is graded. A metric of a process
    (`task_completion_v2`) also grades the spans that the trial recorded: they are not part of the
    evidence, and a trial without spans is misuse. `rubric` adds your constraints to the prompt, and
    a metric can require it (`instruction_following_v2`). `pass_label` is for a metric with labels.
    """
    template, fields = _read_metric(metric)
    if name is not None:
        check_name(_JUDGE, name)
    check_model(_JUDGE, model)
    check_function(_JUDGE, "evidence", evidence)
    check_function(_JUDGE, "pass_label", pass_label)
    check_temperature(_JUDGE, temperature)
    _check_rubric(template, rubric)
    _check_pass_label(template, pass_label)
    return judge_scorer(
        Setup(
            name=template.id if name is None else name,
            model=model,
            template=template,
            temperature=temperature,
            evidence_rule=EVIDENCE_RULE,
            choices=template.choices,
            pass_by_label=resolve_pass_by_label(_JUDGE, template.choices, pass_label),
            render=_renderer(template, fields, evidence, rubric),
        )
    )
