"""The app's real httpx request builder and parser run against a local MockTransport."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx
import pytest

from python.core.tests.support import equals
from trialkit.core import Dataset, EvalCase, EvalDefinition, InfrastructureError, run_eval
from trialkit.replay import Cassette, write_cassette
from trialkit.replay.httpx import recording_transport, replay_transport

URL = "https://model.test/v1/chat/completions"
CREDENTIAL_NAMES = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/credential-names.json").read_bytes()
)
REPLAY_ADVICE = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/replay/setup.json").read_bytes()
)["replayAdvice"]


def entry(body: object = None, *answers: object) -> Cassette:
    return [
        {
            "request": {"method": "POST", "url": URL, "body": body},
            "responses": [{"status": 200, "body": answer} for answer in answers or ("saved",)],
        }
    ]


def test_records_openai_shaped_httpx_call_and_replays_without_upstream() -> None:
    calls: list[httpx.Request] = []
    saved: list[int] = []
    cassette: Cassette = []
    body = {"model": "example", "messages": [{"role": "user", "content": "charged twice"}]}
    wire = b'{ "choices": [{"message":{"role":"assistant","content":"billing"}}] }\n'

    def upstream(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        assert request.headers["authorization"] == "Bearer not-a-key"
        assert json.loads(request.content) == body
        return httpx.Response(
            201, content=wire, headers={"content-type": "application/json", "x-id": "live"}
        )

    transport = recording_transport(
        httpx.MockTransport(upstream), cassette, save=lambda rows: saved.append(len(rows))
    )
    with httpx.Client(transport=transport) as client:
        response = client.post(URL, json=body, headers={"authorization": "Bearer not-a-key"})
        assert response.content == wire
        assert response.headers["x-id"] == "live"
        assert saved == [1]
    assert "not-a-key" not in repr(cassette)
    with httpx.Client(transport=replay_transport(cassette)) as client:
        response = client.post(URL, json=body, headers={"authorization": "different"})
        assert response.status_code == 201
        assert response.json()["choices"][0]["message"]["content"] == "billing"
        assert "x-id" not in response.headers
    assert len(calls) == 1


@pytest.mark.parametrize("mode", ["record", "auto"])
def test_each_identical_call_records_its_own_response_and_counters_are_per_wrapper(
    mode: str,
) -> None:
    cassette = entry({}, "first", "second")
    calls: list[int] = []

    def upstream(request: httpx.Request) -> httpx.Response:
        calls.append(len(calls) + 1)
        return httpx.Response(200, json=calls[-1])

    transport = recording_transport(httpx.MockTransport(upstream), cassette, mode=mode)
    with httpx.Client(transport=transport) as client:
        answers = [client.post(URL, json={}).json() for _ in range(4)]
    assert answers == ([1, 2, 3, 4] if mode == "record" else ["first", "second", 1, 2])
    with httpx.Client(transport=replay_transport(cassette)) as client:
        assert [client.post(URL, json={}).json() for _ in answers] == answers
        assert client.post(URL, json={}).status_code == 404
    with httpx.Client(transport=replay_transport(cassette)) as client:
        assert client.post(URL, json={}).json() == answers[0]


def test_auto_never_serves_replies_appended_during_that_run() -> None:
    cassette = entry({}, "seed")
    calls: list[bytes] = []
    saves: list[int] = []

    def upstream(request: httpx.Request) -> httpx.Response:
        calls.append(request.content)
        return httpx.Response(503 if len(calls) <= 3 else 200, json=len(calls))

    transport = recording_transport(
        httpx.MockTransport(upstream),
        cassette,
        mode="auto",
        save=lambda rows: saves.append(len(rows[0]["responses"])),
    )
    with httpx.Client(transport=transport) as client:
        assert client.post(URL, json={}).json() == "seed"
        for prompt in ({}, {"other": True}, {}):
            assert client.post(URL, json=prompt).status_code == 503
        assert saves == []
        assert [client.post(URL, json={}).json() for _ in range(2)] == [4, 5]
    assert len(calls) == 5
    assert saves == [2, 3]
    with httpx.Client(transport=replay_transport(cassette)) as client:
        assert [client.post(URL, json={}).json() for _ in range(3)] == ["seed", 4, 5]


@pytest.mark.parametrize(
    "content_type",
    ["application/json", "Application/JSON; charset=utf-8", "application/problem+json"],
)
@pytest.mark.parametrize("body", [None, False, 3, [1], {"error": None}])
def test_records_json_media_types_and_valid_json_scalars(content_type: str, body: object) -> None:
    cassette: Cassette = []
    upstream = httpx.MockTransport(
        lambda request: httpx.Response(202, json=body, headers={"content-type": content_type})
    )
    # httpx treats json=None as no body; this case supplies JSON null explicitly.
    if body is None:
        upstream = httpx.MockTransport(
            lambda request: httpx.Response(
                202, content=b"null", headers={"content-type": content_type}
            )
        )
    with httpx.Client(transport=recording_transport(upstream, cassette)) as client:
        assert client.get(URL).status_code == 202
    assert cassette[0]["responses"] == [{"status": 202, "body": body}]


@pytest.mark.parametrize(
    ("status", "content_type", "body"),
    [
        (500, "application/json", b"{}"),
        (404, "application/json", b"{}"),
        (200, "application/json", b'{"error":false}'),
        (200, "application/json", b'{"error":"down"}'),
        (200, "text/plain", b"{}"),
        (204, "application/json", b""),
        (205, "application/json", b""),
    ],
)
def test_never_records_an_error_or_unsupported_response(
    status: int, content_type: str, body: bytes
) -> None:
    cassette: Cassette = []
    upstream = httpx.MockTransport(
        lambda request: httpx.Response(status, content=body, headers={"content-type": content_type})
    )
    with httpx.Client(
        transport=recording_transport(
            upstream, cassette, save=lambda _: pytest.fail("must not save")
        )
    ) as client:
        response = client.get(URL)
        assert response.content == body
        assert response.status_code == status
    assert cassette == []


def test_canonical_matching_urls_json_headers_redaction_and_text() -> None:
    cassette: Cassette = []
    upstream = httpx.MockTransport(lambda request: httpx.Response(200, json={"answer": "ok"}))
    options: dict[str, Any] = {
        "match_headers": ["X-Tenant", "x-tenant"],
        "redact_query": ["API-Key"],
    }
    with httpx.Client(transport=recording_transport(upstream, cassette, **options)) as client:
        client.post(
            "https://MODEL.test:443/v1/../v1/chat?z=3&API_Key=one&a=1&a=2#gone",
            content=b'{ "b":2,"a":1}',
            headers={"X-Tenant": "north", "authorization": "not-stored"},
        )
    request = cassette[0]["request"]
    assert request["url"] == "https://model.test/v1/chat?API_Key=REDACTED&a=1&a=2&z=3"
    assert request["headers"] == {"x-tenant": "north"}
    with httpx.Client(transport=replay_transport(cassette, **options)) as client:
        assert (
            client.post(
                "https://model.test/v1/chat?a=1&a=2&z=3&API_Key=two",
                json={"a": 1, "b": 2},
                headers={"x-tenant": "north"},
            ).status_code
            == 200
        )
        assert (
            client.post(
                "https://model.test/v1/chat?a=2&a=1&z=3&API_Key=two",
                json={"a": 1, "b": 2},
                headers={"x-tenant": "north"},
            ).status_code
            == 404
        )
    with httpx.Client(transport=replay_transport(cassette, **options)) as client:
        assert (
            client.post(
                "https://model.test/v1/chat?a=1&a=2&z=3&API_Key=two",
                json={"a": 1, "b": 2},
                headers={"x-tenant": "south"},
            ).status_code
            == 404
        )


@pytest.mark.parametrize(
    "content",
    [b"exact\n", b"\xef\xbb\xbf{}", b'"\\ud800"', b"[" * 501 + b"0" + b"]" * 501, b"1e400"],
)
def test_noncanonical_json_is_text_and_matches_exactly(content: bytes) -> None:
    cassette: Cassette = []
    upstream = httpx.MockTransport(lambda request: httpx.Response(200, json="ok"))
    with httpx.Client(transport=recording_transport(upstream, cassette)) as client:
        client.post(URL, content=content)
    assert cassette[0]["request"]["text"] == content.decode("utf-8")
    with httpx.Client(transport=replay_transport(cassette)) as client:
        assert client.post(URL, content=content).json() == "ok"
        assert client.post(URL, content=content + b" ").status_code == 404


def test_no_body_is_not_json_null_or_empty_json() -> None:
    cassette: Cassette = []
    upstream = httpx.MockTransport(
        lambda request: httpx.Response(200, json="null" if request.content else "empty")
    )
    with httpx.Client(transport=recording_transport(upstream, cassette)) as client:
        assert client.post(URL).json() == "empty"
        assert client.post(URL, content=b"null").json() == "null"
    assert "body" not in cassette[0]["request"]
    assert cassette[1]["request"]["body"] is None
    with httpx.Client(transport=replay_transport(cassette)) as client:
        assert client.post(URL, content=b" null ").json() == "null"
        assert client.post(URL, json={}).status_code == 404
        assert client.post(URL).json() == "empty"


@pytest.mark.parametrize("name", CREDENTIAL_NAMES["blocked"])
def test_refuses_credential_headers_at_creation(name: str) -> None:
    factories: tuple[Callable[[], object], Callable[[], object]] = (
        lambda: replay_transport([], match_headers=[name]),
        lambda: recording_transport(
            httpx.MockTransport(lambda _: httpx.Response(200)), [], match_headers=[name]
        ),
    )
    for factory in factories:
        with pytest.raises(TypeError, match=r"match_headers.*credential"):
            factory()


@pytest.mark.parametrize("name", CREDENTIAL_NAMES["blocked"])
def test_refuses_credential_query_before_upstream_and_hides_its_value(name: str) -> None:
    upstream = httpx.MockTransport(lambda _: pytest.fail("credential guard must run first"))
    for transport in (recording_transport(upstream, []), replay_transport([])):
        with (
            httpx.Client(transport=transport) as client,
            pytest.raises(TypeError, match="redact_query") as caught,
        ):
            client.get(f"{URL}?{name}=private-value")
        assert "private-value" not in str(caught.value)


@pytest.mark.parametrize("name", CREDENTIAL_NAMES["allowed"])
def test_keeps_ordinary_header_and_query_names(name: str) -> None:
    cassette: Cassette = []
    upstream = httpx.MockTransport(lambda _: httpx.Response(200, json="recorded"))
    url = f"{URL}?{name}=ordinary"
    transport = recording_transport(upstream, cassette, match_headers=[name])
    with httpx.Client(transport=transport) as client:
        assert client.get(url, headers={name: "one"}).json() == "recorded"
    assert cassette[0]["request"] == {
        "method": "GET",
        "url": url,
        "headers": {name.lower(): "one"},
    }
    with httpx.Client(transport=replay_transport(cassette, match_headers=[name])) as client:
        assert client.get(url, headers={name: "one"}).json() == "recorded"


@pytest.mark.parametrize(
    "kwargs",
    [
        {"match_headers": "x-id"},
        {"match_headers": [""]},
        {"match_headers": [None]},
        {"redact_query": "key"},
        {"redact_query": ["_-"]},
        {"redact_query": [None]},
        {"hint": " "},
        {"hint": 2},
        {"unknown": True},
    ],
)
def test_validates_replay_options_at_creation(kwargs: dict[str, Any]) -> None:
    with pytest.raises(TypeError):
        replay_transport([], **kwargs)


@pytest.mark.parametrize(
    "kwargs", [{"mode": "bad"}, {"mode": None}, {"save": 3}, {"unknown": True}]
)
def test_validates_recording_options_at_creation(kwargs: dict[str, Any]) -> None:
    with pytest.raises(TypeError):
        recording_transport(httpx.MockTransport(lambda _: httpx.Response(200)), [], **kwargs)


@pytest.mark.parametrize("kind", ["stream", "multipart"])
def test_refuses_unrecordable_request_before_upstream(kind: str) -> None:
    upstream = httpx.MockTransport(lambda _: pytest.fail("request guard must run first"))
    requests: dict[str, dict[str, Any]] = {
        "multipart": {"files": {"upload": ("a.txt", b"hello")}},
        "stream": {"content": iter([b"hello"])},
    }
    kwargs = requests[kind]
    with (
        httpx.Client(transport=recording_transport(upstream, [])) as client,
        pytest.raises(TypeError),
    ):
        client.post(URL, **kwargs)


@pytest.mark.parametrize("used_up", [False, True])
def test_miss_and_used_up_are_infrastructure_through_core(*, used_up: bool) -> None:
    transport = replay_transport(
        entry({}, "saved") if used_up else [], hint="Record local.json again."
    )
    with httpx.Client(transport=transport) as client:
        if used_up:
            client.post(URL, json={}).raise_for_status()

        def task(_: str) -> str:
            response = client.post(URL, json={})
            assert response.status_code == 404
            message = response.json()["error"]["message"]
            assert ("used up" if used_up else "No recording matches") in message
            assert message.endswith(f"{REPLAY_ADVICE} Record local.json again.")
            response.raise_for_status()
            return "unreachable"

        result = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="replay",
                    dataset=Dataset(cases=[EvalCase("one", "prompt")]),
                    task=task,
                    scorers=[equals],
                )
            )
        )
    assert result.cases[0].trials[0].outcome == "error"


def test_live_json_and_replayed_json_have_javascript_number_semantics() -> None:
    cassette: Cassette = []
    body = b'{"zero":-0,"huge":1e400,"big":12345678901234567890}'
    upstream = httpx.MockTransport(
        lambda _: httpx.Response(200, content=body, headers={"content-type": "application/json"})
    )
    with httpx.Client(transport=recording_transport(upstream, cassette)) as client:
        assert client.get(URL).content == body
    assert cassette[0]["responses"][0] == {
        "status": 200,
        "body": {"zero": -0.0, "huge": None, "big": float(12345678901234567890)},
    }
    with httpx.Client(transport=replay_transport(cassette)) as client:
        assert client.get(URL).content == b'{"zero":0,"huge":null,"big":12345678901234567000}'


@pytest.mark.parametrize("mode", ["auto", "record"])
def test_concurrent_identical_calls_each_record_and_replay_once(mode: str) -> None:
    import threading

    # The barrier proves overlap; 120 s is only a scheduling guard.
    barrier = threading.Barrier(2, timeout=120)
    cassette: Cassette = entry({}, "stale") if mode == "record" else []
    calls: list[int] = []
    lock = threading.Lock()

    def upstream(request: httpx.Request) -> httpx.Response:
        with lock:
            calls.append(len(calls) + 1)
            answer = calls[-1]
        barrier.wait()
        return httpx.Response(200, json=answer)

    try:
        with (
            httpx.Client(
                transport=recording_transport(httpx.MockTransport(upstream), cassette, mode=mode)
            ) as client,
            ThreadPoolExecutor(max_workers=2) as pool,
        ):
            answers = list(pool.map(lambda _: client.post(URL, json={}).json(), range(2)))
    finally:
        barrier.abort()
    assert sorted(answers) == [1, 2]
    assert len(cassette) == 1
    with httpx.Client(transport=replay_transport(cassette)) as client:
        assert sorted(client.post(URL, json={}).json() for _ in range(2)) == [1, 2]
        assert client.post(URL, json={}).status_code == 404


def test_async_json_auto_save_and_lifecycle() -> None:
    async def run() -> None:
        cassette: Cassette = []
        saved: list[int] = []
        calls: list[int] = []

        async def upstream(request: httpx.Request) -> httpx.Response:
            calls.append(len(calls) + 1)
            return httpx.Response(200, json=calls[-1])

        async def save(rows: Cassette) -> None:
            saved.append(len(rows[0]["responses"]))

        async with httpx.AsyncClient(
            transport=recording_transport(
                httpx.MockTransport(upstream), cassette, mode="auto", save=save
            )
        ) as client:
            assert [(await client.post(URL, json={})).json() for _ in range(3)] == [1, 2, 3]
        assert saved == [1, 2, 3]
        async with httpx.AsyncClient(transport=replay_transport(cassette)) as client:
            assert [(await client.post(URL, json={})).json() for _ in range(3)] == [1, 2, 3]
            assert (await client.post(URL, json={})).status_code == 404

    asyncio.run(run())


def test_sync_save_error_keeps_previous_file_and_surfaces_to_the_client(tmp_path: Path) -> None:
    path = tmp_path / "saved.json"
    cassette: Cassette = []
    failure = OSError("full disk")

    def save(rows: Cassette) -> None:
        if len(rows[0]["responses"]) == 2:
            raise failure
        write_cassette(path, rows)

    client = httpx.Client(
        transport=recording_transport(
            httpx.MockTransport(lambda _: httpx.Response(200, json="ok")), cassette, save=save
        )
    )
    client.get(URL)
    first = path.read_bytes()
    assert client.get(URL).json() == "ok"
    with pytest.raises(InfrastructureError, match="cannot save cassette") as caught:
        client.close()
    assert caught.value.__cause__ is None
    assert "OSError: full disk" in str(caught.value)
    assert path.read_bytes() == first


def test_sync_and_async_clients_close_the_corresponding_inner_transport() -> None:
    closed: list[str] = []

    class Upstream(httpx.MockTransport):
        def close(self) -> None:
            closed.append("sync")

        async def aclose(self) -> None:
            closed.append("async")

    with httpx.Client(
        transport=recording_transport(Upstream(lambda _: httpx.Response(200, json={})), [])
    ) as client:
        client.get(URL)

    async def run() -> None:
        async with httpx.AsyncClient(
            transport=recording_transport(Upstream(lambda _: httpx.Response(200, json={})), [])
        ) as client:
            await client.get(URL)

    asyncio.run(run())
    assert closed == ["sync", "async"]


def test_sync_calls_reject_an_async_save_without_leaking_its_coroutine() -> None:
    async def save(rows: Cassette) -> None:
        pytest.fail("a synchronous client must not run an async save")

    with (
        pytest.raises(InfrastructureError, match="save must be synchronous") as caught,
        httpx.Client(
            transport=recording_transport(
                httpx.MockTransport(lambda _: httpx.Response(200, json={})), [], save=save
            )
        ) as client,
    ):
        assert client.get(URL).json() == {}
    assert caught.value.__cause__ is None
    assert "TypeError:" in str(caught.value)
