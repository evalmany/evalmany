"""The model module of `model-module.md`, run against a fake `urlopen`: no network, no key, no paid
call.

The test writes the first `python` block of that file as a module and imports it, so a doc that
breaks the module breaks the test.
"""

from __future__ import annotations

import asyncio
import importlib.util
import io
import json
import re
import sys
import urllib.error
import urllib.request
from email.message import Message
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from trialkit.core import (
    DecisionRequest,
    InfrastructureError,
    ModelMessage,
    ModelRequest,
    TokenUsage,
    is_infrastructure_error,
)
from trialkit.core.util import describe_value

DOC = Path(__file__).resolve().parents[1] / "model-module.md"
REQUEST = ModelRequest(
    messages=[
        ModelMessage("system", "Grade the answer."),
        ModelMessage("user", "Is the sky blue?"),
    ],
    json_schema={"name": "verdict", "schema": {"type": "object"}},
)


def chat_reply(finish_reason: str | None = "stop") -> dict[str, Any]:
    """What OpenRouter answers, as the module reads it."""
    return {
        "model": "deepseek/deepseek-v4.1-flash-1017",
        "provider": "DeepInfra",
        "choices": [
            {
                "finish_reason": finish_reason,
                "message": {"role": "assistant", "content": '{"reason":"Blue.","pass":true}'},
            }
        ],
        "usage": {
            "prompt_tokens": 200,
            "completion_tokens": 80,
            "completion_tokens_details": {"reasoning_tokens": 60},
            "cost": 0.0002,
        },
    }


def module_source(index: int = 0) -> str:
    """The selected Python block of the doc of the model module."""
    blocks = [
        match.group(1)
        for match in re.finditer(
            r"```python\n(.*?)\n```", DOC.read_text(encoding="utf-8"), re.DOTALL
        )
    ]
    return blocks[index] + "\n"


def load(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    judge: str | None = None,
    max_tokens: str | None = None,
    block_index: int = 0,
) -> ModuleType:
    """Imports a fresh copy of the module with the environment variables of a run."""
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-key")
    monkeypatch.setenv("TYPESAFE_API_KEY", "test-key")
    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setenv("DECISION_MODEL", "test-decision")
    for name, value in (("JUDGE", judge), ("JUDGE_MAX_TOKENS", max_tokens)):
        if value is None:
            monkeypatch.delenv(name, raising=False)
        else:
            monkeypatch.setenv(name, value)
    file = tmp_path / "judge.py"
    file.write_text(module_source(block_index), encoding="utf-8")
    spec = importlib.util.spec_from_file_location("readme_judge", file)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def fake_urlopen(monkeypatch: pytest.MonkeyPatch, body: dict[str, Any]) -> list[dict[str, Any]]:
    """Replaces `urlopen` with a function that answers `body`, and returns the requests it got."""
    sent: list[dict[str, Any]] = []

    def urlopen(http: urllib.request.Request, **_options: object) -> io.BytesIO:
        assert isinstance(http.data, bytes)
        sent.append({"url": http.full_url, "body": json.loads(http.data)})
        return io.BytesIO(json.dumps(body).encode("utf-8"))

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    return sent


def rate_limited_urlopen(
    monkeypatch: pytest.MonkeyPatch,
    *,
    failures: int,
    retry_after: str | None = None,
    status: int = 429,
) -> list[urllib.request.Request]:
    sent: list[urllib.request.Request] = []

    def urlopen(http: urllib.request.Request, **_options: object) -> io.BytesIO:
        sent.append(http)
        if len(sent) <= failures:
            headers = Message()
            if retry_after is not None:
                headers["Retry-After"] = retry_after
            raise urllib.error.HTTPError(http.full_url, status, "busy", headers, None)
        return io.BytesIO(json.dumps(chat_reply()).encode("utf-8"))

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    return sent


@pytest.mark.parametrize(
    ("retry_after", "wait"),
    [
        (None, 2),
        ("7", 7),
        ("0", 0),
        ("Thu, 01 Jan 1970 00:00:07 GMT", 7),
        ("invalid", 2),
        ("", 2),
    ],
)
def test_a_429_retries_then_succeeds_and_honors_retry_after(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, retry_after: str | None, wait: int
) -> None:
    sent = rate_limited_urlopen(monkeypatch, failures=1, retry_after=retry_after)
    module = load(monkeypatch, tmp_path)
    waits: list[float] = []
    monkeypatch.setattr(module.time, "sleep", waits.append)
    monkeypatch.setattr(module.time, "time", lambda: 0)
    reply = asyncio.run(module.model.generate(REQUEST))
    assert reply.text == '{"reason":"Blue.","pass":true}'
    assert len(sent) == 2
    assert waits == [wait]


def test_a_429_response_closes_before_waiting_and_retrying(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    response = io.BytesIO(b"busy")
    attempts = 0
    waits: list[float] = []

    def urlopen(http: urllib.request.Request, **_options: object) -> io.BytesIO:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise urllib.error.HTTPError(http.full_url, 429, "busy", Message(), response)
        assert response.closed, "The only connection is still occupied"
        return io.BytesIO(json.dumps(chat_reply()).encode("utf-8"))

    def sleep(seconds: float) -> None:
        assert response.closed, "The 429 response must close before the retry delay"
        waits.append(seconds)

    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    module = load(monkeypatch, tmp_path)
    monkeypatch.setattr(module.time, "sleep", sleep)
    reply = asyncio.run(module.model.generate(REQUEST))
    assert reply.text == '{"reason":"Blue.","pass":true}'
    assert response.closed
    assert attempts == 2
    assert waits == [2]


@pytest.mark.parametrize("status", [429, 403, 503])
def test_429_retries_stop_at_five_and_other_http_errors_do_not_retry(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, status: int
) -> None:
    sent = rate_limited_urlopen(monkeypatch, failures=100, status=status)
    module = load(monkeypatch, tmp_path)
    waits: list[float] = []
    monkeypatch.setattr(module.time, "sleep", waits.append)
    with pytest.raises(urllib.error.HTTPError) as caught:
        asyncio.run(module.model.generate(REQUEST))
    assert caught.value.code == status
    assert len(sent) == (6 if status == 429 else 1)
    assert waits == ([2, 4, 8, 16, 32] if status == 429 else [])


def test_a_finished_reply_gives_its_text_the_provider_and_the_usage(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    sent = fake_urlopen(monkeypatch, chat_reply())
    module = load(monkeypatch, tmp_path)
    assert module.model.id == "openrouter:deepseek/deepseek-v4.1-flash-1017"
    reply = asyncio.run(module.model.generate(REQUEST))
    assert reply.text == '{"reason":"Blue.","pass":true}'
    assert reply.model == "deepseek/deepseek-v4.1-flash-1017 via DeepInfra"
    assert reply.usage == TokenUsage(
        input_tokens=200, output_tokens=80, reasoning_tokens=60, cost=0.0002
    )
    assert [item["url"] for item in sent] == ["https://openrouter.ai/api/v1/chat/completions"]


@pytest.mark.parametrize("reason", ["length", "content_filter"])
def test_a_reply_that_did_not_finish_is_an_infrastructure_error(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, reason: str
) -> None:
    fake_urlopen(monkeypatch, chat_reply(reason))
    module = load(monkeypatch, tmp_path)
    with pytest.raises(
        InfrastructureError, match=f"^OpenRouter reply ended with {reason}$"
    ) as caught:
        asyncio.run(module.model.generate(REQUEST))
    assert is_infrastructure_error(caught.value)


@pytest.mark.parametrize(
    ("text", "limit"), [(None, 500), ("1000", 1000), ("2000", 2000), ("8000", 8000)]
)
def test_the_output_limit_is_judge_max_tokens_and_500_by_default(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, text: str | None, limit: int
) -> None:
    sent = fake_urlopen(monkeypatch, chat_reply())
    module = load(monkeypatch, tmp_path, max_tokens=text)
    asyncio.run(module.model.generate(REQUEST))
    assert module.settings["max_tokens"] == limit
    assert sent[0]["body"]["max_tokens"] == limit


PINS: list[tuple[str, str, str, int | None]] = [
    ("deepseek", "deepseek/deepseek-v4.1-flash-1017", "deepinfra/fp8", 0),
    ("haiku", "anthropic/claude-haiku-5.5", "anthropic", None),
    ("haiku-vertex", "anthropic/claude-haiku-5.5", "google-vertex/global", None),
]


@pytest.mark.parametrize("pin", PINS, ids=[pin[0] for pin in PINS])
def test_the_provider_is_pinned_and_reasoning_is_off(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, pin: tuple[str, str, str, int | None]
) -> None:
    judge, model_id, provider, temperature = pin
    sent = fake_urlopen(monkeypatch, chat_reply())
    module = load(monkeypatch, tmp_path, judge=judge)
    asyncio.run(module.model.generate(REQUEST))
    assert module.settings == {
        "temperature": temperature,
        "provider": provider,
        "reasoning_effort": "none",
        "max_tokens": 500,
    }
    body = sent[0]["body"]
    assert body["model"] == model_id
    assert body["reasoning"] == {"effort": "none"}
    assert body["provider"] == {
        "order": [provider],
        "allow_fallbacks": False,
        "require_parameters": True,
    }


def test_a_judge_outside_the_documented_choices_is_refused(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    with pytest.raises(
        ValueError, match=re.escape("JUDGE must be deepseek, haiku or haiku-vertex, got 'gpt'")
    ):
        load(monkeypatch, tmp_path, judge="gpt")


@pytest.mark.parametrize("text", ["abc", "0", "1.5", "-5", "1e3", ""])
def test_a_limit_that_is_no_positive_integer_is_refused(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, text: str
) -> None:
    message = f"JUDGE_MAX_TOKENS must be a positive integer, got {describe_value(text)}"
    with pytest.raises(ValueError, match=f"^{re.escape(message)}$"):
        load(monkeypatch, tmp_path, max_tokens=text)


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
def test_documented_decision_modules_use_the_real_adapter_and_application_key(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, provider: str
) -> None:
    sent: list[dict[str, Any]] = []

    class FakeOpener:
        def open(self, request: urllib.request.Request, **_options: object) -> io.BytesIO:
            assert isinstance(request.data, bytes)
            sent.append(
                {
                    "url": request.full_url,
                    "body": json.loads(request.data),
                    "authorization": request.get_header("Authorization"),
                }
            )
            answer = (
                {"type": "noul", "noul": 0.8}
                if provider == "typesafe"
                else {"name": "q1", "type": "predicate", "probability": 0.8}
            )
            return io.BytesIO(
                json.dumps(
                    {
                        "model": "decision-snapshot",
                        "answers": {"q1": answer} if provider == "typesafe" else [answer],
                        "usage": {"input_tokens": 7, "output_tokens": 1},
                    }
                ).encode()
            )

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: FakeOpener())
    supplied = load(monkeypatch, tmp_path, block_index=1 if provider == "typesafe" else 2)
    assert not hasattr(supplied, "model")
    assert supplied.settings == {}
    assert supplied.decisions.id == f"{provider}:test-decision"
    request = DecisionRequest(
        {"answer": "Blue."}, [{"kind": "yesNo", "name": "q1", "text": "Is it blue?"}]
    )
    reply = asyncio.run(supplied.decisions.decide(request))
    assert reply.model == "decision-snapshot"
    assert reply.answers == [{"kind": "yesNo", "name": "q1", "probability": 0.8}]
    assert reply.usage == TokenUsage(input_tokens=7, output_tokens=1)
    assert len(sent) == 1
    assert sent[0]["url"] == (
        "https://api.typesafe.ai/v1/systemone"
        if provider == "typesafe"
        else "https://api.openai.com/v1/decisions"
    )
    assert sent[0]["authorization"] == "Bearer test-key"
    assert sent[0]["body"]["model"] == "test-decision"
    assert "apiKey" not in sent[0]["body"]
    if provider == "typesafe":
        assert sent[0]["body"]["state"] == request.state
    else:
        assert sent[0]["body"]["input"] == [
            {"role": "user", "content": [{"type": "input_json", "data": request.state}]}
        ]


def load_hybrid(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    *,
    block: int = 3,
    judge: str | None = None,
    max_tokens: str | None = None,
) -> ModuleType:
    """Imports the hybrid module of the doc (block 3; 4 for TypeSafe; 5 for TypeSafe with the
    fallback) next to the judge."""
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-key")
    monkeypatch.setenv("TYPESAFE_API_KEY", "test-key")
    monkeypatch.setenv("DECISION_MODEL", "test-decision")
    if judge is None:
        monkeypatch.delenv("JUDGE", raising=False)
    else:
        monkeypatch.setenv("JUDGE", judge)
    if max_tokens is None:
        monkeypatch.delenv("JUDGE_MAX_TOKENS", raising=False)
    else:
        monkeypatch.setenv("JUDGE_MAX_TOKENS", max_tokens)
    # The modules import each other by name and put their folder on `sys.path`.
    monkeypatch.setattr(sys, "path", list(sys.path))
    for name in ("judge", "hybrid", "hybrid_typesafe"):
        monkeypatch.delitem(sys.modules, name, raising=False)
    (tmp_path / "judge.py").write_text(module_source(0), encoding="utf-8")
    (tmp_path / "hybrid.py").write_text(module_source(3), encoding="utf-8")
    name = ("hybrid.py", "hybrid_typesafe.py", "hybrid_typesafe_fallback.py")[block - 3]
    if block >= 4:
        (tmp_path / "hybrid_typesafe.py").write_text(module_source(4), encoding="utf-8")
    if block == 5:
        (tmp_path / name).write_text(module_source(5), encoding="utf-8")
    spec = importlib.util.spec_from_file_location("readme_hybrid", tmp_path / name)
    assert spec is not None
    assert spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


QUESTIONS = DecisionRequest(
    {"answer": "Blue."},
    [
        {"kind": "yesNo", "name": "q1", "text": "Is it blue?"},
        {"kind": "yesNo", "name": "q2", "text": "Is it green?"},
    ],
)


@pytest.mark.parametrize(("judge", "temperature"), [("deepseek", 0), ("haiku", None)])
def test_the_hybrid_extractor_is_the_text_model_and_sends_the_temperature_of_settings(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, judge: str, temperature: int | None
) -> None:
    sent = fake_urlopen(monkeypatch, chat_reply())
    module = load_hybrid(monkeypatch, tmp_path, judge=judge)
    assert not hasattr(module, "model")
    assert module.extractor.id == (
        "openrouter:deepseek/deepseek-v4.1-flash-1017"
        if judge == "deepseek"
        else "openrouter:anthropic/claude-haiku-5.5"
    )
    asyncio.run(module.extractor.generate(REQUEST))
    assert sent[0]["body"].get("temperature") == temperature


def test_both_hybrid_stages_get_2000_output_tokens_and_the_environment_overrides_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    sent = fake_urlopen(monkeypatch, chat_reply())
    module = load_hybrid(monkeypatch, tmp_path)
    assert module.settings["max_tokens"] == 2000
    asyncio.run(module.extractor.generate(REQUEST))
    assert sent[0]["body"]["max_tokens"] == 2000
    limited = load_hybrid(monkeypatch, tmp_path, max_tokens="700")
    assert limited.settings["max_tokens"] == 700
    asyncio.run(limited.extractor.generate(REQUEST))
    assert sent[1]["body"]["max_tokens"] == 700


def test_the_hybrid_decision_step_asks_the_text_model_once_and_reports_one_zero_or_a_half(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    body = chat_reply()
    body["choices"][0]["message"]["content"] = json.dumps(
        {"answers": [{"name": "q2", "answer": "idk"}, {"name": "q1", "answer": "yes"}]}
    )
    sent = fake_urlopen(monkeypatch, body)
    module = load_hybrid(monkeypatch, tmp_path)
    assert module.decisions.id == "text-decisions:openrouter:deepseek/deepseek-v4.1-flash-1017"
    reply = asyncio.run(module.decisions.decide(QUESTIONS))
    assert reply.model == "deepseek/deepseek-v4.1-flash-1017 via DeepInfra"
    assert reply.answers == [
        {"kind": "yesNo", "name": "q1", "probability": 1},
        {"kind": "yesNo", "name": "q2", "probability": 0.5},
    ]
    assert reply.usage == TokenUsage(
        input_tokens=200, output_tokens=80, reasoning_tokens=60, cost=0.0002
    )
    assert len(sent) == 1
    request = sent[0]["body"]
    assert request["temperature"] == 0
    assert request["response_format"]["json_schema"]["name"] == "decisions"
    assert request["response_format"]["json_schema"]["strict"] is True
    assert '{"answer": "Blue."}' in request["messages"][1]["content"]
    assert '"text": "Is it green?"' in request["messages"][1]["content"]


@pytest.mark.parametrize(
    "answers",
    [
        [{"name": "q1", "answer": "yes"}],
        [{"name": "q1", "answer": "yes"}, {"name": "q2", "answer": False}],
        [{"name": "q1", "answer": "yes"}, {"name": "q2", "answer": None}],
    ],
    ids=["unanswered", "a boolean", "null"],
)
def test_a_hybrid_reply_without_yes_no_or_idk_for_every_question_is_refused(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, answers: list[dict[str, Any]]
) -> None:
    body = chat_reply()
    body["choices"][0]["message"]["content"] = json.dumps({"answers": answers})
    fake_urlopen(monkeypatch, body)
    module = load_hybrid(monkeypatch, tmp_path)
    with pytest.raises(ValueError, match="No answer for q2"):
        asyncio.run(module.decisions.decide(QUESTIONS))


def test_typesafe_decides_behind_the_same_extractor_with_its_own_client_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    sent: list[str] = []

    class FakeOpener:
        def open(self, request: urllib.request.Request, **_options: object) -> io.BytesIO:
            sent.append(request.full_url)
            return io.BytesIO(
                json.dumps(
                    {
                        "model": "decision-snapshot",
                        "answers": {
                            "q1": {"type": "noul", "noul": 0.8},
                            "q2": {"type": "noul", "noul": 0.3},
                        },
                    }
                ).encode()
            )

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: FakeOpener())
    module = load_hybrid(monkeypatch, tmp_path, block=4)
    assert module.decisions.id == "typesafe:test-decision"
    assert module.extractor.id == "openrouter:deepseek/deepseek-v4.1-flash-1017"
    assert module.settings["temperature"] == 0
    assert module.settings["provider"] == "deepinfra/fp8"
    # This module has no fallback: the one with it is another module.
    assert not hasattr(module, "fallback")
    reply = asyncio.run(module.decisions.decide(QUESTIONS))
    assert reply.answers == [
        {"kind": "yesNo", "name": "q1", "probability": 0.8},
        {"kind": "yesNo", "name": "q2", "probability": 0.3},
    ]
    assert sent == ["https://api.typesafe.ai/v1/systemone"]


def test_the_fallback_module_adds_the_extractor_as_the_fallback_of_the_typesafe_module(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    plain = load_hybrid(monkeypatch, tmp_path, block=4)
    supplied = load_hybrid(monkeypatch, tmp_path, block=5)
    assert supplied.fallback is supplied.extractor
    assert supplied.decisions.id == plain.decisions.id
    assert supplied.settings == plain.settings
    assert supplied.extractor.id == plain.extractor.id
