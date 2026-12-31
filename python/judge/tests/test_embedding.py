from __future__ import annotations

import asyncio
import inspect
import json
import threading
import urllib.request
from collections.abc import Iterator, Sequence
from contextlib import nullcontext, suppress
from pathlib import Path
from types import SimpleNamespace
from typing import Any, assert_type

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    TokenUsage,
    run_eval,
)
from evalmany.core.testing import trial_context
from evalmany.judge.embedding import EmbeddingReply, embedding_similarity, openai_embedding
from evalmany.judge.http import HttpRequest, HttpResponse
from python.judge.tests.support import answering, score_judge, server, token_usage

_FIXTURES = Path(__file__).resolve().parents[3] / "spec/fixtures"
_FIXTURE = json.loads((_FIXTURES / "embeddings.json").read_text(encoding="utf-8"))
_BASE = "https://example.invalid/api/v1/"
_TEXTS = ["actual", "expected"]


@pytest.mark.parametrize("row", _FIXTURE["replies"], ids=lambda row: row["id"])
def test_parses_wire_reply(row: dict[str, Any]) -> None:
    requests: list[HttpRequest] = []

    def send(request: HttpRequest) -> HttpResponse:
        requests.append(request)
        body = row.get("bodyText", json.dumps(row.get("body")))
        return HttpResponse(row.get("status", 200), {}, body.encode())

    client = openai_embedding(base_url=_BASE, model="fake", api_key="fake-key", transport=send)
    assert client.id == "openai:fake"
    usage = token_usage(row["usage"]) if "usage" in row else None
    if "error" in row:
        with pytest.raises(InfrastructureError, match=row["error"]) as caught:
            asyncio.run(client.embed(_TEXTS))
        assert getattr(caught.value, "usage", None) == usage
    else:
        reply = asyncio.run(client.embed(_TEXTS))
        assert [list(vector) for vector in reply.vectors] == row["vectors"]
        assert reply.usage == usage
    [request] = requests
    assert (request.method, request.url) == ("POST", "https://example.invalid/api/v1/embeddings")
    assert request.headers == {
        "Authorization": "Bearer fake-key",
        "Content-Type": "application/json",
    }
    assert json.loads(request.body) == {
        "model": "fake",
        "input": _TEXTS,
        "encoding_format": "float",
    }


@pytest.mark.parametrize("row", _FIXTURE["scores"], ids=lambda row: row["id"])
def test_scores_one_batch(row: dict[str, Any]) -> None:
    calls: list[list[str]] = []

    class Model:
        id = "app:test"

        async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
            calls.append(list(texts))
            return EmbeddingReply(row["vectors"])

    ctx = trial_context()
    judge: Scorer[object, str, str] = embedding_similarity(
        model=Model(), threshold=row["threshold"]
    )
    if "error" in row:
        with pytest.raises(InfrastructureError, match=row["error"]):
            score_judge(judge, output="actual", expected="expected", ctx=ctx)
    else:
        result = score_judge(judge, output="actual", expected="expected", ctx=ctx)
        assert result.value == pytest.approx(row["value"], abs=1e-12)
        assert result.passed is row["pass"]
    assert calls == [_TEXTS]
    assert ctx.usage is None


def test_embedding_can_follow_handled_cancellation() -> None:
    class Model:
        id = "fake:embedding"

        async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
            return EmbeddingReply([[1], [1]])

    async def check() -> None:
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        with suppress(asyncio.CancelledError):
            await asyncio.sleep(0)
        judge: Scorer[object, str, str] = embedding_similarity(model=Model(), threshold=0.5)
        result = judge.score(EvalCase("case", "prompt", "expected"), "actual", trial_context())
        assert (await result if inspect.isawaitable(result) else result).passed

    asyncio.run(check())


def test_embedding_reply_after_cancel_counts_usage_but_does_not_score() -> None:
    ctx = trial_context()

    async def check() -> None:
        started = asyncio.Event()

        class Model:
            id = "fake:embedding"

            async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
                started.set()
                try:
                    await asyncio.Future[None]()
                except asyncio.CancelledError:
                    return EmbeddingReply([[1], [1]], usage=TokenUsage(input_tokens=7))
                raise AssertionError("the transport should be cancelled")

        async def grade() -> None:
            judge: Scorer[object, str, str] = embedding_similarity(model=Model(), threshold=0.5)
            result = judge.score(EvalCase("case", "prompt", "expected"), "actual", ctx)
            if inspect.isawaitable(result):
                await result

        running = asyncio.create_task(grade())
        await started.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running

    asyncio.run(check())
    assert ctx.usage is not None
    assert ctx.usage.input_tokens == 7


@pytest.mark.parametrize("field", ["usage", "vectors"])
@pytest.mark.parametrize(
    "interrupt", [asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit]
)
def test_embedding_reply_reads_propagate_interrupts(
    field: str, interrupt: type[BaseException]
) -> None:
    cause = interrupt("stop")

    class Reply(EmbeddingReply):
        def __getattribute__(self, name: str) -> Any:
            if name == field:
                raise cause
            return super().__getattribute__(name)

    class Model:
        id = "fake:embedding"

        async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
            return Reply([[1], [1]])

    with pytest.raises(interrupt) as caught:
        score_judge(
            embedding_similarity(model=Model(), threshold=0.5), output="actual", expected="expected"
        )
    assert caught.value is cause


@pytest.mark.parametrize("malformed", [False, True])
def test_charges_usage_and_stops_next_case(*, malformed: bool) -> None:
    requests: list[HttpRequest] = []

    def send(request: HttpRequest) -> HttpResponse:
        requests.append(request)
        data = [] if malformed else [{"index": index, "embedding": [1]} for index in range(2)]
        body = json.dumps({"data": data, "usage": {"prompt_tokens": 7, "total_tokens": 7}})
        return HttpResponse(200, {}, body.encode())

    client = openai_embedding(base_url=_BASE, model="fake", api_key="fake-key", transport=send)

    def task(input: dict[str, str]) -> dict[str, str]:
        return {"text": input["answer"]}

    definition = EvalDefinition(
        name="embeddings",
        dataset=Dataset(
            cases=[
                EvalCase(id, {"answer": "out"}, {"reference": "want"}) for id in ("first", "second")
            ]
        ),
        task=task,
        scorers=[
            embedding_similarity(
                model=client,
                threshold=0.75,
                name="meaning",
                output=lambda output: assert_type(output, dict[str, str])["text"],
                expected=lambda expected: assert_type(expected, dict[str, str])["reference"],
            )
        ],
    )
    result = asyncio.run(run_eval(definition, token_budget=7))
    [request] = requests
    assert json.loads(request.body)["input"] == ["out", "want"]
    assert [case.outcome for case in result.cases] == ["error" if malformed else "pass", "skip"]
    assert result.summary.stopped_by == "tokenBudget"
    trial = result.cases[0].trials[0]
    assert trial.usage == TokenUsage(7, 0)
    if malformed:
        assert trial.error_class == "infrastructure"
        assert trial.scores == ()
    else:
        [score] = trial.scores
        assert (score.name, score.value, score.passed) == ("meaning", 1, True)


class _UnexpectedModel:
    id = "app:test"

    async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
        pytest.fail(f"unexpected embedding call with {len(texts)} inputs")


@pytest.mark.parametrize(
    ("output", "expected", "field"),
    [
        ("", "reference", "output"),
        ("actual", "", "expected"),
        ("actual", None, "expected"),
        (3, "reference", "output"),
        ("🦎" * 32_768, "reference", "65,536"),
    ],
)
def test_invalid_text_is_misuse(output: Any, expected: Any, field: str) -> None:
    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="embedding-misuse",
                dataset=Dataset(cases=[EvalCase("case", 1, expected)]),
                task=lambda _: output,
                scorers=[embedding_similarity(model=_UnexpectedModel(), threshold=0)],
            )
        )
    )
    trial = run.cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "misuse", ())
    assert trial.error is not None
    assert field in trial.error.message


@pytest.mark.parametrize("threshold", [None, float("nan"), float("inf"), -0.01, 1.01, "0.5", True])
def test_requires_valid_threshold(threshold: Any) -> None:
    with pytest.raises(ValueError, match=r"threshold.*got"):
        embedding_similarity(model=_UnexpectedModel(), threshold=threshold)


def test_cancellation_does_not_wait_for_app_transport() -> None:
    async def exercise() -> None:
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()

        def send(request: HttpRequest) -> HttpResponse:
            loop.call_soon_threadsafe(started.set)
            release.wait()
            return HttpResponse(200, {}, b"{}")

        client = openai_embedding(base_url=_BASE, model="fake", api_key="fake-key", transport=send)
        pending = asyncio.create_task(client.embed(_TEXTS))
        try:
            await started.wait()
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
        finally:
            release.set()

    asyncio.run(exercise())


def test_invalid_app_usage_is_infrastructure_and_not_charged() -> None:
    class Model:
        id = "app:test"

        async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
            return EmbeddingReply([[1], [1]], TokenUsage(-1))

    ctx = trial_context()
    judge: Scorer[object, str, str] = embedding_similarity(model=Model(), threshold=0)
    with pytest.raises(InfrastructureError, match="invalid usage"):
        score_judge(judge, output="actual", expected="expected", ctx=ctx)
    assert ctx.usage is None


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("base_url", "https://user:secret@example.invalid"),
        ("base_url", "https://example.invalid/path?"),
        ("base_url", "https://example.invalid/v1?token=secret"),
        ("api_key", ["secret"]),
        ("model", " "),
        ("api_key", "secret\n"),
        ("request_timeout_ms", 0),
        ("transport", False),
    ],
)
def test_validates_client_options_and_redacts_secrets(key: str, value: object) -> None:
    options: dict[str, Any] = {"base_url": _BASE, "model": "fake", "api_key": "fake-key"}
    options[key] = value
    with pytest.raises((TypeError, ValueError), match=rf"{key}.*got") as caught:
        openai_embedding(**options)
    assert "secret" not in str(caught.value)


@pytest.mark.parametrize(
    "base_url", ["https://%67ateway.example.test/v1", "https://gateway.example.test:/v1"]
)
def test_standalone_embedding_still_accepts_urls_supported_on_main(base_url: str) -> None:
    client = openai_embedding(base_url=base_url, model="fake", api_key="fake-key")
    assert client.id == "openai:fake"


def test_rejects_oversized_batch_before_transport() -> None:
    def send(_: HttpRequest) -> HttpResponse:
        pytest.fail("unexpected call")

    client = openai_embedding(base_url=_BASE, model="fake", api_key="fake-key", transport=send)
    for texts in ([], ["x"] * 257):
        with pytest.raises(TypeError, match="1 to 256"):
            asyncio.run(client.embed(texts))


@pytest.mark.parametrize(
    ("count", "dimensions", "error"),
    [(2, 8193, "dimensions"), (33, 8192, "262,144 coordinates")],
)
def test_bounds_vector_work(count: int, dimensions: int, error: str) -> None:
    vector = [1] * dimensions
    body = json.dumps(
        {"data": [{"index": index, "embedding": vector} for index in range(count)]}
    ).encode()

    def send(_: HttpRequest) -> HttpResponse:
        return HttpResponse(200, {}, body)

    client = openai_embedding(base_url=_BASE, model="fake", api_key="fake-key", transport=send)
    with pytest.raises(InfrastructureError, match=error):
        asyncio.run(client.embed(["x"] * count))


@pytest.mark.parametrize("late", [False, True])
def test_rejects_oversized_success_before_json_parsing(
    monkeypatch: pytest.MonkeyPatch, *, late: bool
) -> None:
    now = 0.0

    def send(_: HttpRequest) -> HttpResponse:
        nonlocal now
        if late:
            now = 120.0
        return HttpResponse(200, {}, b" " * (8 * 1024 * 1024 + 1))

    monkeypatch.setattr("evalmany.judge._http.time", SimpleNamespace(monotonic=lambda: now))
    client = openai_embedding(base_url=_BASE, model="fake", api_key="fake-key", transport=send)
    size = "the reply exceeds 8388608 bytes"
    expected = "no reply in 120000 ms" if late else size
    with pytest.raises(InfrastructureError, match=expected) as caught:
        asyncio.run(client.embed(_TEXTS))
    if late:
        assert size in str(caught.value.__cause__)


def test_default_urllib_transport_sends_embeddings_to_local_server() -> None:
    handler, seen = answering(200, {"data": [{"index": 0, "embedding": [1]}]})
    with server(handler) as base_url:
        client = openai_embedding(base_url=f"{base_url}/v1", model="fake", api_key="fake-key")
        reply = asyncio.run(client.embed(["one text"]))
    assert reply.vectors == [[1]]
    [request] = seen
    assert request.path == "/v1/embeddings"
    assert request.headers["Authorization"] == "Bearer fake-key"
    assert request.body["input"] == ["one text"]


@pytest.mark.parametrize("kind", ["getter", "iteration", "usage"])
def test_throwing_reply_data_is_infrastructure(kind: str) -> None:
    cause = (
        TypeError("provider field unreadable")
        if kind == "iteration"
        else InfrastructureError("provider field unreadable")
    )
    field = "usage" if kind == "usage" else "vectors"

    class BrokenReply(EmbeddingReply):
        def __getattribute__(self, name: str) -> Any:
            if name == field:
                raise cause
            return super().__getattribute__(name)

    class BrokenVector(list[float]):
        def __iter__(self) -> Iterator[float]:
            raise cause

    class Model:
        id = "app:test"

        async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
            if kind != "iteration":
                return BrokenReply([[1], [1]], TokenUsage(7))
            return EmbeddingReply([BrokenVector([1]), [1]], TokenUsage(7))

    ctx = trial_context()
    judge: Scorer[object, str, str] = embedding_similarity(model=Model(), threshold=0)
    with pytest.raises(InfrastructureError) as caught:
        score_judge(judge, output="actual", expected="expected", ctx=ctx)
    assert caught.value is not cause
    assert field in str(caught.value)
    assert str(cause) not in str(caught.value)
    assert caught.value.__cause__ is cause
    assert ctx.usage == (None if kind == "usage" else TokenUsage(7, 0))


@pytest.mark.parametrize(
    "interrupt", [asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit]
)
def test_embedding_usage_validation_propagates_interrupt(interrupt: type[BaseException]) -> None:
    cause = interrupt("stop while reading usage")

    class Usage(TokenUsage):
        def __getattribute__(self, name: str) -> Any:
            if name == "input_tokens":
                raise cause
            return super().__getattribute__(name)

    class Model:
        id = "app:test"

        async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
            return EmbeddingReply([[1], [1]], Usage(7))

    ctx = trial_context()
    judge: Scorer[object, str, str] = embedding_similarity(model=Model(), threshold=0)
    with pytest.raises(interrupt) as caught:
        score_judge(judge, output="actual", expected="expected", ctx=ctx)
    assert caught.value is cause
    assert ctx.usage is None


def test_uses_validated_coordinates_without_repeating_app_iteration() -> None:
    class Vector(list[float]):
        iterations = 0

        def __iter__(self) -> Iterator[float]:
            self.iterations += 1
            return iter([1] if self.iterations == 1 else [0])

    left = Vector([1])

    class Model:
        id = "app:test"

        async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
            return EmbeddingReply([left, [1]])

    judge: Scorer[object, str, str] = embedding_similarity(model=Model(), threshold=1)
    result = score_judge(judge, output="actual", expected="expected")
    assert (result.value, result.passed, left.iterations) == (1, True, 1)


def test_does_not_inspect_or_close_picker_coroutine() -> None:
    async def prepare() -> str:
        pytest.fail("the picker return value was awaited")

    coroutine = prepare()

    def picker(_: str) -> Any:
        return coroutine

    try:
        run = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="embedding-picker",
                    dataset=Dataset(cases=[EvalCase("case", "input", "expected")]),
                    task=lambda _: "actual",
                    scorers=[
                        embedding_similarity(model=_UnexpectedModel(), threshold=0, output=picker)
                    ],
                )
            )
        )
        trial = run.cases[0].trials[0]
        assert trial.error_class == "misuse"
        assert inspect.getcoroutinestate(coroutine) == inspect.CORO_CREATED
    finally:
        coroutine.close()


def test_default_urllib_reads_only_one_byte_past_the_cap(monkeypatch: pytest.MonkeyPatch) -> None:
    requested: list[int] = []
    remaining = 8 * 1024 * 1024 + 1

    class Body:
        def read(self, size: int) -> bytes:
            nonlocal remaining
            requested.append(size)
            data = b" " * min(remaining, size)
            remaining -= len(data)
            return data

    class Opener:
        def open(self, request: object, *, timeout: float) -> nullcontext[Body]:
            return nullcontext(Body())

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Opener())
    client = openai_embedding(base_url=_BASE, model="fake", api_key="fake-key")
    with pytest.raises(InfrastructureError, match="reply exceeds 8388608 bytes"):
        asyncio.run(client.embed(_TEXTS))
    assert sum(requested) == 8 * 1024 * 1024 + 1


def test_default_embedding_transport_uses_standard_proxy_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    handler, seen = answering(200, {"data": [{"index": 0, "embedding": [1]}]})
    with server(handler) as proxy:
        monkeypatch.setattr(urllib.request, "getproxies", lambda: {"http": proxy})
        monkeypatch.setattr(urllib.request, "proxy_bypass", lambda _: False)
        client = openai_embedding(
            base_url="http://embed.example.invalid/v1", model="fake", api_key="fake-key"
        )
        reply = asyncio.run(client.embed(["text"]))
    assert reply.vectors == [[1]]
    [request] = seen
    assert request.path == "http://embed.example.invalid/v1/embeddings"


@pytest.mark.parametrize("numeric_type", [int, float])
def test_rejects_numeric_subclasses_without_conversion(numeric_type: type[int | float]) -> None:
    conversions = []

    def convert(_: object) -> float:
        conversions.append(1)
        return 1.0

    subclass = type("ProviderCoordinate", (numeric_type,), {"__float__": convert})

    class Model:
        id = "app:test"

        async def embed(self, texts: Sequence[str], /) -> EmbeddingReply:
            return EmbeddingReply([[subclass(1)], [1]])

    judge: Scorer[object, str, str] = embedding_similarity(model=Model(), threshold=0)
    with pytest.raises(InfrastructureError, match="vectors must contain finite numbers"):
        score_judge(judge, output="actual", expected="expected")
    assert not conversions


def test_picker_requires_exact_str_without_reading_attributes() -> None:
    class ProviderString(str):
        def __len__(self) -> int:
            pytest.fail("the scorer inspected the picker result")

    run = asyncio.run(
        run_eval(
            EvalDefinition(
                name="embedding-picker",
                dataset=Dataset(cases=[EvalCase("case", "input", "expected")]),
                task=lambda _: "actual",
                scorers=[
                    embedding_similarity(
                        model=_UnexpectedModel(), threshold=0, output=lambda _: ProviderString("x")
                    )
                ],
            )
        )
    )
    trial = run.cases[0].trials[0]
    assert trial.error_class == "misuse"
    assert trial.error is not None
    assert "output must be a nonempty string" in trial.error.message
