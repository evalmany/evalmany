"""The checks that run before a run starts: the options and the definition.

`start_run` and `create_suite` make the same checks, so a wrong option or definition raises the same
error from both. `create_suite` makes them when a test module is collected: a wrong definition then
fails there, and not in every one of its tests. Every function here sets `__tracebackhide__`, so a
runner such as pytest shows the line of your code that made the call, not these frames.
"""

from __future__ import annotations

import inspect
import json
import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from functools import partial
from types import MappingProxyType, MemberDescriptorType
from typing import Any, Literal, NamedTuple, TypeGuard, cast

from trialkit.core._checks import MeanBuilder, RateBuilder, fixed_trials_label
from trialkit.core._definitions import (
    CasePredicate,
    Dataset,
    EvalCase,
    EvalDefinition,
    InputlessDataset,
    PartialChecks,
    Scorer,
    SetCheck,
    Task,
    pin_scorer,
)
from trialkit.core._events import Reporter
from trialkit.core._hashing import config_hash, dataset_digest
from trialkit.core._jsontext import (
    CONFIG_LEVELS,
    describe_value,
    exceeds_doubles,
    json_kind,
    json_text,
    snapshot_json,
    whole_number,
)
from trialkit.core._policy import TrialPolicy, resolve_policy
from trialkit.core._redaction import Redact
from trialkit.core._sampling import MAX_SAMPLE_CASES, SampleOptions, select_cases
from trialkit.core._util import (
    canonical_json,
    error_message,
    is_plain_object,
    require_plain_function,
    require_real_timers,
)

# The longest delay that a timer takes in JavaScript. Python takes more, but one limit keeps the two
# languages the same.
MAX_TIMER_MS = 2**31 - 1
DEFAULT_TRIAL_TIMEOUT_MS = 120_000

# What `getattr` gives for an attribute that is not there, as `undefined` is in JavaScript. A
# message shows it as `undefined`, so that it is the same text in both languages.
_MISSING: Any = object()
_CASE_FIELDS = ("id", "input", "expected", "tags", "metadata", "skip", "xfail")

# The options of a run, with the default that each entry point shows in its signature. `None`
# stands for "not given": `resolve_options` turns it into the value that the option has then
# (`labels` becomes `{}`), as `undefined` does in TypeScript. Python needs a keyword for each option
# in each entry point (`start_run`, `run_eval`, `create_suite`, `eval_settings`, and `describe_eval`
# and `eval_suite` of `trialkit.pytest`), so tests compare each signature with this table
# (`test_run_options.py`). A new option goes here first.
RUN_OPTIONS: Mapping[str, object] = MappingProxyType(
    {
        "reporters": (),
        "redact": None,
        "trial_timeout_ms": DEFAULT_TRIAL_TIMEOUT_MS,
        "run_timeout_ms": None,
        "max_errors": None,
        "labels": None,
        "config": None,
        "filter": None,
        "sample": None,
        "partial_checks": "skip",
        "token_budget": None,
    }
)


@dataclass(frozen=True, slots=True)
class RunOptions:
    """The options of a run after the checks: `None` has become the default, and a whole `float`
    such as `60000.0` has become an `int`."""

    reporters: tuple[Reporter, ...]
    redact: Redact | None
    trial_timeout_ms: int
    run_timeout_ms: int | None
    max_errors: int | None
    labels: dict[str, str]
    # The owned wire config and its canonical digest, or `None` when no config was given.
    config: tuple[dict[str, Any], str] | None
    filter: CasePredicate | None
    sample: SampleOptions | None
    partial_checks: PartialChecks
    token_budget: int | None


@dataclass(frozen=True, slots=True)
class CheckedDefinition:
    """A definition that passed every check, with what the checks found out about it."""

    name: str
    task: Task[Any, Any]
    scorers: tuple[Scorer[Any, Any, Any], ...]
    checks: tuple[SetCheck, ...]
    dataset: Dataset[Any, Any]
    by_id: Mapping[str, EvalCase[Any, Any]]
    case_types: Mapping[str, type[EvalCase[Any, Any]]]
    # The policy with every default filled in and every number an `int`.
    policy: TrialPolicy
    # The hash of the dataset: `sha256:<hex>`.
    digest: str
    # The id that the run records for the dataset: its `id`, or else the name of the eval.
    dataset_id: str
    # `True` when the task takes `(input, ctx)`, `False` when it takes `(input)`.
    task_takes_context: bool
    # The cases that the run keeps: `sample` has taken out the others. They are the cases of the
    # dataset when no `sample` is set.
    selected: Sequence[EvalCase[Any, Any]]
    selected_by_id: Mapping[str, EvalCase[Any, Any]]
    expected_snapshot: dict[str, Any] | None = None

    @property
    def cases(self) -> Sequence[EvalCase[Any, Any]]:
        return self.dataset.cases

    def case_view(self, case: EvalCase[Any, Any], *, input: Any = _MISSING) -> EvalCase[Any, Any]:
        """Give a callback a fresh case without lending it a registered row."""
        kind = self.case_types.get(case.id)
        value = case.input if input is _MISSING else input
        if kind is None:
            return EvalCase(
                case.id, value, case.expected, case.tags, case.metadata, case.skip, case.xfail
            )
        view = object.__new__(kind)
        for field in _CASE_FIELDS:
            object.__setattr__(view, field, value if field == "input" else getattr(case, field))
        return view


def resolve_options(  # noqa: PLR0913 - one keyword for each option of `start_run`, so no caller can forget one
    *,
    reporters: object,
    redact: object,
    trial_timeout_ms: object,
    run_timeout_ms: object,
    max_errors: object,
    labels: object,
    config: object,
    filter: object,
    sample: object,
    partial_checks: object,
    token_budget: object,
) -> RunOptions:
    """Checks the options of `start_run` and gives each one its value.

    An option that is `None` has its default, as `undefined` has in TypeScript. Raises a
    `TypeError` for an option of the wrong kind, and a `ValueError` for a number or a word that is
    out of range.
    """
    __tracebackhide__ = True
    require_real_timers()
    return RunOptions(
        reporters=check_reporters(reporters),
        redact=_redact(redact),
        trial_timeout_ms=_timeout_ms(trial_timeout_ms, "trial_timeout_ms")
        if trial_timeout_ms is not None
        else DEFAULT_TRIAL_TIMEOUT_MS,
        run_timeout_ms=_timeout_ms(run_timeout_ms, "run_timeout_ms")
        if run_timeout_ms is not None
        else None,
        max_errors=_positive_count(max_errors, "max_errors"),
        labels=snapshot_labels(labels),
        config=snapshot_config(config),
        filter=_filter(filter),
        sample=snapshot_sample(sample),
        partial_checks=_partial_checks(partial_checks),
        token_budget=_token_budget(token_budget),
    )


def resolve_concurrency(concurrency: object) -> int | float:
    """The number of cases that run at the same time: 1 for `None`, `math.inf`, or an `int` >= 1."""
    __tracebackhide__ = True
    if concurrency is None:
        return 1
    if isinstance(concurrency, float) and concurrency == math.inf:
        return math.inf
    count = whole_number(concurrency)
    if count is None or count < 1:
        raise ValueError(
            f"concurrency must be an integer >= 1 or math.inf, got {describe_value(concurrency)}"
        )
    return count


def check_definition(
    definition: object,
    *,
    case_paths: Sequence[str] | None = None,
    policy_defaults: TrialPolicy | None = None,
    sample: SampleOptions | None = None,
    snapshot_expected: bool = False,
) -> CheckedDefinition:
    """Checks the whole definition, hashes its dataset, and gives back what the run needs.

    `sample` is the checked option of the run (`resolve_options`): the result keeps the cases that
    it selects in `selected`, and the dataset and its hash stay whole.

    Raises a `TypeError` for a part of the wrong kind (a name that is not text, a task that is
    not callable, `scorers` that are not a list, a case that is not an `EvalCase`, an input that is
    not JSON, a duplicate id or name), and a `ValueError` for a policy value that is out of range
    and for a check over trials under early stop (`require_fixed_trials`). Each message names the
    part, for example `dataset.cases[2].input must be a JSON value: ...`.
    """
    __tracebackhide__ = True
    if not isinstance(definition, EvalDefinition):
        raise TypeError(f"definition must be an EvalDefinition, got {describe_value(definition)}")
    name, task = definition.name, definition.task
    require_text("name", name)
    task_takes_context = takes_context(task)
    scorers = _check_scorers(name, definition.scorers)
    checks = _check_checks(definition.checks)
    # The dataset comes before the policy, as in TypeScript: the first problem wins.
    registration = register_dataset(name, definition.dataset, case_paths)
    policy = resolve_policy(
        definition.trials,
        definition.verdict,
        definition.early_stop,
        definition.error_retries,
        policy_defaults,
    )
    require_fixed_trials(checks, policy)
    return check_cases(
        name,
        task,
        task_takes_context,
        scorers,
        checks,
        policy,
        definition.dataset,
        registration,
        case_paths=case_paths,
        sample=sample,
        snapshot_expected=snapshot_expected,
    )


def check_cases(  # noqa: PLR0913 - what a run needs of a checked eval: its parts and its cases
    name: str,
    task: Task[Any, Any],
    task_takes_context: bool,  # noqa: FBT001 - the answer of `takes_context`, passed on
    scorers: tuple[Scorer[Any, Any, Any], ...],
    checks: tuple[SetCheck, ...],
    policy: TrialPolicy,
    dataset: object,
    registration: Registration,
    *,
    case_paths: Sequence[str] | None = None,
    sample: SampleOptions | None = None,
    snapshot_expected: bool = False,
) -> CheckedDefinition:
    """Hashes the dataset of an eval whose parts are checked and registered (`register_dataset`),
    and gives back what the run needs. The test form calls it with no scorers: its trials make
    the scores.
    """
    __tracebackhide__ = True
    dataset_id, by_id, case_types = registration
    dataset_type = InputlessDataset if isinstance(dataset, InputlessDataset) else Dataset
    registered = dataset_type(cases=tuple(by_id.values()))
    expected_snapshot: dict[str, Any] | None = {} if snapshot_expected else None
    digest = dataset_digest(registered, case_paths, expected_snapshot=expected_snapshot)
    selected = select_cases(registered.cases, sample)
    return CheckedDefinition(
        name,
        task,
        scorers,
        checks,
        registered,
        by_id,
        case_types,
        policy,
        digest,
        dataset_id,
        task_takes_context,
        selected,
        by_id if selected is registered.cases else {case.id: case for case in selected},
        expected_snapshot,
    )


def check_eval(name: object, task: object, checks: object) -> tuple[bool, tuple[SetCheck, ...]]:
    """Checks the parts of an eval of the test form that it declares before it has cases.

    They are the name, the task and the set checks, with the checks of `check_definition`. Returns
    whether the task takes `(input, ctx)` and the validated set checks. The trial policy fields
    have their own check: `resolve_policy`.
    """
    __tracebackhide__ = True
    require_text("name", name)
    task_takes_context = takes_context(task)
    return task_takes_context, _check_checks(checks)


def require_fixed_trials(checks: Sequence[object] | None, policy: TrialPolicy) -> None:
    """Raises a `ValueError` for a `rate(...)` check with `over="trials"`, or a `mean(...)` check,
    under early stop.

    With `early_stop` and more than one trial, a case stops once its verdict is decided, so the
    pooled trials weight each case by the trials that it ran: the result is biased, and it
    depends on the policy.
    """
    __tracebackhide__ = True
    if not (policy.early_stop and policy.trials > 1):
        return
    for index, check in enumerate(checks or ()):
        label = fixed_trials_label(check)
        if label is not None:
            raise ValueError(
                f"checks[{index}] {describe_value(getattr(check, 'name', _MISSING))}: {label} "
                "needs fixed trials, so early_stop must be false when trials is above 1; "
                f"got early_stop true and trials {policy.trials}"
            )


def check_case_marks(
    tags: object, metadata: object, skip: object, xfail: object, path: str
) -> None:
    """Checks the marks of one case. `path` names the case in the message.

    Tags use a built-in list or tuple of built-in strings. Metadata maps built-in strings to
    built-in strings, finite numbers or booleans. Skip and xfail use non-empty built-in strings.
    A mark that is `None` is not given.
    """
    __tracebackhide__ = True
    marks = {"tags": tags, "skip": skip, "xfail": xfail, "metadata": metadata}
    _read_case_marks(marks.get, path)


def _read_case_marks(read: Callable[[str], object], path: str) -> dict[str, Any]:
    """Read and retain each mark in validation order."""
    __tracebackhide__ = True
    tags = _read_case_tags(read("tags"), path)
    skip = read("skip")
    if skip is not None:
        skip = _require_plain_text(f"{path}.skip", skip)
    xfail = read("xfail")
    if xfail is not None:
        xfail = _require_plain_text(f"{path}.xfail", xfail)
    metadata = read("metadata")
    return {
        "tags": tags,
        "skip": skip,
        "xfail": xfail,
        "metadata": None if metadata is None else _read_case_metadata(metadata, path),
    }


def _read_case_tags(tags: object, path: str) -> list[str] | tuple[str, ...] | None:
    __tracebackhide__ = True
    if tags is None:
        return None
    if type(tags) is list:
        tags = tags.copy()
    if type(tags) is list or type(tags) is tuple:
        for tag in tags:
            if type(tag) is not str:
                if isinstance(tag, str):
                    raise TypeError(
                        f"{path}.tags must contain built-in str values, got {json_kind(tag)}"
                    )
                break
        else:
            return tags
    elif isinstance(tags, list | tuple):
        raise TypeError(f"{path}.tags must be a built-in list or tuple, got {json_kind(tags)}")
    raise TypeError(f"{path}.tags must be a list or tuple of strings, got {describe_value(tags)}")


def _read_case_metadata(metadata: object, path: str) -> dict[str, str | int | float | bool]:
    __tracebackhide__ = True
    invalid = f"{path}.metadata must map strings to strings, finite numbers or booleans"
    if not isinstance(metadata, Mapping):
        raise TypeError(invalid)
    try:
        keys = tuple(metadata)
    except Exception as error:
        raise TypeError(f"{path}.metadata could not be read: {error_message(error)}") from error
    for key in keys:
        if type(key) is not str:
            if isinstance(key, str):
                raise TypeError(f"{path}.metadata must use built-in str keys, got {json_kind(key)}")
            raise TypeError(invalid)
    snapshot: dict[str, str | int | float | bool] = {}
    for key in keys:
        try:
            value = metadata[key]
        except Exception as error:
            raise TypeError(f"{path}.metadata could not be read: {error_message(error)}") from error
        kind = type(value)
        if kind is not str and kind is not int and kind is not float and kind is not bool:
            if isinstance(value, str | int | float):
                raise TypeError(
                    f"{path}.metadata must use built-in str, int, float or bool values, "
                    f"got {json_kind(value)} for {describe_value(key)}"
                )
            raise TypeError(invalid)
        snapshot[key] = value
    try:
        canonical_json([{"metadata": snapshot}])
    except TypeError as error:
        reason = str(error).removeprefix("canonical_json: ")
        raise TypeError(f"{path}.metadata must be a JSON value: {reason}") from error
    return snapshot


def _require_plain_text(path: str, value: object) -> str:
    __tracebackhide__ = True
    if type(value) is str and value != "":
        return value
    if type(value) is not str and isinstance(value, str):
        raise TypeError(
            f"{path} must be a non-empty built-in str, got {describe_value(value)} "
            f"({type(value).__name__})"
        )
    raise TypeError(f"{path} must be a non-empty string, got {_shown(value)}")


def require_text(path: str, value: object) -> None:
    """Raises a `TypeError` unless the value is a non-empty string. `path` names the option."""
    __tracebackhide__ = True
    if not isinstance(value, str) or value == "":
        raise TypeError(f"{path} must be a non-empty string, got {_shown(value)}")


def _shown(value: object) -> str:
    return "undefined" if value is _MISSING else describe_value(value)


def _is_list(value: object) -> TypeGuard[Sequence[Any]]:
    """A list, a tuple or another sequence. A string is not a list of its characters."""
    return isinstance(value, Sequence) and not isinstance(value, str | bytes | bytearray)


def check_reporters(value: object, *, offset: int = 0) -> tuple[Reporter, ...]:
    """Owns the reporter sequence and validates only the reporters it adds."""
    __tracebackhide__ = True
    if value is None:
        return ()
    if not _is_list(value):
        raise TypeError(
            f"reporters must be a list or tuple of reporters, got {describe_value(value)}"
            "; pass a list or tuple, such as [reporter]"
        )
    reporters = tuple(value)
    for index, reporter in enumerate(reporters, start=offset):
        _check_reporter(reporter, index)
    return reporters


def _check_reporter(reporter: object, index: int) -> None:
    __tracebackhide__ = True
    on_event = getattr(reporter, "on_event", _MISSING)
    if not callable(on_event):
        raise TypeError(f"reporters[{index}].on_event must be a function, got {_shown(on_event)}")
    close = getattr(reporter, "close", None)
    if close is not None and not callable(close):
        raise TypeError(
            f"reporters[{index}].close must be a function or None, got {_shown(close)}"
            "; omit close or pass a callable close function"
        )


def _timeout_ms(value: object, name: str) -> int:
    __tracebackhide__ = True
    milliseconds = whole_number(value)
    if milliseconds is None or not 1 <= milliseconds <= MAX_TIMER_MS:
        raise ValueError(
            f"{name} must be an integer from 1 to {MAX_TIMER_MS}, got {describe_value(value)}"
        )
    return milliseconds


def _positive_count(value: object, name: str) -> int | None:
    if value is None:
        return None
    count = whole_number(value)
    if count is None or count < 1:
        raise ValueError(f"{name} must be a positive integer, got {describe_value(value)}")
    return count


def snapshot_labels(value: object) -> dict[str, str]:
    __tracebackhide__ = True
    if value is None:
        return {}
    if not is_plain_object(value):
        raise TypeError(f"labels must be a dict of strings, got {describe_value(value)}")
    labels: dict[str, str] = {}
    for key, label in value.items():
        if not isinstance(label, str):
            raise TypeError(f"labels.{key} must be a string, got {describe_value(label)}")
        labels[key] = label
    return labels


def snapshot_config(value: object) -> tuple[dict[str, Any], str] | None:
    __tracebackhide__ = True
    if value is None:
        return None
    if not is_plain_object(value):
        raise TypeError(f"config must be a JSON object, got {describe_value(value)}")
    try:
        snapshot = snapshot_json(dict(value), CONFIG_LEVELS)
        # The wire value uses JSON arrays, binary64 number text and ECMAScript key order.
        config: dict[str, Any] = json.loads(json_text(snapshot))
    except ValueError as error:
        raise TypeError(f"config must be JSON: {error}") from None
    return config, config_hash(config)


def snapshot_sample(value: object) -> SampleOptions | None:
    """The checked copy of the option `sample`, or `None` when it is not given."""
    __tracebackhide__ = True
    if value is None:
        return None
    if not is_plain_object(value):
        raise TypeError(f"sample must be a dict with cases and seed, got {describe_value(value)}")
    for key in value:
        if key not in ("cases", "seed"):
            raise TypeError(f'sample has no option {describe_value(key)}; use "cases" and "seed"')
    given = value.get("cases", _MISSING)
    cases = whole_number(given)
    if cases is None or not 1 <= cases <= MAX_SAMPLE_CASES:
        raise ValueError(
            f"sample.cases must be an integer from 1 to {MAX_SAMPLE_CASES}, got {_shown(given)}"
        )
    given = value.get("seed", _MISSING)
    seed = _paired_text(given) if type(given) is str else None
    if not seed:
        raise TypeError(
            "sample.seed must be a non-empty string without unpaired surrogates, "
            f"got {_shown(given)}"
        )
    return {"cases": cases, "seed": seed}


def _paired_text(text: str) -> str | None:
    """The text with each surrogate pair joined as JavaScript reads it, or `None` when it has an
    unpaired surrogate, which has no UTF-8 bytes."""
    try:
        return text.encode("utf-16-le", "surrogatepass").decode("utf-16-le")
    except UnicodeDecodeError:
        return None


def _redact(value: object) -> Redact | None:
    __tracebackhide__ = True
    if value is not None:
        require_plain_function("redact", value)
    return cast("Redact | None", value)


def _filter(value: object) -> CasePredicate | None:
    __tracebackhide__ = True
    if value is not None:
        require_plain_function("filter", value)
    return cast("CasePredicate | None", value)


def _partial_checks(value: object) -> PartialChecks:
    __tracebackhide__ = True
    if value is None or value == "skip":
        return "skip"
    if value == "fail":
        return "fail"
    raise ValueError(f"partial_checks must be 'skip' or 'fail', got {describe_value(value)}")


def _token_budget(value: object) -> int | None:
    __tracebackhide__ = True
    if value is None:
        return None
    budget = whole_number(value)
    if budget is None or budget < 1 or exceeds_doubles(budget):
        raise ValueError(f"token_budget must be a positive integer, got {describe_value(value)}")
    return budget


def takes_context(task: object) -> bool:
    """True when the task takes `(input, ctx)`, and False when it takes only `(input)`.

    A function that can take two arguments gets two. A function that can take only one gets one.
    A callable with no signature (some built-in functions) gets two.
    """
    __tracebackhide__ = True
    if not callable(task):
        raise TypeError(f"task must be a function, got {describe_value(task)}")
    try:
        signature = inspect.signature(task)
    except (TypeError, ValueError):
        return True
    if _accepts(signature, 2):
        return True
    if _accepts(signature, 1):
        return False
    raise TypeError(f"task must take (input) or (input, ctx), but its signature is {signature}")


def _accepts(signature: inspect.Signature, count: int) -> bool:
    try:
        signature.bind(*([None] * count))
    except TypeError:
        return False
    return True


def _check_scorers(eval_name: str, scorers: object) -> tuple[Scorer[Any, Any, Any], ...]:
    __tracebackhide__ = True
    if not _is_list(scorers):
        raise TypeError(
            f"scorers must be a list or tuple of scorers, got {describe_value(scorers)}"
        )
    registered = tuple(scorers)
    if not registered:
        raise TypeError(f'eval "{eval_name}" needs at least one scorer')
    pinned: list[Scorer[Any, Any, Any]] = []
    for index, scorer in enumerate(registered):
        score = getattr(scorer, "score", _MISSING)
        if callable(scorer) and not callable(score):
            # A function that nobody decorated: say what to do, before the missing name does.
            raise TypeError(
                f"scorers[{index}].score must be a function, got {_shown(score)}; "
                "decorate a function with @scorer(name=..., version=...)"
            )
        name = getattr(scorer, "name", _MISSING)
        require_text(f"scorers[{index}].name", name)
        version = getattr(scorer, "version", _MISSING)
        require_text(f"scorers[{index}].version", version)
        if not callable(score):
            raise TypeError(f"scorers[{index}].score must be a function, got {_shown(score)}")
        pinned.append(pin_scorer(name, version, score))
    _require_unique_names("scorer", [scorer.name for scorer in pinned])
    return tuple(pinned)


def _check_checks(checks: object) -> tuple[SetCheck, ...]:
    __tracebackhide__ = True
    if not _is_list(checks):
        raise TypeError(
            f"checks must be a list or tuple of set checks, got {describe_value(checks)}"
        )
    registered = tuple(checks)
    for index, check in enumerate(registered):
        evaluate = getattr(check, "evaluate", _MISSING)
        if not callable(evaluate):
            hint = ""
            if isinstance(check, RateBuilder | MeanBuilder):
                kind = "rate" if isinstance(check, RateBuilder) else "mean"
                hint = f'; {kind}("{check.name}") has no threshold: call .at_least(threshold)'
            raise TypeError(
                f"checks[{index}].evaluate must be a function, got {_shown(evaluate)}{hint}"
            )
        require_plain_function(f"checks[{index}].evaluate", evaluate)
        require_text(f"checks[{index}].name", getattr(check, "name", _MISSING))
        where = getattr(check, "where", None)
        if where is not None:
            require_plain_function(f"checks[{index}].where", where)
    _require_unique_names("check", [check.name for check in registered])
    return registered


class Registration(NamedTuple):
    """The dataset id, and the registered cases and the types of the subclasses of `EvalCase`."""

    dataset_id: str
    by_id: dict[str, EvalCase[Any, Any]]
    case_types: dict[str, type[EvalCase[Any, Any]]]


def register_dataset(
    eval_name: str, dataset: object, case_paths: Sequence[str] | None
) -> Registration:
    """Validates the original cases once and captures their identities and marks in order."""
    __tracebackhide__ = True
    if not isinstance(dataset, Dataset):
        raise TypeError(f"dataset must be a Dataset, got {describe_value(dataset)}")
    dataset_id = dataset.id
    dataset_id = _require_plain_text("dataset.id", eval_name if dataset_id is None else dataset_id)
    cases = dataset.cases
    if not _is_list(cases):
        raise TypeError(
            f"dataset.cases must be a list or tuple of EvalCase, got {describe_value(cases)}"
        )
    rows = tuple(cases)
    if not rows:
        raise TypeError(f'dataset "{dataset_id}" has no cases')
    by_id: dict[str, EvalCase[Any, Any]] = {}
    case_types: dict[str, type[EvalCase[Any, Any]]] = {}
    with_input = not isinstance(dataset, InputlessDataset)
    for index, case in enumerate(rows):
        path = case_paths[index] if case_paths is not None else f"dataset.cases[{index}]"
        if not isinstance(case, EvalCase):
            raise TypeError(f"{path} must be an EvalCase, got {describe_value(case)}")
        case_id = _require_plain_text(f"{path}.id", case.id)
        marks = _read_case_marks(partial(getattr, case), path)
        _check_case_fields(path, case)
        if case_id in by_id:
            prefix = f"{path}: " if case_paths is not None else ""
            raise TypeError(f'{prefix}dataset "{dataset_id}" has two cases with id "{case_id}"')
        case_input = case.input if with_input else None
        expected = case.expected if with_input else None
        tags, metadata = marks["tags"], marks["metadata"]
        marks["tags"] = () if tags is None else tuple(tags)
        marks["metadata"] = MappingProxyType({} if metadata is None else metadata)
        by_id[case_id] = EvalCase(id=case_id, input=case_input, expected=expected, **marks)
        if type(case) is not EvalCase:
            case_types[case_id] = type(case)
    return Registration(dataset_id, by_id, case_types)


def _check_case_fields(path: str, case: EvalCase[Any, Any]) -> None:
    """Ensure a subclass's view can be reconstructed from the seven base fields."""
    __tracebackhide__ = True
    case_type = type(case)
    if case_type is EvalCase:
        return
    for name in (*_CASE_FIELDS, "__getattribute__"):
        if inspect.getattr_static(case_type, name) is not inspect.getattr_static(EvalCase, name):
            raise TypeError(f'{path} overrides "{name}"; registered case fields must stay frozen')
    for key in getattr(case, "__dict__", {}):
        if key not in _CASE_FIELDS:
            raise TypeError(f'{path} has unknown field "{key}"')
    for cls in case_type.__mro__:
        for key, slot in vars(cls).items():
            if (
                key in _CASE_FIELDS
                or not isinstance(slot, MemberDescriptorType)
                or slot.__objclass__ is not cls
                or slot.__name__ != key
            ):
                continue
            try:
                slot.__get__(case)
            except AttributeError:
                continue  # An uninitialized slot carries no case data.
            raise TypeError(f'{path} has unknown field "{key}"')


def _require_unique_names(noun: Literal["scorer", "check"], names: Sequence[str]) -> None:
    """Raises when two items have one name: reports key by name, so they would merge."""
    __tracebackhide__ = True
    seen: set[str] = set()
    for name in names:
        if name in seen:
            raise TypeError(f'two {noun}s are named "{name}"; give each a name')
        seen.add(name)
