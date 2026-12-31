"""Shared decision HTTP retries and deadlines, with no network or model calls."""

from __future__ import annotations

import asyncio
import json
import re
import ssl
import threading
import urllib.error
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from evalmany.core import DecisionRequest, InfrastructureError
from evalmany.judge import openai_decisions, typesafe_decisions
from evalmany.judge.http import HttpRequest, HttpResponse

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/decisions/http.json").read_text(encoding="utf-8"))
WIRE = json.loads((ROOT / "spec/fixtures/decisions/cases.json").read_text(encoding="utf-8"))["wire"]
REQUEST = DecisionRequest(WIRE["request"]["state"], WIRE["request"]["questions"])


class _UninspectableError(RuntimeError):
    @property
    def code(self) -> str:
        raise RuntimeError("metadata inspection failed")


def _transport_failure(kind: object, provider: str) -> Exception | None:
    failure: Exception | None = None
    match kind:
        case "fetch-failed":
            failure = ConnectionError("fetch failed")
        case "connection-reset":
            failure = ConnectionResetError("connection reset")
        case "fetch-failed-with-cause":
            failure = ConnectionError("fetch failed")
            failure.__cause__ = ConnectionResetError("connection reset")
        case "coded-error":
            failure = RuntimeError("save failed")
            failure.__dict__["code"] = "EPIPE"
        case "renamed-error":
            failure = RuntimeError("save failed")
            failure.__dict__.update({"name": "TypeError", "code": "EPIPE"})
        case "custom-type-error":
            failure = type("TypeError", (RuntimeError,), {})("save failed")
            failure.__dict__["code"] = "EPIPE"
        case "proxy-inspection-error":
            failure = _UninspectableError("save failed")
        case "uncoded-fetch-error":
            failure = TypeError("fetch failed")
        case "unrecognized-fetch-code":
            failure = TypeError("fetch failed")
            failure.__cause__ = FileNotFoundError("not a connection failure")
        case "error":
            failure = RuntimeError("save failed")
        case "syntax-error":
            failure = SyntaxError("save failed")
        case "infrastructure-error":
            failure = InfrastructureError(f"{provider}:m: local save failed")
            failure.__cause__ = ConnectionResetError("connection reset")
    return failure


@pytest.mark.parametrize("provider", ["openai", "typesafe"])
@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["id"])
def test_shared_http_policy(
    provider: str, row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[HttpRequest] = []
    failures: list[Exception] = []
    delays: list[float] = []
    now = 0.0
    stalled = any(step.get("stall") for step in row["steps"])
    release = threading.Event()
    body = json.dumps(WIRE[provider + "Reply"]).encode()

    def send(request: HttpRequest) -> HttpResponse:
        nonlocal now
        step = row["steps"][len(calls)]
        calls.append(request)
        failure = _transport_failure(step.get("exception"), provider)
        if failure is not None:
            failures.append(failure)
            raise failure
        if step.get("stall"):
            release.wait()
        if "endsAtMs" in step:
            now = step["endsAtMs"] / 1000
        content = step["body"].encode() if "body" in step else body
        return HttpResponse(step.get("status", 200), step.get("headers", {}), content)

    async def sleep(delay: float) -> None:
        nonlocal now
        delays.append(delay * 1000)
        now += delay

    monkeypatch.setattr("evalmany.judge._http.random.random", lambda: 0)
    if not stalled:
        clock = SimpleNamespace(monotonic=lambda: now, time=lambda: FIXTURE["nowMs"] / 1000)
        monkeypatch.setattr("evalmany.judge._http.time", clock)
        monkeypatch.setattr("evalmany.judge._http.asyncio.sleep", sleep)
    make = openai_decisions if provider == "openai" else typesafe_decisions
    options = {"request_timeout_ms": row["timeoutMs"]} if "timeoutMs" in row else {}
    model = make(api_key="fake", model="m", transport=send, **options)
    try:
        # A stalled transport exercises the real timer; retry delays use the fake clock.
        if "error" in row:
            with pytest.raises(
                InfrastructureError, match=f"{provider}:m: .*{re.escape(row['error'])}"
            ) as caught:
                asyncio.run(model.decide(REQUEST))
            if "httpCause" in row:
                assert f"HTTP {row['httpCause']}" in str(caught.value.__cause__)
            elif "failureCause" in row:
                assert row["failureCause"] in str(caught.value.__cause__)
            elif row.get("timeoutCause"):
                assert isinstance(caught.value.__cause__, TimeoutError)
            elif failures:
                failure = failures[-1]
                if isinstance(failure, InfrastructureError):
                    assert caught.value is failure
                else:
                    assert caught.value.__cause__ is failure
        else:
            assert asyncio.run(model.decide(REQUEST)).model == "snapshot"
    finally:
        release.set()
    assert len(calls) == row["calls"]
    if "delaysMs" in row:
        assert delays == row["delaysMs"]


@pytest.mark.parametrize(
    ("failure", "wrapped"),
    [
        (failure, wrapped)
        for failure in (PermissionError, FileNotFoundError, ssl.SSLCertVerificationError)
        for wrapped in (False, True)
    ]
    + [(None, True)],
)
def test_retries_only_nonpermanent_local_errors(
    failure: type[OSError] | None, monkeypatch: pytest.MonkeyPatch, *, wrapped: bool
) -> None:
    detail = "cannot open connection"
    error: OSError = urllib.error.URLError(detail) if failure is None else failure(detail)
    if failure is not None and wrapped:
        error = urllib.error.URLError(error)
    calls = 0

    def send(_: HttpRequest) -> HttpResponse:
        nonlocal calls
        calls += 1
        raise error

    async def sleep(_: float) -> None:
        pass

    monkeypatch.setattr("evalmany.judge._http.asyncio.sleep", sleep)
    model = openai_decisions(api_key="fake", model="m", transport=send)
    with pytest.raises(InfrastructureError, match="cannot open connection") as caught:
        asyncio.run(model.decide(REQUEST))
    assert caught.value.__cause__ is error
    assert calls == (3 if failure is None else 1)


@pytest.mark.parametrize("provider", ["openai", "typesafe"])
@pytest.mark.parametrize("constant", FIXTURE["invalidEnvelopeConstants"])
def test_invalid_envelope_does_not_retry(provider: str, constant: str) -> None:
    calls = 0
    body = (json.dumps(WIRE[provider + "Reply"])[:-1] + ',"note":' + constant + "}").encode()

    def send(_request: HttpRequest) -> HttpResponse:
        nonlocal calls
        calls += 1
        return HttpResponse(200, {}, body)

    make = openai_decisions if provider == "openai" else typesafe_decisions
    model = make(api_key="fake", model="m", transport=send)
    with pytest.raises(InfrastructureError, match="the reply is not JSON"):
        asyncio.run(model.decide(REQUEST))
    assert calls == 1


@pytest.mark.parametrize("make", [openai_decisions, typesafe_decisions])
@pytest.mark.parametrize("value", [0, -1, float("nan"), float("inf"), 2147483648, True, "20"])
def test_invalid_timeout_is_rejected(make: Any, value: Any) -> None:
    with pytest.raises(ValueError, match="request_timeout_ms"):
        make(api_key="fake", model="m", request_timeout_ms=value)


@pytest.mark.parametrize("provider", ["openai", "typesafe"])
@pytest.mark.parametrize("row", FIXTURE["errorBodies"], ids=lambda row: row["id"])
def test_shared_error_body_size_boundary(provider: str, row: dict[str, Any]) -> None:
    # A valid JSON prefix plus whitespace cannot reveal truncation through parsing alone.
    body = FIXTURE["errorBodyPrefix"].ljust(row["bytes"], " ").encode()
    assert len(body) == row["bytes"]
    calls = 0

    def send(_request: HttpRequest) -> HttpResponse:
        nonlocal calls
        calls += 1
        return HttpResponse(400, {}, body)

    make = openai_decisions if provider == "openai" else typesafe_decisions
    model = make(api_key="fake", model="m", transport=send)
    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(model.decide(REQUEST))
    assert str(caught.value) == f"{provider}:m: {row['error']}"
    assert calls == 1
