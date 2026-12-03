"""`metric_judge`: one judge for the metric templates, with the evidence of the metric."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from typing import Any, cast

from trialkit.core import DecisionClient, EvalCase, Scorer, Span
from trialkit.core.util import describe_value

from ._evidence import EVIDENCE_RULE, EvidenceSelector, prepare_evidence, render_evidence
from ._judge import PromptSource, Setup, judge_scorer
from ._judge_options import (
    check_function,
    check_model,
    check_name,
    check_rubric,
    choices_text,
    resolve_pass_by_label,
)
from ._metric_decision import metric_decision, prepare_metric_decision
from ._metric_hybrid import HybridOptions, metric_hybrid
from ._model import ModelClient
from ._reply import check_temperature
from ._templates import (
    PROMPT_PARTS,
    JudgeTemplate,
    Metric,
    compares_two_responses,
    load_template,
    placeholder_list,
    placeholder_problem,
    prompt_texts,
    render,
    use_pairwise,
)

_JUDGE = "metric_judge"
_NO_RUBRIC = "(none)"


def _read_metric(metric: object) -> tuple[JudgeTemplate, tuple[str, ...]]:
    """The template of a metric and its evidence fields."""
    if not isinstance(metric, Metric):
        raise TypeError(
            f"{_JUDGE}: metric must be a Metric (for example faithfulness_v1), "
            f"got {describe_value(metric)}"
        )
    template = load_template(metric.template)
    if template.evidence is None:
        raise TypeError(
            f"{_JUDGE}: template {template.id}@{template.version} is not a metric template: "
            "it declares no evidence"
        )
    if compares_two_responses(template):
        raise use_pairwise(_JUDGE, template)
    if template.output == "grade":
        raise TypeError(
            f'{_JUDGE}: template {template.id}@{template.version} has output "grade", '
            f'but {_JUDGE} needs "verdict" or "choice"'
        )
    return template, tuple(template.evidence)


def _check_rubric(template: JudgeTemplate, rubric: str | None) -> None:
    if rubric is not None:
        check_rubric(_JUDGE, rubric)
    elif template.rubric == "required":
        raise TypeError(f"{_JUDGE}: {template.id}@{template.version} requires a rubric")


def _check_prompt(
    template: JudgeTemplate, fields: tuple[str, ...], prompt: object
) -> dict[str, str] | None:
    """The `system` and `user` text that replaces the template, or None when `prompt` is None.

    The first problem is a `TypeError` that names the metric: the prompt is a mapping that
    `prompt_texts` accepts, and its `system` and `user` have the placeholders that `load_template`
    asks of a metric template. The words are the same in TypeScript.
    """
    if prompt is None:
        return None
    where = f"{_JUDGE}: {template.id}@{template.version}: prompt"
    if not isinstance(prompt, Mapping):
        raise TypeError(
            f"{where} must be an object with system and user, got {describe_value(prompt)}"
        )
    texts = prompt_texts(where, prompt)
    for part in PROMPT_PARTS:
        problem = placeholder_problem(texts[part], template.output, part, fields)
        if problem is None:
            continue
        if problem.kind == "missing":
            raise TypeError(f"{where}.{part} has no {{{{{problem.name}}}}} placeholder")
        raise TypeError(
            f"{where}.{part} has the unknown placeholder {{{{{problem.name}}}}}; "
            f"this metric knows {placeholder_list(problem.known)} in {part}"
        )
    return texts


def _check_pass_rules(template: JudgeTemplate, pass_label: object, expected_labels: object) -> None:
    for name, value in (("pass_label", pass_label), ("expected_labels", expected_labels)):
        if value is not None and template.choices is None:
            raise TypeError(
                f"{_JUDGE}: template {template.id}@{template.version} has no labels, "
                f"so the {name} option has no effect"
            )
    if pass_label is not None and expected_labels is not None:
        raise TypeError(f"{_JUDGE}: pass_label and expected_labels cannot be used together")
    if template.pass_rule == "required" and pass_label is None and expected_labels is None:
        raise TypeError(
            f"{_JUDGE}: {template.id}@{template.version} needs pass_label or expected_labels: "
            "its labels name a behavior, not a result"
        )


def _renderer(
    template: JudgeTemplate,
    select: EvidenceSelector,
    rubric: str | None,
) -> Callable[[EvalCase[Any, Any], Any, Sequence[Span]], tuple[str, str]]:
    """The prompt of a case: the text of each evidence field, the rubric and the labels."""
    fixed = {"rubric": _NO_RUBRIC if rubric is None else rubric}
    if template.choices is not None:
        fixed["choices"] = choices_text(template.choices)

    def prompt(case: EvalCase[Any, Any], output: Any, spans: Sequence[Span]) -> tuple[str, str]:
        return render(template, {**fixed, **render_evidence(select(case, output, spans))})

    return prompt


def metric_judge(  # noqa: PLR0913 - documented options
    metric: Metric[Any],
    *,
    model: ModelClient | None = None,
    decisions: DecisionClient | None = None,
    hybrid: HybridOptions | None = None,
    evidence: Callable[[EvalCase[Any, Any], Any], Mapping[str, object]] | None = None,
    rubric: str | None = None,
    name: str | None = None,
    temperature: float | None = None,
    pass_label: Callable[[str], bool] | None = None,
    expected_labels: Callable[[Any], str | Sequence[str]] | None = None,
    prompt: Mapping[str, str] | None = None,
) -> Scorer[Any, Any, Any]:
    """Grade one property of the evidence with a metric, such as `faithfulness_v1`.

    The metric fixes the evidence fields, how each is rendered and the reply. Without `evidence`,
    the task output is the evidence: a mapping with these fields. With `evidence(case, output)`,
    the mapping that it returns is the evidence. A field that is missing or of the wrong kind is
    misuse, before the model call; the `target` of a conversation metric is the one field that can
    be left out (or `None`), and then every assistant reply is graded. A metric of a process
    (`task_completion_v1`) also grades the spans that the trial recorded: they are not part of the
    evidence, and a trial without spans is misuse. `rubric` adds your constraints to the prompt.
    Some metrics require a rubric; see the metric options table in the package README.
    A label metric accepts `pass_label` or `expected_labels`, not both. The latter selects
    acceptable labels from each case's `expected`.
    A missing expected value or an invalid selection is misuse before the model call.

    `prompt` is a mapping with the keys `system` and `user`. It replaces the text of the template
    of the metric, and everything above stays. `system` needs `{{rubric}}` (and `{{choices}}` for a
    metric with labels), `user` needs the `{{field}}` of each evidence field of the metric, and no
    other placeholder may appear. Both texts must not be blank, and no other key is allowed. The
    judge refuses a prompt that breaks a rule when it is made. The score records
    `promptSource: "override"`, and `promptHash` is the hash of the system prompt that was sent.
    """
    template, fields = _read_metric(metric)
    if name is not None:
        check_name(_JUDGE, name)
    if hybrid is not None and (model is not None or decisions is not None):
        raise TypeError(f"{_JUDGE}: supply exactly one of model, decisions or hybrid")
    if model is not None and decisions is not None:
        raise TypeError(f"{_JUDGE}: model and decisions cannot be used together")
    if decisions is None and hybrid is None:
        check_model(_JUDGE, model)
    check_function(_JUDGE, "evidence", evidence)
    scorer_name = template.id if name is None else name
    prefix = f"{template.id}@{template.version}"
    select = prepare_evidence(prefix, fields, evidence)
    if hybrid is not None:
        unsupported = {
            "rubric": rubric,
            "prompt": prompt,
            "temperature": temperature,
            "pass_label": pass_label,
            "expected_labels": expected_labels,
        }
        for key, value in unsupported.items():
            if value is not None:
                raise TypeError(
                    f"{_JUDGE}: {prefix}: {key} is not available with hybrid, "
                    f"got {describe_value(value)}"
                )
        return metric_hybrid(template, scorer_name, hybrid, select)
    check_function(_JUDGE, "pass_label", pass_label)
    check_function(_JUDGE, "expected_labels", expected_labels)
    check_temperature(_JUDGE, temperature)
    if decisions is not None and (temperature is not None or prompt is not None):
        raise TypeError(f"{_JUDGE}: temperature and prompt are only available with model")
    _check_rubric(template, rubric)
    texts = _check_prompt(template, fields, prompt)
    _check_pass_rules(template, pass_label, expected_labels)
    selected_rubric = _NO_RUBRIC if rubric is None else rubric
    prepared = (
        prepare_metric_decision(
            template=template,
            name=scorer_name,
            client=decisions,
            rubric=selected_rubric,
            select=select,
        )
        if decisions is not None
        else None
    )
    pass_by_label = (
        resolve_pass_by_label(_JUDGE, template.choices, pass_label)
        if expected_labels is None
        else None
    )
    if prepared is not None:
        return metric_decision(
            prepared,
            template=template,
            rubric=selected_rubric,
            pass_by_label=pass_by_label,
            expected_labels=expected_labels,
        )
    used = template
    if texts is not None:
        used = replace(template, system=texts["system"], user=texts["user"])
    source: PromptSource = "built-in" if texts is None else "override"
    return judge_scorer(
        Setup(
            name=scorer_name,
            model=cast(ModelClient, model),
            template=used,
            prompt_source=source,
            temperature=temperature,
            evidence_rule=EVIDENCE_RULE,
            choices=template.choices,
            pass_by_label=pass_by_label,
            expected_labels=expected_labels,
            expected_labels_prefix=f"{_JUDGE}: {template.id}@{template.version}",
        ),
        _renderer(used, select, rubric),
    )
