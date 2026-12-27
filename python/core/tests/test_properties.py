"""Properties of the trial policy. They mirror `packages/core/test/properties.test.ts`.

Each property holds for every policy and every script of trials, and hypothesis generates them. The
enumerations of `test_policy.py` stop at 5 or 6 trials. These go to 8 trials, 3 error retries and
every kind of step. The seed is fixed, and so is the number of examples, so each machine sees the
same cases. A failure prints the falsifying example.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass

import pytest
from hypothesis import HealthCheck, given, seed, settings
from hypothesis import strategies as st

from evalmany.core import AtLeast, CaseResult, Verdict, run_eval
from python.core.tests.support import Step, scripted_eval

SEED = 20261102
# The autouse fixture of `conftest.py` checks the events of every example against the schema, and it
# keeps what it finds until the test ends. That is the purpose of a fixture that hypothesis does not
# reset between examples.
SETTINGS = settings(
    max_examples=100,
    deadline=None,
    database=None,
    suppress_health_check=[HealthCheck.function_scoped_fixture],
)
# The property that runs one eval for each number of passes (up to 10 evals for each example).
FEWER = settings(SETTINGS, max_examples=40)

Scripts = dict[str, list[Step]]


@dataclass(frozen=True)
class Policy:
    """A trial policy that `run_eval` accepts: a verdict never needs more passes than trials."""

    trials: int
    verdict: Verdict
    error_retries: int


@pytest.fixture(scope="module")
def runner() -> Iterator[asyncio.Runner]:
    """One event loop for every example: a new loop for each run makes a socket pair on Windows."""
    with asyncio.Runner() as loop:
        yield loop


KINDS: list[Verdict] = ["all", "majority"]
POLICIES = st.integers(1, 8).flatmap(
    lambda trials: st.builds(
        Policy,
        trials=st.just(trials),
        verdict=st.one_of(st.sampled_from(KINDS), st.integers(1, trials).map(AtLeast)),
        error_retries=st.integers(0, 3),
    )
)

PASS_OR_FAIL: list[Step] = ["pass", "fail"]
# The weights are in the list: most trials count, a few end in an error, a throw or a skip.
ANY_STEP: list[Step] = [
    "pass",
    "pass",
    "pass",
    "fail",
    "fail",
    "fail",
    "error",
    "error",
    "throw",
    "skip",
]


def steps_of(steps: Sequence[Step], length: int) -> st.SearchStrategy[list[Step]]:
    return st.lists(st.sampled_from(steps), min_size=length, max_size=length)


@st.composite
def policy_and_scripts(draw: st.DrawFn) -> tuple[Policy, Scripts]:
    """A policy and the scripts of 1 to 4 cases.

    A script is long enough for every trial that the policy can start: the counted ones, the
    retries of the errors, and the error that ends the retries.
    """
    policy = draw(POLICIES)
    length = policy.trials + policy.error_retries + 1
    lists = draw(st.lists(steps_of(ANY_STEP, length), min_size=1, max_size=4))
    return policy, {f"case-{index}": steps for index, steps in enumerate(lists)}


def needed(policy: Policy) -> int:
    """How many passes the verdict needs, in other words than `policy.py`."""
    verdict = policy.verdict
    if isinstance(verdict, AtLeast):
        return verdict.n
    return policy.trials if verdict == "all" else policy.trials // 2 + 1


def decided(passes: int, counted: int, policy: Policy) -> bool:
    """True when no further trial can change the verdict: it has enough passes or cannot get any."""
    required = needed(policy)
    return passes >= required or passes + (policy.trials - counted) < required


def run_scripts(
    runner: asyncio.Runner,
    scripts: Mapping[str, Sequence[Step]],
    policy: Policy,
    *,
    early_stop: bool,
) -> tuple[dict[str, CaseResult], dict[str, int]]:
    """The results of the cases of an eval that follows the scripts, and the trials each ran."""
    definition, calls = scripted_eval(
        scripts,
        trials=policy.trials,
        verdict=policy.verdict,
        early_stop=early_stop,
        error_retries=policy.error_retries,
    )
    result = runner.run(run_eval(definition))
    return {case.case_id: case for case in result.cases}, calls


def outcomes_of(case: CaseResult) -> list[str]:
    return [trial.outcome for trial in case.trials]


class TestEarlyStop:
    @SETTINGS
    @seed(SEED)
    @given(case=policy_and_scripts())
    def test_never_changes_the_outcome_of_a_case_and_ends_it_at_the_trial_that_decides_it(
        self, runner: asyncio.Runner, case: tuple[Policy, Scripts]
    ) -> None:
        policy, scripts = case
        full, full_calls = run_scripts(runner, scripts, policy, early_stop=False)
        early, early_calls = run_scripts(runner, scripts, policy, early_stop=True)
        for case_id in scripts:
            with_stop, without = early[case_id], full[case_id]
            assert with_stop.outcome == without.outcome
            # The same script gives the same trials, so the early run has the first of them only.
            kept = outcomes_of(with_stop)
            assert outcomes_of(without)[: len(kept)] == kept
            assert early_calls[case_id] <= full_calls[case_id]
            # A trial that started found the verdict open. A run that ended before the last trial
            # of the full run found it decided.
            passes = counted = 0
            for outcome in kept:
                assert not decided(passes, counted, policy)
                passes += outcome == "pass"
                counted += outcome != "error"
            if len(kept) < len(without.trials):
                assert decided(passes, counted, policy)


def noisy(
    errors: Callable[[Policy], tuple[int, int]],
) -> st.SearchStrategy[tuple[Policy, list[Step], list[int]]]:
    """A policy, a script of passes and fails (one step for each trial), and where errors go in it.

    A place is an index into the script: 0 puts an error first, `trials` puts it last.
    """

    def around(policy: Policy) -> st.SearchStrategy[tuple[Policy, list[Step], list[int]]]:
        fewest, most = errors(policy)
        return st.tuples(
            st.just(policy),
            steps_of(PASS_OR_FAIL, policy.trials),
            st.lists(st.integers(0, policy.trials), min_size=fewest, max_size=most),
        )

    return POLICIES.flatmap(around)


def with_errors_at(base: Sequence[Step], places: Sequence[int]) -> list[Step]:
    """The script with an error step at each place."""
    steps = list(base)
    for place in sorted(places, reverse=True):
        steps.insert(place, "error")
    return steps


class TestErrorTrials:
    @SETTINGS
    @seed(SEED)
    @given(
        case=noisy(lambda policy: (0, policy.error_retries)),
        early_stop=st.booleans(),
    )
    def test_never_change_the_passes_the_failures_or_the_outcome_while_the_retries_last(
        self,
        runner: asyncio.Runner,
        case: tuple[Policy, list[Step], list[int]],
        *,
        early_stop: bool,
    ) -> None:
        policy, base, places = case
        scripts = {"plain": base, "noisy": with_errors_at(base, places)}
        cases, _ = run_scripts(runner, scripts, policy, early_stop=early_stop)
        plain, with_errors = cases["plain"], cases["noisy"]
        assert with_errors.outcome == plain.outcome
        assert (with_errors.passes, with_errors.failures) == (plain.passes, plain.failures)
        # The trials that counted are the same ones, in the same order.
        assert [o for o in outcomes_of(with_errors) if o != "error"] == outcomes_of(plain)
        assert with_errors.errors <= len(places)
        counted = with_errors.passes + with_errors.failures
        assert len(with_errors.trials) == counted + with_errors.errors

    @SETTINGS
    @seed(SEED)
    @given(
        case=noisy(lambda policy: (policy.error_retries + 1, policy.error_retries + 3)),
        early_stop=st.booleans(),
    )
    def test_end_a_case_in_error_or_in_the_verdict_that_was_decided_when_the_retries_are_used_up(
        self,
        runner: asyncio.Runner,
        case: tuple[Policy, list[Step], list[int]],
        *,
        early_stop: bool,
    ) -> None:
        policy, base, places = case
        scripts = {"plain": base, "noisy": with_errors_at(base, places)}
        cases, _ = run_scripts(runner, scripts, policy, early_stop=early_stop)
        plain, with_errors = cases["plain"], cases["noisy"]
        assert with_errors.outcome in (plain.outcome, "error")
        # The case has the counts of a first part of the trials of the plain case.
        assert with_errors.passes <= plain.passes
        assert with_errors.failures <= plain.failures
        assert with_errors.errors <= policy.error_retries + 1
        # An error is the outcome only when the last retry was used and the verdict was open.
        if with_errors.outcome == "error":
            assert with_errors.errors == policy.error_retries + 1
            counted = with_errors.passes + with_errors.failures
            assert not decided(with_errors.passes, counted, policy)


class TestVerdict:
    @SETTINGS
    @seed(SEED)
    @given(data=st.data(), policy=POLICIES, early_stop=st.booleans())
    def test_depends_on_the_number_of_passes_and_more_passes_never_lose_a_pass(
        self, runner: asyncio.Runner, data: st.DataObject, policy: Policy, *, early_stop: bool
    ) -> None:
        base = data.draw(steps_of(PASS_OR_FAIL, policy.trials))
        flips = data.draw(st.lists(st.booleans(), min_size=policy.trials, max_size=policy.trials))
        shuffled = data.draw(st.permutations(base))
        # A step with a flag becomes a pass: the better script has the same passes and more.
        better: list[Step] = [
            "pass" if flip else step for step, flip in zip(base, flips, strict=True)
        ]
        scripts = {"base": base, "better": better, "shuffled": shuffled}
        cases, _ = run_scripts(runner, scripts, policy, early_stop=early_stop)
        low, high, same = cases["base"].outcome, cases["better"].outcome, cases["shuffled"].outcome
        assert low in ("pass", "fail")
        assert high in ("pass", "fail")
        # The same trials in another order are the same verdict.
        assert same == low
        # A trial that failed becomes a pass: a case that passed still passes.
        if low == "pass":
            assert high == "pass"

    @FEWER
    @seed(SEED)
    @given(data=st.data(), trials=st.integers(1, 8), early_stop=st.booleans())
    def test_passes_at_a_lower_at_least_when_it_passes_at_a_higher_one_and_all_and_majority_agree(
        self, runner: asyncio.Runner, data: st.DataObject, trials: int, *, early_stop: bool
    ) -> None:
        steps = data.draw(steps_of(PASS_OR_FAIL, trials))

        def outcome_for(verdict: Verdict) -> str:
            policy = Policy(trials=trials, verdict=verdict, error_retries=0)
            cases, _ = run_scripts(runner, {"only": steps}, policy, early_stop=early_stop)
            return cases["only"].outcome

        # The outcome of `AtLeast(n)` is at index n - 1.
        at_least = [outcome_for(AtLeast(n)) for n in range(1, trials + 1)]
        # A case that needs n passes and has them has the n - 1 that the next one needs.
        for index in range(1, trials):
            if at_least[index] == "pass":
                assert at_least[index - 1] == "pass"
        assert outcome_for("all") == at_least[trials - 1]
        assert outcome_for("majority") == at_least[trials // 2]
