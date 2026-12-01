"""Credential echoes must stay redacted after JSON decoding, including transport causes."""

from __future__ import annotations

import json
import traceback
from pathlib import Path

import pytest
from mlflow_support import asynctest

from trialkit.core import InfrastructureError
from trialkit.report_mlflow import HttpRequest, HttpResponse
from trialkit.report_mlflow._api import EntryCursor, MlflowApi

FIXTURES = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/mlflow-redaction.json").read_text(encoding="utf-8")
)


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
async def test_redacts_nested_transport_causes(row: dict[str, str]) -> None:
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
    cause: BaseException | None = raised.value.__cause__
    for _ in range(2):
        assert cause is not None
        assert str(cause) == row["shown"]
        cause = cause.__cause__
    assert row["token"].strip() not in "".join(traceback.format_exception(raised.value))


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
