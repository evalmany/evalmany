"""`redact` on both forms: the recorded run and the test report show no private data.

The tests that the plugin reports come from the redacted evidence, so a failed case shows the
replaced text. A native `assert` of the body is outside core: it prints its own values, so the
test form scores through `eval_score` here. The rules of the hook are in
`python/core/tests/test_redaction.py`.
"""

from __future__ import annotations

import json

import pytest

from python.pytest.tests.support import read_run, run_module

# Built in two parts: a traceback prints the line of the call, and the secret must not be in it.
SETUP = """
    import json

    SECRET = "private" + "-sentinel"

    def hide(record):
        return json.loads(json.dumps(record).replace(SECRET, "redacted"))

    def explode(record):
        raise RuntimeError(SECRET)
"""

DEFINITION_FORM = (
    SETUP
    + """
    definition = define(
        case("a", input=SECRET, expected="expected"),
        case("b", input="ok", expected="ok"),
        checks=[rate("all pass").at_least(1)],
    )
    test_demo = eval_suite(definition, reporters=[RECORD], redact=hide)
"""
)
TEST_FORM = (
    SETUP
    + """
    from trialkit.pytest import describe_eval

    pytestmark = describe_eval("demo", task=task, reporters=[RECORD], redact=hide)

    def test_a(run, score):
        output = run(SECRET)
        score(exact, output, "expected")

    def test_b(run, score):
        score(exact, run("ok"), "ok")
"""
)
FORMS = pytest.mark.parametrize(
    "form", [DEFINITION_FORM, TEST_FORM], ids=["definition form", "test form"]
)


@FORMS
def test_the_record_and_the_report_of_a_failed_case_hold_the_replaced_text(
    pytester: pytest.Pytester, form: str
) -> None:
    result = run_module(pytester, form)

    assert result.ret == pytest.ExitCode.TESTS_FAILED
    output = result.stdout.str() + result.stderr.str()
    assert "redacted" in output
    assert "private-sentinel" not in output
    recorded = "".join(
        file.read_text("utf-8") for file in (pytester.path / "results").glob("*.jsonl")
    )
    assert "redacted" in recorded
    assert "private-sentinel" not in recorded


def test_the_failed_cases_of_the_definition_form_still_fail_the_set_check(
    pytester: pytest.Pytester,
) -> None:
    result = run_module(pytester, DEFINITION_FORM)

    result.assert_outcomes(passed=1, failed=2)
    run = read_run(pytester)
    assert run.case("a")["outcome"] == "fail"
    assert run.summary["ok"] is False
    assert "error" not in run.summary


@FORMS
def test_a_failed_hook_fails_the_session_and_is_named_in_the_run(
    pytester: pytest.Pytester, form: str
) -> None:
    failing = form.replace("redact=hide", "redact=explode")

    result = run_module(pytester, failing)

    output = result.stdout.str() + result.stderr.str()
    assert "private-sentinel" not in output
    run = read_run(pytester)
    assert run.summary["error"] == {"errorClass": "misuse", "message": "[redaction failed]"}
    assert "private-sentinel" not in json.dumps(run.events)
    assert "run error (misuse): [redaction failed]" in output


@FORMS
def test_omit_passing_outputs_keeps_a_passing_output_out_of_the_file(
    pytester: pytest.Pytester, form: str
) -> None:
    omitting = form.replace("redact=hide", "redact=omit_passing_outputs()").replace(
        "import json", "import json\n    from trialkit.core import omit_passing_outputs"
    )

    run_module(pytester, omitting)

    run = read_run(pytester)
    outputs = {
        event["caseId"]: event["value"]["output"]
        for event in run.of_type("AttachmentAdded")
        if event["name"] == "run"
    }
    assert outputs[next(case for case in outputs if case.endswith("b"))] == "[output omitted]"
    assert outputs[next(case for case in outputs if case.endswith("a"))] != "[output omitted]"
