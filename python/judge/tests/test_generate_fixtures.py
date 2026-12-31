"""Both languages make the same request and the same rows: spec/fixtures/generate-cases."""

from __future__ import annotations

import asyncio
import json
from importlib.resources import files
from pathlib import Path
from typing import Any

import pytest

from evalmany.core import InfrastructureError, TokenUsage
from evalmany.core.internal import case_row
from evalmany.judge import ModelReply, ModelRequest, from_function
from evalmany.judge.generate import generate_cases

ROOT = Path(__file__).resolve().parents[3]
FOLDER = ROOT / "spec" / "fixtures" / "generate-cases"
TEMPLATE = json.loads((ROOT / "spec/generation-templates/cases.v1.json").read_text("utf-8"))

_ERRORS: dict[str, type[Exception]] = {
    "TypeError": TypeError,
    "RangeError": ValueError,
    "infrastructure": InfrastructureError,
}
_OPTIONS = {"maxOutputTokens": "max_output_tokens", "requestTimeoutMs": "request_timeout_ms"}
_USAGE = {
    "inputTokens": "input_tokens",
    "outputTokens": "output_tokens",
    "cachedInputTokens": "cached_input_tokens",
    "reasoningTokens": "reasoning_tokens",
    "cost": "cost",
}


def _nested(levels: int) -> Any:
    value: Any = []
    for _ in range(levels - 1):
        value = [value]
    return value


def _revive(value: Any) -> Any:
    """Turns the tags of a fixture into values: `$number`, `$repeatString` and `$nested`."""
    if isinstance(value, list):
        return [_revive(item) for item in value]
    if not isinstance(value, dict):
        return value
    if len(value) == 1:
        tag, data = next(iter(value.items()))
        if tag == "$number":
            return float(data)
        if tag == "$repeatString":
            return data["text"] * data["count"]
        if tag == "$nested":
            assert data["of"] == "arrays"
            return _nested(data["levels"])
    return {key: _revive(item) for key, item in value.items()}


def _keywords(options: dict[str, Any]) -> dict[str, Any]:
    return {_OPTIONS.get(key, key): _revive(value) for key, value in options.items()}


def _usage(usage: dict[str, Any] | None) -> TokenUsage | None:
    if usage is None:
        return None
    return TokenUsage(**{_USAGE[key]: value for key, value in usage.items()})


def _message(text: str) -> str:
    return (
        text.replace("{fn}", "generate_cases")
        .replace("{maxOutputTokens}", "max_output_tokens")
        .replace("{requestTimeoutMs}", "request_timeout_ms")
    )


class Fake:
    """A model that answers once, from a script, and records its requests."""

    def __init__(self, reply: ModelReply | str | None) -> None:
        self.requests: list[ModelRequest] = []
        self.reply = reply

    async def generate(self, request: ModelRequest) -> ModelReply:
        self.requests.append(request)
        if isinstance(self.reply, str):
            raise RuntimeError(self.reply)
        assert self.reply is not None
        return self.reply

    def client(self) -> Any:
        return from_function("fake:cases", self.generate)


def _reply(script: dict[str, Any] | None, count: int) -> ModelReply:
    if script is None:
        cases = [
            {"input": f"candidate {number}", "expected": None} for number in range(1, count + 1)
        ]
        return ModelReply(text="", model="fake-model-1", json={"cases": cases})
    script = _revive(script)
    text = script.get("text", "")
    if "textOf" in script:
        text = json.dumps(script["textOf"], ensure_ascii=False, separators=(",", ":"))
    return ModelReply(
        text=text,
        model=script.get("model", "fake-model-1"),
        json=script.get("json"),
        usage=_usage(script.get("usage")),
    )


def _load(name: str) -> list[dict[str, Any]]:
    calls: list[dict[str, Any]] = json.loads((FOLDER / name).read_text("utf-8"))["calls"]
    return calls


class _StoppedClock(asyncio.SelectorEventLoop):
    """A loop whose time stands still: a fixture limit of 1 ms cannot expire on a busy machine."""

    def time(self) -> float:
        return 0.0


def _run(fake: Fake, options: dict[str, Any]) -> Any:
    with asyncio.Runner(loop_factory=_StoppedClock) as runner:
        return runner.run(generate_cases(model=fake.client(), **_keywords(options)))


def test_the_packaged_template_is_the_spec_file() -> None:
    packaged = files("evalmany.judge").joinpath("cases.v1.json").read_bytes()

    assert packaged == (ROOT / "spec/generation-templates/cases.v1.json").read_bytes()


def test_the_template_has_the_placeholders_that_it_lists() -> None:
    import re

    found = {
        name
        for part in ("system", "user")
        for name in re.findall(r"\{\{([^{}]*)\}\}", TEMPLATE[part])
    }

    assert found == set(TEMPLATE["placeholders"]) == {"count", "seed", "source"}


@pytest.mark.parametrize("row", _load("options.json"), ids=lambda row: row["why"])
def test_refused_options(row: dict[str, Any]) -> None:
    fake = Fake(None)

    with pytest.raises(_ERRORS[row["error"]["class"]]) as caught:
        _run(fake, row["options"])

    assert type(caught.value) is _ERRORS[row["error"]["class"]]
    assert str(caught.value) == _message(row["error"]["message"])
    assert fake.requests == []


@pytest.mark.parametrize("row", _load("requests.json"), ids=lambda row: row["why"])
def test_the_request(row: dict[str, Any]) -> None:
    fake = Fake(_reply(None, row["options"]["count"]))

    result = _run(fake, row["options"])

    (request,) = fake.requests
    system, user = request.messages
    assert (system.role, user.role) == ("system", "user")
    assert system.content == TEMPLATE["system"]
    if "user" in row["request"]:
        assert user.content == row["request"]["user"]
    else:
        assert (
            len(system.content.encode()) + len(user.content.encode())
            == (row["request"]["promptBytes"])
        )
    assert request.json_schema == {"name": "cases", "schema": TEMPLATE["schema"]}
    assert request.max_output_tokens == row["request"]["maxOutputTokens"]
    assert request.temperature == row["request"].get("temperature")
    for case in result.rows:
        assert case.metadata["generation.sourceHash"] == row["request"]["sourceHash"]
        assert case.metadata["generation.promptHash"] == row["request"]["promptHash"]


@pytest.mark.parametrize("row", _load("replies.json"), ids=lambda row: row["why"])
def test_the_rows_or_the_error(row: dict[str, Any]) -> None:
    count = row["options"]["count"]
    fake = Fake(row["throws"] if "throws" in row else _reply(row.get("reply"), count))

    if "error" in row:
        with pytest.raises(_ERRORS[row["error"]["class"]]) as caught:
            _run(fake, row["options"])
        assert type(caught.value) is _ERRORS[row["error"]["class"]]
        assert str(caught.value) == _message(row["error"]["message"])
    else:
        result = _run(fake, row["options"])
        expected = _revive(row["result"])
        assert [case_row(case) for case in result.rows] == expected["rows"]
        assert result.discarded == expected["discarded"]
        assert result.usage == _usage(expected.get("usage"))

    assert len(fake.requests) == 1


def _schemas_in(node: dict[str, Any]) -> list[dict[str, Any]]:
    """The schema and every schema inside it: a property, an item or an alternative."""
    inner = [
        *node.get("properties", {}).values(),
        *([node["items"]] if "items" in node else []),
        *node.get("anyOf", []),
    ]
    return [node, *[found for child in inner for found in _schemas_in(child)]]


def test_the_reply_schema_follows_the_rules_of_strict_structured_output() -> None:
    for node in _schemas_in(TEMPLATE["schema"]):
        assert isinstance(node.get("type"), str) or isinstance(node.get("anyOf"), list), node
        if "properties" in node:
            assert node["type"] == "object"
            assert node["required"] == list(node["properties"])
            assert node["additionalProperties"] is False


def test_the_reply_schema_allows_a_null_input_and_a_null_reference() -> None:
    item = TEMPLATE["schema"]["properties"]["cases"]["items"]["properties"]

    assert {"type": "null"} in item["input"]["anyOf"]
    assert {"type": "null"} in item["expected"]["anyOf"]
