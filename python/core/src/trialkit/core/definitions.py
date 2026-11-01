"""What you give to a run: dataset, subject, scorers, trial policy and set checks."""

from __future__ import annotations

import typing
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Generic, Literal, Protocol, TypeAlias, TypeVar

from trialkit.core.context import TrialContext
from trialkit.core.results import CaseResult

InputT = TypeVar("InputT")
OutputT = TypeVar("OutputT")
# A case and a dataset only hold a value, so they are covariant. A scorer only takes values, so it
# is contravariant: a scorer for any input also scores a subject that takes strings.
InputT_co = TypeVar("InputT_co", covariant=True)
InputT_contra = TypeVar("InputT_contra", contravariant=True)
OutputT_contra = TypeVar("OutputT_contra", contravariant=True)

if TYPE_CHECKING:
    # A type checker reads the default `Any` of these type variables, so a dataset whose cases have
    # no `expected` value needs no annotation. Python 3.11 has no defaults for `TypeVar`, and core
    # has no dependency on `typing_extensions`: at run time these are plain type variables.
    from typing_extensions import TypeVar as _TypeVarWithDefault

    ExpectedT = _TypeVarWithDefault("ExpectedT", default=Any)
    ExpectedT_co = _TypeVarWithDefault("ExpectedT_co", covariant=True, default=Any)
    ExpectedT_contra = _TypeVarWithDefault("ExpectedT_contra", contravariant=True, default=Any)
else:
    ExpectedT = typing.TypeVar("ExpectedT")
    ExpectedT_co = typing.TypeVar("ExpectedT_co", covariant=True)
    ExpectedT_contra = typing.TypeVar("ExpectedT_contra", contravariant=True)

Metadata: TypeAlias = Mapping[str, str | int | float | bool]


@dataclass(frozen=True, slots=True)
class EvalCase(Generic[InputT_co, ExpectedT_co]):
    """One input, an optional expected value, an id, tags and metadata."""

    # A non-empty string, unique within the dataset.
    id: str
    input: InputT_co
    # `None` means that the case has no expected value.
    expected: ExpectedT_co | None = None
    # A list or tuple of strings.
    tags: Sequence[str] = ()
    metadata: Metadata = field(default_factory=dict)
    # Do not run the case. Its outcome is `skip`, with this reason.
    skip: str | None = None
    # The case is known to fail, for this reason. A fail becomes `xfail`; a pass becomes `xpass`.
    xfail: str | None = None


@dataclass(frozen=True, slots=True)
class Dataset(Generic[InputT_co, ExpectedT_co]):
    """An ordered list of cases, with an id. The id is not part of the dataset hash."""

    id: str
    cases: Sequence[EvalCase[InputT_co, ExpectedT_co]]


@dataclass(frozen=True, slots=True)
class ScoreValue:
    """What a scorer or a set check returns.

    `value` of a scorer is from 0 to 1. `value` of a set check is any finite number. `passed` is a
    boolean (the key of the event is `pass`). Core checks the result: one that is not valid ends
    the trial, or the set check, in `error`.
    """

    value: float
    passed: bool
    reason: str | None = None
    data: Any = None


class Scorer(Protocol[InputT_contra, OutputT_contra, ExpectedT_contra]):
    """A function from a case and an output to a score, with a name and a version.

    Change the version when the logic changes, so that old and new scores are not compared. The
    names of the scorers of one eval must differ. `score` may be a coroutine function.
    """

    @property
    def name(self) -> str: ...

    @property
    def version(self) -> str: ...

    def score(
        self,
        case: EvalCase[InputT_contra, ExpectedT_contra],
        output: OutputT_contra,
        ctx: TrialContext,
    ) -> ScoreValue | Awaitable[ScoreValue]: ...


@dataclass(frozen=True, slots=True)
class _FunctionScorer(Generic[InputT, OutputT, ExpectedT]):
    """The scorer that `scorer` makes from a function."""

    name: str
    version: str
    function: Callable[
        [EvalCase[InputT, ExpectedT], OutputT, TrialContext], ScoreValue | Awaitable[ScoreValue]
    ]

    def score(
        self, case: EvalCase[InputT, ExpectedT], output: OutputT, ctx: TrialContext
    ) -> ScoreValue | Awaitable[ScoreValue]:
        return self.function(case, output, ctx)


def scorer(
    *, name: str, version: str
) -> Callable[
    [
        Callable[
            [EvalCase[InputT, ExpectedT], OutputT, TrialContext], ScoreValue | Awaitable[ScoreValue]
        ]
    ],
    Scorer[InputT, OutputT, ExpectedT],
]:
    """Makes a scorer from a function `(case, output, ctx) -> ScoreValue`; it may be async.

    ```python
    @scorer(name="exact", version="1")
    def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
        passed = output == case.expected
        return ScoreValue(1.0 if passed else 0.0, passed)
    ```
    """

    def decorate(
        function: Callable[
            [EvalCase[InputT, ExpectedT], OutputT, TrialContext], ScoreValue | Awaitable[ScoreValue]
        ],
    ) -> Scorer[InputT, OutputT, ExpectedT]:
        return _FunctionScorer(name=name, version=version, function=function)

    return decorate


@dataclass(frozen=True, slots=True)
class AtLeast:
    """A verdict: at least `n` of the counted trials must pass.

    `n` is an integer from 1 to `attempts`.
    """

    n: int


Verdict: TypeAlias = Literal["all", "majority"] | AtLeast


@dataclass(frozen=True, slots=True)
class TrialPolicy:
    """How many trials a case gets, and how they become one verdict."""

    # The most trials that count toward the verdict. An integer >= 1.
    attempts: int = 1
    # How many of the attempts must pass. `"all"` needs `attempts` passes, `"majority"` needs
    # `attempts // 2 + 1`, `AtLeast(n)` needs `n`.
    verdict: Verdict = "all"
    # Stop when the remaining attempts cannot change the verdict. A `bool`.
    early_stop: bool = True
    # Extra trials for trials that end in `error`. They do not count as attempts. An integer >= 0.
    error_retries: int = 0


# Selects cases. Core uses the result as a boolean.
CasePredicate: TypeAlias = Callable[[EvalCase[Any, Any]], bool]


class SetCheck(Protocol):
    """A check over many cases, for example the pass rate of one tag. Its name is unique.

    A check may also have the attribute `where`, a `CasePredicate` for the cases that it covers.
    Without it, the check covers all cases. A case with a `skip` mark is never covered.
    """

    @property
    def name(self) -> str: ...

    def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
        """Gets the covered cases that ran to a verdict (`pass` or `fail`).

        Core decides missing, skipped, errored, `xfail` and `xpass` cases before it calls this
        function. Core checks the result as it checks the result of a scorer.
        """
        ...


# The thing under test: a function `(input, ctx)` that returns the output, or an awaitable of it.
Subject: TypeAlias = Callable[[InputT, TrialContext], OutputT | Awaitable[OutputT]]


@dataclass(frozen=True, slots=True)
class EvalDefinition(Generic[InputT, OutputT, ExpectedT]):
    """A dataset, a subject, scorers, a trial policy and set checks."""

    name: str
    dataset: Dataset[InputT, ExpectedT]
    subject: Subject[InputT, OutputT]
    # At least one, with unique names.
    scorers: Sequence[Scorer[InputT, OutputT, ExpectedT]]
    # Default: `TrialPolicy()`, one attempt.
    policy: TrialPolicy | None = None
    checks: Sequence[SetCheck] = ()
