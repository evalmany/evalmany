"""Every pinned SDK generation uses its actual sync and async client, with no network."""

from __future__ import annotations

import asyncio
import importlib
import json
import tomllib
from importlib.metadata import version
from pathlib import Path
from typing import Any, cast

import pytest
from anthropic import Anthropic, AsyncAnthropic
from openai import AsyncOpenAI, OpenAI

from python.replay.tests.support import FAMILIES, MATRIX_GROUP, ByteChunks, native_backend
from trialkit.core import InfrastructureError
from trialkit.replay import Cassette, _state
from trialkit.replay._types import _StreamResponse

GROUP = MATRIX_GROUP or "replay-httpx2-current"
HTTP, ADAPTER = native_backend("httpx2" if MATRIX_GROUP is None else FAMILIES[0])
OPENAI_TRAILER = b": trailing upstream bytes\n\n"
OPENAI_REPLY = {
    "id": "chatcmpl-fake",
    "object": "chat.completion",
    "created": 0,
    "model": "fake",
    "choices": [
        {
            "index": 0,
            "finish_reason": "stop",
            "message": {"role": "assistant", "content": "billing"},
        }
    ],
    "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
}
ANTHROPIC_REPLY = {
    "id": "msg_fake",
    "type": "message",
    "role": "assistant",
    "model": "fake",
    "content": [{"type": "text", "text": "billing"}],
    "stop_reason": "end_turn",
    "stop_sequence": None,
    "usage": {"input_tokens": 1, "output_tokens": 1},
}


def test_pinned_sdk_generation_and_transport_are_installed() -> None:
    manifest = Path(__file__).resolve().parents[1] / "pyproject.toml"
    groups = tomllib.loads(manifest.read_text("utf-8"))["dependency-groups"]
    assert GROUP in groups, f"unknown replay SDK group: {GROUP}"
    for pin in groups[GROUP]:
        name, expected = pin.split("==")
        assert version(name) == expected, f"{GROUP}: {pin} is required; run pnpm sync:replay-sdks"


def _events(provider: str) -> list[bytes]:
    if provider == "openai":
        chunks = [
            {
                "id": "chatcmpl-fake",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "fake",
                "choices": [
                    {
                        "index": 0,
                        "delta": {"role": "assistant", "content": "bill"},
                        "finish_reason": None,
                    }
                ],
            },
            {
                "id": "chatcmpl-fake",
                "object": "chat.completion.chunk",
                "created": 0,
                "model": "fake",
                "choices": [{"index": 0, "delta": {"content": "ing"}, "finish_reason": "stop"}],
            },
        ]
        return [
            "".join(f"data: {json.dumps(chunk)}\n\n" for chunk in chunks).encode(),
            b"data: [DONE]\n\n",
            OPENAI_TRAILER,
        ]
    events: list[dict[str, object]] = [
        {
            "type": "message_start",
            "message": {**ANTHROPIC_REPLY, "content": [], "stop_reason": None},
        },
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": "billing"},
        },
        {"type": "content_block_stop", "index": 0},
        {
            "type": "message_delta",
            "delta": {"stop_reason": "end_turn", "stop_sequence": None},
            "usage": {"output_tokens": 1},
        },
        {"type": "message_stop"},
    ]
    return [
        "".join(
            f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
        ).encode()
    ]


def _sync(provider: str, transport: Any, *, streamed: bool, retries: int = 0) -> str:
    if provider == "openai":
        with OpenAI(
            api_key="unused",
            base_url="https://model.test/v1",
            max_retries=retries,
            http_client=HTTP.Client(transport=transport, trust_env=False),
        ) as chat_model:
            if streamed:
                with chat_model.chat.completions.create(
                    model="fake",
                    messages=[{"role": "user", "content": "charged twice"}],
                    stream=True,
                ) as chat_stream:
                    return "".join(chunk.choices[0].delta.content or "" for chunk in chat_stream)
            reply = chat_model.chat.completions.create(
                model="fake", messages=[{"role": "user", "content": "charged twice"}], stream=False
            )
            return reply.choices[0].message.content or ""
    with Anthropic(
        api_key="unused",
        base_url="https://model.test",
        max_retries=retries,
        http_client=HTTP.Client(transport=transport, trust_env=False),
    ) as messages_model:
        if streamed:
            with messages_model.messages.stream(
                model="fake", max_tokens=16, messages=[{"role": "user", "content": "charged twice"}]
            ) as message_stream:
                return "".join(message_stream.text_stream)
        message = messages_model.messages.create(
            model="fake",
            max_tokens=16,
            messages=[{"role": "user", "content": "charged twice"}],
            stream=False,
        )
        assert message.content[0].type == "text"
        return message.content[0].text


async def _async(provider: str, transport: Any, *, streamed: bool, retries: int = 0) -> str:
    # Own the native context: SDK wrappers call aclose() without the exception being unwound.
    async with HTTP.AsyncClient(transport=transport, trust_env=False) as native:
        if provider == "openai":
            chat_model = AsyncOpenAI(
                api_key="unused",
                base_url="https://model.test/v1",
                max_retries=retries,
                http_client=native,
            )
            if streamed:
                chat_stream = await chat_model.chat.completions.create(
                    model="fake",
                    messages=[{"role": "user", "content": "charged twice"}],
                    stream=True,
                )
                async with chat_stream:
                    return "".join(
                        [chunk.choices[0].delta.content or "" async for chunk in chat_stream]
                    )
            reply = await chat_model.chat.completions.create(
                model="fake", messages=[{"role": "user", "content": "charged twice"}], stream=False
            )
            return reply.choices[0].message.content or ""
        messages_model = AsyncAnthropic(
            api_key="unused",
            base_url="https://model.test",
            max_retries=retries,
            http_client=native,
        )
        if streamed:
            async with messages_model.messages.stream(
                model="fake", max_tokens=16, messages=[{"role": "user", "content": "charged twice"}]
            ) as message_stream:
                return "".join([text async for text in message_stream.text_stream])
        message = await messages_model.messages.create(
            model="fake",
            max_tokens=16,
            messages=[{"role": "user", "content": "charged twice"}],
            stream=False,
        )
        assert message.content[0].type == "text"
        return message.content[0].text


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("streamed", [False, True])
def test_real_sdk_records_and_replays(provider: str, *, asynchronous: bool, streamed: bool) -> None:
    calls: list[Any] = []
    saved: list[int] = []
    cassette: Cassette = []

    def upstream(request: Any) -> Any:
        calls.append(request)
        assert json.loads(request.content)["stream"] is streamed
        assert str(request.url).endswith(
            "/chat/completions" if provider == "openai" else "/v1/messages"
        )
        if streamed:
            return HTTP.Response(
                200,
                headers={"content-type": "text/event-stream"},
                stream=ByteChunks(_events(provider)),
            )
        return HTTP.Response(200, json=OPENAI_REPLY if provider == "openai" else ANTHROPIC_REPLY)

    for recording in (True, False):
        transport = (
            ADAPTER.recording_transport(
                HTTP.MockTransport(upstream),
                cassette,
                save=lambda rows: saved.append(len(rows)),
            )
            if recording
            else ADAPTER.replay_transport(cassette)
        )
        result = (
            asyncio.run(_async(provider, transport, streamed=streamed))
            if asynchronous
            else _sync(provider, transport, streamed=streamed)
        )
        assert result == "billing"
    assert len(calls) == 1
    assert saved == [1]
    assert len(cassette) == 1
    assert "unused" not in repr(cassette)
    assert ("chunks" in cassette[0]["responses"][0]) is streamed
    if streamed:
        events = _events(provider)
        if provider == "openai":
            assert events[-2:] == [b"data: [DONE]\n\n", OPENAI_TRAILER]
        expected = b"".join(events)
        stored = cast(_StreamResponse, cassette[0]["responses"][0])
        assert "".join(stored["chunks"]).encode() == expected
        with ADAPTER.replay_transport(cassette) as transport:
            assert transport.handle_request(calls[0]).read() == expected


def test_sdk_reads_oversize_reply_once_and_close_reports_capture_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(_state, "MAX_STREAM_BYTES", 8)
    monkeypatch.setattr(
        importlib.import_module("anthropic._base_client").BaseClient,
        "_calculate_retry_timeout",
        lambda *_: 0,
    )
    rows: Cassette = []
    calls: list[Any] = []

    def upstream(request: Any) -> Any:
        calls.append(request)
        return HTTP.Response(
            200,
            headers={"content-type": "text/event-stream"},
            stream=ByteChunks(_events("anthropic")),
        )

    transport = ADAPTER.recording_transport(HTTP.MockTransport(upstream), rows)
    model = Anthropic(
        api_key="unused",
        base_url="https://model.test",
        max_retries=2,
        http_client=HTTP.Client(transport=transport, trust_env=False),
    )
    with model.messages.stream(
        model="fake", max_tokens=16, messages=[{"role": "user", "content": "charged twice"}]
    ) as response:
        assert "".join(response.text_stream) == "billing"
    with pytest.raises(InfrastructureError, match="decoded-response cap"):
        model.close()
    assert len(calls) == 1
    assert rows == []


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize(
    "save_case",
    [
        ("record", OSError),
        ("record", TypeError),
        ("auto", OSError),
        ("auto", TypeError),
    ],
)
def test_sdk_save_failure_fails_closed_without_a_second_paid_call(
    provider: str,
    save_case: tuple[str, type[Exception]],
    monkeypatch: pytest.MonkeyPatch,
    *,
    asynchronous: bool,
    streamed: bool,
) -> None:
    mode, failure_type = save_case
    calls: list[Any] = []
    saved: list[int] = []
    cassette: Cassette = []
    failure = failure_type("full disk")
    errors: list[InfrastructureError] = []
    sdk = importlib.import_module(provider)
    # Keep the SDK's real retry loop, but do not wait for its backoff timer.
    monkeypatch.setattr(
        importlib.import_module(f"{provider}._base_client").BaseClient,
        "_calculate_retry_timeout",
        lambda *_: 0,
    )

    def upstream(request: Any) -> Any:
        calls.append(request)
        if streamed:
            return HTTP.Response(
                200,
                headers={"content-type": "text/event-stream"},
                stream=ByteChunks(_events(provider)),
            )
        return HTTP.Response(200, json=OPENAI_REPLY if provider == "openai" else ANTHROPIC_REPLY)

    def save(rows: Cassette) -> None:
        saved.append(len(rows))
        raise failure

    async def async_save(rows: Cassette) -> None:
        save(rows)

    transport = ADAPTER.recording_transport(
        HTTP.MockTransport(upstream),
        cassette,
        mode=mode,
        save=async_save if asynchronous else save,
    )
    for _ in range(2):
        with pytest.raises((InfrastructureError, sdk.APIConnectionError)) as caught:
            _ = (
                asyncio.run(_async(provider, transport, streamed=streamed, retries=2))
                if asynchronous
                else _sync(provider, transport, streamed=streamed, retries=2)
            )
        error: BaseException = caught.value
        while not isinstance(error, InfrastructureError):
            assert error.__cause__ is not None
            error = error.__cause__
        errors.append(error)
        assert error.__cause__ is None
        assert f"{failure_type.__name__}: full disk" in str(error)
        assert len(calls) == 1
        assert saved == [1]
    assert errors[0] is not errors[1]
    assert str(errors[0]) == str(errors[1])
    assert len(cassette[0]["responses"]) == 1

    request = HTTP.Request("GET", "https://different.test/another-request")
    with pytest.raises(InfrastructureError) as later:
        _ = (
            asyncio.run(transport.handle_async_request(request))
            if asynchronous
            else transport.handle_request(request)
        )
    assert str(later.value) == str(errors[0])
    assert len(calls) == 1
    assert saved == [1]


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
@pytest.mark.parametrize("mode", ["record", "auto"])
@pytest.mark.parametrize("streamed", [False, True])
def test_cancelled_sdk_save_propagates_cancellation_and_blocks_later_paid_calls(
    provider: str, mode: str, monkeypatch: pytest.MonkeyPatch, *, streamed: bool
) -> None:
    calls: list[Any] = []
    saved: list[int] = []
    cassette: Cassette = []
    sdk = importlib.import_module(provider)
    monkeypatch.setattr(
        importlib.import_module(f"{provider}._base_client").BaseClient,
        "_calculate_retry_timeout",
        lambda *_: 0,
    )

    def upstream(request: Any) -> Any:
        calls.append(request)
        if streamed:
            return HTTP.Response(
                200,
                headers={"content-type": "text/event-stream"},
                stream=ByteChunks(_events(provider)),
            )
        return HTTP.Response(200, json=OPENAI_REPLY if provider == "openai" else ANTHROPIC_REPLY)

    async def run() -> None:
        saving = asyncio.Event()

        async def save(rows: Cassette) -> None:
            saved.append(len(rows))
            if len(saved) == 1:
                saving.set()
                await asyncio.Event().wait()

        transport = ADAPTER.recording_transport(
            HTTP.MockTransport(upstream), cassette, mode=mode, save=save
        )
        task = asyncio.create_task(_async(provider, transport, streamed=streamed, retries=2))
        await saving.wait()
        task.cancel("cancel cassette save")
        with pytest.raises(asyncio.CancelledError) as cancelled:
            await task
        assert str(cancelled.value) == "cancel cassette save"
        assert len(calls) == 1
        assert saved == [1]
        errors: list[InfrastructureError] = []
        for _ in range(2):
            with pytest.raises((InfrastructureError, sdk.APIConnectionError)) as caught:
                await _async(provider, transport, streamed=streamed, retries=2)
            error: BaseException = caught.value
            while not isinstance(error, InfrastructureError):
                assert error.__cause__ is not None
                error = error.__cause__
            errors.append(error)
            assert error.__cause__ is None
            assert "CancelledError: cancel cassette save" in str(error)
            assert len(calls) == 1
            assert saved == [1]
        assert errors[0] is not errors[1]
        assert str(errors[0]) == str(errors[1])
        assert len(cassette[0]["responses"]) == 1
        with pytest.raises(InfrastructureError) as later:
            await transport.handle_async_request(
                HTTP.Request("GET", "https://different.test/another-request")
            )
        assert str(later.value) == str(errors[0])
        assert len(calls) == 1
        assert saved == [1]

    asyncio.run(run())
