"""Validation and diagnostics at the Python-only public boundaries."""

from __future__ import annotations

import time
from collections import UserDict
from collections.abc import Iterator
from dataclasses import replace
from typing import Any

import pytest

from python.core.tests.support import asynctest, single_case_eval
from trialkit.core import TrialContext, run_eval
from trialkit.core.adapter import CaseMarks, create_eval_suite, create_suite, eval_settings
from trialkit.core.testing import trial_context

pytest_plugins = ["pytester"]


@pytest.mark.parametrize("field", ["input", "expected"])
@pytest.mark.parametrize("nested", [False, True])
def test_non_dict_mapping_is_refused_before_running_any_trial(field: str, *, nested: bool) -> None:
    definition = single_case_eval(lambda value: value)
    value: Any = UserDict({"key": "value"})
    if nested:
        value = {"nested": [value]}
    case = replace(definition.dataset.cases[0], **{field: value})
    with pytest.raises(TypeError, match=rf"{field}.*UserDict.*not a JSON value"):
        create_suite(replace(definition, dataset=replace(definition.dataset, cases=[case])))


def test_test_trial_context_import_does_not_break_strict_pytest_collection(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    pytester.makepyfile(
        """
        from trialkit.core.testing import TestTrialContext, trial_context

        def test_context():
            ctx: TestTrialContext = trial_context()
            assert ctx.attachments == ()
        """
    )
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
    result = pytester.runpytest_subprocess("-q", "-W", "error")
    result.assert_outcomes(passed=1)


@asynctest
async def test_extra_eval_reporters_none_means_no_additional_reporters() -> None:
    suite = create_eval_suite(
        eval_settings("demo", task=lambda value: value),
        [("only", CaseMarks())],
        reporters=None,
    )

    async def body(ctx: Any) -> None:
        assert await ctx.run("right") == "right"

    assert (await suite.cases[0].run(body)).status == "pass"
    assert await suite.close() == []


@pytest.mark.parametrize("value", [ValueError, "ValueError", ("ValueError",), (str,), [1]])
def test_assertion_errors_names_an_invalid_option_at_declaration(value: Any) -> None:
    with pytest.raises(TypeError, match="assertion_errors"):
        eval_settings("demo", task=lambda value: value, assertion_errors=value)


@pytest.mark.parametrize("value", [(ValueError,), [ValueError]])
def test_assertion_errors_accepts_exception_classes_in_a_tuple_or_list(value: Any) -> None:
    settings = eval_settings("demo", task=lambda value: value, assertion_errors=value)
    assert settings.assertion_errors == (AssertionError, ValueError)


@asynctest
async def test_serialized_stacks_keep_only_each_errors_own_visible_frames() -> None:
    def user_task(_: str, ctx: TrialContext) -> str:
        try:
            raise ValueError("inner-marker")
        except ValueError as error:
            raise RuntimeError("outer-marker") from error

    result = await run_eval(single_case_eval(user_task))
    error = result.cases[0].trials[0].error
    assert error is not None
    assert error.stack is not None
    assert error.cause is not None
    assert "user_task" in error.stack
    assert "RuntimeError: outer-marker" in error.stack
    assert "ValueError: inner-marker" not in error.stack
    assert "ValueError: inner-marker" in (error.cause.stack or "")
    assert "/src/trialkit/core/" not in error.stack.replace("\\", "/")


def test_log_offsets_are_rounded_to_microseconds(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx = trial_context()
    ctx._origin = 1.0
    monkeypatch.setattr(time, "perf_counter", lambda: 1.00009700000000001)
    ctx.log("first")
    monkeypatch.setattr(time, "perf_counter", lambda: 1.00009760000000001)
    ctx.log("second")
    # A zero origin preserves an exact midpoint; subtracting a large origin can perturb the tie.
    ctx._origin = 0.0
    monkeypatch.setattr(time, "perf_counter", lambda: 0.0000965)
    ctx.log("midpoint")
    assert [entry.value["offsetMs"] for entry in ctx.attachments] == [0.097, 0.098, 0.097]


@pytest.mark.parametrize("clock", ["monotonic", "perf_counter"])
def test_test_form_refuses_a_clock_frozen_after_settings(
    monkeypatch: pytest.MonkeyPatch, clock: str
) -> None:
    settings = eval_settings("frozen", task=str)
    with monkeypatch.context() as patch:
        patch.setattr(time, clock, lambda: 1.0)
        with pytest.raises(TypeError, match="requires real monotonic clocks"):
            create_eval_suite(settings, [("one", CaseMarks())])


def test_test_form_metadata_read_error_keeps_its_cause() -> None:
    cause = RuntimeError("store unavailable")

    class Broken(dict[str, str]):
        def __getitem__(self, key: str) -> str:
            raise cause

    settings = eval_settings("broken", task=str)
    with pytest.raises(
        TypeError, match=r"test_file\.py::test_bad\.metadata could not be read"
    ) as exc:
        create_eval_suite(
            settings,
            [("bad", CaseMarks(metadata=Broken(region="local")))],
            case_paths=["test_file.py::test_bad"],
        )
    assert exc.value.__cause__ is cause


@pytest.mark.parametrize("failure", [KeyboardInterrupt, SystemExit])
@pytest.mark.parametrize("read_keys", [False, True], ids=["value", "keys"])
def test_test_form_metadata_read_propagates_process_control(
    failure: type[BaseException], *, read_keys: bool
) -> None:
    stopped = failure("stop")

    class Interrupted(dict[str, str]):
        def __iter__(self) -> Iterator[str]:
            if read_keys:
                raise stopped
            return super().__iter__()

        def __getitem__(self, key: str) -> str:
            raise stopped

    settings = eval_settings("stop", task=str)
    with pytest.raises(failure) as raised:
        create_eval_suite(settings, [("a", CaseMarks(metadata=Interrupted(region="local")))])
    assert raised.value is stopped


@pytest.mark.parametrize("clock", ["monotonic", "perf_counter"])
def test_pytest_eval_refuses_a_clock_frozen_after_collection(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch, clock: str
) -> None:
    pytester.makepyfile(
        f"""
        import time
        import pytest
        from trialkit.pytest import AsyncRunFixture, describe_eval

        async def echo(value):
            return value

        pytestmark = describe_eval("frozen", task=echo, reporters=[], trial_timeout_ms=20)

        @pytest.fixture(autouse=True)
        def frozen_clock(monkeypatch):
            monkeypatch.setattr(time, {clock!r}, lambda: 1.0)

        async def test_clock(eval_run: AsyncRunFixture):
            await eval_run("right")
        """
    )
    monkeypatch.setenv("PYTEST_DISABLE_PLUGIN_AUTOLOAD", "1")
    result = pytester.runpytest_subprocess("-q", "-p", "pytest_trialkit", timeout=30)
    result.assert_outcomes(failed=1)
    result.stdout.fnmatch_lines(["*real monotonic clocks*"])
