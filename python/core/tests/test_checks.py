"""Tests of the set checks. They mirror `packages/core/test/checks.test.ts`."""

from __future__ import annotations

import decimal
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import replace
from typing import Any, cast

import pytest

from evalmany.core import (
    CaseResult,
    Dataset,
    EvalCase,
    EvalDefinition,
    Rate,
    ScoreValue,
    rate,
    run_eval,
    tag,
)
from evalmany.core._checks import RateCheck
from evalmany.core.adapter import create_suite, eval_settings, start_run
from python.core.tests.support import (
    MemoryReporter,
    Step,
    assert_frames_of_core_are_hidden,
    asynctest,
    scripted_eval,
)


def tagged_eval(
    scripts: Mapping[str, Sequence[Step]], tags: Mapping[str, Sequence[str]], **overrides: Any
) -> EvalDefinition[str, str, str]:
    definition, _ = scripted_eval(scripts, **overrides)
    cases = [replace(c, tags=tuple(tags.get(c.id, ()))) for c in definition.dataset.cases]
    return replace(definition, dataset=Dataset(id="tagged", cases=cases))


def case_result(outcome: Any, passes: int = 0, failures: int = 0) -> CaseResult:
    return CaseResult(
        case_id="x",
        tags=(),
        outcome=outcome,
        trials=(),
        passes=passes,
        failures=failures,
        errors=0,
    )


class TestSetChecks:
    @asynctest
    async def test_passes_or_fails_on_the_rate_of_the_covered_cases(self) -> None:
        definition = tagged_eval(
            {"a": ["pass"], "b": ["pass"], "c": ["fail"]},
            {"a": ["regression"], "b": ["regression"], "c": ["other"]},
            checks=[
                rate("regressions", where=tag("regression")).at_least(1),
                rate("all").at_least(0.9),
            ],
        )
        checks = (await run_eval(definition)).checks
        assert [(c.name, c.outcome) for c in checks] == [("regressions", "pass"), ("all", "fail")]
        assert (
            checks[1].reason == "2/3 cases passed (66.7%, 95% CI 20.8%\u201393.9%); needs ≥ 90.0%"
        )
        assert checks[1].value == pytest.approx(2 / 3)
        assert checks[1].data is not None
        assert checks[1].data["passes"] == 2
        assert checks[1].data["n"] == 3
        assert checks[1].data["threshold"] == 0.9

    @asynctest
    async def test_skips_a_check_when_covered_cases_did_not_run_or_fails_it_with_partial_checks(
        self,
    ) -> None:
        definition = tagged_eval(
            {"a": ["pass"], "b": ["pass"]}, {}, checks=[rate("all").at_least(1)]
        )

        def only_a(case: EvalCase[Any, Any]) -> bool:
            return case.id == "a"

        skipped = await run_eval(definition, filter=only_a)
        assert (skipped.checks[0].outcome, skipped.checks[0].reason) == (
            "skip",
            "partial: 1 of 2 cases ran",
        )
        assert skipped.summary.ok is False
        failed = await run_eval(definition, filter=only_a, partial_checks="fail")
        assert (failed.checks[0].outcome, failed.checks[0].reason) == (
            "fail",
            "partial: 1 of 2 cases ran",
        )

    @asynctest
    async def test_skips_a_check_when_a_runner_ran_only_some_cases(self) -> None:
        definition = tagged_eval(
            {"a": ["pass"], "b": ["pass"]}, {}, checks=[rate("all").at_least(1)]
        )
        run = await start_run(definition)
        await run.run_case(definition.dataset.cases[0])
        result = await run.finish()
        assert result.checks[0].outcome == "skip"
        assert result.summary.ok is True

    @asynctest
    async def test_ends_in_error_when_a_covered_case_errored_or_no_case_matches(self) -> None:
        definition = tagged_eval(
            {"a": ["pass"], "b": ["error"]},
            {},
            checks=[rate("all").at_least(0.5), rate("none", where=tag("missing")).at_least(1)],
        )
        checks = (await run_eval(definition)).checks
        assert [(c.outcome, c.reason) for c in checks] == [
            ("error", "1 of 2 cases errored"),
            ("error", "no cases match"),
        ]

    @asynctest
    async def test_skips_a_check_whose_covered_cases_are_all_xfail_or_xpass(self) -> None:
        definition, _ = scripted_eval(
            {"known": ["fail"], "fixed": ["pass"]}, checks=[rate("all").at_least(1)]
        )
        cases = [replace(c, xfail="bug 7") for c in definition.dataset.cases]
        result = await run_eval(replace(definition, dataset=Dataset(id="x", cases=cases)))
        assert (result.checks[0].outcome, result.checks[0].reason) == (
            "skip",
            "every covered case is xfail or xpass",
        )

    @asynctest
    async def test_leaves_xfail_and_xpass_cases_out_of_the_rate(self) -> None:
        definition, _ = scripted_eval(
            {"a": ["pass"], "b": ["fail"]}, checks=[rate("all").at_least(1)]
        )
        cases = [replace(c, xfail="known") if c.id == "b" else c for c in definition.dataset.cases]
        result = await run_eval(replace(definition, dataset=Dataset(id="x", cases=cases)))
        assert (result.checks[0].outcome, result.checks[0].value) == ("pass", 1)

    @asynctest
    async def test_a_case_with_a_skip_mark_never_makes_a_check_partial(self) -> None:
        definition, _ = scripted_eval(
            {"a": ["pass"], "b": ["pass"]}, checks=[rate("all").at_least(1)]
        )
        cases = [replace(c, skip="later") if c.id == "b" else c for c in definition.dataset.cases]
        result = await run_eval(replace(definition, dataset=Dataset(id="x", cases=cases)))
        assert result.checks[0].outcome == "pass"
        assert result.summary.ok is True

    @asynctest
    async def test_a_check_that_covers_only_cases_with_a_skip_mark_is_an_error(self) -> None:
        definition, _ = scripted_eval({"a": ["pass"]}, checks=[rate("all").at_least(1)])
        cases = [replace(c, skip="later") for c in definition.dataset.cases]
        result = await run_eval(replace(definition, dataset=Dataset(id="x", cases=cases)))
        assert (result.checks[0].outcome, result.checks[0].reason) == ("error", "no cases match")

    @asynctest
    async def test_can_rate_trials_instead_of_cases(self) -> None:
        definition, _ = scripted_eval(
            {"a": ["pass", "fail", "pass"]},
            trials=3,
            verdict="majority",
            early_stop=False,
            checks=[rate("trials", over="trials").at_least(0.6)],
        )
        check = (await run_eval(definition)).checks[0]
        assert check.outcome == "pass"
        assert check.data is not None
        assert (check.data["passes"], check.data["n"]) == (2, 3)

    @asynctest
    async def test_compares_the_new_rate_with_a_baseline_interval(self) -> None:
        async def run(passes: int) -> Any:
            scripts: dict[str, list[Step]] = {}
            for index in range(20):
                scripts[str(index)] = ["pass" if index < passes else "fail"]
            definition, _ = scripted_eval(
                scripts, checks=[rate("baseline").not_worse_than(Rate(20, 20))]
            )
            return (await run_eval(definition)).checks[0]

        near = await run(18)
        assert near.outcome == "pass"
        assert near.data["baseline"] == {"passes": 20, "n": 20}
        collapsed = await run(0)
        assert collapsed.outcome == "fail"
        assert "change 95% CI" in collapsed.reason

    @pytest.mark.parametrize(
        "baseline",
        [
            None,
            {},
            Rate(-1, 2),
            Rate(3, 2),
            Rate(0, 0),
            Rate(cast(Any, 1.5), 2),
            Rate(cast(Any, math.nan), 2),
            Rate(1, 10**400),
        ],
    )
    def test_rejects_invalid_baseline_at_construction(self, baseline: Any) -> None:
        with pytest.raises(ValueError, match="baseline"):
            rate("x").not_worse_than(baseline)

    @asynctest
    async def test_rejects_trial_rates_with_multi_trial_early_stop(self) -> None:
        for check in (
            rate("trials", over="trials").at_least(0.5),
            rate("trials", over="trials").not_worse_than(Rate(1, 1)),
        ):
            definition, _ = scripted_eval({"a": ["pass", "pass"]}, trials=2, checks=[check])
            message = "over 'trials'.*early_stop true.*trials 2"
            with pytest.raises(ValueError, match=message):
                await run_eval(definition)
            with pytest.raises(ValueError, match=message):
                create_suite(definition)
            with pytest.raises(ValueError, match=message):
                eval_settings("x", task=lambda value: value, trials=2, checks=[check])
            fixed, _ = scripted_eval(
                {"a": ["pass", "pass"]}, trials=2, early_stop=False, checks=[check]
            )
            assert (await run_eval(fixed)).checks[0].outcome == "pass"
            single, _ = scripted_eval({"a": ["pass"]}, trials=1, checks=[check])
            assert (await run_eval(single)).checks[0].outcome == "pass"

    def test_rejects_a_threshold_outside_0_to_1(self) -> None:
        with pytest.raises(ValueError, match='rate "x": threshold must be from 0 to 1, got 95'):
            rate("x").at_least(95)

    @pytest.mark.parametrize("threshold", [-0.1, 1.5, math.nan, math.inf, True, "0.5"])
    def test_rejects_a_threshold_that_is_not_a_number_from_0_to_1(self, threshold: Any) -> None:
        with pytest.raises(ValueError, match="threshold must be from 0 to 1"):
            rate("x").at_least(threshold)

    @pytest.mark.parametrize(("over", "text"), [("trial", '"trial"'), ("", '""'), (1, "1")])
    def test_rejects_an_over_that_is_not_cases_or_trials_when_rate_is_called(
        self, over: Any, text: str
    ) -> None:
        message = f"rate \"x\": over must be 'cases' or 'trials', got {text}"
        with pytest.raises(ValueError, match=re.escape(message)):
            rate("x", over=over)

    @pytest.mark.parametrize("over", [None, "cases"])
    @asynctest
    async def test_over_cases_is_the_default_also_for_none(self, over: Any) -> None:
        definition, _ = scripted_eval(
            {"a": ["pass"]}, checks=[rate("x", over=over, where=None).at_least(1)]
        )
        check = (await run_eval(definition)).checks[0]
        assert check.outcome == "pass"
        assert check.reason is not None
        assert "1/1 cases passed" in check.reason

    @asynctest
    async def test_uses_the_result_of_where_as_a_boolean(self) -> None:
        def where(case: EvalCase[Any, Any]) -> Any:
            return True if "x" in case.tags else None

        definition = tagged_eval(
            {"a": ["pass"], "b": ["fail"]},
            {"a": ["x"], "b": []},
            checks=[rate("x", where=where).at_least(1)],
        )
        check = (await run_eval(definition)).checks[0]
        assert check.outcome == "pass"
        assert check.data is not None
        assert (check.data["passes"], check.data["n"]) == (1, 1)

    @asynctest
    async def test_gives_the_check_the_covered_cases_that_have_a_verdict_only(self) -> None:
        received: list[list[str]] = []

        class Recording:
            name = "recording"

            def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
                received.append([r.case_id for r in results])
                return ScoreValue(1, passed=True)

        definition, _ = scripted_eval(
            {"pass": ["pass"], "fail": ["fail"], "known": ["fail"], "fixed": ["pass"]},
            checks=[Recording()],
        )
        cases = [
            replace(c, xfail="bug") if c.id in ("known", "fixed") else c
            for c in definition.dataset.cases
        ]
        await run_eval(replace(definition, dataset=Dataset(id="x", cases=cases)))
        assert received == [["pass", "fail"]]


class TestTheResultOfASetCheck:
    @staticmethod
    async def run_with(result: object) -> Any:
        class Custom:
            name = "custom"

            def evaluate(self, results: Sequence[CaseResult]) -> Any:
                return result

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[Custom()])
        reporter = MemoryReporter()
        return await run_eval(definition, reporters=[reporter])

    @pytest.mark.parametrize(
        ("result", "problem"),
        [
            (ScoreValue(math.nan, passed=True), "value NaN; it must be a finite number"),
            (ScoreValue(math.inf, passed=True), "value Infinity; it must be a finite number"),
            (ScoreValue("1", passed=True), 'value "1"; it must be a finite number'),  # type: ignore[arg-type]
            (ScoreValue(1, "yes"), 'passed "yes"; it must be a boolean'),  # type: ignore[arg-type]
            (ScoreValue(1, passed=True, reason=5), "reason 5; it must be a string"),  # type: ignore[arg-type]
            (
                None,
                "null; it must be a ScoreValue(value, passed); "
                "pass is the event field, not the constructor argument",
            ),
            (
                3,
                "3; it must be a ScoreValue(value, passed); "
                "pass is the event field, not the constructor argument",
            ),
        ],
    )
    @asynctest
    async def test_ends_in_error_and_the_reason_names_the_check(
        self, result: object, problem: str
    ) -> None:
        run = await self.run_with(result)
        assert [(c.name, c.outcome, c.error_class, c.reason) for c in run.checks] == [
            ("custom", "error", "misuse", f'check "custom" returned {problem}')
        ]
        assert run.reporter_errors == ()
        assert run.summary.ok is False

    @asynctest
    async def test_accepts_a_value_outside_0_to_1_because_the_schema_asks_for_a_number(
        self,
    ) -> None:
        run = await self.run_with(ScoreValue(450, passed=True, reason="p95 in ms"))
        assert (
            run.checks[0].outcome,
            run.checks[0].error_class,
            run.checks[0].value,
            run.checks[0].reason,
        ) == (
            "pass",
            None,
            450,
            "p95 in ms",
        )

    @asynctest
    async def test_records_the_check_under_its_own_name_with_value_reason_and_data_only(
        self,
    ) -> None:
        run = await self.run_with(ScoreValue(1, passed=False, data={"n": 2}))
        check = run.checks[0]
        assert (
            check.name,
            check.outcome,
            check.value,
            check.reason,
            check.data,
            check.error_class,
        ) == (
            "custom",
            "fail",
            1,
            None,
            {"n": 2},
            None,
        )

    @asynctest
    async def test_fails_with_the_message_when_evaluate_raises_an_error_of_the_check(self) -> None:
        class Raising:
            name = "custom"

            def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
                raise RuntimeError("no data")

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[Raising()])
        run = await run_eval(definition)
        check = run.checks[0]
        # The message is the reason, with no prefix. A failed check makes the run not `ok`.
        assert (check.outcome, check.reason, check.value, check.error_class) == (
            "fail",
            "no data",
            None,
            None,
        )
        assert run.summary.checks["fail"] == 1
        assert not run.summary.ok

    @asynctest
    async def test_uses_the_name_of_the_error_when_its_message_is_empty(self) -> None:
        class Raising:
            name = "custom"

            def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
                raise KeyError

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[Raising()])
        check = (await run_eval(definition)).checks[0]
        assert (check.outcome, check.reason, check.error_class) == ("fail", "KeyError", None)

    @asynctest
    async def test_ends_in_error_when_evaluate_raises_an_infrastructure_error(self) -> None:
        class Raising:
            name = "custom"

            def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
                raise ConnectionError("the store is unreachable")

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[Raising()])
        check = (await run_eval(definition)).checks[0]
        assert (check.outcome, check.error_class, check.reason) == (
            "error",
            "infrastructure",
            "the check threw: the store is unreachable",
        )

    @asynctest
    async def test_ends_in_error_when_where_raises(self) -> None:
        class Raising:
            name = "custom"

            def where(self, case: EvalCase[Any, Any]) -> bool:
                raise RuntimeError("bad where")

            def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
                return ScoreValue(1, passed=True)

        definition, _ = scripted_eval({"a": ["pass"]}, checks=[Raising()])
        check = (await run_eval(definition)).checks[0]
        assert (check.outcome, check.error_class, check.reason) == (
            "error",
            "misuse",
            "the check threw: bad where",
        )

    @asynctest
    async def test_a_custom_check_may_have_a_where(self) -> None:
        seen: list[list[str]] = []

        class Covering:
            name = "covering"

            def where(self, case: EvalCase[Any, Any]) -> bool:
                return "x" in case.tags

            def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
                seen.append([r.case_id for r in results])
                return ScoreValue(1, passed=True)

        definition = tagged_eval({"a": ["pass"], "b": ["pass"]}, {"a": ["x"]}, checks=[Covering()])
        await run_eval(definition)
        assert seen == [["a"]]


class TestRateReason:
    @pytest.mark.parametrize(
        ("passes", "n", "shown"),
        [
            # Each of these is exactly 6.25, 31.25, 56.25 and 81.25 percent. ECMAScript `toFixed`
            # rounds half up, to 6.3; the format of Python rounds half to even, to 6.2.
            (1, 16, "6.3%"),
            (5, 16, "31.3%"),
            (9, 16, "56.3%"),
            (13, 16, "81.3%"),
            (3, 16, "18.8%"),
            (0, 7, "0.0%"),
            (7, 7, "100.0%"),
            (1, 3, "33.3%"),
        ],
    )
    def test_rounds_percentages_as_typescript_does(self, passes: int, n: int, shown: str) -> None:
        check = rate("x", over="trials").at_least(0)
        reason = check.evaluate([case_result("pass", passes, n - passes)]).reason
        assert reason is not None
        assert reason.startswith(f"{passes}/{n} trials passed ({shown}, ")

    def test_formats_percentages_the_same_in_any_decimal_context(self) -> None:
        check = rate("x", over="trials").at_least(0.0625)
        expected = check.evaluate([case_result("pass", 1, 15)]).reason
        with decimal.localcontext(decimal.Context(prec=2, rounding=decimal.ROUND_DOWN)):
            assert check.evaluate([case_result("pass", 1, 15)]).reason == expected
        assert expected is not None
        assert expected.endswith("needs ≥ 6.3%")

    def test_shows_a_rate_over_no_case_as_not_a_number_with_the_whole_interval(self) -> None:
        result = rate("x", over="cases").at_least(0.9).evaluate([])

        assert math.isnan(result.value)
        assert result.passed is False
        assert result.reason == "0/0 cases passed (NaN%, 95% CI 0.0%\u2013100.0%); needs ≥ 90.0%"

    @pytest.mark.parametrize(
        ("threshold", "shown"),
        [
            (-0.5, "-50.0%"),
            (-0.0004, "-0.0%"),
            (-0.0, "0.0%"),
            (math.inf, "Infinity%"),
            (-math.inf, "-Infinity%"),
            (math.nan, "NaN%"),
        ],
    )
    def test_shows_a_threshold_that_at_least_refuses_as_typescript_does(
        self, threshold: float, shown: str
    ) -> None:
        # `toFixed` of ECMAScript writes the sign of a negative number (also of -0.04, which it
        # rounds to -0.0), no sign for -0, and `NaN` and `Infinity` as words.
        check = RateCheck(name="x", where=None, over="cases", threshold=threshold)

        reason = check.evaluate([case_result("pass", 1, 0)]).reason

        assert reason is not None
        assert reason.endswith(f"needs ≥ {shown}")

    def test_hides_its_frames_in_the_error_of_a_wrong_option(self) -> None:
        with pytest.raises(ValueError, match="threshold must be from 0 to 1") as from_at_least:
            rate("x").at_least(2)
        with pytest.raises(ValueError, match="over must be") as from_rate:
            rate("x", over="runs")  # type: ignore[arg-type]

        assert_frames_of_core_are_hidden(from_at_least.value)
        assert_frames_of_core_are_hidden(from_rate.value)
