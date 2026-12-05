"""Strict HTTP and embedded JSON parsing, and prompts that round-trip through run config."""

from __future__ import annotations

import json
from hashlib import sha256
from pathlib import Path
from typing import Any

import pytest
from mlflow_support import HOST, asynctest, hits_json_decoder_limit, run_with

from trialkit.core import InfrastructureError, jsonl_file, read_runs
from trialkit.core.util import canonical_json
from trialkit.report_mlflow import HttpRequest, HttpResponse, load_prompt

FIXTURE = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/mlflow-prompt-json.json").read_text(
        encoding="utf-8"
    )
)


@asynctest
@pytest.mark.parametrize("row", FIXTURE["nonJson"], ids=lambda row: row["name"])
@pytest.mark.parametrize("place", ["http", "chat"])
async def test_rejects_invalid_json_with_the_right_error_category(
    row: dict[str, Any], place: str
) -> None:
    depth = row.get("depth", 0)
    raw = "[" * depth + row["content"] + "]" * depth
    template = '[{"role":"user","content":' + raw + "}]" if place == "chat" else "[]"
    version = {
        "version": "1",
        "tags": [
            {"key": "mlflow.prompt.is_prompt", "value": "true"},
            {"key": "_mlflow_prompt_type", "value": "chat"},
            {"key": "mlflow.prompt.text", "value": template},
        ],
    }
    body = (
        '{"model_version":' + json.dumps(version) + ',"extra":' + raw + "}"
        if place == "http"
        else json.dumps({"model_version": version})
    )

    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(200, body.encode())

    with pytest.raises((RuntimeError, InfrastructureError)) as raised:
        await load_prompt(host="http://mlflow.test", name="strict", version=1, transport=transport)
    assert isinstance(raised.value, InfrastructureError) == (place == "http")
    assert ("not JSON" if place == "http" else "not a list of messages") in str(raised.value)


@asynctest
@pytest.mark.parametrize("row", FIXTURE["config"], ids=lambda row: row["name"])
async def test_prompt_fits_config_and_preserves_the_recorded_value(
    row: dict[str, Any], tmp_path: Path
) -> None:
    raw = row.get("chat")
    if raw is None:
        depth = row.get("depth", 0)
        raw = "9" * row["digits"] if "digits" in row else "[" * depth + "0" + "]" * depth
    text = row.get("text")
    tags = [{"key": "mlflow.prompt.is_prompt", "value": "true"}]
    if text is None:
        tags.append({"key": "_mlflow_prompt_type", "value": "chat"})
    replacement = f',"content":{row["replaceContent"]}' if "replaceContent" in row else ""
    template = text if text is not None else f'[{{"role":"user","content":{raw}{replacement}}}]'
    tags.append({"key": "mlflow.prompt.text", "value": template})
    body = json.dumps({"model_version": {"version": "1", "tags": tags}}).encode("utf-8")

    def transport(request: HttpRequest) -> HttpResponse:
        return HttpResponse(200, body)

    pending = load_prompt(host=HOST, name="strict", version=1, transport=transport)
    error = row.get("error")
    if text is None and hits_json_decoder_limit(template):
        error = "chat template exceeds Python's JSON decoder nesting limit"
    if error is not None:
        with pytest.raises(RuntimeError) as raised:
            await pending
        assert not isinstance(raised.value, InfrastructureError)
        assert 'version 1 of "strict"' in str(raised.value)
        assert error in str(raised.value)
        return

    prompt = await pending
    if text is None:
        content = row["expected"] if "expected" in row else json.loads(raw)
        text = [{"role": "user", "content": content}]
    expected = {"prompt": {"uri": "prompts:/strict/1", "version": 1, "template": text}}
    assert prompt == expected["prompt"]
    file = tmp_path / "run.jsonl"
    await run_with(jsonl_file(path=file), config={"prompt": prompt})
    (found,) = read_runs([file])
    assert not found.problems
    started = found.runs[0].events[0]
    assert started["type"] == "RunStarted"
    assert started.get("config") == expected
    expected_hash = sha256(canonical_json(expected).encode("utf-8")).hexdigest()
    assert started.get("configHash") == f"sha256:{expected_hash}"
