"""What you give to a run: dataset, task, scorers, the trial policy and set checks."""

from __future__ import annotations

import typing
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import KW_ONLY, InitVar, dataclass, field
from typing import TYPE_CHECKING, Any, Generic, Literal, Protocol, TypeAlias, TypeVar

from trialkit.core.context import TrialContext
from trialkit.core.results import CaseResult

InputT = TypeVar("InputT")
OutputT = TypeVar("OutputT")
# A case and a dataset only hold a value, so they are covariant. A scorer only takes values, so it
# is contravariant: a scorer for any input also scores a task that takes strings.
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
    """One input, an optional expected value, an id, tags and metadata.

    `input`, `expected` and `metadata` must be JSON values: the run hashes the dataset, and it
    refuses a value that is not JSON (`dataset.cases[2].input must be a JSON value: ...`). `None`
    for `tags` or `metadata` counts as not given, as `undefined` does in TypeScript, so a case that
    is made from a row of data may pass `tags=row.get("tags")`.
    """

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

    def __post_init__(self) -> None:
        # The scorers and the `where` of a check read these fields, so they never see `None`.
        if self.tags is None:
            object.__setattr__(self, "tags", ())
        if self.metadata is None:
            object.__setattr__(self, "metadata", {})


@dataclass(frozen=True, slots=True, kw_only=True)
class Dataset(Generic[InputT_co, ExpectedT_co]):
    """An ordered list of cases, with an id. The id is not part of the dataset hash.

    `id` is a non-empty string. Default: `None`, which is the name of the eval. Give the arguments
    by keyword: `Dataset(cases=[...])` or `Dataset(id="capitals-v1", cases=[...])`.
    """

    cases: Sequence[EvalCase[InputT_co, ExpectedT_co]]
    id: str | None = None


@dataclass(frozen=True, slots=True, kw_only=True)
class InputlessDataset(Dataset[Any, Any]):
    """The dataset of an eval in the test form: the cases have an id and marks, and no input.

    The test gets its inputs through `run`, so the dataset hash covers the `id`, `tags`,
    `metadata`, `skip` and `xfail` of each case, and not an `input` (a case of this dataset has the
    input `None`, which no code reads). This class is for runner adapters, through
    `trialkit.core.adapter`.
    """


@dataclass(frozen=True, slots=True)
class ScoreValue:
    """What a scorer or a set check returns.

    `value` of a scorer is from 0 to 1. `value` of a set check is any finite number. `passed` is a
    boolean (the key of the event is `pass`). `data` must be a JSON value, as the value of
    `ctx.attach` must. Core checks the result: one that is not valid ends the trial, or the set
    check, in `error`.
    """

    value: float
    passed: bool
    reason: str | None = None
    data: Any = None


class Scorer(Protocol[InputT_contra, OutputT_contra, ExpectedT_contra]):
    """A function from a case and an output to a score, with a name and a version.

    Change the version when the logic changes, so that old and new scores are not compared. The
    names of the scorers of one eval must differ. `score` takes `(case, output, ctx)`. It may be a
    coroutine function or a plain function. A plain function runs in a worker thread.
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
    # The function itself, not a method that calls it: the runner can then see whether it is a
    # coroutine function, and run a plain function in a worker thread.
    score: Callable[
        [EvalCase[InputT, ExpectedT], OutputT, TrialContext], ScoreValue | Awaitable[ScoreValue]
    ]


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
    """Makes a scorer from a function `(case, output, ctx) -> ScoreValue`.

    The function may be a coroutine function or a plain function. A plain function runs in a worker
    thread. Give each score a `reason`: a failed test shows it.

    ```python
    @scorer(name="exact", version="1")
    def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
        passed = output == case.expected
        return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")
    ```
    """

    def decorate(
        function: Callable[
            [EvalCase[InputT, ExpectedT], OutputT, TrialContext], ScoreValue | Awaitable[ScoreValue]
        ],
    ) -> Scorer[InputT, OutputT, ExpectedT]:
        return _FunctionScorer(name=name, version=version, score=function)

    return decorate


@dataclass(frozen=True, slots=True)
class AtLeast:
    """A verdict: at least `n` of the counted trials must pass.

    `n` is an integer from 1 to `attempts`.
    """

    n: int


Verdict: TypeAlias = Literal["all", "majority"] | AtLeast


class _Removed:
    """The default of `EvalDefinition.policy`. It tells a `policy` that someone gave from none."""

    __slots__ = ()

    def __repr__(self) -> str:
        return "<removed>"


_REMOVED = _Removed()


# Selects cases. Core uses the result as a boolean, so any value is allowed.
CasePredicate: TypeAlias = Callable[[EvalCase[Any, Any]], object]

# The outcome of a set check when some of its cases did not run.
PartialChecks: TypeAlias = Literal["skip", "fail"]


class SetCheck(Protocol):
    """A check over many cases, for example the pass rate of one tag. Its name is unique.

    A check may also have the attribute `where`, a `CasePredicate` for the cases that it covers.
    Without it, the check covers all cases. A case with a `skip` mark is never covered. Core calls
    `where` and `evaluate` in a worker thread, so a slow check does not block the event loop.
    """

    @property
    def name(self) -> str: ...

    def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
        """Gets the covered cases that ran to a verdict (`pass` or `fail`).

        Core decides missing, skipped, errored, `xfail` and `xpass` cases before it calls this
        function. Core checks the result as it checks the result of a scorer.
        """
        ...


# The thing under test: a function `(input, ctx)` or `(input)` that returns the output, or an
# awaitable of it.
Task: TypeAlias = (
    Callable[[InputT, TrialContext], OutputT | Awaitable[OutputT]]
    | Callable[[InputT], OutputT | Awaitable[OutputT]]
)


@dataclass(frozen=True, slots=True)
class EvalDefinition(Generic[InputT, OutputT, ExpectedT]):
    """A dataset, a task, scorers, the trial policy and set checks.

    `task` takes `(input)` or `(input, ctx)`. It may be a coroutine function or a plain
    function. A plain function runs in a worker thread, so a call that blocks does not stop the
    time limit of the trial or the other cases.

    The trial policy is four fields, with the names and the defaults of the options of
    `describe_eval`: how many trials a case gets, and how they become one verdict. Each of them,
    and `checks`, may be `None`: that is the default. A whole `float` such as `3.0` counts as `3`.
    Give them by keyword. `policy` is gone: a definition that gives it raises a `TypeError` that
    says where its fields went.
    """

    name: str
    dataset: Dataset[InputT, ExpectedT]
    task: Task[InputT, OutputT]
    # At least one, with unique names.
    scorers: Sequence[Scorer[InputT, OutputT, ExpectedT]]
    _: KW_ONLY
    # The most trials per case that count toward the verdict. An integer >= 1.
    attempts: int | None = 1
    # How many of the attempts must pass. `"all"` needs `attempts` passes, `"majority"` needs
    # `attempts // 2 + 1`, `AtLeast(n)` needs `n`.
    verdict: Verdict | None = "all"
    # Stop when the remaining attempts cannot change the verdict. A `bool`.
    early_stop: bool | None = True
    # Extra trials for trials that end in `error`. They do not count as attempts. An integer >= 0.
    error_retries: int | None = 0
    checks: Sequence[SetCheck] = ()
    # Not a field. The old argument, kept only to say where its fields went.
    policy: InitVar[object] = _REMOVED

    def __post_init__(self, policy: object) -> None:
        __tracebackhide__ = True
        if policy is not _REMOVED:
            raise TypeError("policy was removed: put attempts at the top level")
        # The `where` of a check and the code that reads `checks` never see `None`.
        if self.checks is None:
            object.__setattr__(self, "checks", ())
