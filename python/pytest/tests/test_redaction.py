from __future__ import annotations

import pytest

from python.pytest.tests.support import run_module


@pytest.mark.parametrize("message", ["quality", "infrastructure"])
def test_redacted_trial_traceback_hides_task_locals(
    pytester: pytest.Pytester, message: str
) -> None:
    result = run_module(
        pytester,
        """
from dataclasses import replace

async def private_task(text, ctx):
    secret = "private-" + "traceback-sentinel"
    try:
        raise ValueError(secret)
    except ValueError as cause:
        error_type = ConnectionError if text == "infrastructure" else ValueError
        raise error_type(secret) from cause


def redact(record):
    if record["type"] == "TrialCompleted":
        record["error"] = {"name": "SafeError", "message": "sanitized failure"}
    return record

"""
        + f'test_private = eval_suite(replace(define(case("one", input={message!r})), '
        "task=private_task), reporters=[], redact=redact)\n",
        "--showlocals",
        "-l",
        "-q",
    )
    result.assert_outcomes(failed=1)
    text = result.stdout.str() + result.stderr.str()
    assert "sanitized failure" in text
    assert "private-traceback-sentinel" not in text
    assert "def private_task" not in text


@pytest.mark.parametrize("test_form", [False, True])
def test_duplicate_labels_display_only_redacted_values(
    pytester: pytest.Pytester, *, test_form: bool
) -> None:
    source = """
from evalmany.pytest import describe_eval

labels = {"model": "private-" + "label-sentinel"}

def redact(record):
    if record["type"] == "RunStarted":
        record["labels"]["model"] = "safe-label"
    return record
"""
    if test_form:
        for name in ("TestFirst", "TestSecond"):
            source += f"""
@describe_eval("demo", task=task, reporters=[], labels=labels, redact=redact)
class {name}:
    def test_one(self, run):
        run("ok")
"""
    else:
        source += """
test_first = eval_suite(define(case("one")), reporters=[], labels=labels, redact=redact)
test_second = eval_suite(define(case("one")), reporters=[], labels=labels, redact=redact)
"""
    result = run_module(pytester, source, "--collect-only", "-q")
    assert result.ret == pytest.ExitCode.USAGE_ERROR
    text = result.stdout.str() + result.stderr.str()
    assert "safe-label" in text
    assert "private-label-sentinel" not in text
