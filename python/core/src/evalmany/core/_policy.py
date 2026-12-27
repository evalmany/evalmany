"""The trial policy: validation, the passes that a verdict needs, and the verdict of a case.

A definition (and an eval of the test form) has the policy fields at the top level:
`trials`, `verdict`, `early_stop` and `error_retries`. `resolve_policy` checks them and gives the
`TrialPolicy` that a run uses. The adapter module exposes this type for shared suite defaults.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, TypeGuard

from evalmany.core._definitions import AtLeast, Verdict
from evalmany.core._jsontext import describe_value, exceeds_doubles, whole_number


@dataclass(frozen=True, slots=True)
class TrialPolicy:
    """The policy of a run, with every default filled in and every number an `int`."""

    # The most trials that count toward the verdict. An integer >= 1.
    trials: int
    # How many of the trials must pass. `"all"` needs `trials` passes, `"majority"` needs
    # `trials // 2 + 1`, `AtLeast(n)` needs `n`.
    verdict: Verdict
    # Stop when the remaining trials cannot change the verdict.
    early_stop: bool
    # Extra trials for trials that end in `error`. They do not count toward `trials`. An integer
    # >= 0.
    error_retries: int


_DEFAULT_POLICY = TrialPolicy(trials=1, verdict="all", early_stop=True, error_retries=0)


def resolve_policy(
    trials: object,
    verdict: object,
    early_stop: object,
    error_retries: object,
    defaults: TrialPolicy | None = None,
) -> TrialPolicy:
    """The policy to run, from the fields that a definition or a test form eval gives.

    A field that is `None` takes the shared or built-in default. Validate the resulting policy.
    The built-in defaults are one trial, `"all"`, early stop and no retries. A whole `float`,
    such as `3.0`, counts as the `int`. Raises a `ValueError` for `trials` or `error_retries` that
    is not an integer in range, for a verdict that is not `"all"`, `"majority"` or `AtLeast(n)`,
    for an `AtLeast(n)` whose `n` is not an integer from 1,
    and for a verdict that needs more passes than there are trials. Raises a `TypeError` for an
    `early_stop` that is not a `bool`: an event with it would not match the schema.
    """
    __tracebackhide__ = True
    defaults = _DEFAULT_POLICY if defaults is None else defaults
    checked_trials = _count("trials", defaults.trials if trials is None else trials, 1)
    retries = _count(
        "error_retries", defaults.error_retries if error_retries is None else error_retries, 0
    )
    stops_early = defaults.early_stop if early_stop is None else early_stop
    if not isinstance(stops_early, bool):
        raise TypeError(f"early_stop must be a boolean, got {describe_value(stops_early)}")
    chosen = _resolve_verdict(defaults.verdict if verdict is None else verdict)
    checked = TrialPolicy(
        trials=checked_trials, verdict=chosen, early_stop=stops_early, error_retries=retries
    )
    required = required_passes(checked)
    if required > checked_trials:
        raise ValueError(f"verdict needs {required} passes, but there are {checked_trials} trials")
    return checked


def required_passes(policy: TrialPolicy) -> int:
    """How many counted trials must pass for the case to pass."""
    verdict = policy.verdict
    if verdict == "all":
        return policy.trials
    if verdict == "majority":
        return policy.trials // 2 + 1
    assert isinstance(verdict, AtLeast)
    return verdict.n


def decide(passes: int, counted: int, policy: TrialPolicy) -> Literal["pass", "fail"] | None:
    """The verdict once no further trial can change it, else `None`.

    `counted` is the number of pass and fail trials: an `error` trial does not count.
    """
    required = required_passes(policy)
    if passes >= required:
        return "pass"
    if passes + (policy.trials - counted) < required:
        return "fail"
    return None


def _resolve_verdict(value: object) -> Verdict:
    __tracebackhide__ = True
    if not _is_verdict(value):
        raise ValueError(
            f"verdict must be 'all', 'majority' or AtLeast(n), got {describe_value(value)}"
        )
    return AtLeast(_count("verdict.n", value.n, 1)) if isinstance(value, AtLeast) else value


def _count(path: str, value: object, minimum: int) -> int:
    """The value as an `int` that is at least `minimum`, or a `ValueError` that names the option."""
    __tracebackhide__ = True
    count = whole_number(value)
    if count is None or count < minimum:
        raise ValueError(f"{path} must be an integer >= {minimum}, got {describe_value(value)}")
    if exceeds_doubles(count):
        raise ValueError(
            f"{path} must fit a finite double, got {describe_value(value)}; "
            "use an integer no greater than 1.7976931348623157e308"
        )
    return count


def _is_verdict(value: object) -> TypeGuard[Verdict]:
    """The kinds of verdict. `resolve_policy` checks the `n` of `AtLeast` after this."""
    if value in ("all", "majority"):
        return True
    return (
        isinstance(value, AtLeast)
        and isinstance(value.n, int | float)
        and not isinstance(value.n, bool)
    )
