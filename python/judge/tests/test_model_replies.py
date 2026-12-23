"""Replays each row of `spec/fixtures/model-replies.json` through a client and a local server."""

from __future__ import annotations

import asyncio
import json
import re
import urllib.error
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

from python.judge.tests.support import answering, server
from trialkit.core import InfrastructureError, TokenUsage
from trialkit.core._errors import error_class
from trialkit.judge import ModelClient, ModelMessage, ModelRequest, anthropic_model, openai_model
from trialkit.judge.embedding import MeteredResponseError

ROOT = Path(__file__).resolve().parents[3]


def _validate_fixture(fixture: dict[str, list[dict[str, Any]]]) -> dict[str, list[dict[str, Any]]]:
    for rows in fixture.values():
        for row in rows:
            has_body = "body" in row
            has_text = "bodyText" in row
            if has_body == has_text or (has_text and not isinstance(row["bodyText"], str)):
                raise ValueError(f"fixture {row['id']}: provide exactly one of body or bodyText")
    return fixture


FIXTURE = _validate_fixture(
    json.loads((ROOT / "spec/fixtures/model-replies.json").read_text(encoding="utf-8"))
)
ROWS = [(section, row) for section, rows in FIXTURE.items() for row in rows]
# What each client adds to the base URL of the local server.
PATHS = {"chat": "/chat/completions", "responses": "/responses", "anthropic": "/v1/messages"}
# The replay asks for a JSON Schema, so that a reply with JSON text has `json`.
REQUEST = ModelRequest(
    messages=[ModelMessage("user", "Grade the answer.")],
    json_schema={"name": "verdict", "schema": {"type": "object"}},
)


def _client(section: str, host: str) -> ModelClient:
    if section == "anthropic":
        return anthropic_model(base_url=host + "/v1", api_key="fake-key", model="m", id="fake:m")
    if section == "responses":
        return openai_model(
            base_url=host, api_key="fake-key", model="m", id="fake:m", api="responses"
        )
    return openai_model(base_url=host, api_key="fake-key", model="m", id="fake:m")


def _usage(usage: TokenUsage | None) -> dict[str, Any] | None:
    """Serialize only reported fields, independently of TokenUsage constructor defaults."""
    if usage is None:
        return None
    return {
        re.sub(r"_([a-z])", lambda match: match[1].upper(), key): value
        for key, value in asdict(usage).items()
        if value is not None
    }


def test_the_fixture_has_a_section_for_each_client_and_rows_that_say_what_they_expect() -> None:
    assert set(FIXTURE) == {"chat", "responses", "anthropic"}
    for section, row in ROWS:
        assert ("reply" in row) != ("error" in row), (section, row["id"])
        if row["status"] >= 400:
            assert "retried" in row, (section, row["id"])


@pytest.mark.parametrize(
    "row",
    [
        {"id": "both", "body": {}, "bodyText": "{}"},
        {"id": "neither"},
    ],
)
def test_fixture_loader_refuses_ambiguous_or_missing_bodies(row: dict[str, Any]) -> None:
    with pytest.raises(ValueError, match="provide exactly one of body or bodyText"):
        _validate_fixture({"anthropic": [row]})


@pytest.mark.parametrize(
    ("section", "row"), ROWS, ids=[f"{section}-{row['id']}" for section, row in ROWS]
)
def test_a_shared_row_is_replayed_through_the_transport(
    section: str, row: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    delays: list[float] = []

    async def sleep(delay: float) -> None:
        delays.append(delay)

    monkeypatch.setattr("trialkit.judge._http.asyncio.sleep", sleep)
    handler, seen = answering(
        row["status"], row.get("body"), row["headers"], body_text=row.get("bodyText")
    )
    with server(handler) as host:
        model = _client(section, host)
        if "reply" not in row:
            with pytest.raises(InfrastructureError) as caught:
                asyncio.run(model.generate(REQUEST))
            _check_error(caught.value, row)
        else:
            reply = asyncio.run(model.generate(REQUEST))
            expected = row["reply"]
            assert (reply.text, reply.json, reply.model) == (
                expected["text"],
                expected.get("json"),
                expected["model"],
            )
            assert _usage(reply.usage) == expected.get("usage")
    # A row says whether the client retries its HTTP status: two more requests, after two delays.
    retries = 2 if row.get("retried") else 0
    assert [request.path for request in seen] == [PATHS[section]] * (1 + retries)
    assert len(delays) == retries


def _check_error(error: InfrastructureError, row: dict[str, Any]) -> None:
    assert error_class(error) == "error"
    message = str(error)
    assert message.startswith("fake:m: ")
    assert row["error"] in message
    if row["status"] < 400:
        if row["error"] == "JSON":
            assert isinstance(error.__cause__, ValueError)
        else:
            assert isinstance(error, MeteredResponseError)
            assert isinstance(error.__cause__, InfrastructureError)
            assert str(error.__cause__) == message
            assert error.__cause__.__cause__ is None
        return
    cause = error.__cause__
    assert isinstance(cause, urllib.error.HTTPError)
    assert cause.code == row["status"]
    assert f"HTTP {row['status']} " in message
