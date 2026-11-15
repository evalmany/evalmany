"""`metric_judge`: one judge for the metric templates, with the evidence of the metric."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import replace
from typing import Any

from trialkit.core import EvalCase, Scorer, Span
from trialkit.core.jsontext import utf16_order
from trialkit.core.util import describe_value, trim_text

from ._evidence import EVIDENCE_RULE, read_evidence, reference_needed
from ._judge import PromptSource, Setup, judge_scorer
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
from ._templates import (
    JudgeTemplate,
    Metric,
    load_template,
    placeholder_list,
    placeholder_problem,
    render,
)

_JUDGE = "metric_judge"
_NO_RUBRIC = "(none)"
# The keys of the `prompt` option, in the order that the judge checks them.
_PROMPT_PARTS = ("system", "user")
# What `prompt.get` gives for a key that is not there; a message shows it as `undefined`, as in
# TypeScript.
_MISSING: Any = object()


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


def _prompt_texts(where: str, prompt: object) -> dict[str, str]:
    """The `system` and `user` text of a prompt: a mapping with no other key, both nonblank."""
    if not isinstance(prompt, Mapping):
        raise TypeError(
            f"{where} must be an object with system and user, got {describe_value(prompt)}"
        )
    unknown = sorted(
        (key for key in prompt if key not in _PROMPT_PARTS), key=lambda key: utf16_order(str(key))
    )
    if unknown:
        raise TypeError(
            f"{where} must have only the keys system and user, "
            f"got the key {describe_value(unknown[0])}"
        )
    texts: dict[str, str] = {}
    for part in _PROMPT_PARTS:
        value = prompt.get(part, _MISSING)
        if not isinstance(value, str) or not trim_text(value):
            shown = "undefined" if value is _MISSING else describe_value(value)
            raise TypeError(f"{where}.{part} must be a nonblank string, got {shown}")
        texts[part] = value
    return texts


def _check_prompt(
    template: JudgeTemplate, fields: tuple[str, ...], prompt: object
) -> dict[str, str] | None:
    """The `system` and `user` text that replaces the template, or None when `prompt` is None.

    The first problem is a `TypeError` that names the metric: the prompt is a mapping with no other
    key than `system` and `user`, both are nonblank strings, and they have the placeholders that
    `load_template` asks of a metric template. The words are the same in TypeScript.
    """
    if prompt is None:
        return None
    where = f"{_JUDGE}: {template.id}@{template.version}: prompt"
    texts = _prompt_texts(where, prompt)
    for part in _PROMPT_PARTS:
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
    prompt: Mapping[str, str] | None = None,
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
    check_model(_JUDGE, model)
    check_function(_JUDGE, "evidence", evidence)
    check_function(_JUDGE, "pass_label", pass_label)
    check_temperature(_JUDGE, temperature)
    _check_rubric(template, rubric)
    texts = _check_prompt(template, fields, prompt)
    _check_pass_label(template, pass_label)
    used = template
    if texts is not None:
        used = replace(template, system=texts["system"], user=texts["user"])
    source: PromptSource = "built-in" if texts is None else "override"
    return judge_scorer(
        Setup(
            name=template.id if name is None else name,
            model=model,
            template=used,
            prompt_source=source,
            temperature=temperature,
            evidence_rule=EVIDENCE_RULE,
            choices=template.choices,
            pass_by_label=resolve_pass_by_label(_JUDGE, template.choices, pass_label),
            render=_renderer(used, fields, evidence, rubric),
        )
    )
