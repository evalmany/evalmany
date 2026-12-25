"""Server diagnostics redact credentials; transport exceptions omit callback text."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import traceback
from pathlib import Path
from typing import Any

import httpx
import pytest
from mlflow_support import asynctest

from trialkit.core import InfrastructureError
from trialkit.report_mlflow import HttpRequest, HttpResponse, load_prompt
from trialkit.report_mlflow._api import EntryCursor, MlflowApi

FIXTURES = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/mlflow-redaction.json").read_text(encoding="utf-8")
)
CUT_TOKENS = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/mlflow-redaction-cut.json").read_bytes()
)


@asynctest
@pytest.mark.parametrize("mode", ["refused request", "transport failure"])
async def test_readme_basic_auth_does_not_expose_credentials(
    mode: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    readme = (Path(__file__).parents[1] / "README.md").read_text(encoding="utf-8")
    snippet = re.search(r"### Basic auth[\s\S]*?```python\n([\s\S]*?)\n```", readme)
    assert snippet is not None, "Basic auth example not found"
    scope: dict[str, Any] = {}
    exec(compile(snippet[1], "python/report-mlflow/README.md", "exec"), scope)
    username, password = "readme-user", "secret:\ncafé"
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        if mode == "transport failure":
            raise httpx.ConnectError("socket closed", request=request)
        return httpx.Response(401, text="authentication refused")

    client = httpx.Client
    monkeypatch.setattr(
        httpx, "Client", lambda **kwargs: client(transport=httpx.MockTransport(respond), **kwargs)
    )
    wanted = (
        "failed: transport failed"
        if mode == "transport failure"
        else "returned 401: authentication refused"
    )
    with pytest.raises(InfrastructureError, match=wanted) as raised:
        await load_prompt(
            host="http://mlflow.test",
            name="triage",
            version=1,
            transport=scope["basic_transport"](username, password),
        )
    (request,) = requests
    header = re.fullmatch(r"Basic ([A-Za-z0-9+/]+={0,2})", request.headers["authorization"])
    assert header is not None, "request did not carry a legal Basic header"
    assert base64.b64decode(header[1], validate=True).decode("utf-8") == f"{username}:{password}"
    shown = "".join(traceback.format_exception(raised.value))
    assert all(secret not in shown for secret in (username, password, header[1]))


@asynctest
@pytest.mark.parametrize("row", FIXTURES, ids=lambda row: row["name"])
async def test_redacts_server_json_strings(row: dict[str, str]) -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(500, row["body"].encode())

    api = MlflowApi("http://mlflow.test", row["token"], transport, 1000)
    with pytest.raises(InfrastructureError) as raised:
        await api.create_run(
            experiment_id="1", name="redaction", start_time=0, tags=EntryCursor([])
        )
    assert row["shown"] in str(raised.value)
    assert row["token"].strip() not in "".join(traceback.format_exception(raised.value))


@asynctest
@pytest.mark.parametrize("row", FIXTURES, ids=lambda row: row["name"])
async def test_omits_transport_message_and_discards_the_original_exception(
    row: dict[str, str],
) -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        inner = RuntimeError(row["body"])
        outer = RuntimeError(row["body"])
        outer.__cause__ = inner
        raise outer

    api = MlflowApi("http://mlflow.test", row["token"], transport, 1000)
    with pytest.raises(InfrastructureError) as raised:
        await api.create_run(
            experiment_id="1", name="redaction", start_time=0, tags=EntryCursor([])
        )
    assert str(raised.value).endswith("failed: transport failed")
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None
    assert all(
        frame.f_code is not transport.__code__
        for frame, _ in traceback.walk_tb(raised.value.__traceback__)
    )
    assert row["token"].strip() not in "".join(traceback.format_exception(raised.value))


@asynctest
@pytest.mark.parametrize("suspends", [False, True])
async def test_transport_self_cancellation_is_not_the_caller_cancellation(
    *, suspends: bool
) -> None:
    async def transport(request: HttpRequest) -> HttpResponse:
        exchange = asyncio.current_task()
        assert exchange is not None
        exchange.cancel(f"stop {request.headers['authorization']}")
        if suspends:
            await asyncio.sleep(0)
        return HttpResponse(200, b"{}")

    api = MlflowApi("http://mlflow.test", "private-probe", transport, 1000)
    caller = asyncio.current_task()
    assert caller is not None
    with pytest.raises(InfrastructureError, match="failed: transport failed") as raised:
        await api.update_run("one", "FINISHED", 0)
    assert caller.cancelling() == 0
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None
    assert "private-probe" not in "".join(traceback.format_exception(raised.value))


@asynctest
async def test_sync_transport_failure_does_not_chain_the_active_caller_exception() -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        raise BaseException(f"disconnected with {request.headers['authorization']}")

    api = MlflowApi("http://mlflow.test", "private-probe", transport, 1000)
    try:
        raise RuntimeError("private error already being handled by the caller")
    except RuntimeError:
        with pytest.raises(InfrastructureError, match="failed: transport failed") as raised:
            await api.update_run("one", "FINISHED", 0)
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None
    assert all(
        frame.f_code is not transport.__code__
        for frame, _ in traceback.walk_tb(raised.value.__traceback__)
    )


@asynctest
@pytest.mark.parametrize(
    "row",
    [
        row
        for row in FIXTURES
        if any(word in row["name"] for word in ("malformed", "unterminated", "plain"))
    ],
    ids=lambda row: row["name"],
)
async def test_redacts_malformed_success_replies(row: dict[str, str]) -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(200, row["body"].encode())

    api = MlflowApi("http://mlflow.test", row["token"], transport, 1000)
    with pytest.raises(InfrastructureError, match="not JSON") as raised:
        await api.create_run(
            experiment_id="1", name="redaction", start_time=0, tags=EntryCursor([])
        )
    assert row["shown"] in str(raised.value)


@asynctest
async def test_redacts_before_clipping() -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        body = '{"message":"' + "x" * 275 + r"\u0073yntheticcredential" + "x" * 50 + '"}'
        return HttpResponse(500, body.encode())

    api = MlflowApi("http://mlflow.test", "syntheticcredential", transport, 1000)
    with pytest.raises(InfrastructureError) as raised:
        await api.create_run(
            experiment_id="1", name="redaction", start_time=0, tags=EntryCursor([])
        )
    assert "[redacted]" in str(raised.value)
    assert r"\u0073ynthetic" not in str(raised.value)


@asynctest
@pytest.mark.parametrize(
    ("body", "shown"),
    [
        ("x" * 100 + " " * 70_000 + "tail", "x" * 100 + "…"),
        # The limit cuts the token after its first ten characters.
        (" " * (65_536 - 10) + "syntheticcredential", "…"),
    ],
    ids=["text past the limit", "a token that the limit cuts"],
)
async def test_shows_an_error_body_only_up_to_its_first_65536_characters(
    body: str, shown: str
) -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(500, body.encode())

    api = MlflowApi("http://mlflow.test", "syntheticcredential", transport, 1000)
    with pytest.raises(InfrastructureError) as raised:
        await api.create_run(
            experiment_id="1", name="redaction", start_time=0, tags=EntryCursor([])
        )
    assert str(raised.value) == f"mlflow: POST /api/2.0/mlflow/runs/create returned 500: {shown}"


@asynctest
@pytest.mark.parametrize("row", CUT_TOKENS, ids=lambda row: row["name"])
async def test_hides_a_cut_encoded_token(row: dict[str, Any]) -> None:
    body = (" " * row["padding"] + row["encoded"]).encode()
    api = MlflowApi("http://mlflow.test", row["token"], lambda _: HttpResponse(500, body), 1000)
    with pytest.raises(InfrastructureError) as raised:
        await api.create_run(
            experiment_id="1", name="redaction", start_time=0, tags=EntryCursor([])
        )
    assert str(raised.value) == "mlflow: POST /api/2.0/mlflow/runs/create returned 500: …"


@asynctest
@pytest.mark.parametrize(("length", "shown"), [(65_536, "x"), (65_537, "x…")])
async def test_cuts_an_error_body_only_above_65536_characters(length: int, shown: str) -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(500, ("x" + " " * (length - 1)).encode())

    api = MlflowApi("http://mlflow.test", "syntheticcredential", transport, 1000)
    with pytest.raises(InfrastructureError) as raised:
        await api.create_run(
            experiment_id="1", name="redaction", start_time=0, tags=EntryCursor([])
        )
    assert str(raised.value) == f"mlflow: POST /api/2.0/mlflow/runs/create returned 500: {shown}"


@asynctest
async def test_cuts_the_text_of_a_reply_that_is_not_json_like_an_error_body() -> None:
    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(200, ("x" + " " * 70_000 + "tail").encode())

    api = MlflowApi("http://mlflow.test", "syntheticcredential", transport, 1000)
    with pytest.raises(InfrastructureError) as raised:
        await api.create_run(
            experiment_id="1", name="redaction", start_time=0, tags=EntryCursor([])
        )
    assert str(raised.value).endswith("replied with text that is not JSON: x…")
