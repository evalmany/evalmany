"""The response and chat-template parsers accept JSON, not Python's numeric extensions."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from mlflow_support import asynctest

from trialkit.core import InfrastructureError
from trialkit.report_mlflow import HttpRequest, HttpResponse, load_prompt

ROWS = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/mlflow-prompt-json.json").read_text(
        encoding="utf-8"
    )
)


@asynctest
@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
@pytest.mark.parametrize("place", ["http", "chat"])
async def test_rejects_constants_with_the_right_error_category(
    row: dict[str, str], place: str
) -> None:
    template = '[{"role":"user","content":' + row["content"] + "}]" if place == "chat" else "[]"
    version = {
        "version": "1",
        "tags": [
            {"key": "mlflow.prompt.is_prompt", "value": "true"},
            {"key": "_mlflow_prompt_type", "value": "chat"},
            {"key": "mlflow.prompt.text", "value": template},
        ],
    }
    body = (
        '{"model_version":' + json.dumps(version) + ',"extra":' + row["content"] + "}"
        if place == "http"
        else json.dumps({"model_version": version})
    )

    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(200, body.encode())

    with pytest.raises((RuntimeError, InfrastructureError)) as raised:
        await load_prompt(host="http://mlflow.test", name="strict", version=1, transport=transport)
    assert isinstance(raised.value, InfrastructureError) == (place == "http")
    assert ("not JSON" if place == "http" else "not a list of messages") in str(raised.value)
