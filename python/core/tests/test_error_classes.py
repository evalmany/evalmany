"""Which error ends a trial in `error` and which one fails it.

`spec/fixtures/error-classes.json` pins the rule for both languages: each row has the shape of a
thrown value and its class. The tests below build a Python error of each shape. The second part
tests what only Python has: the error that was being handled, network types and errno values, the
stop of a task, and values that raise when they are read.
"""

from __future__ import annotations

import asyncio
import builtins
import errno
import math
import socket
import ssl
from collections.abc import Callable
from types import SimpleNamespace
from typing import Any

import pytest

from python.core.tests.support import asynctest, equals, read_spec
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    is_infrastructure_error,
    pass_rates,
    run_eval,
)
from trialkit.core._errors import error_class, is_misuse, misuse

FIXTURE = read_spec("fixtures/error-classes.json")
ROWS = [row for row in FIXTURE["cases"] if row.get("only", "python") == "python"]


def build(shape: dict[str, Any]) -> BaseException:
    """The Python error that a shape of the fixture stands for."""
    name = shape.get("constructorName", shape.get("name", "Error"))
    message = shape.get("message", "")
    if "exceptions" in shape:
        error: BaseException = BaseExceptionGroup(
            message, [build(child) for child in shape["exceptions"]]
        )
    elif "errno" in shape:
        error = OSError(getattr(errno, shape["errno"]), message)
    else:
        found = getattr(builtins, name, None)
        kind = (
            found
            if isinstance(found, type) and issubclass(found, BaseException)
            else type(name, (Exception,), {})
        )
        error = kind(message)
    if "constructorName" in shape:
        error.name = shape.get("name", "Error")  # type: ignore[attr-defined]
    if "status" in shape:
        error.status = shape["status"]  # type: ignore[attr-defined]
    if "statusCode" in shape:
        error.status_code = shape["statusCode"]  # type: ignore[attr-defined]
    if "response" in shape:
        response = shape["response"]
        error.response = SimpleNamespace(  # type: ignore[attr-defined]
            **{
                ("status_code" if key == "statusCode" else key): value
                for key, value in response.items()
            }
        )
    if "reason" in shape:
        error.reason = shape["reason"]  # type: ignore[attr-defined]
    if shape.get("infrastructure"):
        error.trialkit = "infrastructure"  # type: ignore[attr-defined]
    if "cause" in shape:
        error.__cause__ = build(shape["cause"])
    if "lastError" in shape:
        error.lastError = build(shape["lastError"])  # type: ignore[attr-defined]
    if "errors" in shape:
        error.errors = [build(child) for child in shape["errors"]]  # type: ignore[attr-defined]
    return error


def test_the_fixture_has_rows_of_both_classes_for_python() -> None:
    assert {row["class"] for row in ROWS} == {"error", "fail"}
    assert len(ROWS) >= 20


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["why"])
def test_a_thrown_value_has_the_class_of_the_fixture(row: dict[str, Any]) -> None:
    error = build(row["error"])

    assert error_class(error) == row["class"]
    assert is_infrastructure_error(error) == (row["class"] == "error")


def test_sdk_names_match_classes_and_the_name_attribute_without_sdk_imports() -> None:
    timeout_base = type("TimeoutException", (Exception,), {})
    custom_timeout = type("CustomTimeout", (timeout_base,), {})
    openai_timeout = type("APITimeoutError", (Exception,), {})
    named = Exception("stopped")
    named.name = "APIConnectionError"  # type: ignore[attr-defined]

    assert is_infrastructure_error(custom_timeout("slow"))
    assert is_infrastructure_error(openai_timeout("slow"))
    assert is_infrastructure_error(named)


def test_error_graph_is_bounded_and_handles_cycles() -> None:
    class Wrapper(Exception):
        def __init__(self) -> None:
            super().__init__()
            self.lastError: object = None
            self.errors: list[object] = []

    timeout = type("ReadTimeout", (Exception,), {})("slow")
    cycle = Wrapper()
    cycle.__cause__ = cycle
    cycle.lastError = timeout
    cycle.errors = [cycle]
    assert is_infrastructure_error(cycle)

    within = Wrapper()
    within.errors = [Exception() for _ in range(63)]
    within.errors[62] = timeout
    assert is_infrastructure_error(within)
    beyond = Wrapper()
    beyond.errors = [Exception() for _ in range(63)] + [timeout]
    assert not is_infrastructure_error(beyond)


def test_unreadable_errors_entries_do_not_hide_other_linked_errors() -> None:
    class BadLength(list[object]):
        def __len__(self) -> int:
            raise RuntimeError("length trap")

    class BadFirst(list[object]):
        def __getitem__(self, index: Any) -> Any:
            if index == 0:
                raise RuntimeError("index trap")
            return super().__getitem__(index)

    timeout = type("ReadTimeout", (Exception,), {})("slow")
    with_bad_length = SimpleNamespace(errors=BadLength(), lastError=timeout)
    with_bad_entry = SimpleNamespace(errors=BadFirst([Exception(), timeout]))
    assert is_infrastructure_error(with_bad_length)
    assert is_infrastructure_error(with_bad_entry)


def test_unreadable_link_properties_do_not_hide_other_linked_errors() -> None:
    class BadLast(Exception):
        @property
        def lastError(self) -> object:
            raise RuntimeError("lastError trap")

    class BadErrors(Exception):
        @property
        def errors(self) -> object:
            raise RuntimeError("errors trap")

    timeout = type("ReadTimeout", (Exception,), {})("slow")
    with_bad_last = BadLast()
    with_bad_last.errors = [timeout]  # type: ignore[attr-defined]
    with_bad_errors = BadErrors()
    with_bad_errors.lastError = timeout  # type: ignore[attr-defined]
    assert is_infrastructure_error(with_bad_last)
    assert is_infrastructure_error(with_bad_errors)


@pytest.mark.parametrize(
    "shape",
    [
        {"name": "ReadTimeout"},
        {"name": "Error", "lastError": {"name": "Error", "status": 503}},
        {"name": "AI_RetryError", "reason": "maxRetriesExceeded"},
    ],
    ids=["SDK timeout", "wrapped HTTP error", "exhausted SDK retries"],
)
@asynctest
async def test_sdk_errors_are_retried_and_leave_the_pass_rates(shape: dict[str, Any]) -> None:
    calls = 0

    async def task(value: str) -> str:
        nonlocal calls
        if value == "outage":
            calls += 1
            raise build(shape)
        return "right"

    definition = EvalDefinition(
        name="sdk timeout",
        dataset=Dataset(
            cases=[
                EvalCase(id="healthy", input="healthy", expected="right"),
                EvalCase(id="outage", input="outage", expected="right"),
            ]
        ),
        task=task,
        scorers=[equals],
        error_retries=1,
    )
    result = await run_eval(definition)
    assert calls == 2
    assert [case.outcome for case in result.cases] == ["pass", "error"]
    outage = result.cases[1]
    assert (outage.passes, outage.failures, outage.errors) == (0, 0, 2)
    assert [trial.outcome for trial in outage.trials] == ["error", "error"]
    rates = pass_rates(result.cases)
    assert (rates.cases.passes, rates.cases.n) == (1, 1)
    assert (rates.trials.passes, rates.trials.n) == (1, 1)


# --- what only Python has -------------------------------------------------------------------------


@pytest.mark.parametrize(
    "error",
    [
        TimeoutError("slow"),
        ConnectionResetError("reset"),
        ConnectionRefusedError("refused"),
        BrokenPipeError("pipe"),
        socket.gaierror(socket.EAI_NONAME, "no such host"),
        socket.herror(1, "no such host"),
        ssl.SSLError("handshake failed"),
        asyncio.CancelledError(),
        OSError(errno.ETIMEDOUT, "timed out"),
        OSError(errno.EHOSTUNREACH, "no route"),
        OSError(errno.ENETUNREACH, "no network"),
        InfrastructureError("judge returned 503"),
    ],
    ids=lambda error: f"{type(error).__name__}({error})",
)
def test_a_timeout_a_stop_and_a_network_failure_end_in_error(error: BaseException) -> None:
    assert error_class(error) == "error"


@pytest.mark.parametrize(
    "error",
    [
        ValueError("bad value"),
        KeyError("total"),
        TypeError("'NoneType' object is not subscriptable"),
        AssertionError("expected billing"),
        RuntimeError("model failed"),
        FileNotFoundError(errno.ENOENT, "no such file"),
        PermissionError(errno.EACCES, "denied"),
        OSError("no errno"),
        UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte"),
    ],
    ids=lambda error: type(error).__name__,
)
def test_an_error_of_the_code_under_test_fails(error: BaseException) -> None:
    assert error_class(error) == "fail"


def test_a_json_error_in_the_reply_of_the_model_fails() -> None:
    import json

    with pytest.raises(json.JSONDecodeError) as raised:
        json.loads("```json\n{}\n```")

    assert error_class(raised.value) == "fail"


@pytest.mark.parametrize("status", [400, 401, 404, 429, 500, 503, 599, 400.0, 503.0, 599.0])
def test_an_error_with_an_http_error_status_ends_in_error(status: float) -> None:
    class ApiError(Exception):
        status_code = status

    class Plain(Exception):
        pass

    plain = Plain()
    plain.status = status  # type: ignore[attr-defined]

    assert error_class(ApiError()) == "error"
    assert error_class(plain) == "error"


@pytest.mark.parametrize(
    "status",
    [200, 204, 301, 399, 600, "503", None, True, 503.5, 399.0, 600.0, math.nan, math.inf, -503.0],
)
def test_an_error_with_another_status_fails(status: object) -> None:
    class ApiError(Exception):
        pass

    error = ApiError()
    error.status_code = status  # type: ignore[attr-defined]

    assert error_class(error) == "fail"


def test_the_status_of_the_response_of_an_http_error_counts_too() -> None:
    class Response:
        status_code = 503

    class StatusError(Exception):
        response = Response()

    class Missing(Exception):
        response = None

    assert error_class(StatusError()) == "error"
    assert error_class(Missing()) == "fail"


def raised_by(function: Callable[[], object]) -> BaseException:
    """The error that the function raises. A test reads it after the `except` block."""
    try:
        function()
    except Exception as error:
        return error
    raise AssertionError("the function raised no error")


def wraps_without_from(cause: BaseException) -> BaseException:
    def wrap() -> None:
        try:
            raise cause
        except type(cause):
            raise RuntimeError("model call failed")  # noqa: B904

    return raised_by(wrap)


def test_the_error_that_was_being_handled_counts_as_a_cause() -> None:
    # `requests` raises its own error in an `except` block, with no `from`.
    error = wraps_without_from(ConnectionRefusedError("refused"))

    assert error.__cause__ is None
    assert error_class(error) == "error"
    assert error_class(wraps_without_from(ValueError("bad value"))) == "fail"


def test_from_none_cuts_the_error_that_was_being_handled_off() -> None:
    def wrap() -> None:
        try:
            raise ConnectionRefusedError("refused")
        except ConnectionRefusedError:
            raise RuntimeError("model call failed") from None

    assert error_class(raised_by(wrap)) == "fail"


def test_an_explicit_cause_wins_over_the_error_that_was_being_handled() -> None:
    def wrap() -> None:
        try:
            raise ConnectionRefusedError("refused")
        except ConnectionRefusedError:
            raise RuntimeError("model call failed") from ValueError("bad value")

    assert error_class(raised_by(wrap)) == "fail"


def test_the_walk_stops_after_three_causes_and_after_a_cycle() -> None:
    chain: BaseException = ConnectionResetError("reset")
    for level in range(3):
        outer = ValueError(f"level {level}")
        outer.__cause__ = chain
        chain = outer
    assert error_class(chain) == "error"  # three causes behind the value
    longer = ValueError("one more")
    longer.__cause__ = chain
    assert error_class(longer) == "fail"  # the fourth cause is too far

    one, two = ValueError("one"), ValueError("two")
    one.__cause__, two.__cause__ = two, one
    assert error_class(one) == "fail"


def test_a_misuse_error_ends_in_error_but_is_no_infrastructure_error() -> None:
    error = misuse(TypeError("run() was not awaited"))

    assert error_class(error) == "error"
    assert is_misuse(error)
    assert not is_infrastructure_error(error)


def test_a_class_named_like_a_timeout_or_an_abort_counts_whatever_package_defines_it() -> None:
    class AbortError(Exception):
        pass

    timeout_error = type("TimeoutError", (Exception,), {})
    subclass = type("ReadTimeout", (timeout_error,), {})

    assert error_class(AbortError()) == "error"
    assert error_class(timeout_error()) == "error"
    assert error_class(subclass()) == "error"


@pytest.mark.parametrize("value", [None, "ConnectionError", 503, {"status": 503}, object()])
def test_a_value_that_is_not_an_error_fails_and_does_not_raise(value: object) -> None:
    assert error_class(value) == "fail"
    assert is_infrastructure_error(value) is False


def test_an_error_that_raises_when_it_is_read_fails_and_does_not_raise() -> None:
    class Hostile(Exception):
        def __getattribute__(self, name: str) -> Any:
            raise RuntimeError("trap")

    assert error_class(Hostile()) == "fail"


def test_an_error_with_a_non_hashable_errno_does_not_raise() -> None:
    error = OSError("odd")
    error.errno = []  # type: ignore[assignment]

    assert error_class(error) == "fail"


NETWORK_ERRNO_NAMES = [
    f"{prefix}{name}"
    for name in (
        "ECONNABORTED",
        "ECONNREFUSED",
        "ECONNRESET",
        "EHOSTDOWN",
        "EHOSTUNREACH",
        "ENETDOWN",
        "ENETRESET",
        "ENETUNREACH",
        "EPIPE",
        "ETIMEDOUT",
    )
    for prefix in ("", "WSA")
    if hasattr(errno, f"{prefix}{name}")
]


@pytest.mark.parametrize("name", NETWORK_ERRNO_NAMES)
def test_an_os_error_with_a_network_errno_ends_in_error_when_no_class_has_it(name: str) -> None:
    # A plain OSError, with no ConnectionError or TimeoutError class: the errno decides.
    error = OSError("odd")
    error.errno = getattr(errno, name)

    assert type(error) is OSError
    assert error_class(error) == "error"


@pytest.mark.parametrize("name", ["EHOSTDOWN", "ENETDOWN", "ENETRESET"])
def test_an_os_error_made_with_an_errno_that_has_no_class_of_its_own_ends_in_error(
    name: str,
) -> None:
    error = OSError(getattr(errno, name), "no route")

    assert type(error) is OSError
    assert error_class(error) == "error"
