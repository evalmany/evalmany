"""The options of `describe_eval` that reach the run, one behavior test for each.

`describe_eval` takes the options of `start_run` (`RUN_OPTIONS` in `trialkit.core.validate` lists
them), with the same meaning and defaults. A call that forgets to pass one on leaves the run with
the default, and the module still passes: the budget is not a limit, `partial_checks="fail"` is not
a failure. The first tests compare the signatures of `describe_eval` and `eval_suite` with the
list. The others set one option on a marked module and check what a user sees: the outcome of a
test, the exit status of pytest, or a field of the record. The other options are in `test_form.py`
(the policy, `checks` and `trial_timeout_ms`), `test_recording.py` (`reporters`) and
`test_config.py` (`config`).
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest

from python.core.tests.support import keyword_defaults
from python.pytest.tests.support import read_run, read_runs, run_module, verbose
from trialkit.core import AtLeast
from trialkit.core._validate import RUN_OPTIONS
from trialkit.pytest import describe_eval, eval_suite, with_defaults

# The keywords of each function that are not options of a run.
OTHER_KEYWORDS: dict[Callable[..., Any], set[str]] = {
    describe_eval: {"task", "trials", "verdict", "early_stop", "error_retries", "checks"},
    eval_suite: {"name", "concurrency"},
}
MISSING = object()


@pytest.mark.parametrize(
    "function", OTHER_KEYWORDS, ids=[function.__name__ for function in OTHER_KEYWORDS]
)
def test_takes_each_option_of_a_run_with_the_default_of_the_list_and_nothing_else(
    function: Callable[..., Any],
) -> None:
    keywords = keyword_defaults(function)

    # A run in a test module records its events in a file unless the caller gives reporters:
    # `None` is the one default that the list does not have.
    assert {name: keywords.get(name, MISSING) for name in RUN_OPTIONS} == {
        **RUN_OPTIONS,
        "reporters": None,
    }
    assert set(keywords) == set(RUN_OPTIONS) | OTHER_KEYWORDS[function]


def test_error_retries_runs_another_trial_after_a_trial_that_ended_in_error(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from trialkit.pytest import describe_eval

        CALLS = []

        def flaky(text, ctx):
            # The first call fails as a lost connection does, and the later calls answer.
            CALLS.append(text)
            if len(CALLS) == 1:
                raise ConnectionError("connection refused")
            return text

        pytestmark = describe_eval("demo", task=flaky, error_retries=1, reporters=[RECORD])

        def test_flaky(run):
            assert run("ok") == "ok"
        """,
        "-v",
    )

    result.assert_outcomes(passed=1)
    result.stdout.re_match_lines([verbose("test_flaky", "PASSED (1/1 trials passed, 1 error)")])
    run = read_run(pytester)
    assert run.started["policy"]["errorRetries"] == 1
    case = run.case("test_flaky")
    assert (case["outcome"], case["passes"], case["errors"]) == ("pass", 1, 1)
    assert len(run.of_type("TrialStarted")) == 2


def test_shared_policy_defaults_validate_at_binding() -> None:
    with pytest.raises(ValueError, match=r"^trials must be an integer >= 1, got 0$"):
        with_defaults(trials=0)
    with pytest.raises(ValueError, match=r"^verdict needs 2 passes, but there are 1 trials$"):
        with_defaults(verdict=AtLeast(2))
    with pytest.raises(TypeError, match="trals"):
        with_defaults(trals=3)  # type: ignore[call-arg]  # test the runtime refusal
    bound = with_defaults(trials=3, verdict=AtLeast(2))
    with pytest.raises(ValueError, match=r"^verdict needs 2 passes, but there are 1 trials$"):
        bound.describe_eval("invalid", task=len, trials=1, reporters=[])


def test_shared_policy_defaults_apply_in_both_forms_and_keep_record_identity(
    pytester: pytest.Pytester,
) -> None:
    pytester.makepyfile(
        trialkit_settings="""
        from trialkit.pytest import with_defaults

        _bound = with_defaults(trials=5, verdict="majority", early_stop=False, error_retries=1)
        describe_eval = _bound.describe_eval
        eval_suite = _bound.eval_suite
        """
    )
    result = run_module(
        pytester,
        """
        from trialkit.pytest import with_defaults
        from trialkit_settings import describe_eval, eval_suite as shared_eval_suite

        other = with_defaults(trials=2)

        @describe_eval("body", task=task, trials=None, early_stop=True, reporters=[RECORD])
        class TestBody:
            def test_body(self, run):
                assert run("ok") == "ok"

        definition = define(case("same"), name="shared", early_stop=None, error_retries=0)
        test_shared = shared_eval_suite(
            definition, reporters=[RECORD], config={"model": "fake"}, labels={"mode": "bound"}
        )
        assert definition.trials is None and definition.verdict is None
        test_direct = eval_suite(
            define(case("same"), name="shared", trials=5, verdict="majority", early_stop=False),
            reporters=[RECORD], config={"model": "fake"}, labels={"mode": "direct"},
        )
        test_other = other.eval_suite(define(case("same"), name="other"), reporters=[RECORD])
        test_override = shared_eval_suite(
            define(case("same"), name="override", trials=1, verdict="all", early_stop=True),
            reporters=[RECORD],
        )
        """,
    )

    result.assert_outcomes(passed=5)
    runs = read_runs(pytester)
    body = next(run for run in runs if run.started["evalName"] == "body")
    assert body.started["policy"] == {
        "trials": 5,
        "verdict": "majority",
        "earlyStop": True,
        "errorRetries": 1,
    }
    assert len(body.of_type("TrialCompleted")) == 3
    bound, direct = [run for run in runs if run.started["evalName"] == "shared"]
    for key in ("policy", "config", "configHash", "dataset"):
        assert bound.started[key] == direct.started[key]
    assert len(bound.of_type("TrialCompleted")) == len(direct.of_type("TrialCompleted")) == 5
    other = next(run for run in runs if run.started["evalName"] == "other")
    assert len(other.of_type("TrialCompleted")) == 2
    overridden = next(run for run in runs if run.started["evalName"] == "override")
    assert overridden.started["policy"] == {
        "trials": 1,
        "verdict": "all",
        "earlyStop": True,
        "errorRetries": 1,
    }


def test_one_class_for_each_model_records_the_labels_of_its_own_run(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from trialkit.pytest import describe_eval

        @describe_eval("triage", task=task, labels={"model": "mini"}, reporters=[RECORD])
        class TestMini:
            def test_double_charge(self, run):
                assert run("ok") == "ok"

        @describe_eval("triage", task=task, labels={"model": "full"}, reporters=[RECORD])
        class TestFull:
            def test_double_charge(self, run):
                assert run("ok") == "ok"
        """,
    )

    result.assert_outcomes(passed=2)
    runs = read_runs(pytester)
    assert sorted(run.started["labels"]["model"] for run in runs) == ["full", "mini"]
    # The two runs have one eval name and one case id: only the labels tell them apart.
    for run in runs:
        assert run.started["evalName"] == "triage"
        assert [e["caseId"] for e in run.of_type("CaseCompleted")] == ["test_double_charge"]
    assert runs[0].started["runId"] != runs[1].started["runId"]


def test_filter_skips_the_cases_that_it_does_not_match_and_reads_the_marks_of_a_case(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from trialkit.pytest import describe_eval, eval_case

        pytestmark = describe_eval(
            "demo", task=task, filter=lambda case: "regression" in case.tags, reporters=[RECORD]
        )

        @eval_case(tags=["regression"])
        def test_kept(run):
            assert run("ok") == "ok"

        def test_dropped(run):
            raise AssertionError("it must not run")
        """,
        "-rs",
    )

    result.assert_outcomes(passed=1, skipped=1)
    run = read_run(pytester)
    dropped = run.case("test_dropped")
    assert (dropped["outcome"], dropped["reason"]) == ("skip", "filtered out")
    assert run.case("test_kept")["outcome"] == "pass"


@pytest.mark.parametrize(
    ("option", "outcomes", "status"),
    [
        ("", {"passed": 1, "skipped": 1, "deselected": 1}, pytest.ExitCode.OK),
        (
            ', partial_checks="fail"',
            {"passed": 1, "failed": 1, "deselected": 1},
            pytest.ExitCode.TESTS_FAILED,
        ),
    ],
    ids=["the default skips", "fail fails"],
)
def test_partial_checks_sets_the_outcome_of_a_set_check_that_a_selection_left_partial(
    pytester: pytest.Pytester, option: str, outcomes: dict[str, int], status: pytest.ExitCode
) -> None:
    result = run_module(
        pytester,
        f"""
        from trialkit.pytest import describe_eval

        pytestmark = describe_eval(
            "demo", task=task, checks=[rate("all pass").at_least(1)], reporters=[RECORD]{option}
        )

        def test_a(run):
            assert run("ok") == "ok"

        def test_b(run):
            assert run("ok") == "ok"
        """,
        "-k",
        "test_a or checks",
    )

    result.assert_outcomes(**outcomes)
    assert result.ret == status
    (check,) = read_run(pytester).of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == (
        "skip" if option == "" else "fail",
        "partial: 1 of 2 cases ran",
    )


def test_token_budget_stops_the_run_when_its_trials_used_the_tokens_and_fails_the_session(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(
        pytester,
        """
        from trialkit.pytest import describe_eval

        pytestmark = describe_eval("demo", task=task, token_budget=10, reporters=[RECORD])

        def test_first(run):
            assert run("spend") == "spend"

        def test_second(run):
            assert run("spend") == "spend"
        """,
        "-rs",
    )

    # The first case used the whole budget. The second does not start: its test skips.
    result.assert_outcomes(passed=1, skipped=1)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    run = read_run(pytester)
    assert run.summary["stoppedBy"] == "tokenBudget"
    second = run.case("test_second")
    assert (second["outcome"], second["reason"]) == ("skip", "token budget of 10 reached")
