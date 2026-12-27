"""A suite that gets no `reporters` writes one JSON Lines file for each run to `eval-results/`.

`reporters=[]` records nothing, and reporters that the module gives replace the default file. Each
test runs one eval in both forms: the definition form (`eval_suite`) and the test form
(`describe_eval`).
"""

from __future__ import annotations

import sys
import textwrap

import pytest

from python.pytest.tests.support import HEADER, read_run, read_runs, run_module, write_module

# `{options}` is what the test adds to the call that declares the eval.
DEFINITION_FORM = """
    definition = define(case("a"), case("b"), checks=[rate("all pass").at_least(1)])
    test_demo = eval_suite(definition{options})
"""
TEST_FORM = """
    from evalmany.pytest import describe_eval

    pytestmark = describe_eval("demo", task=task{options})

    def test_a(run):
        assert run("ok") == "ok"

    def test_b(run):
        assert run("ok") == "ok"
"""
FORMS = pytest.mark.parametrize(
    "form", [DEFINITION_FORM, TEST_FORM], ids=["definition form", "test form"]
)


@FORMS
@pytest.mark.parametrize("option", ["", ", reporters=None"], ids=["omitted", "None"])
def test_a_suite_without_reporters_writes_the_file_of_its_run_to_eval_results(
    pytester: pytest.Pytester, form: str, option: str
) -> None:
    result = run_module(pytester, form.format(options=option))

    assert result.ret == pytest.ExitCode.OK
    (run,) = read_runs(pytester, "eval-results")
    assert run.types[0] == "RunStarted"
    assert run.types[-1] == "RunCompleted"
    assert run.summary["ok"] is True
    (file,) = (pytester.path / "eval-results").glob("*.jsonl")
    assert file.name == f"demo.{run.started['runId']}.jsonl"


@FORMS
@pytest.mark.parametrize("option", [", reporters=[]", ", reporters=()"], ids=["list", "tuple"])
def test_an_empty_sequence_of_reporters_records_nothing(
    pytester: pytest.Pytester, form: str, option: str
) -> None:
    result = run_module(pytester, form.format(options=option))

    assert result.ret == pytest.ExitCode.OK
    assert not (pytester.path / "eval-results").exists()


@FORMS
def test_reporters_that_the_module_gives_replace_the_default_file(
    pytester: pytest.Pytester, form: str
) -> None:
    result = run_module(pytester, form.format(options=", reporters=[RECORD]"))

    assert result.ret == pytest.ExitCode.OK
    assert len(read_runs(pytester)) == 1
    assert not (pytester.path / "eval-results").exists()


@FORMS
def test_declaring_and_collecting_a_suite_creates_no_file(
    pytester: pytest.Pytester, form: str
) -> None:
    write_module(pytester, form.format(options=""))

    result = pytester.runpytest("--collect-only", "-q")

    assert result.ret == pytest.ExitCode.OK
    assert not (pytester.path / "eval-results").exists()


@FORMS
def test_each_run_has_its_own_file_also_when_two_sessions_share_the_declaration(
    pytester: pytest.Pytester, form: str
) -> None:
    # `pytest.main()` twice in one process: the module stays imported, so both sessions get the
    # reporter that the declaration made. It must not mix the lines of two runs, or refuse the
    # second file.
    write_module(pytester, form.format(options=""))
    driver = pytester.makepyfile(
        driver="""
        import sys

        import pytest

        sessions = [pytest.main(["-q", "-p", "no:cacheprovider", "test_demo.py"]) for _ in "ab"]
        sys.exit(max(sessions))
        """
    )

    # A subprocess: the process that this test needs is one that runs two sessions.
    result = pytester.run(sys.executable, str(driver), timeout=120)

    assert result.ret == pytest.ExitCode.OK
    first, second = read_runs(pytester, "eval-results")
    assert first.started["runId"] != second.started["runId"]
    for run in (first, second):
        assert len(run.of_type("TrialStarted")) == 2
        assert run.types[-1] == "RunCompleted"


def test_each_worker_of_xdist_writes_the_file_of_its_run(pytester: pytest.Pytester) -> None:
    pytest.importorskip("xdist")
    for name in ("first", "second"):
        source = f'test_{name} = eval_suite(define(case("a"), name="{name}"))'
        pytester.makepyfile(**{f"test_{name}": HEADER + textwrap.dedent(source)})

    result = pytester.runpytest_subprocess("-n", "2", "--dist", "loadfile", timeout=120)

    assert result.ret == pytest.ExitCode.OK
    runs = read_runs(pytester, "eval-results")
    assert sorted(run.started["evalName"] for run in runs) == ["first", "second"]
    names = sorted(file.name for file in (pytester.path / "eval-results").glob("*.jsonl"))
    assert names == sorted(
        f"{run.started['evalName']}.{run.started['runId']}.jsonl" for run in runs
    )


def test_a_default_file_that_cannot_be_written_fails_the_session_and_none_of_the_tests(
    pytester: pytest.Pytester,
) -> None:
    # A file where the directory should be: the reporter fails when the run starts.
    (pytester.path / "eval-results").write_text("not a directory", encoding="utf-8")

    result = run_module(pytester, DEFINITION_FORM.format(options=""))

    result.assert_outcomes(passed=3)
    assert result.ret == pytest.ExitCode.TESTS_FAILED
    # The README promises that reporter failures appear during the closing step.
    assert "demo: reporter error: " in result.stdout.str()


# A module with the console reporter and the file of the run. `{checks}` is what the test adds to
# the call that declares the eval: the set checks, or nothing.
CONSOLE_DEFINITION_FORM = """
    from evalmany.core import console_reporter

    test_demo = eval_suite(
        define(case("a"){checks}), reporters=[console_reporter(), RECORD]
    )
"""
CONSOLE_TEST_FORM = """
    from evalmany.core import console_reporter
    from evalmany.pytest import describe_eval

    pytestmark = describe_eval(
        "demo", task=task, reporters=[console_reporter(), RECORD]{checks}
    )

    def test_a(run):
        assert run("ok") == "ok"
"""
SET_CHECKS = ", checks=[rate('all pass').at_least(1)]"


@pytest.mark.parametrize(
    "form",
    [CONSOLE_DEFINITION_FORM, CONSOLE_TEST_FORM],
    ids=["definition form", "test form"],
)
@pytest.mark.parametrize(
    ("checks", "arguments", "visible"),
    [
        ("", [], True),
        (SET_CHECKS, [], False),
        (SET_CHECKS, ["-rP"], True),
        (SET_CHECKS, ["-s"], True),
    ],
    ids=["no set checks", "set checks", "set checks and -rP", "set checks and -s"],
)
def test_the_summary_of_the_console_reporter_shows_where_pytest_shows_the_step_that_ends_the_run(
    pytester: pytest.Pytester, form: str, checks: str, arguments: list[str], *, visible: bool
) -> None:
    result = run_module(pytester, form.format(checks=checks), *arguments)

    assert result.ret == pytest.ExitCode.OK
    # The run ends in the `set checks` test when the eval has set checks, and pytest captures what
    # a passing test prints. Without set checks it ends in the closing step, which is no test.
    summary = f"(run {read_run(pytester).started['runId']})"
    assert (summary in result.stdout.str()) is visible
