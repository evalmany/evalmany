"""Runs the file `spec/fixtures/mlflow-prompts.json`, which the TypeScript tests run as well.

The file pins what `load_prompt` sends to MLflow and what it makes of the reply, so that the two
implementations agree. `packages/report-mlflow/test/prompt-fixtures.test.ts` is the TypeScript
runner. See spec/mlflow.md for the file format.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import HOST, asynctest

from evalmany.core import is_infrastructure_error
from evalmany.report_mlflow import HttpRequest, HttpResponse, load_prompt

FILE = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "mlflow-prompts.json"
FIXTURE: dict[str, Any] = json.loads(FILE.read_text("utf-8"))
CASES: list[dict[str, Any]] = FIXTURE["cases"]
PEER_CASES: list[dict[str, Any]] = FIXTURE["peerCases"]


def test_the_file_has_cases() -> None:
    # A file without cases would pass every test below.
    assert len(CASES) >= 20
    assert len(FIXTURE["models"]) >= 8
    assert len(PEER_CASES) >= 15


def test_the_cases_cover_each_kind_of_reply_and_each_kind_of_error() -> None:
    errors = [case["error"] for case in CASES if "error" in case]
    assert any(error["infrastructure"] for error in errors)
    assert any(not error["infrastructure"] for error in errors)
    assert any("alias" in case["options"] for case in CASES)
    assert any("version" in case["options"] for case in CASES)
    assert any(isinstance(case.get("result", {}).get("template"), list) for case in CASES)
    assert any(isinstance(case.get("result", {}).get("template"), str) for case in CASES)


class TestTheCases:
    @pytest.mark.parametrize("case", CASES, ids=[case["why"] for case in CASES])
    @asynctest
    async def test_send_the_request_and_make_the_result_or_the_error_of_the_file(
        self, case: dict[str, Any]
    ) -> None:
        reply = case.get("reply")
        http_error = case.get("httpError")

        def intercept(call: Any, fake: FakeMlflow) -> HttpResponse | None:
            if http_error is not None:
                return HttpResponse(http_error["status"], http_error["body"].encode("utf-8"))
            return None if reply is None else HttpResponse(200, json.dumps(reply).encode("utf-8"))

        fake = FakeMlflow(models=FIXTURE["models"], intercept=intercept)
        # Exactly one of the two says what the call must do.
        assert ("result" in case) != ("error" in case)

        failure: Exception | None = None
        prompt: Any = None
        try:
            prompt = await load_prompt(host=HOST, transport=fake.transport, **case["options"])
        except Exception as error:
            failure = error

        if "error" in case:
            assert failure is not None, "the call did not fail"
            assert str(failure) == case["error"]["message"]
            assert is_infrastructure_error(failure) == case["error"]["infrastructure"]
        else:
            assert failure is None, repr(failure)
            assert prompt == case["result"]
        sent = [
            {"method": call.method, "path": call.path, "query": call.query} for call in fake.calls
        ]
        assert sent == [case["request"]]


@pytest.mark.parametrize("row", PEER_CASES, ids=lambda row: row["name"])
def test_registry_peer(row: dict[str, Any]) -> None:
    fake = FakeMlflow(models=FIXTURE["models"])
    reply = fake.transport(HttpRequest("GET", f"{HOST}{row['path']}", {}, None, 1))
    assert reply.status == row["status"]
    body = json.loads(reply.body)
    if "error" in row:
        assert body["error_code"] == row["error"]["code"]
        assert row["error"]["message"] in body["message"]
    elif row.get("exact"):
        assert body == {"model_version": row["modelVersion"]}
    else:
        version = body["model_version"]
        assert {key: version[key] for key in row["modelVersion"]} == row["modelVersion"]
        assert not set(version).intersection(row.get("absent", ()))
