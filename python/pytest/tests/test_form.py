"""The test form in pytest: `describe_eval`, `eval_case`, the fixtures `run` and `score`.

Each test writes a small test module and runs pytest on it with `pytester`. `FORM` is the start of
every such module: a task, a scorer and a record. The checks of the declaration (options, marks on
a function) are at the end of the module.
"""

from __future__ import annotations

import inspect
import textwrap
import xml.etree.ElementTree as ET
from types import SimpleNamespace
from typing import Any, cast

import pytest

from evalmany.core import AtLeast
from evalmany.core.adapter import EvalSuite, EvalTestContext, create_eval_suite, eval_settings
from evalmany.core.util import canonical_json, sha256_hex
from evalmany.pytest import describe_eval, eval_case
from pytest_evalmany import _form
from pytest_evalmany._form import body_of
from pytest_evalmany._runs import Binding
from python.pytest.tests.support import assert_case_outcomes, read_run, read_runs, verbose

# The start of each test module of this file.
FORM = '''
import asyncio
import pytest

from evalmany.core import EvalCase, ScoreValue, jsonl_file, rate, scorer, tag
from evalmany.pytest import describe_eval, eval_case

RECORD = jsonl_file(dir="results")


# The tests call the fixtures `eval_run` and `eval_score` by these short names.
@pytest.fixture
def run(eval_run):
    return eval_run


@pytest.fixture
def score(eval_score):
    return eval_score

CALLS = []


@scorer(name="exact", version="1")
def exact(case, output, ctx):
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected!r}, got {output!r}")


def classify(text, ctx=None):
    """The task: a ticket text to a label. `throw` raises an infrastructure error, `bug` raises an
    error that is no infrastructure problem, and `skip` skips the case."""
    CALLS.append(text)
    if text == "throw":
        raise ConnectionError("connection refused")
    if text == "bug":
        raise ValueError("bad input")
    if text == "skip":
        ctx.skip("no account")
    return "billing" if "charged" in text else "bug" if "error" in text else "other"
'''


def write_form(pytester: pytest.Pytester, source: str, *, conftest: str | None = None) -> None:
    """Writes `test_demo.py`: `FORM`, then `source`."""
    pytester.makepyfile(test_demo=FORM + textwrap.dedent(source))
    if conftest is not None:
        pytester.makeconftest(conftest)


def run_form(
    pytester: pytest.Pytester, source: str, *args: str, conftest: str | None = None
) -> pytest.RunResult:
    write_form(pytester, source, conftest=conftest)
    return pytester.runpytest(*args)


PASSING = """
    pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

    def test_double_charge(run):
        assert run("I was charged twice.") == "billing"

    async def test_crash(run):
        assert await run("I see an error on upload.") == "bug"
"""


def test_async_fixtures_report_missing_await_without_a_coroutine_warning(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("missing await", task=classify, reporters=[RECORD])

        async def test_run_bare(eval_run):
            eval_run("charged")

        async def test_run_assigned(eval_run):
            pending = eval_run("charged")

        async def test_score_bare(eval_score):
            eval_score(exact, "billing", "billing")

        async def test_score_assigned(eval_score):
            pending = eval_score(exact, "billing", "billing")

        async def test_assertion_only():
            assert classify("charged") == "billing"
        """,
        "-W",
        "error::RuntimeWarning",
    )
    result.assert_outcomes(passed=1, failed=4, warnings=0)
    trials = read_run(pytester).of_type("TrialCompleted")
    assert [(trial["outcome"], trial.get("errorClass")) for trial in trials] == [
        ("error", "misuse"),
        ("error", "misuse"),
        ("error", "misuse"),
        ("error", "misuse"),
        ("pass", None),
    ]
    assert [trial["error"]["message"] for trial in trials[:4]] == [
        "run() was not awaited",
        "run() was not awaited",
        "score() was not awaited",
        "score() was not awaited",
    ]


def test_blocking_eval_fixtures_called_inside_asyncio_run_fail_even_when_caught(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        @scorer(name="blocked", version="1")
        def blocked(case, output, ctx):
            CALLS.append("score")
            return ScoreValue(1, True)

        pytestmark = describe_eval("blocking", task=classify, reporters=[RECORD])

        def test_run(eval_run):
            async def on_loop():
                with pytest.raises(RuntimeError, match="block the thread"):
                    eval_run("no task call")
            asyncio.run(on_loop())
            assert CALLS == []

        def test_score(eval_score):
            async def on_loop():
                with pytest.raises(RuntimeError, match="block the thread"):
                    eval_score(blocked, "no scorer call")
            asyncio.run(on_loop())
            assert CALLS == []
        """,
    )
    result.assert_outcomes(failed=2, warnings=0)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert "block the thread" in result.stdout.str()
    trials = read_run(pytester).of_type("TrialCompleted")
    assert {trial["caseId"] for trial in trials} == {"test_run", "test_score"}
    assert [(trial["outcome"], trial["errorClass"], trial["scores"]) for trial in trials] == [
        ("error", "misuse", []),
        ("error", "misuse", []),
    ]


def test_marked_scope_prepares_the_full_inventory_once(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    registrations: list[list[str]] = []

    def capture(settings: Any, cases: Any, **options: Any) -> EvalSuite:
        registrations.append([case_id for case_id, _ in cases])
        return create_eval_suite(settings, cases, **options)

    monkeypatch.setattr(_form, "create_eval_suite", capture)
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_a():
            pass

        def test_b():
            pass
        """,
        "test_demo.py::test_a",
    )
    result.assert_outcomes(passed=1)
    assert registrations == [["test_a", "test_b"]]
    assert read_run(pytester).started["dataset"]["size"] == 2


def test_visited_transitively_empty_scope_cannot_pass_with_another_test(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        from pathlib import Path

        @describe_eval("empty", task=classify)
        class TestEmpty:
            class TestNested:
                def helper(self):
                    pass

        def test_unrelated():
            Path("unexpected-task").touch()
        """,
    )
    assert result.ret == pytest.ExitCode.INTERRUPTED
    result.stdout.fnmatch_lines(["*TestEmpty*has no case owned by that scope*"])
    assert not (pytester.path / "unexpected-task").exists()


@pytest.mark.parametrize("selection", [("--collect-only",), ("-k", "test_kept")])
def test_bad_tag_names_the_native_item_even_when_deselected(
    pytester: pytest.Pytester, selection: tuple[str, ...]
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("bad marks", task=classify, reporters=[RECORD])

        def test_kept():
            pass

        @eval_case(tags=[chr(0xD800)])
        def test_bad():
            pass
        """,
        *selection,
    )
    assert result.ret == pytest.ExitCode.INTERRUPTED
    result.stdout.fnmatch_lines(["*test_demo.py::test_bad.tags*a string has a lone surrogate*"])
    assert read_runs(pytester) == []


@pytest.mark.parametrize("method", ["__iter__", "__getitem__"])
@pytest.mark.parametrize(
    "options",
    [
        pytest.param((), id="default"),
        pytest.param(("--continue-on-collection-errors",), id="continue"),
    ],
)
def test_metadata_read_error_drops_only_its_eval(
    pytester: pytest.Pytester, method: str, options: tuple[str, ...]
) -> None:
    result = run_form(
        pytester,
        f"""
        class Broken(dict):
            def {method}(self, *args):
                raise RuntimeError("metadata unavailable")

        @describe_eval(
            "broken", task=classify, checks=[rate("all").at_least(1)], reporters=[RECORD]
        )
        class TestBroken:
            @eval_case(metadata=Broken(region="local"))
            def test_bad(self):
                pytest.fail("bad case ran")

            def test_sibling(self):
                pytest.fail("other case in broken eval ran")

        @describe_eval("healthy", task=classify, reporters=[RECORD])
        class TestHealthy:
            def test_healthy(self, run):
                assert run("charged twice") == "billing"

        def test_ordinary():
            pass
        """,
        *options,
        "-k",
        "not test_bad",
    )
    if options:
        result.assert_outcomes(passed=2, errors=1, deselected=3)
        assert result.ret == pytest.ExitCode.TESTS_FAILED
        assert [run.started["evalName"] for run in read_runs(pytester)] == ["healthy"]
    else:
        result.assert_outcomes(errors=1, deselected=3)
        assert result.ret == pytest.ExitCode.INTERRUPTED
        assert not read_runs(pytester)
    result.stdout.fnmatch_lines(
        [
            "*test_demo.py::TestBroken::test_bad.metadata could not be read: metadata unavailable*",
            "*ERROR test_demo.py::TestBroken -*",
        ]
    )
    assert "INTERNALERROR" not in result.stdout.str()


@pytest.mark.parametrize("method", ["__iter__", "__getitem__"])
def test_metadata_read_preserves_pytest_exit(pytester: pytest.Pytester, method: str) -> None:
    result = run_form(
        pytester,
        f"""
        class ExitFromMetadata(dict):
            def {method}(self, *args):
                pytest.exit("stop during metadata read", returncode=19)

        @describe_eval("exit", task=classify, reporters=[RECORD])
        class TestExit:
            @eval_case(metadata=ExitFromMetadata(region="local"))
            def test_case(self):
                pytest.fail("eval case ran after a session exit")

        def test_other():
            pytest.fail("unrelated test ran after a session exit")
        """,
        "--continue-on-collection-errors",
    )
    assert result.ret == 19
    result.stdout.fnmatch_lines(["*Exit: stop during metadata read*"])
    result.stdout.no_fnmatch_line("*unrelated test ran after a session exit*")
    assert not read_runs(pytester)


@pytest.mark.parametrize("redact", ["None", "lambda event: event"])
@pytest.mark.parametrize("keyword", ["def", "async def"])
def test_body_preserves_pytest_exit(pytester: pytest.Pytester, keyword: str, redact: str) -> None:
    result = run_form(
        pytester,
        f"""
        @describe_eval("exit", task=classify, trials=2, reporters=[RECORD], redact={redact})
        class TestExit:
            {keyword} test_case(self):
                pytest.exit("stop from the body", returncode=19)

        def test_other():
            pytest.fail("unrelated test ran after a session exit")
        """,
    )
    assert result.ret == 19
    result.stdout.fnmatch_lines(["*Exit: stop from the body*"])
    result.stdout.no_fnmatch_line("*unrelated test ran after a session exit*")
    run = read_run(pytester)
    assert run.summary["stoppedBy"] == "error"
    assert run.summary["ok"] is False
    (completed,) = run.of_type("RunCompleted")
    assert completed["openCaseIds"] == ["test_case"]
    (started,) = run.of_type("TrialStarted")
    assert (started["caseId"], started["trial"]) == ("test_case", 1)
    assert not run.of_type("TrialCompleted")
    assert not run.of_type("CaseCompleted")


@pytest.mark.parametrize("keyword", ["def", "async def"])
def test_body_xfail_is_misuse(pytester: pytest.Pytester, keyword: str) -> None:
    result = run_form(
        pytester,
        f"""
        @describe_eval("xfail", task=classify, reporters=[RECORD])
        class TestXfail:
            {keyword} test_case(self):
                pytest.xfail("known bug")
        """,
    )
    result.assert_outcomes(failed=1)
    result.stdout.fnmatch_lines(["*pytest.xfail()*eval_case(xfail=*"])
    trial = read_run(pytester).of_type("TrialCompleted")[0]
    assert trial["outcome"] == "error"
    assert trial["errorClass"] == "misuse"


def test_failed_test_form_includes_logs_before_later_skip(pytester: pytest.Pytester) -> None:
    result = run_form(
        pytester,
        """
        def logged(text, ctx):
            ctx.log(f"form trial {ctx.trial}")
            if ctx.trial == 3:
                ctx.skip("stop")
            return text

        pytestmark = describe_eval(
            "skip logs", task=logged, trials=3, early_stop=False, reporters=[RECORD]
        )

        def test_failed(run):
            assert run("wrong") == "right"
        """,
    )
    result.assert_outcomes(failed=1)
    assert "form trial 1" in result.stdout.str()
    assert "form trial 3" in result.stdout.str()


def test_each_test_function_is_a_case_and_a_def_test_and_an_async_test_both_run(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(pytester, PASSING, "-v")

    result.assert_outcomes(passed=2)
    result.stdout.re_match_lines(
        [
            verbose("test_double_charge", "PASSED (1/1 trials passed)"),
            verbose("test_crash", "PASSED (1/1 trials passed)"),
        ]
    )
    run = read_run(pytester)
    assert run.started["evalName"] == "classify"
    assert run.started["dataset"]["id"] == "classify"
    assert run.started["dataset"]["size"] == 2
    assert [e["caseId"] for e in run.of_type("CaseCompleted")] == [
        "test_double_charge",
        "test_crash",
    ]
    assert run.types[0] == "RunStarted"
    assert run.types[-1] == "RunCompleted"


def test_timeout_cleanup_does_not_stop_later_cases(pytester: pytest.Pytester) -> None:
    result = run_form(
        pytester,
        """
        class Resource:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                await asyncio.Event().wait()

        pytestmark = describe_eval(
            "cleanup", task=classify, trial_timeout_ms=2_000, reporters=[RECORD]
        )

        async def test_timeout():
            async with Resource(), Resource():
                await asyncio.Event().wait()

        def test_next():
            assert True
        """,
    )

    # The timeout is a real timer. Cleanup errors must not replace its infrastructure error.
    # `test_timeout` waits forever, so the limit only has to be long enough for the trivial
    # `test_next` to finish under load, on the same limit.
    result.assert_outcomes(failed=1, passed=1)
    assert "TimeoutError: trial timed out" in result.stdout.str()
    assert "run stopped early by error" not in result.stdout.str()
    run = read_run(pytester)
    assert [run.case(case_id)["outcome"] for case_id in ("test_timeout", "test_next")] == [
        "error",
        "pass",
    ]


def test_cancellation_ignoring_scorer_does_not_hang_pytest(
    pytester: pytest.Pytester,
) -> None:
    write_form(
        pytester,
        """
        @scorer(name="stubborn", version="1")
        async def stubborn(case, output, ctx):
            while True:
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    continue

        pytestmark = describe_eval(
            "stubborn", task=classify, trial_timeout_ms=2_000, reporters=[RECORD]
        )

        async def test_timeout(score):
            await score(stubborn, "x")

        def test_next():
            assert True
        """,
    )
    # The trial uses a real timer; the subprocess limit protects against a stuck Runner.close.
    # `test_timeout` never ends by itself, so the limit is long enough for `test_next` under load.
    result = pytester.runpytest_subprocess(timeout=30)

    result.assert_outcomes(failed=1, passed=1)
    assert "TimeoutError: trial timed out" in result.stdout.str()


def test_a_pytest_eval_records_and_reads_agent_spans(pytester: pytest.Pytester) -> None:
    result = run_form(
        pytester,
        """
        def traced(text, ctx):
            ctx.span({
                "name": "chat",
                "spanId": "chat-1",
                "attributes": {"gen_ai.operation.name": "chat"},
                "status": "ok",
            })
            return text

        pytestmark = describe_eval("spans", task=traced, reporters=[RECORD])

        def test_traced(run):
            assert run("right") == "right"
        """,
    )

    result.assert_outcomes(passed=1)
    trial = next(event for event in read_run(pytester).of_type("TrialCompleted"))
    assert trial["spans"] == [
        {
            "name": "chat",
            "spanId": "chat-1",
            "attributes": {"gen_ai.operation.name": "chat"},
            "status": "ok",
        }
    ]


def test_the_record_has_the_input_hash_the_run_attachment_and_the_implicit_score(
    pytester: pytest.Pytester,
) -> None:
    run_form(pytester, PASSING)

    run = read_run(pytester)
    text = "I was charged twice."
    case = run.case("test_double_charge")
    assert case["inputHash"] == "sha256:" + sha256_hex(canonical_json(text))
    attachments = [e for e in run.of_type("AttachmentAdded") if e["caseId"] == "test_double_charge"]
    assert [(e["name"], e["value"]) for e in attachments] == [
        ("run", {"input": text, "output": "billing"})
    ]
    trial = next(e for e in run.of_type("TrialCompleted") if e["caseId"] == "test_double_charge")
    scores = trial["scores"]
    assert scores == [{"name": "assert", "version": "1", "value": 1.0, "pass": True}]


def test_trials_run_the_body_again_with_the_same_fixture_values_and_show_their_counts(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval(
            "flaky", task=classify, trials=3, verdict="majority", early_stop=False,
            reporters=[RECORD],
        )
        SEEN = []

        @pytest.fixture
        def shared():
            return object()

        def test_flaky(run, shared):
            SEEN.append(id(shared))
            # The first trial fails, the other two pass: the majority passes.
            assert len(SEEN) != 1
            assert run("I was charged twice.") == "billing"

        def test_the_fixture_value_is_the_same_in_each_trial():
            assert len(set(SEEN)) == 1
        """,
        "-v",
        "--junitxml=report.xml",
        "-o",
        "junit_family=xunit2",
    )

    result.assert_outcomes(passed=2)
    result.stdout.re_match_lines([verbose("test_flaky", "PASSED (2/3 trials passed)")])
    properties = ET.parse(pytester.path / "report.xml").getroot().findall(".//property")
    assert [(p.get("name"), p.get("value")) for p in properties] == [
        ("trials", "2/3 trials passed"),
        ("trials", "3/3 trials passed"),
    ]
    assert len(read_run(pytester).of_type("TrialStarted")) == 6


def test_only_required_function_arguments_receive_fixtures(pytester: pytest.Pytester) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("arguments", task=classify, reporters=[RECORD])

        @pytest.fixture(autouse=True)
        def optional():
            return "fixture value"

        @pytest.fixture
        def dependent(optional):
            return optional

        @pytest.mark.parametrize("case", ["first", "second"])
        def test_arguments(run, dependent, case, optional="default"):
            assert dependent == "fixture value"
            assert optional == "default"
            assert case in ("first", "second")
            assert run("I was charged twice.") == "billing"
        """,
    )

    result.assert_outcomes(passed=2)
    assert len(read_run(pytester).of_type("TrialStarted")) == 2


def test_body_reads_public_fixture_values_without_private_fixture_info() -> None:
    seen: list[tuple[str, str]] = []

    def test_case(required: str, optional: str = "default") -> None:
        seen.append((required, optional))

    item = cast(
        "pytest.Function", SimpleNamespace(funcargs={"required": "fixture", "optional": "autouse"})
    )
    binding = cast("Binding", SimpleNamespace(function=test_case, is_async=False))
    body_of(item, binding)(cast("EvalTestContext", object()))
    assert seen == [("fixture", "default")]


def test_the_counts_of_a_case_tell_passes_failures_and_errors_apart_also_when_two_are_equal(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        from evalmany.core import AtLeast

        pytestmark = describe_eval(
            "mixed", task=classify, trials=4, verdict=AtLeast(1), early_stop=False,
            reporters=[RECORD],
        )
        N = {"split": 0, "mixed": 0}

        def test_split(run):
            # Trials 1 and 2 pass, trials 3 and 4 fail: as many passes as failures.
            N["split"] += 1
            assert N["split"] <= 2

        def test_mixed(run):
            # Trial 1 passes, trials 2 and 3 fail, and trial 4 ends in `error`.
            N["mixed"] += 1
            if N["mixed"] == 4:
                run("throw")
            assert N["mixed"] == 1
        """,
        "-v",
    )

    result.assert_outcomes(passed=2)
    result.stdout.re_match_lines(
        [
            verbose("test_split", "PASSED (2/4 trials passed)"),
            verbose("test_mixed", "PASSED (1/3 trials passed, 1 error)"),
        ]
    )


def test_the_counts_are_a_property_next_to_those_that_the_test_records_and_a_skipped_case_has_none(
    pytester: pytest.Pytester,
) -> None:
    run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_double_charge(run, record_property):
            record_property("model", "mini")
            assert run("I was charged twice.") == "billing"

        @eval_case(skip="not ready")
        def test_later(run):
            raise AssertionError("it must not run")
        """,
        "--junitxml=report.xml",
        "-o",
        "junit_family=xunit2",
    )

    root = ET.parse(pytester.path / "report.xml").getroot()
    properties = {
        case.get("name"): [
            (p.get("name"), p.get("value")) for p in case.findall("./properties/property")
        ]
        for case in root.iter("testcase")
    }
    assert properties == {
        "test_double_charge": [("model", "mini"), ("trials", "1/1 trials passed")],
        "test_later": [],
    }


def test_a_failed_body_fails_its_test_with_the_counts_the_assertion_and_the_line_of_the_body(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval(
            "classify", task=classify, trials=2, early_stop=False, reporters=[RECORD]
        )

        def test_wrong(run):
            assert run("I see an error on upload.") == "other"
        """,
    )

    result.assert_outcomes(failed=1)
    # The README promises the failure counts and the last failing assertion's traceback.
    result.stdout.fnmatch_lines(
        [
            '>*assert run("I see an error on upload.") == "other"',
            "E*AssertionError: 0/2 trials passed, needs 2; assert 'bug' == 'other'",
        ]
    )
    for frame_of in ("*form.py*", "*adapter.py*", "*testform.py*", "*trial.py*"):
        result.stdout.no_fnmatch_line(frame_of)
    run = read_run(pytester)
    assert run.case("test_wrong")["outcome"] == "fail"
    (trial,) = run.of_type("TrialCompleted")[:1]
    assert trial["scores"][0]["reason"].startswith("assert 'bug' == 'other'")


def test_a_task_error_fails_its_test_and_records_the_error(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_error(run):
            run("throw")
        """,
        "-rf",
    )

    result.assert_outcomes(failed=1)
    assert_case_outcomes(pytester, {"test_error": "error"})
    (trial,) = read_run(pytester).of_type("TrialCompleted")
    assert (trial["error"]["name"], trial["error"]["message"]) == (
        "ConnectionError",
        "connection refused",
    )
    # The README promises that infrastructure errors fail with InfrastructureError.
    result.stdout.fnmatch_lines(
        [
            "E*InfrastructureError: 0/0 trials passed, 1 error, needs 1; "
            "ConnectionError: connection refused",
        ]
    )
    for frame_of in ("*form.py*", "*runs.py*", "*trial.py*", "*util.py*", "*_base.py*"):
        result.stdout.no_fnmatch_line(frame_of)


def test_task_cancellation_crosses_the_plain_body_thread(pytester: pytest.Pytester) -> None:
    result = run_form(
        pytester,
        """
        async def cancel(text):
            raise asyncio.CancelledError("upstream cancelled")

        pytestmark = describe_eval("cancel", task=cancel, reporters=[RECORD])

        def test_uncaught(eval_run):
            eval_run("x")

        def test_except_exception(eval_run):
            try:
                eval_run("x")
            except Exception:
                pass

        def test_handled(eval_run):
            with pytest.raises(asyncio.CancelledError, match="upstream cancelled"):
                eval_run("x")
        """,
    )
    result.assert_outcomes(failed=2, passed=1)
    run = read_run(pytester)
    assert run.case("test_handled")["outcome"] == "pass"
    for trial in run.of_type("TrialCompleted"):
        if trial["caseId"] != "test_handled":
            assert trial["outcome"] == "error"
            assert trial["errorClass"] == "infrastructure"
            assert trial["error"]["name"] == "CancelledError"


def test_a_task_error_that_is_no_infrastructure_problem_fails_its_test_with_its_message(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_bug(run):
            run("bug")
        """,
        "-rf",
    )

    result.assert_outcomes(failed=1)
    # The README promises a failing assertion with its trial counts and reason.
    result.stdout.fnmatch_lines(
        [
            "E*AssertionError: 0/1 trials passed, needs 1; bad input",
        ]
    )
    result.stdout.no_fnmatch_line("*InfrastructureError*")
    case = read_run(pytester).case("test_bug")
    assert (case["outcome"], case["reason"]) == (
        "fail",
        "0 of 1 trials passed, needs 1; assert: bad input",
    )


def test_pytest_skip_skips_the_case_and_pytest_fail_is_a_failure_and_not_an_error(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_away(run):
            pytest.skip("no account")

        def test_fails(run):
            pytest.fail("the output is wrong")
        """,
        "-rs",
    )

    result.assert_outcomes(skipped=1, failed=1)
    assert_case_outcomes(pytester, {"test_away": "skip", "test_fails": "fail"})
    assert read_run(pytester).case("test_away")["reason"] == "no account"


def test_pytest_fail_that_handles_an_infrastructure_error_is_a_failure_as_an_assert_is(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_fail(run):
            try:
                run("throw")
            except ConnectionError:
                pytest.fail("the model is down")

        def test_assert(run):
            try:
                run("throw")
            except ConnectionError:
                raise AssertionError("the model is down")
        """,
    )

    # The body handled the error and gave its own verdict: the case failed, it did not end in
    # `error`, whether the body used `pytest.fail` or an assertion.
    result.assert_outcomes(failed=2)
    result.stdout.no_fnmatch_line("*InfrastructureError*")
    run = read_run(pytester)
    assert [run.case(case_id)["outcome"] for case_id in ("test_fail", "test_assert")] == [
        "fail",
        "fail",
    ]


def test_pytest_skip_in_an_async_test_skips_the_case_and_calls_nothing_after_it(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        async def test_away(run):
            pytest.skip("no account")
            await run("I was charged twice.")

        async def test_stays(run):
            assert await run("I was charged twice.") == "billing"
        """,
        "-rs",
    )

    result.assert_outcomes(passed=1, skipped=1)
    run = read_run(pytester)
    away = run.case("test_away")
    assert (away["outcome"], away["reason"]) == ("skip", "no account")
    assert run.case("test_stays")["outcome"] == "pass"
    # The skip came before the call of `run`: the case has no input.
    assert "inputHash" not in away


def test_pytest_skip_after_the_verdict_was_decided_keeps_the_verdict_and_before_it_skips_the_case(
    pytester: pytest.Pytester,
) -> None:
    # Three trials, and the majority needs two. Early stop is off, so every trial runs.
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval(
            "classify", task=classify, trials=3, verdict="majority", early_stop=False,
            reporters=[RECORD],
        )
        TRIALS = {}

        def trial_of(test):
            TRIALS[test] = TRIALS.get(test, 0) + 1
            return TRIALS[test]

        def test_passed_then_skipped(run):
            if trial_of("passed") == 3:
                pytest.skip("no account")
            assert run("I was charged twice.") == "billing"

        def test_failed_then_skipped(run):
            if trial_of("failed") == 3:
                pytest.skip("no account")
            assert run("I was charged twice.") == "other"

        def test_skipped_while_the_verdict_is_open(run):
            if trial_of("open") == 2:
                pytest.skip("no account")
            assert run("I was charged twice.") == "billing"
        """,
    )

    # The two trials that counted decided the first two cases. The third has one pass so far.
    result.assert_outcomes(passed=1, failed=1, skipped=1)
    run = read_run(pytester)
    cases = {
        e["caseId"]: (e["outcome"], e["passes"], e["failures"])
        for e in run.of_type("CaseCompleted")
    }
    assert cases == {
        "test_passed_then_skipped": ("pass", 2, 0),
        "test_failed_then_skipped": ("fail", 0, 2),
        "test_skipped_while_the_verdict_is_open": ("skip", 1, 0),
    }


def test_pytest_skip_without_a_reason_skips_the_case_with_an_empty_reason(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_away(run):
            pytest.skip()

        async def test_away_async(run):
            pytest.skip()
        """,
    )

    result.assert_outcomes(skipped=2)
    run = read_run(pytester)
    for case_id in ("test_away", "test_away_async"):
        case = run.case(case_id)
        assert (case["outcome"], case["reason"]) == ("skip", "")


def test_passing_cases_pass_in_pytest_and_in_the_record(pytester: pytest.Pytester) -> None:
    result = run_form(pytester, PASSING)

    result.assert_outcomes(passed=2)
    assert_case_outcomes(pytester, {"test_double_charge": "pass", "test_crash": "pass"})


def test_a_plugin_that_calls_the_test_function_itself_does_not_get_the_call_of_a_case(
    pytester: pytest.Pytester,
) -> None:
    # A plugin for coroutine tests may do this. The body of a case runs as the trials of its case.
    result = run_form(
        pytester,
        PASSING,
        conftest="""
        def pytest_pyfunc_call(pyfuncitem):
            raise AssertionError("another plugin called the test function")
        """,
    )

    result.assert_outcomes(passed=2)


def test_an_evalcase_parameter_and_eval_case_give_tags_metadata_skip_and_xfail_to_cases(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        TICKETS = [
            EvalCase(id="refund-1", input="I was charged twice.", expected="billing"),
            EvalCase(id="bug-1", input="error", expected="bug", tags=["regression"]),
            EvalCase(id="later", input="x", expected="x", skip="not ready"),
            EvalCase(id="known", input="error", expected="other", xfail="bug 7"),
            EvalCase(id="fixed", input="error", expected="bug", xfail="bug 8"),
        ]

        @pytest.mark.parametrize("ticket", TICKETS)
        def test_ticket(run, ticket):
            assert run(ticket.input) == ticket.expected

        @eval_case(tags=["a"], metadata={"lang": "en"})
        def test_marked(run):
            assert run("I was charged twice.") == "billing"
        """,
        "-rs",
    )

    result.assert_outcomes(passed=4, skipped=2, warnings=1)
    run = read_run(pytester)
    outcomes = {e["caseId"]: e["outcome"] for e in run.of_type("CaseCompleted")}
    assert outcomes == {
        "test_ticket[refund-1]": "pass",
        "test_ticket[bug-1]": "pass",
        "test_ticket[later]": "skip",
        "test_ticket[known]": "xfail",
        "test_ticket[fixed]": "xpass",
        "test_marked": "pass",
    }
    started = [
        e
        for e in run.of_type("CaseStarted")
        if e["caseId"] in ("test_marked", "test_ticket[bug-1]")
    ]
    assert {e["caseId"]: e["tags"] for e in started} == {
        "test_ticket[bug-1]": ["regression"],
        "test_marked": ["a"],
    }
    assert "inputHash" not in run.case("test_ticket[later]")


def test_the_warning_of_an_xpass_case_reports_the_line_of_its_test_function(
    pytester: pytest.Pytester,
) -> None:
    write_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        @eval_case(xfail="bug 8")
        def test_fixed(run):
            assert run("I see an error on upload.") == "bug"
        """,
    )

    result = pytester.runpytest()

    # pytest names the first line of a decorated function: the line of its first decorator.
    lines = (pytester.path / "test_demo.py").read_text("utf-8").splitlines()
    line = 1 + next(number for number, text in enumerate(lines) if text.startswith("@eval_case"))
    # The README promises an xpass warning; its location is the case declaration.
    result.stdout.fnmatch_lines(
        [
            f"*test_demo.py:{line}: PytestWarning: marked xfail (bug 8) but passed; *",
            '*@eval_case(xfail="bug 8")',
        ]
    )


def test_the_warning_of_an_xpass_case_on_the_first_line_of_its_file_reports_line_1(
    pytester: pytest.Pytester,
) -> None:
    # pytest counts lines from 0, so the first line is `0`, which is no reason to say "no line".
    pytester.makepyfile(
        test_demo="""
        def test_fixed(eval_run):
            assert eval_run("ok") == "ok"


        from evalmany.core import jsonl_file
        from evalmany.pytest import describe_eval, eval_case


        def task(text, ctx):
            return text


        pytestmark = describe_eval("demo", task=task, reporters=[jsonl_file(dir="results")])
        test_fixed = eval_case(xfail="bug 8")(test_fixed)
        """
    )

    result = pytester.runpytest()

    # The README promises an xpass warning, including for a case on the first line.
    result.stdout.fnmatch_lines(
        [
            "*test_demo.py:1: PytestWarning: marked xfail (bug 8) but passed; *",
            "*def test_fixed(eval_run):",
        ]
    )


def collected(pytester: pytest.Pytester, source: str, *args: str) -> list[str]:
    """The test ids that pytest collects from the module, without the file name."""
    write_form(pytester, source)
    result = pytester.runpytest("--collect-only", "-q", *args)
    return [line.partition("::")[2] for line in result.outlines if "::" in line]


def test_an_evalcase_parameter_gives_its_id_to_the_test_id_so_a_new_case_renames_no_other(
    pytester: pytest.Pytester,
) -> None:
    source = """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        TICKETS = [
            EvalCase(id="refund-1", input="I was charged twice.", expected="billing"),
            EvalCase(id="bug-1", input="error", expected="bug"),
        ]

        @pytest.mark.parametrize("ticket", TICKETS)
        def test_ticket(run, ticket):
            assert run(ticket.input) == ticket.expected

        @pytest.mark.parametrize("number", [1, 2])
        def test_number(run, number):
            assert run("x") == "other"

        @pytest.mark.parametrize("ticket, label", [(EvalCase(id="pair", input="x"), "other")])
        def test_pair(run, ticket, label):
            assert run(ticket.input) == label
        """

    before = collected(pytester, source)
    after = collected(
        pytester,
        source.replace(
            "TICKETS = [",
            'TICKETS = [\n            EvalCase(id="new", input="x", expected="other"),',
        ),
    )

    assert before == [
        "test_ticket[refund-1]",
        "test_ticket[bug-1]",
        "test_number[1]",
        "test_number[2]",
        "test_pair[pair-other]",
    ]
    # The ids of the other cases stay: `compare` then sees a new case, and no case that changed.
    assert after == ["test_ticket[new]", *before]


def test_ids_and_pytest_param_give_the_test_id_before_the_id_of_the_case(
    pytester: pytest.Pytester,
) -> None:
    ids = collected(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify)

        ONE = EvalCase(id="one", input="x", expected="x")

        @pytest.mark.parametrize("case", [ONE], ids=["first"])
        def test_ids(run, case):
            pass

        @pytest.mark.parametrize("case", [pytest.param(ONE, id="second")])
        def test_param(run, case):
            pass

        @pytest.mark.parametrize("case", [ONE], ids=lambda case: "third")
        def test_function(run, case):
            pass
        """,
    )

    assert ids == ["test_ids[first]", "test_param[second]", "test_function[third]"]


@pytest.mark.parametrize("disabled", ["false", "true"])
def test_the_id_of_a_case_is_escaped_as_pytest_escapes_the_ids_that_it_is_given(
    pytester: pytest.Pytester, disabled: str
) -> None:
    pytester.makeini(
        "[pytest]\n"
        f"disable_test_id_escaping_and_forfeit_all_rights_to_community_support = {disabled}\n"
    )

    ids = collected(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify)

        ODD = [EvalCase(id="ünï code", input="x", expected="x")]

        @pytest.mark.parametrize("case", ODD)
        def test_default(run, case):
            pass

        @pytest.mark.parametrize("case", ODD, ids=lambda case: case.id)
        def test_ids(run, case):
            pass
        """,
    )

    default, with_ids = (name.partition("[")[2] for name in ids)
    assert default == with_ids
    assert ("ü" in default) == (disabled == "true")


def test_marks_from_an_evalcase_parameter_and_from_eval_case_are_refused(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify)

        @eval_case(tags=["a"])
        @pytest.mark.parametrize("ticket", [EvalCase(id="x", input="x", tags=["b"])])
        def test_both(run, ticket):
            pass
        """,
    )

    assert result.ret == pytest.ExitCode.INTERRUPTED
    # The README says an EvalCase parameter cannot be combined with eval_case.
    result.stdout.fnmatch_lines(
        [
            "*test_both*: the marks come from an EvalCase parameter and from eval_case: "
            "give them in one place"
        ]
    )


def test_two_evalcase_parameters_on_one_test_are_refused(pytester: pytest.Pytester) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify)

        @pytest.mark.parametrize("first", [EvalCase(id="a", input="x", tags=["a"])])
        @pytest.mark.parametrize("second", [EvalCase(id="b", input="x", tags=["b"])])
        def test_both(run, first, second):
            pass
        """,
    )

    assert result.ret == pytest.ExitCode.INTERRUPTED
    # The README rejects two EvalCase parameters for one case.
    result.stdout.fnmatch_lines(
        ["*test_both*: the test has more than one EvalCase parameter; a case has one set of marks"]
    )


@pytest.mark.parametrize("mark", ["skip", "xfail"])
@pytest.mark.parametrize("reason", ['""', "False", "5"])
def test_an_evalcase_parameter_with_a_mark_that_is_no_reason_fails_the_collection(
    pytester: pytest.Pytester, mark: str, reason: str
) -> None:
    # A row of data with `xfail: false` must not become a case that is known to fail.
    result = run_form(
        pytester,
        f"""
        pytestmark = describe_eval("classify", task=classify)

        @pytest.mark.parametrize("ticket", [EvalCase(id="x", input="x", {mark}={reason})])
        def test_ticket(run, ticket):
            pass
        """,
    )

    assert result.ret == pytest.ExitCode.INTERRUPTED
    # The README requires non-empty skip and xfail reasons.
    result.stdout.fnmatch_lines([f"*test_ticket[[]x].{mark} must be a non-empty string, got *"])


def test_pytest_mark_xfail_on_a_test_of_an_eval_is_refused_at_setup(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify)

        @pytest.mark.xfail(run=False)
        def test_known(run):
            pass
        """,
    )

    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.assert_outcomes(errors=1)
    # The README rejects pytest.mark.xfail and recommends eval_case instead.
    result.stdout.fnmatch_lines(
        ['*test_known: pytest.mark.xfail does not combine with trials*eval_case(xfail="reason")*']
    )


@pytest.mark.parametrize(
    ("item_name", "selection", "hook", "distributed"),
    [
        ("test_case", (), "pytest_collection_finish", False),
        ("set checks", (), "pytest_collection_finish", False),
        ("set checks", ("test_demo.py::set checks",), "pytest_collection_finish", False),
        ("test_case", (), "pytest_collection_finish", True),
        ("test_case", (), "pytest_collection_modifyitems", True),
    ],
)
def test_late_native_xfail_refuses_a_selected_test_form_item(
    pytester: pytest.Pytester,
    item_name: str,
    selection: tuple[str, ...],
    hook: str,
    *,
    distributed: bool,
) -> None:
    checks = "[Floor()]" if item_name == "set checks" else "[]"
    write_form(
        pytester,
        f"""
        class Floor:
            name = "floor"

            def evaluate(self, results):
                return ScoreValue(0, False)

        pytestmark = describe_eval(
            "classify", task=classify, checks={checks}, reporters=[RECORD]
        )

        def test_case(run):
            assert run("charged") == {"other" if item_name == "test_case" else "billing"!r}
        """,
        conftest=f"""
        import pytest

        @pytest.hookimpl(wrapper=True, tryfirst=True)
        def {hook}(session):
            yield
            for item in session.items:
                if item.name == {item_name!r}:
                    item.add_marker(pytest.mark.xfail(reason="quarantined"))
        """,
    )
    pytester.makepyfile(test_plain="def test_plain(): pass")

    args = ("--junitxml=report.xml", *selection)
    if distributed:
        pytest.importorskip("xdist")
        result = pytester.runpytest_subprocess("-n", "2", "--max-worker-restart=0", *args)
    else:
        result = pytester.runpytest(*args)

    assert result.ret == pytest.ExitCode.TESTS_FAILED
    passed = 0 if selection else 2 if item_name == "set checks" else 1
    result.assert_outcomes(passed=passed, errors=1)
    result.stdout.fnmatch_lines([f"*{item_name}: pytest.mark.xfail does not combine with trials*"])
    result.stdout.no_fnmatch_line("*worker*crashed*")
    report = ET.parse(pytester.path / "report.xml")
    errors = [
        test.attrib["name"] for test in report.iter("testcase") if test.find("error") is not None
    ]
    assert errors == [item_name]
    if item_name == "test_case" or selection:
        assert not list((pytester.path / "results").glob("*.jsonl"))


@pytest.mark.parametrize("phase", ["setup", "call"])
def test_native_xfail_added_by_a_fixture_cannot_mask_a_test_form_verdict(
    pytester: pytest.Pytester, phase: str
) -> None:
    result = run_form(
        pytester,
        f"""
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        @pytest.fixture
        def quarantine(request):
            def mark():
                request.applymarker(pytest.mark.xfail(reason="quarantined"))
            if {phase!r} == "setup":
                mark()
            return mark

        def test_passes(quarantine):
            if {phase!r} == "call":
                quarantine()

        def test_fails(quarantine):
            if {phase!r} == "call":
                quarantine()
            assert False, "wrong answer"
        """,
    )
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    if phase == "setup":
        result.assert_outcomes(errors=2)
        assert not list((pytester.path / "results").glob("*.jsonl"))
    else:
        result.assert_outcomes(failed=2)
    for name in ("test_passes", "test_fails"):
        result.stdout.fnmatch_lines([f"*{name}: pytest.mark.xfail does not combine with trials*"])


@pytest.mark.parametrize("phase", ["setup", "teardown"])
def test_native_fixture_failure_takes_precedence_over_an_xfail_mark(
    pytester: pytest.Pytester, phase: str
) -> None:
    result = run_form(
        pytester,
        f"""
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        @pytest.fixture
        def broken(request):
            if {phase!r} == "setup":
                request.applymarker(pytest.mark.xfail(reason="quarantined"))
            else:
                yield lambda: request.applymarker(pytest.mark.xfail(reason="quarantined"))
            raise RuntimeError("native fixture error")

        def test_case(broken):
            if {phase!r} == "teardown":
                broken()
            else:
                pytest.fail("should never run")
        """,
    )
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.assert_outcomes(errors=1, failed=int(phase == "teardown"))
    result.stdout.fnmatch_lines(["*RuntimeError: native fixture error*"])
    result.stdout.fnmatch_lines(["*pytest.mark.xfail does not combine with trials*"])


def test_native_xfail_is_refused_before_setup_can_exit_successfully(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        @pytest.fixture
        def exit_early():
            pytest.exit("unexpected early exit", returncode=0)

        @pytest.mark.xfail
        def test_case(exit_early):
            pytest.fail("should never run")
        """,
    )
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.assert_outcomes(errors=1)
    result.stdout.fnmatch_lines(["*test_case: pytest.mark.xfail does not combine with trials*"])
    result.stdout.no_fnmatch_line("*unexpected early exit*")


@pytest.mark.parametrize("mark", ["none", "skip", "teardown"])
def test_fixture_skip_and_teardown_reports_refuse_only_native_xfail(
    pytester: pytest.Pytester, mark: str
) -> None:
    result = run_form(
        pytester,
        f"""
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        @pytest.fixture
        def fixture(request):
            if {mark!r} == "skip":
                request.applymarker(pytest.mark.xfail(reason="quarantined"))
            if {mark!r} != "teardown":
                pytest.skip("out of test data")
            yield
            request.applymarker(pytest.mark.xfail(reason="quarantined"))

        def test_case(fixture):
            pass
        """,
        "--junitxml=report.xml",
    )
    marked = mark != "none"
    assert result.ret == (pytest.ExitCode.TESTS_FAILED if marked else pytest.ExitCode.OK)
    result.assert_outcomes(passed=int(mark == "teardown"), skipped=not marked, errors=int(marked))
    refusal = "*test_case: pytest.mark.xfail does not combine with trials*"
    if marked:
        result.stdout.fnmatch_lines([refusal])
        report = ET.parse(pytester.path / "report.xml")
        error = report.find(".//testcase/error")
        assert error is not None
        assert ("failed on teardown" if mark == "teardown" else "out of test data") in (
            error.attrib["message"]
        )
    else:
        result.stdout.no_fnmatch_line(refusal)


def test_native_call_hook_error_keeps_its_traceback_when_the_hook_marks_xfail(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_case():
            pass
        """,
        "--junitxml=report.xml",
        conftest="""
        import pytest

        def pytest_runtest_call(item):
            item.add_marker(pytest.mark.xfail(reason="quarantined"))
            raise RuntimeError("native call hook error")
        """,
    )
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    result.assert_outcomes(failed=1)
    result.stdout.fnmatch_lines(
        [
            "*RuntimeError: native call hook error*",
            "*test_case: pytest.mark.xfail does not combine with trials*",
        ]
    )
    report = ET.parse(pytester.path / "report.xml")
    failure = report.find(".//testcase/failure")
    assert failure is not None
    assert "RuntimeError: native call hook error" in failure.attrib["message"]


def test_a_skip_mark_of_pytest_skips_a_case_as_a_name_filter_does(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        @pytest.mark.skip(reason="not now")
        def test_later(run):
            raise AssertionError("it must not run")

        def test_now(run):
            assert run("I was charged twice.") == "billing"
        """,
    )

    result.assert_outcomes(passed=1, skipped=1)
    # The case did not run: it has no event, as with `-k`, and the run still has its 2 cases.
    run = read_run(pytester)
    assert [e["caseId"] for e in run.of_type("CaseCompleted")] == ["test_now"]
    assert run.started["dataset"]["size"] == 2


def test_describe_eval_on_a_function_and_a_module_without_a_test_fail_the_collection(
    pytester: pytest.Pytester,
) -> None:
    write_form(
        pytester,
        """
        @describe_eval("classify", task=classify)
        def test_function(run):
            pass
        """,
    )
    pytester.makepyfile(test_empty=FORM + "\npytestmark = describe_eval('empty', task=classify)\n")

    result = pytester.runpytest()

    assert result.ret == pytest.ExitCode.INTERRUPTED
    # The README rejects function marks and marked modules without tests.
    result.stdout.fnmatch_lines(
        [
            "*describe_eval marks a module or a class, and test_function is a function*",
            "*describe_eval marks test_empty.py, and it has no case owned by that scope*",
        ]
    )


@pytest.mark.parametrize("inner_marked", [False, True])
def test_nested_scopes_must_supply_cases_to_their_marked_owner(
    pytester: pytest.Pytester, *, inner_marked: bool
) -> None:
    inner = '@describe_eval("inner", task=classify, reporters=[RECORD])' if inner_marked else ""
    result = run_form(
        pytester,
        f"""
        @describe_eval(
            "outer", task=classify, reporters=[RECORD], checks=[rate("required").at_least(1)],
        )
        class TestOuter:
            {inner}
            class TestInner:
                def test_case(self, run):
                    assert run("charged twice") == "billing"
        """,
    )
    if inner_marked:
        assert result.ret == pytest.ExitCode.INTERRUPTED
        result.stdout.fnmatch_lines(["*TestOuter*no case owned by that scope*"])
    else:
        result.assert_outcomes(passed=2)
        assert read_run(pytester).started["evalName"] == "outer"


@pytest.mark.parametrize("empty", [False, True])
@pytest.mark.parametrize("strict", [False, True])
def test_native_empty_table_policy_and_explicit_skips_remain_distinct(
    pytester: pytest.Pytester, *, empty: bool, strict: bool
) -> None:
    mark = (
        '@pytest.mark.parametrize("row", [])'
        if empty
        else '@pytest.mark.skip(reason="intentional")'
    )
    parameter = ", row" if empty else ""
    result = run_form(
        pytester,
        f"""
        @describe_eval("table", task=classify, reporters=[RECORD])
        class TestTable:
            {mark}
            def test_row(self, run{parameter}):
                raise AssertionError("no task may run")

        def test_ordinary():
            pass
        """,
        "-o",
        f"empty_parameter_set_mark={'fail_at_collect' if strict else 'skip'}",
    )
    if empty and strict:
        assert result.ret == pytest.ExitCode.INTERRUPTED
        result.stdout.fnmatch_lines(["*Empty parameter set*"])
    else:
        result.assert_outcomes(passed=1, skipped=1)
        assert result.ret == pytest.ExitCode.OK
    assert read_runs(pytester) == []


def test_a_mark_that_is_set_on_a_function_by_hand_fails_the_collection_too(
    pytester: pytest.Pytester,
) -> None:
    # `pytestmark` of a function may be one mark and not a list, as it is for a module.
    result = run_form(
        pytester,
        """
        def test_function(run):
            pass

        test_function.pytestmark = describe_eval("classify", task=classify)
        """,
    )

    assert result.ret == pytest.ExitCode.INTERRUPTED
    # The README rejects describe_eval on a function.
    result.stdout.fnmatch_lines(
        ["*describe_eval marks a module or a class, and test_function is a function*"]
    )


@pytest.mark.parametrize(
    ("source", "node"),
    [
        (
            """
            pytestmark = [
                describe_eval("first", task=classify, reporters=[RECORD]),
                describe_eval("second", task=classify, reporters=[RECORD]),
            ]

            def test_a(run):
                assert run("I was charged twice.") == "billing"
            """,
            "test_demo.py",
        ),
        (
            """
            @describe_eval("first", task=classify, reporters=[RECORD])
            @describe_eval("second", task=classify, reporters=[RECORD])
            class TestTickets:
                def test_a(self, run):
                    assert run("I was charged twice.") == "billing"
            """,
            "test_demo.py::TestTickets",
        ),
        (
            """
            class TestTickets:
                pytestmark = [
                    describe_eval("first", task=classify, reporters=[RECORD]),
                    describe_eval("second", task=classify, reporters=[RECORD]),
                ]

                def test_a(self, run):
                    assert run("I was charged twice.") == "billing"
            """,
            "test_demo.py::TestTickets",
        ),
        (
            """
            @describe_eval("first", task=classify, reporters=[RECORD])
            @describe_eval("second", task=classify, reporters=[RECORD])
            class Base:
                def test_a(self, run):
                    assert run("I was charged twice.") == "billing"

            class TestTickets(Base):
                pass
            """,
            "test_demo.py::TestTickets",
        ),
        (
            """
            @describe_eval("first", task=classify, reporters=[RECORD])
            @describe_eval("second", task=classify, reporters=[RECORD])
            class Base:
                def test_a(self, run):
                    assert run("I was charged twice.") == "billing"

            class TestTickets(Base):
                pytestmark = [pytest.mark.filterwarnings("ignore")]
            """,
            "test_demo.py::TestTickets",
        ),
    ],
    ids=[
        "a module",
        "a class with two decorators",
        "a class with a list in its pytestmark",
        "a class that inherits two",
        "a class that sets other marks and inherits two",
    ],
)
def test_two_describe_eval_marks_on_one_module_or_class_fail_the_collection(
    pytester: pytest.Pytester, source: str, node: str
) -> None:
    # The last mark won without a word: the tests were the cases of the second eval, and the first
    # eval did not exist.
    result = run_form(pytester, source)

    assert result.ret == pytest.ExitCode.INTERRUPTED
    # The README rejects multiple describe_eval marks on one scope.
    result.stdout.fnmatch_lines(
        [f"*describe_eval marks {node} 2 times. A module or a class is one eval*"]
    )
    assert not (pytester.path / "results").exists()


def test_a_class_that_sets_one_describe_eval_beats_the_two_that_it_inherits(
    pytester: pytest.Pytester,
) -> None:
    # The marks of a base class and the mark of its subclass do not add up: the closest one counts.
    result = run_form(
        pytester,
        """
        @describe_eval("first", task=classify, reporters=[RECORD])
        @describe_eval("second", task=classify, reporters=[RECORD])
        class Base:
            def test_a(self, run):
                assert run("I was charged twice.") == "billing"

        @describe_eval("own", task=classify, reporters=[RECORD])
        class TestTickets(Base):
            pass
        """,
    )

    result.assert_outcomes(passed=1)
    assert read_run(pytester).started["evalName"] == "own"


def test_a_module_without_a_test_fails_only_when_describe_eval_marks_it(
    pytester: pytest.Pytester,
) -> None:
    pytester.makepyfile(test_helpers="CONSTANT = 1\n")
    marks = "[describe_eval('empty', task=classify), pytest.mark.filterwarnings('ignore')]"
    pytester.makepyfile(test_empty=FORM + f"\npytestmark = {marks}\n")

    unmarked = pytester.runpytest("test_helpers.py")
    # The mark is one of two on the module: it still makes the module an eval with no case.
    marked = pytester.runpytest("test_empty.py")

    assert unmarked.ret == pytest.ExitCode.NO_TESTS_COLLECTED
    assert marked.ret == pytest.ExitCode.INTERRUPTED
    # The README rejects a marked module with no test functions.
    marked.stdout.fnmatch_lines(
        ["*describe_eval marks test_empty.py, and it has no case owned by that scope*"]
    )


@pytest.mark.parametrize(
    "metadata",
    ['{"key": object()}', "5", '{"nested": {"x": 1}}', '{"key": float("nan")}'],
)
def test_metadata_that_is_not_json_fails_the_collection_of_its_test(
    pytester: pytest.Pytester, metadata: str
) -> None:
    # The dataset is hashed, so each case must have valid marks. Collection names the test.
    result = run_form(
        pytester,
        f"""
        pytestmark = describe_eval("classify", task=classify)

        @eval_case(metadata={metadata})
        def test_a(run):
            pass
        """,
    )

    assert result.ret == pytest.ExitCode.INTERRUPTED
    # The README requires JSON metadata and identifies the invalid case.
    result.stdout.fnmatch_lines(["*test_a.metadata*"])


@pytest.mark.parametrize(
    "source",
    [
        """
        pytestmark = [describe_eval("classify", task=classify), eval_case(metadata={"k": object()})]
        def test_a(run):
            pass
        """,
        """
        @describe_eval("classify", task=classify)
        @eval_case(metadata={"k": object()})
        class TestCases:
            def test_a(self, run):
                pass
        """,
        """
        pytestmark = describe_eval("classify", task=classify)
        @pytest.mark.parametrize(
            "case", [EvalCase(id="broken", input="x", metadata={"k": object()})]
        )
        def test_a(run, case):
            pass
        """,
    ],
    ids=["module mark", "class mark", "case parameter"],
)
def test_invalid_metadata_names_the_collected_test_for_every_mark_source(
    pytester: pytest.Pytester, source: str
) -> None:
    result = run_form(pytester, source)

    assert result.ret == pytest.ExitCode.INTERRUPTED
    result.stdout.fnmatch_lines(["*test_a*.metadata*"])


def test_an_evalcase_parameter_whose_id_is_no_name_gets_the_id_that_pytest_makes(
    pytester: pytest.Pytester,
) -> None:
    ids = collected(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify)

        ODD = [
            EvalCase(id="", input="x"),
            EvalCase(id=5, input="y"),
            EvalCase(id="named", input="z"),
        ]

        @pytest.mark.parametrize("ticket", ODD)
        def test_ticket(run, ticket):
            pass
        """,
    )

    assert ids == ["test_ticket[ticket0]", "test_ticket[ticket1]", "test_ticket[named]"]


def test_a_class_is_one_eval_with_its_own_run_and_ids_that_start_at_the_class(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        @describe_eval("classify", task=classify, reporters=[RECORD])
        class TestClassify:
            def test_double_charge(self, run):
                assert run("I was charged twice.") == "billing"

        def test_outside():
            pass
        """,
        "--collect-only",
        "-q",
    )

    assert [line for line in result.outlines if line.startswith("test_demo.py::")] == [
        "test_demo.py::TestClassify::test_double_charge",
        "test_demo.py::test_outside",
    ]
    pytester.runpytest()
    assert [e["caseId"] for e in read_run(pytester).of_type("CaseCompleted")] == [
        "test_double_charge"
    ]


def test_two_classes_of_one_module_run_with_their_own_policy_and_record_their_own_run(
    pytester: pytest.Pytester,
) -> None:
    # The bar of a case belongs to its eval: there is no bar for one case alone. The same body
    # pattern, one failing trial in the middle, is decided by the policy of the class it is in.
    result = run_form(
        pytester,
        """
        from evalmany.core import AtLeast

        TRIALS = {}

        def passes_in(test, *failing):
            \"\"\"True unless the trial that runs now, 1, 2, 3 and so on, is one of `failing`.\"\"\"
            TRIALS[test] = TRIALS.get(test, 0) + 1
            return TRIALS[test] not in failing

        def classified(passes):
            return "billing" if passes else "other"

        @describe_eval("strict", task=classify, trials=20, verdict=AtLeast(16), reporters=[RECORD])
        class TestStrict:
            def test_every_trial_passes(self, run):
                assert run("I was charged twice.") == classified(True)

            def test_fifteen_of_twenty(self, run):
                assert run("I was charged twice.") == classified(
                    passes_in("fifteen", 4, 8, 12, 16, 20)
                )

        @describe_eval("loose", task=classify, trials=3, verdict="majority", reporters=[RECORD])
        class TestLoose:
            def test_two_of_three(self, run):
                assert run("I was charged twice.") == classified(passes_in("two", 2))

            def test_one_of_three(self, run):
                assert run("I was charged twice.") == classified(passes_in("one", 1, 3))
        """,
        "-v",
    )

    result.assert_outcomes(passed=2, failed=2)
    result.stdout.re_match_lines(
        [
            verbose("TestStrict::test_every_trial_passes", "PASSED (16/16 trials passed)"),
            verbose("TestStrict::test_fifteen_of_twenty", "FAILED"),
            verbose("TestLoose::test_two_of_three", "PASSED (2/3 trials passed)"),
            verbose("TestLoose::test_one_of_three", "FAILED"),
        ]
    )
    loose, strict = read_runs(pytester)
    assert (loose.started["evalName"], loose.started["policy"]) == (
        "loose",
        {"trials": 3, "verdict": "majority", "earlyStop": True, "errorRetries": 0},
    )
    assert (strict.started["evalName"], strict.started["policy"]) == (
        "strict",
        {"trials": 20, "verdict": {"atLeast": 16}, "earlyStop": True, "errorRetries": 0},
    )
    assert loose.started["runId"] != strict.started["runId"]
    for run, expected in [
        (strict, [("test_every_trial_passes", "pass", 16), ("test_fifteen_of_twenty", "fail", 20)]),
        (loose, [("test_two_of_three", "pass", 3), ("test_one_of_three", "fail", 3)]),
    ]:
        started = [e["caseId"] for e in run.of_type("TrialStarted")]
        assert [
            (e["caseId"], e["outcome"], started.count(e["caseId"]))
            for e in run.of_type("CaseCompleted")
        ] == expected


LOCATIONS = """
    def pytest_collection_finish(session):
        with open("locations.txt", "w") as file:
            for item in session.items:
                file.write(repr(item.location) + "\\n")
"""


def test_set_checks_is_the_last_test_of_the_eval_and_reports_the_line_of_the_declaration(
    pytester: pytest.Pytester,
) -> None:
    write_form(
        pytester,
        """
        pytestmark = describe_eval(
            "classify", task=classify, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_ok(run):
            assert run("I was charged twice.") == "billing"

        def test_bad(run):
            assert run("I was charged twice.") == "other"
        """,
        conftest=LOCATIONS,
    )

    result = pytester.runpytest("-v")

    lines = (pytester.path / "test_demo.py").read_text("utf-8").splitlines()
    declared = next(n for n, line in enumerate(lines) if line.startswith("pytestmark = "))
    shown = (pytester.path / "locations.txt").read_text("utf-8").splitlines()
    assert [location.split(", ")[-1] for location in shown] == [
        "'test_ok')",
        "'test_bad')",
        "'set checks')",
    ]
    assert shown[-1] == repr(("test_demo.py", declared, "set checks"))
    result.assert_outcomes(passed=1, failed=2)
    result.stdout.re_match_lines(
        [
            verbose("test_ok", "PASSED"),
            verbose("test_bad", "FAILED"),
            verbose("set checks", "FAILED"),
        ]
    )
    assert read_run(pytester).of_type("CheckCompleted")[0]["outcome"] == "fail"


@pytest.mark.usefixtures("keep_pytest_cache")
def test_set_checks_still_runs_after_the_cases_when_failed_first_reorders_the_tests(
    pytester: pytest.Pytester,
) -> None:
    source = """
        pytestmark = describe_eval(
            "classify", task=classify, checks=[rate("all pass").at_least(1)]
        )

        def test_one(run):
            assert run("I was charged twice.") == "billing"

        def test_two(run):
            assert run("I was charged twice.") == "other"

        def test_three(run):
            assert run("I was charged twice.") == "billing"
        """
    run_form(pytester, source)

    result = pytester.runpytest("--ff", "-v")

    result.stdout.re_match_lines(
        [
            verbose("test_two", "FAILED"),
            verbose("test_one", "PASSED"),
            verbose("test_three", "PASSED"),
            verbose("set checks", "FAILED"),
        ]
    )


def test_a_name_filter_runs_one_case_and_the_set_checks_skip_as_partial(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval(
            "classify", task=classify, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_one(run):
            assert run("I was charged twice.") == "billing"

        def test_two(run):
            assert run("I was charged twice.") == "billing"
        """,
        "-k",
        "test_one or checks",
    )

    result.assert_outcomes(passed=1, skipped=1, deselected=1)
    run = read_run(pytester)
    assert run.started["dataset"]["size"] == 2
    assert run.of_type("CheckCompleted")[0]["reason"] == "partial: 1 of 2 cases ran"


def test_a_case_that_the_task_skips_makes_the_set_checks_partial_and_fails_the_session(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval(
            "classify", task=classify, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_ok(run):
            assert run("I was charged twice.") == "billing"

        def test_away(run):
            run("skip")
        """,
    )

    result.assert_outcomes(passed=1, skipped=2)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    assert_case_outcomes(pytester, {"test_ok": "pass", "test_away": "skip"})
    run = read_run(pytester)
    assert run.case("test_away")["reason"] == "no account"
    (check,) = run.of_type("CheckCompleted")
    assert (check["outcome"], check["reason"]) == ("skip", "partial: 1 of 2 cases ran")


def test_run_and_score_work_in_async_tests_and_def_tests_and_a_score_that_fails_fails_the_trial(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        async def test_async(run, score):
            output = await run("I was charged twice.")
            result = await score(exact, output, "billing")
            assert result.passed

        def test_sync(run, score):
            output = run("I was charged twice.")
            assert score(exact, output, "billing").value == 1.0

        def test_fails(run, score):
            score(exact, run("I was charged twice."), "other")
        """,
    )

    result.assert_outcomes(passed=2, failed=1)
    assert_case_outcomes(
        pytester, {"test_async": "pass", "test_sync": "pass", "test_fails": "fail"}
    )
    trial = next(
        e for e in read_run(pytester).of_type("TrialCompleted") if e["caseId"] == "test_async"
    )
    assert [(s["name"], s["pass"]) for s in trial["scores"]] == [("exact", True), ("assert", True)]


def test_an_async_test_that_does_not_await_run_ends_in_error_for_each_call(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        async def test_forgot(run):
            assert run("I was charged twice.") == "billing"

        async def test_truthy(run):
            assert run("I was charged twice.")

        async def test_bare(run):
            run("I was charged twice.")
        """,
        "-rf",
        "-W",
        "error::RuntimeWarning",
    )

    result.assert_outcomes(failed=3)
    assert_case_outcomes(
        pytester, {"test_forgot": "error", "test_truthy": "error", "test_bare": "error"}
    )
    result.stdout.no_fnmatch_line("*InfrastructureError*")
    for frame_of in ("*form.py*", "*runs.py*", "*testform.py*"):
        result.stdout.no_fnmatch_line(frame_of)
    run = read_run(pytester)
    for case_id in ("test_forgot", "test_truthy", "test_bare"):
        assert run.case(case_id)["outcome"] == "error"
        assert run.case(case_id)["reason"] == "TypeError: run() was not awaited"
    # The task never ran: nothing awaited the calls.
    assert run.of_type("AttachmentAdded") == []


def test_an_async_test_that_does_not_await_score_ends_in_error_too(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        async def test_forgot(run, score):
            output = await run("I was charged twice.")
            score(exact, output, "billing")
        """,
    )

    result.assert_outcomes(failed=1)
    assert_case_outcomes(pytester, {"test_forgot": "error"})
    assert read_run(pytester).case("test_forgot")["reason"] == "TypeError: score() was not awaited"


def test_a_def_test_that_returns_an_awaitable_ends_in_error_with_a_message_to_declare_it_async(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        async def helper(run):
            return "billing"

        def test_def(run):
            return helper(run)
        """,
        "-W",
        "error::RuntimeWarning",
    )

    result.assert_outcomes(failed=1)
    assert_case_outcomes(pytester, {"test_def": "error"})
    assert "declare the test with `async def`" in read_run(pytester).case("test_def")["reason"]


def test_a_def_test_that_returns_an_awaitable_closes_a_coroutine_and_shows_no_frame_of_the_plugin(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        import inspect

        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])
        COROUTINES = []

        async def helper(run):
            return "billing"

        class Awaitable:
            def __await__(self):
                yield

        def test_coroutine(run):
            COROUTINES.append(helper(run))
            return COROUTINES[0]

        def test_another_awaitable(run):
            return Awaitable()

        def test_the_coroutine_was_closed():
            assert inspect.getcoroutinestate(COROUTINES[0]) == "CORO_CLOSED"
        """,
    )

    result.assert_outcomes(passed=1, failed=2)
    assert_case_outcomes(
        pytester,
        {
            "test_coroutine": "error",
            "test_another_awaitable": "error",
            "test_the_coroutine_was_closed": "pass",
        },
    )
    for frame_of in ("*form.py*", "*runs.py*", "*testform.py*"):
        result.stdout.no_fnmatch_line(frame_of)


def test_a_run_and_a_score_that_are_awaited_in_other_tasks_work(pytester: pytest.Pytester) -> None:
    result = run_form(
        pytester,
        """
        import asyncio

        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        async def test_gather(run, score):
            first, second = await asyncio.gather(
                run("I was charged twice."), run("I see an error on upload.")
            )
            assert (first, second) == ("billing", "bug")
            task = asyncio.ensure_future(score(exact, first, "billing"))
            assert (await task).passed
        """,
    )

    result.assert_outcomes(passed=1)


def test_the_fixtures_work_in_the_test_form_only(pytester: pytest.Pytester) -> None:
    result = run_form(
        pytester,
        """
        def test_plain_run(eval_run):
            pass

        def test_plain_score(eval_score):
            pass
        """,
    )

    result.assert_outcomes(errors=2)
    # The README describes eval_run and eval_score as fixtures of describe_eval tests.
    result.stdout.fnmatch_lines(
        [
            '*the fixture "eval_run" works in a test of a module or class that describe_eval*',
            '*the fixture "eval_score" works in a test of a module or class that describe_eval*',
        ]
    )
    # The error is its message: the fixture and the plugin show no frame.
    result.stdout.no_fnmatch_line("*__init__.py*")


def test_run_and_score_that_a_thread_of_its_own_calls_say_that_it_has_no_trial(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        import contextvars
        import threading

        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def in_a_thread(call, *, copy=False):
            outcome = []
            context = contextvars.copy_context() if copy else None

            def work():
                try:
                    outcome.append(context.run(call) if copy else call())
                except RuntimeError as error:
                    outcome.append(error)

            thread = threading.Thread(target=work)
            thread.start()
            thread.join()
            return outcome[0]

        def test_a_thread_that_gets_no_trial(run, score):
            for name, call in (
                ("eval_run", lambda: run("I was charged twice.")),
                ("eval_score", lambda: score(exact, "billing", "billing")),
            ):
                error = in_a_thread(call)
                assert isinstance(error, RuntimeError), error
                assert str(error).startswith(f"{name}: no trial of this thread or task is running")
                assert "contextvars.copy_context().run(...)" in str(error)

        def test_a_thread_that_gets_the_trial_by_copying_its_context(run, score):
            output = in_a_thread(lambda: run("I was charged twice."), copy=True)
            assert output == "billing"
            assert in_a_thread(lambda: score(exact, output, "billing"), copy=True).passed
        """,
    )

    result.assert_outcomes(passed=2)


def test_run_in_a_fixture_says_that_no_trial_runs_and_shows_no_frame_of_the_plugin(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        @pytest.fixture
        def answer(run):
            return run("I was charged twice.")

        def test_a(answer):
            pass
        """,
    )

    result.assert_outcomes(errors=1)
    # The README says fixtures are set up once per case, outside the trial body.
    result.stdout.fnmatch_lines(
        ["E*RuntimeError: eval_run: no trial of this thread or task is running*"]
    )
    result.stdout.no_fnmatch_line("*_form.py*")


def test_a_session_makes_its_own_run_and_the_task_runs_again_in_a_second_session(
    pytester: pytest.Pytester,
) -> None:
    write_form(pytester, PASSING)

    first = pytester.runpytest()
    second = pytester.runpytest()

    first.assert_outcomes(passed=2)
    second.assert_outcomes(passed=2)
    runs = read_runs(pytester)
    assert len(runs) == 2
    assert runs[0].started["runId"] != runs[1].started["runId"]
    assert all(len(r.of_type("CaseCompleted")) == 2 for r in runs)


def test_a_plugin_that_reruns_a_failed_test_does_not_run_its_body_again(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("pytest_rerunfailures")
    write_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        def test_flaky(run):
            with open("calls.txt", "a") as file:
                file.write("call\\n")
            assert run("I was charged twice.") == "other"
        """,
    )

    result = pytester.runpytest_subprocess(
        "--reruns", "2", "--junitxml=report.xml", "-o", "junit_family=xunit2", timeout=120
    )

    result.assert_outcomes(failed=1)
    assert (pytester.path / "calls.txt").read_text("utf-8") == "call\n"
    # Each attempt reports the counts of its case once, and does not add to the attempt before.
    testcases = ET.parse(pytester.path / "report.xml").getroot().findall(".//testcase")
    assert testcases
    for testcase in testcases:
        assert [p.get("name") for p in testcase.findall(".//property")] == ["trials"]


def test_xdist_with_one_file_for_each_worker_runs_the_eval_once(pytester: pytest.Pytester) -> None:
    pytest.importorskip("xdist")
    write_form(
        pytester,
        """
        pytestmark = describe_eval(
            "classify", task=classify, checks=[rate("all pass").at_least(1)], reporters=[RECORD]
        )

        def test_one(run):
            assert run("I was charged twice.") == "billing"

        def test_two(run):
            assert run("I was charged twice.") == "billing"
        """,
    )

    result = pytester.runpytest_subprocess("-n", "2", "--dist", "loadfile", timeout=120)

    result.assert_outcomes(passed=3)
    assert len(read_runs(pytester)) == 1


def test_a_time_limit_of_a_plugin_is_off_for_the_tests_of_an_eval(
    pytester: pytest.Pytester,
) -> None:
    pytest.importorskip("pytest_timeout")
    write_form(pytester, PASSING)

    items, _ = pytester.inline_genitems()

    marks = [item.get_closest_marker("timeout") for item in items]
    assert [None if mark is None else mark.args for mark in marks] == [(0,), (0,)]


def test_a_body_that_takes_too_long_ends_its_trial_in_error_and_the_record_ends(
    pytester: pytest.Pytester,
) -> None:
    # The limit is what this test checks, so it is a real timer: 50 ms.
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval(
            "classify", task=classify, trial_timeout_ms=50, reporters=[RECORD]
        )

        async def test_hangs(run):
            await asyncio.Event().wait()
        """,
    )

    result.assert_outcomes(failed=1)
    # The README promises that infrastructure errors fail with InfrastructureError.
    result.stdout.fnmatch_lines(
        [
            "E*InfrastructureError: 0/0 trials passed, 1 error, needs 1; "
            "TimeoutError: trial timed out after 50 ms"
        ]
    )
    assert read_run(pytester).types[-1] == "RunCompleted"


def test_the_markers_are_registered_so_that_strict_markers_accepts_them(
    pytester: pytest.Pytester,
) -> None:
    write_form(pytester, PASSING)

    # Strict marker checking proves the plugin registered the markers.
    strict = pytester.runpytest("--strict-markers")

    assert_case_outcomes(pytester, {"test_double_charge": "pass", "test_crash": "pass"})
    strict.assert_outcomes(passed=2)


# --- the declaration ---------------------------------------------------------------------------


def test_describe_eval_takes_the_options_of_the_eval_with_the_same_types_and_defaults() -> None:
    def options(function: Any) -> dict[str, tuple[Any, Any]]:
        return {
            name: (parameter.default, parameter.annotation)
            for name, parameter in inspect.signature(function).parameters.items()
            if parameter.kind is inspect.Parameter.KEYWORD_ONLY
        }

    mine, core = options(describe_eval), options(eval_settings)
    del core["assertion_errors"]
    del core["exit_errors"]
    # The adapter reuses the options of core: a new one must reach the users. One default differs:
    # a suite of the adapter records when it gets no `reporters` (`None`), and core records nothing.
    assert mine.pop("reporters") == (None, core.pop("reporters")[1])
    assert mine == core


def test_describe_eval_checks_its_options_when_it_is_called_and_returns_a_mark() -> None:
    mark = describe_eval("classify", task=lambda text: text, trials=2, config={"model": "m"})

    assert mark.name == "evalmany_eval"
    with pytest.raises(ValueError, match=r"trials must be an integer >= 1, got 0"):
        describe_eval("classify", task=lambda text: text, trials=0)
    with pytest.raises(ValueError, match=r"verdict needs 17 passes, but there are 16 trials"):
        describe_eval("classify", task=lambda text: text, trials=16, verdict=AtLeast(17))
    with pytest.raises(TypeError, match=r"name must be a non-empty string"):
        describe_eval("", task=lambda text: text)
    with pytest.raises(TypeError, match=r'config must be a JSON object, got "model=m"'):
        describe_eval("classify", task=lambda text: text, config="model=m")  # type: ignore[arg-type]
    with pytest.raises(TypeError, match=r"config must be JSON: NaN is not valid JSON"):
        describe_eval("classify", task=lambda text: text, config={"t": float("nan")})


def test_eval_case_checks_its_arguments_when_it_is_called() -> None:
    assert eval_case(tags=["a"], metadata={"k": 1}, skip=None).name == "evalmany_case"
    # Metadata needs the test id, which is known when pytest collects the marked test.
    assert eval_case(metadata={"k": object()}).name == "evalmany_case"  # type: ignore[dict-item]
    with pytest.raises(TypeError, match=r"eval_case\.tags must be a list or tuple of strings"):
        eval_case(tags="a")
    # A reason is a non-empty string: `False`, `0` and `""` are no reasons.
    for value in (5, False, 0, ""):
        with pytest.raises(TypeError, match=r"^eval_case\.skip must be a non-empty string, got "):
            eval_case(skip=value)  # type: ignore[arg-type]
        with pytest.raises(TypeError, match=r"^eval_case\.xfail must be a non-empty string, got "):
            eval_case(xfail=value)  # type: ignore[arg-type]


def test_a_wrong_option_fails_the_test_module_at_declaration(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, trial_timeout_ms=0)

        def test_a(run):
            pass
        """,
        "-q",
    )

    result.assert_outcomes(errors=1)
    # The README promises that describe_eval validates options at declaration.
    result.stdout.fnmatch_lines(
        [
            "E*ValueError: trial_timeout_ms must be an integer from 1 to 2147483647, got 0",
        ]
    )
    # The frame of `describe_eval` is in the library too: the user sees their own line only.
    for library in ("*adapter.py*", "*validate.py*", "*__init__.py*"):
        result.stdout.no_fnmatch_line(library)


def test_a_wrong_case_mark_fails_the_test_module_at_declaration(
    pytester: pytest.Pytester,
) -> None:
    result = run_form(
        pytester,
        """
        pytestmark = describe_eval("classify", task=classify, reporters=[RECORD])

        @eval_case(tags="regression")
        def test_a(run):
            pass
        """,
        "-q",
    )

    result.assert_outcomes(errors=1)
    # The README requires eval_case tags to be a list or tuple of strings.
    result.stdout.fnmatch_lines(
        [
            'E*TypeError: eval_case.tags must be a list or tuple of strings, got "regression"',
        ]
    )
    for library in ("*adapter.py*", "*validate.py*", "*__init__.py*"):
        result.stdout.no_fnmatch_line(library)
