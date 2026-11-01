"""Tests of the trial policy. They mirror `packages/core/test/policy.test.ts`."""

from __future__ import annotations

import itertools
from collections.abc import Iterator, Sequence

from python.core.tests.support import Step, asynctest, scripted_eval
from trialkit.core import AtLeast, TrialPolicy, Verdict, run_eval


def sequences(steps: Sequence[Step], length: int) -> Iterator[list[Step]]:
    """Every sequence of `length` steps drawn from `steps`."""
    for combination in itertools.product(steps, repeat=length):
        yield list(combination)


def scripts_for(all_steps: Sequence[list[Step]], transform: bool = False) -> dict[str, list[Step]]:
    """One script for each sequence, named after it. `transform` removes the `error` steps."""
    return {
        ",".join(steps): [step for step in steps if step != "error"] if transform else steps
        for steps in all_steps
    }


def verdicts(attempts: int) -> list[Verdict]:
    return ["all", "majority", *(AtLeast(n) for n in range(1, attempts + 1))]


class TestPolicy:
    @asynctest
    async def test_gives_the_same_verdict_with_early_stop_as_with_every_attempt(self) -> None:
        for attempts in range(1, 6):
            scripts = scripts_for(list(sequences(["pass", "fail"], attempts)))
            for verdict in verdicts(attempts):
                full, _ = scripted_eval(
                    scripts, policy=TrialPolicy(attempts, verdict, early_stop=False)
                )
                early, _ = scripted_eval(
                    scripts, policy=TrialPolicy(attempts, verdict, early_stop=True)
                )
                full_outcomes = [c.outcome for c in (await run_eval(full)).cases]
                early_outcomes = [c.outcome for c in (await run_eval(early)).cases]
                assert early_outcomes == full_outcomes

    @asynctest
    async def test_never_turns_an_error_trial_into_a_fail(self) -> None:
        # Removing the `error` steps from a script may change the outcome only to or from `error`.
        policy = TrialPolicy(attempts=3, verdict="majority", early_stop=False, error_retries=2)
        for length in range(1, 6):
            all_steps = list(sequences(["pass", "fail", "error"], length))
            with_errors, _ = scripted_eval(scripts_for(all_steps), policy=policy)
            without_errors, _ = scripted_eval(scripts_for(all_steps, transform=True), policy=policy)
            before = (await run_eval(with_errors)).cases
            after = (await run_eval(without_errors)).cases
            for result, clean in zip(before, after, strict=True):
                assert result.outcome in (clean.outcome, "error")
                assert result.errors <= 3

    @asynctest
    async def test_stops_early_once_the_verdict_is_decided(self) -> None:
        definition, calls = scripted_eval(
            {"flaky": ["pass", "pass", "fail"]}, policy=TrialPolicy(attempts=3, verdict="majority")
        )
        result = await run_eval(definition)
        assert result.cases[0].outcome == "pass"
        assert calls["flaky"] == 2

    @asynctest
    async def test_runs_every_attempt_without_early_stop(self) -> None:
        policy = TrialPolicy(attempts=3, verdict="majority", early_stop=False)
        definition, calls = scripted_eval({"flaky": ["pass", "pass", "fail"]}, policy=policy)
        await run_eval(definition)
        assert calls["flaky"] == 3

    @asynctest
    async def test_retries_errors_without_counting_them_as_attempts(self) -> None:
        definition, _ = scripted_eval(
            {"unstable": ["error", "pass"]}, policy=TrialPolicy(attempts=1, error_retries=1)
        )
        (result,) = (await run_eval(definition)).cases
        assert (result.outcome, result.passes, result.errors) == ("pass", 1, 1)

    @asynctest
    async def test_decides_from_counted_trials_when_errors_end_the_case(self) -> None:
        # With 'all', one failure decides the case, and a later error cannot change that.
        definition, _ = scripted_eval(
            {"broken": ["fail", "error"], "unknown": ["pass", "error"]},
            policy=TrialPolicy(attempts=3, early_stop=False),
        )
        cases = (await run_eval(definition)).cases
        assert [c.outcome for c in cases] == ["fail", "error"]

    @asynctest
    async def test_an_error_trial_ends_a_case_that_has_no_retries(self) -> None:
        definition, calls = scripted_eval(
            {"a": ["error", "pass", "pass"]}, policy=TrialPolicy(attempts=3, early_stop=False)
        )
        result = await run_eval(definition)
        assert result.cases[0].outcome == "error"
        assert calls["a"] == 1

    @asynctest
    async def test_a_verdict_that_asks_for_more_passes_than_there_are_trials_fails_the_case(
        self,
    ) -> None:
        definition, _ = scripted_eval(
            {"a": ["pass", "fail", "pass"]}, policy=TrialPolicy(attempts=3, verdict=AtLeast(3))
        )
        result = await run_eval(definition)
        assert result.cases[0].outcome == "fail"
        assert result.cases[0].reason == (
            "1 of 2 trials passed, needs 3; equals: expected right, got wrong"
        )

    @asynctest
    async def test_the_majority_of_an_even_number_of_attempts_needs_more_than_half(self) -> None:
        definition, _ = scripted_eval(
            {"a": ["pass", "fail", "pass", "fail"]},
            policy=TrialPolicy(attempts=4, verdict="majority", early_stop=False),
        )
        result = await run_eval(definition)
        assert result.cases[0].outcome == "fail"
        assert (result.cases[0].reason or "").startswith("2 of 4 trials passed, needs 3")
