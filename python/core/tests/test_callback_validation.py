"""Synchronous callback contracts reject async functions and returned awaitables."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import rate, read_runs, run_eval, with_usage
from evalmany.core._errors import error_class
from evalmany.core.adapter import create_suite
from python.core.tests.support import asynctest, single_case_eval


async def _async_callback(*args: Any) -> Any:
    return True


class _AsyncCallback:
    async def __call__(self, *args: Any) -> Any:
        return True


def _wrapped_callback(*args: Any) -> Any:
    return _async_callback(*args)


@pytest.mark.parametrize("form", ["function", "callable"])
@pytest.mark.parametrize("option", ["filter", "where", "evaluate", "rate", "usage", "check"])
def test_async_callback_is_refused_where_the_option_is_supplied(option: str, form: str) -> None:
    with pytest.raises(TypeError, match="where" if option == "rate" else option):
        _supply_async_callback(option, form)


def _supply_async_callback(option: str, form: str) -> None:
    definition = single_case_eval(lambda value: value)
    invalid: Any = _async_callback if form == "function" else _AsyncCallback()
    if option == "filter":
        create_suite(definition, filter=invalid)
    elif option in ("where", "evaluate"):
        check: Any = SimpleNamespace(
            name="slice",
            where=invalid if option == "where" else None,
            evaluate=invalid if option == "evaluate" else lambda _: None,
        )
        create_suite(replace(definition, checks=[check]))
    elif option == "rate":
        rate("slice", where=invalid)
    elif option == "usage":
        with_usage(lambda value: value, invalid)
    else:
        read_runs([], check=invalid)


@pytest.mark.parametrize("option", ["filter", "where", "evaluate", "usage", "check"])
@asynctest
async def test_callback_returning_an_awaitable_is_misuse_without_coroutine_warnings(
    option: str, tmp_path: Path, recwarn: pytest.WarningsRecorder
) -> None:
    definition = single_case_eval(lambda _: "right")
    if option == "filter":
        with pytest.raises(TypeError, match="filter") as caught:
            await run_eval(definition, filter=_wrapped_callback)
        assert error_class(caught.value) == "error"
    elif option in ("where", "evaluate"):
        check: Any = SimpleNamespace(
            name="slice",
            where=_wrapped_callback if option == "where" else None,
            evaluate=_wrapped_callback if option == "evaluate" else lambda _: None,
        )
        result = await run_eval(replace(definition, checks=[check]))
        assert result.checks[0].outcome == "error"
        assert option in (result.checks[0].reason or "")
    elif option == "usage":
        result = await run_eval(
            replace(definition, task=with_usage(lambda _: "right", _wrapped_callback))
        )
        assert result.cases[0].outcome == "error"
        assert "usage" in (result.cases[0].reason or "")
    else:
        path = tmp_path / "events.jsonl"
        path.write_text(
            json.dumps(
                {
                    "type": "RunStarted",
                    "schemaVersion": 1,
                    "runId": "run",
                    "time": "2026-11-21T00:00:00Z",
                    "evalName": "demo",
                    "dataset": {},
                    "library": {},
                    "policy": {},
                    "labels": {},
                }
            )
            + "\n",
            encoding="utf-8",
        )
        with pytest.raises(TypeError, match="check") as caught:
            list(read_runs([path], check=_wrapped_callback))
        assert error_class(caught.value) == "error"
    assert not [warning for warning in recwarn if issubclass(warning.category, RuntimeWarning)]
