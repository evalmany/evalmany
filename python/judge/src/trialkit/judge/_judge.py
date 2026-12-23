"""The judge engine, and the rubric, classifier and trajectory judges that use it."""

from __future__ import annotations

import inspect
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, TypeGuard

from trialkit.core import (
    EvalCase,
    InfrastructureError,
    Scorer,
    ScoreValue,
    Span,
    TrialContext,
    scorer,
)
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value, sha256_hex, trim_text

from ._frozen import freeze
from ._judge_options import (
    Options,
    Pickers,
    check_contract,
    check_options,
    check_template_kind,
    choices_text,
    read_choices,
    resolve_pass_by_label,
)
from ._matches import MatchPrompt, match_score
from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest
from ._reply import fields_problem, read_object, reply_unreadable
from ._templates import (
    JudgeTemplate,
    classifier_context_v1,
    classifier_match_v1,
    classifier_matches_v1,
    classifier_v1,
    load_template,
    render,
    rubric_context_v1,
    rubric_v1,
    trajectory_v1,
)
from ._text import text_encoder_text
from ._text_response import ask_text_model
from ._trajectory import trajectory_text

# How the text of a non-string input or output comes about when the judge has no picker for it. The
# judge records it in its settings, so that a change of the rule shows in `settingsHash`.
_EVIDENCE = "canonical-json"

# Where the text of the prompt comes from: the template, or a `prompt` that the caller gave. A
# score records it as `promptSource`.
PromptSource = Literal["built-in", "override"]
PROMPT_SOURCES: tuple[PromptSource, ...] = ("built-in", "override")


def is_prompt_source(value: object) -> TypeGuard[PromptSource]:
    return value in PROMPT_SOURCES


def _fields(reply: ModelReply, names: tuple[str, str]) -> dict[str, Any]:
    data = read_object(reply.text, reply.json, "judge")
    problem = fields_problem(data, names)
    if problem is not None:
        raise reply_unreadable("judge", problem)
    if not isinstance(data["reason"], str):
        raise InfrastructureError(
            'judge reply unreadable: "reason" must be a string, got '
            f"{describe_value(data['reason'])}"
        )
    return data


def read_choice(reply: ModelReply, choices: Mapping[str, object]) -> tuple[str, str]:
    """The label and the reason of a strict `{ reason, label }` reply.

    `choices` is keyed by the labels that the reply may name. Raises `InfrastructureError` for any
    other reply, and for a label that `choices` does not name.
    """
    data = _fields(reply, ("reason", "label"))
    label = data["label"]
    if not isinstance(label, str) or label not in choices:
        labels = ", ".join(describe_value(key) for key in choices)
        raise InfrastructureError(
            f'judge reply unreadable: "label" must be one of {labels}, got {describe_value(label)}'
        )
    return label, data["reason"]


def _read(
    reply: ModelReply,
    choices: Mapping[str, float] | None,
    pass_by_label: Mapping[str, bool] | None,
) -> tuple[float, bool, str, str | None]:
    if choices is None:
        data = _fields(reply, ("reason", "pass"))
        passed = data["pass"]
        if not isinstance(passed, bool):
            raise InfrastructureError(
                f'judge reply unreadable: "pass" must be a boolean, got {describe_value(passed)}'
            )
        return int(passed), passed, data["reason"], None
    label, reason = read_choice(reply, choices)
    value = choices[label]
    passed = pass_by_label[label] if pass_by_label is not None else value >= 0.5
    return value, passed, reason, label


def _default_text(name: str, key: str, value: Any, case_id: str) -> str:
    if isinstance(value, str):
        return value
    try:
        if value is None:
            raise TypeError("the value is absent")
        return canonical_json(value)
    except (ValueError, TypeError, RecursionError) as error:
        run_hint = (
            ", or in a test-form eval call eval_run() with a non-null input before scoring"
            if key == "input" and value is None
            else ""
        )
        raise misuse(
            TypeError(
                f"{name}: cannot render the {key} for case {case_id}; "
                f"add an explicit {key} picker{run_hint}"
            )
        ) from error


def _picked(name: str, key: str, value: Any, case_id: str) -> str:
    if value is None:
        raise misuse(TypeError(f"{name}: the {key} picker returned None for case {case_id}"))
    if not isinstance(value, str):
        raise misuse(
            TypeError(
                f"{name}: the {key} picker must return a string for case {case_id}, "
                f"got {describe_value(value)}"
            )
        )
    return value


def _reference(options: Pickers, template: JudgeTemplate, case: EvalCase[Any, Any]) -> str | None:
    reference = options.expected
    if callable(reference):
        value = (
            _picked(options.judge, "expected", reference(case.expected), case.id)
            if case.expected is not None
            else None
        )
    elif reference is None:
        value = (
            case.expected
            if options.expected_labels is None and isinstance(case.expected, str)
            else None
        )
    else:
        value = reference
    if "expected" in template.requires and (value is None or not trim_text(value)):
        raise misuse(
            TypeError(
                f"{options.judge}: template {template.id}@{template.version} "
                f"requires a nonblank expected reference for case {case.id}"
            )
        )
    return value


def evidence(
    options: Pickers, template: JudgeTemplate, case: EvalCase[Any, Any], raw: Any
) -> dict[str, str]:
    """Select the same evidence for text and decision grading."""
    reference = _reference(options, template, case)
    values: dict[str, str] = {}
    if reference is not None:
        values["expected"] = reference
    elif template.output != "matches":
        values["expected"] = "(none)"
    for key, value, picker in (
        ("input", case.input, options.input),
        ("output", raw, options.output),
    ):
        values[key] = (
            _picked(options.judge, key, picker(value), case.id)
            if picker is not None
            else _default_text(options.judge, key, value, case.id)
        )
    if options.context is not None:
        values["context"] = _picked(options.judge, "context", options.context(case, raw), case.id)
    return values


def _prompt(
    options: Options, template: JudgeTemplate, case: EvalCase[Any, Any], raw: Any
) -> tuple[str, str]:
    values = {"rubric": options.rubric, **evidence(options, template, case, raw)}
    if options.choices is not None:
        values["choices"] = choices_text(options.choices)
    return render(template, values)


def _judge_prompt(
    options: Options, template: JudgeTemplate, case: EvalCase[Any, Any], raw: Any
) -> tuple[str, str] | MatchPrompt:
    if options.match is None:
        return _prompt(options, template, case, raw)
    assert options.choices is not None
    # Only the selected fields, not the tags or absent-field markers, can support a quote.
    fields = evidence(options, template, case, raw)
    values = {
        "rubric": options.rubric,
        "choices": choices_text(options.choices),
        "expected": "(none)",
        "context": "(none)",
        **fields,
    }
    return MatchPrompt(render(template, values), options.match, fields)


@dataclass(frozen=True, slots=True, kw_only=True)
class Setup:
    """What a judge gives to `judge_scorer`: the model call and what the score records.

    Judges differ in the checks that they make when they are created and in how they make a
    prompt, so `judge_scorer` also takes a `render` function. `evidence_rule` names how the
    evidence text comes about, as `settings` records it. `choices` and `pass_by_label` are the
    labels of the score and whether each passes: the settings record them. `prompt_source` is
    `override` when the caller replaced the text of the template: the score records it, and
    `settingsHash` does not hash the field itself. `promptHash` covers only the system text, so for
    an override the settings hold `userTemplateHash`, the hash of the user text, and
    `settingsHash` covers that.
    """

    name: str
    model: ModelClient
    template: JudgeTemplate
    prompt_source: PromptSource
    temperature: float | None
    evidence_rule: str
    choices: Mapping[str, float] | None
    pass_by_label: Mapping[str, bool] | None
    expected_labels: Callable[[Any], str | Sequence[str]] | None = None
    expected_labels_prefix: str = ""


def _settings(setup: Setup) -> dict[str, Any]:
    settings: dict[str, Any] = {"temperature": setup.temperature, "evidence": setup.evidence_rule}
    if setup.choices is not None:
        settings["choices"] = dict(setup.choices)
        if setup.expected_labels is None:
            settings["passByLabel"] = setup.pass_by_label
        else:
            settings["expectedLabels"] = True
    if setup.prompt_source == "override":
        # `promptHash` covers the system prompt only, and a built-in template fixes its user text.
        # An override can change `user` alone, so the settings hold the hash of that text: two
        # overrides that differ in `user` alone have another `settingsHash`.
        settings["userTemplateHash"] = "sha256:" + sha256_hex(setup.template.user)
    return freeze(settings)


async def ask_judge(setup: Setup, system: str, user: str, ctx: TrialContext) -> ModelReply:
    """One model call of a judge. The usage of the reply is counted before the caller reads it:
    an unreadable reply cost tokens too.
    """
    return await ask_text_model(
        setup.model,
        ModelRequest(
            messages=(ModelMessage("system", system), ModelMessage("user", user)),
            json_schema={"name": setup.template.id, "schema": setup.template.schema},
            temperature=setup.temperature,
        ),
        ctx,
        "judge",
    )


def recorder(
    setup: Setup, extra_settings: Mapping[str, object] | None = None
) -> Callable[[str, str], dict[str, Any]]:
    """The `judge` record of a score, made by `record(reply_model, system)`.

    The keys are in the order of the TypeScript record: the model and the prompt, then the
    settings, then their hash. The settings and their hash are the same for every score of a judge.
    A judge grades many cases with one system prompt, so the hash of the last one is kept.
    """
    settings = freeze({**_settings(setup), **(extra_settings or {})})
    settings_hash = "sha256:" + sha256_hex(canonical_json(settings))
    version = f"{setup.template.id}@{setup.template.version}"
    last_system: str | None = None
    last_hash = ""

    def record(reply_model: str, system: str) -> dict[str, Any]:
        nonlocal last_system, last_hash
        if system != last_system:
            last_hash = "sha256:" + sha256_hex(text_encoder_text(system))
            last_system = system
        return {
            "model": setup.model.id,
            "replyModel": reply_model,
            "template": version,
            "promptHash": last_hash,
            "promptSource": setup.prompt_source,
            **settings,
            "settingsHash": settings_hash,
        }

    return record


def _expected_labels(
    prefix: str,
    choices: Mapping[str, float] | None,
    picker: Callable[[Any], str | Sequence[str]] | None,
    case: EvalCase[Any, Any],
    *,
    allow_empty: bool = False,
) -> list[str] | None:
    if picker is None:
        return None
    if case.expected is None:
        raise misuse(
            TypeError(
                f"{prefix}: expected_labels needs an expected value for case "
                f"{case.id}; the value is missing"
            )
        )
    result: object = picker(case.expected)
    if isinstance(result, str):
        labels: Sequence[object] = [result]
    elif isinstance(result, Sequence) and not isinstance(result, bytes | bytearray):
        labels = result
        if not labels and allow_empty:
            return []
    else:
        labels = []
    choices = choices or {}
    if not labels or any(not isinstance(label, str) or label not in choices for label in labels):
        allowed = ", ".join(describe_value(label) for label in choices)
        array = "an array" if allow_empty else "a nonempty array"
        raise misuse(
            TypeError(
                f"{prefix}: expected_labels must return a label of {allowed} or {array} "
                f"of them for case {case.id}, got {describe_value(result)}"
            )
        )
    selected = set(labels)
    return [label for label in choices if label in selected]


def judge_scorer(
    setup: Setup,
    render: Callable[[EvalCase[Any, Any], Any, Sequence[Span]], tuple[str, str] | MatchPrompt],
) -> Scorer[Any, Any, Any]:
    """The scorer of every judge: make the prompt, ask the model, read the reply strictly.

    `render` makes the system and user text of one case from the case, the task output and the
    spans that the trial recorded.
    """
    record = recorder(setup)

    @scorer(name=setup.name, version=f"{setup.template.id}@{setup.template.version}:reply")
    async def evaluate(case: EvalCase[Any, Any], raw: Any, ctx: TrialContext) -> ScoreValue:
        expected_labels = _expected_labels(
            setup.expected_labels_prefix,
            setup.choices,
            setup.expected_labels,
            case,
            allow_empty=setup.template.output == "matches",
        )
        prompt = render(case, raw, ctx.spans)
        system, user = prompt.messages if isinstance(prompt, MatchPrompt) else prompt
        reply = await ask_judge(setup, system, user, ctx)
        if isinstance(prompt, MatchPrompt):
            assert setup.choices is not None
            score = match_score(
                _fields(reply, ("reason", "matches")),
                prompt,
                setup.choices,
                setup.pass_by_label,
                expected_labels,
            )
            score.data["judge"] = record(reply.model, system)
            return score
        value, passed, reason, label = _read(reply, setup.choices, setup.pass_by_label)
        data: dict[str, Any] = {"judge": record(reply.model, system)}
        if label is not None:
            data["label"] = label
        if expected_labels is not None:
            data["expectedLabels"] = expected_labels
            passed = label in expected_labels
        return ScoreValue(value, passed, reason, data)

    return evaluate


def _make(options: Options) -> Scorer[Any, Any, Any]:
    template = load_template(options.template)
    check_template_kind(options, template)
    check_options(options)
    check_contract(options, template)
    return judge_scorer(
        Setup(
            name=options.name,
            model=options.model,
            template=template,
            prompt_source="built-in",
            temperature=options.temperature,
            evidence_rule=_EVIDENCE,
            choices=options.choices,
            pass_by_label=(
                resolve_pass_by_label(options.judge, options.choices, options.pass_label)
                if options.expected_labels is None
                else None
            ),
            expected_labels=options.expected_labels,
            expected_labels_prefix=f"{options.judge}: {template.id}@{template.version}",
        ),
        lambda case, raw, _spans: _judge_prompt(options, template, case, raw),
    )


def rubric_judge(  # noqa: PLR0913 - documented options
    *,
    model: ModelClient,
    rubric: str,
    name: str = "rubric",
    template: JudgeTemplate | None = None,
    input: Callable[[Any], str | None] | None = None,
    output: Callable[[Any], str | None] | None = None,
    context: Callable[[EvalCase[Any, Any], Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    temperature: float | None = None,
) -> Scorer[Any, Any, Any]:
    """Make a pass/fail scorer for a rubric.

    Use `rubric_v1` by default and `rubric_context_v1` when `context` is supplied, unless
    `template` is explicit. Unreadable replies and failed model calls are infrastructure errors.
    See python/judge/README.md for the common picker and default rules.
    """
    selected = (
        (rubric_context_v1 if context is not None else rubric_v1) if template is None else template
    )
    return _make(
        Options(
            judge="rubric_judge",
            name=name,
            model=model,
            rubric=rubric,
            template=selected,
            input=input,
            output=output,
            context=context,
            expected=expected,
            temperature=temperature,
        )
    )


def trajectory_judge(  # noqa: PLR0913 - documented options
    *,
    model: ModelClient,
    rubric: str,
    name: str = "trajectory",
    template: JudgeTemplate | None = None,
    input: Callable[[Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    temperature: float | None = None,
) -> Scorer[Any, Any, Any]:
    """Grade the ordered recorded trajectory through the strict rubric verdict pipeline."""
    judge = _make(
        Options(
            judge="trajectory_judge",
            name=name,
            model=model,
            rubric=rubric,
            template=trajectory_v1 if template is None else template,
            input=input,
            expected=expected,
            temperature=temperature,
        )
    )

    @scorer(name=judge.name, version=judge.version)
    async def evaluate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        result = judge.score(case, trajectory_text(name, ctx.spans), ctx)
        return await result if inspect.isawaitable(result) else result

    return evaluate


def classifier_judge(  # noqa: PLR0913 - documented options
    *,
    model: ModelClient,
    rubric: str,
    choices: Mapping[str, float],
    match: Literal["one", "all"] | None = None,
    name: str = "classifier",
    template: JudgeTemplate | None = None,
    input: Callable[[Any], str | None] | None = None,
    output: Callable[[Any], str | None] | None = None,
    context: Callable[[EvalCase[Any, Any], Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    temperature: float | None = None,
    pass_label: Callable[[str], bool] | None = None,
    expected_labels: Callable[[Any], str | Sequence[str]] | None = None,
) -> Scorer[Any, Any, Any]:
    """Pick one label by default. With `match`, cite at most one or all supported labels.

    The lowest selected score wins, or zero for no match. `expected_labels` replaces the pass
    rule, not the value. With `match="all"`, require the exact set; `[]` expects no match.
    """
    if match is not None:
        if match not in ("one", "all"):
            raise TypeError(
                f'classifier_judge: match must be "one" or "all", got {describe_value(match)}'
            )
        if template is not None:
            raise TypeError(
                f'classifier_judge: match "{match}" selects its own prompt; omit template'
            )
        selected = classifier_match_v1 if match == "one" else classifier_matches_v1
    elif template is not None:
        selected = template
    else:
        selected = classifier_context_v1 if context is not None else classifier_v1
    return _make(
        Options(
            judge="classifier_judge",
            name=name,
            model=model,
            rubric=rubric,
            template=selected,
            input=input,
            output=output,
            context=context,
            expected=expected,
            temperature=temperature,
            choices=read_choices(choices),
            match=match,
            pass_label=pass_label,
            expected_labels=expected_labels,
        )
    )
