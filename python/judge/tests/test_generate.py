"""Behavior of `generate_cases` that the shared fixtures do not pin: the call, the deadline, the
cancellation and the use of `EvalCase` values. The fixtures are run by `test_generate_fixtures.py`.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import Any

import pytest

from trialkit.core import (
    EvalCase,
    InfrastructureError,
    TokenUsage,
    cases_from_rows,
    is_infrastructure_error,
)
from trialkit.core.internal import case_row
from trialkit.core.util import canonical_json
from trialkit.judge import ModelReply, ModelRequest, from_function
from trialkit.judge.generate import GeneratedCases, generate_cases

SOURCE = {"description": "Short support tickets."}


def reply_of(count: int, name: str = "n") -> str:
    cases = [{"input": f"{name} {number}", "expected": None} for number in range(1, count + 1)]
    return json.dumps({"cases": cases})


class Script:
    """A model that answers from a script, and records its requests."""

    def __init__(self, *replies: str | ModelReply | Exception) -> None:
        self.requests: list[ModelRequest] = []
        self.replies = list(replies)

    async def generate(self, request: ModelRequest) -> ModelReply:
        self.requests.append(request)
        reply = self.replies[len(self.requests) - 1]
        if isinstance(reply, Exception):
            raise reply
        return ModelReply(text=reply, model="fake-model-1") if isinstance(reply, str) else reply

    def client(self) -> Any:
        return from_function("fake:cases", self.generate)


def run(script: Script, **options: Any) -> GeneratedCases:
    options = {"source": SOURCE, "count": 1, **options}
    return asyncio.run(generate_cases(model=script.client(), **options))


def test_calls_the_model_once_and_returns_the_rows_with_their_provenance() -> None:
    script = Script(reply_of(3))

    result = run(script, count=3, seed=5)

    assert len(script.requests) == 1
    assert len(result.rows) == 3
    assert len(result.rows) + result.discarded == 3
    for row in result.rows:
        assert row.tags == ["generated"]
        assert sorted(row.metadata) == [
            "generated",
            "generation.model",
            "generation.promptHash",
            "generation.replyModel",
            "generation.seed",
            "generation.sourceHash",
            "generation.template",
        ]
        assert row.metadata["generation.model"] == "fake:cases"
        assert row.metadata["generation.seed"] == 5


def test_makes_the_id_from_the_sha256_of_the_canonical_json_of_the_input() -> None:
    value = {"b": [1, "two"], "a": None}
    script = Script(json.dumps({"cases": [{"input": value, "expected": "x"}]}))

    (row,) = run(script).rows

    digest = hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()
    assert row.id == f"generated-{digest}"
    assert canonical_json(value) == '{"a":null,"b":[1,"two"]}'


def test_gives_rows_that_cases_from_rows_accepts() -> None:
    result = run(Script(reply_of(20)), count=20)

    assert cases_from_rows([case_row(row) for row in result.rows], source="rows") == result.rows
    assert len({row.id for row in result.rows}) == 20


def test_sends_the_usage_that_the_reply_reported_and_none_when_there_was_none() -> None:
    usage = TokenUsage(input_tokens=10, output_tokens=2, cost=0.5)

    reported = run(Script(ModelReply(text=reply_of(1), model="m", usage=usage)))
    unknown = run(Script(reply_of(1)))

    assert reported.usage == usage
    assert unknown.usage is None


def test_takes_eval_cases_as_seeds_and_as_existing_cases_and_keeps_them() -> None:
    seeds = [EvalCase("s1", "seed text", expected="seed answer", tags=["t"])]
    existing = [EvalCase("e1", "n 1", metadata={"owner": "me"})]
    script = Script(reply_of(2))

    result = run(script, source={"cases": seeds}, count=2, existing=existing)

    assert [row.input for row in result.rows] == ["n 2"]
    assert result.discarded == 1
    assert seeds == [EvalCase("s1", "seed text", expected="seed answer", tags=["t"])]
    sent = script.requests[0].messages[1].content
    assert "seed text" in sent
    assert "seed answer" in sent
    assert "owner" not in sent
    assert '"s1"' not in sent
    assert "e1" not in sent


def test_accepts_tuples_for_existing_and_seed_cases() -> None:
    script = Script(reply_of(1))

    result = run(
        script, source={"cases": (EvalCase("s", "x"),)}, existing=({"id": "e", "input": "y"},)
    )

    assert len(result.rows) == 1


@pytest.mark.parametrize(
    ("options", "kind", "text"),
    [
        ({"seed": None}, ValueError, "seed must be an integer from 0 to 4294967295, got null"),
        ({"count": True}, ValueError, "count must be an integer from 1 to 100, got true"),
        ({"count": 2.0}, None, ""),
        ({"seed": 7.0}, None, ""),
        ({"temperature": True}, ValueError, "temperature must be a number from 0 to 2"),
        ({"request_timeout_ms": True}, ValueError, "request_timeout_ms must be a number above 0"),
        ({"existing": "x"}, TypeError, "existing must be an array of cases"),
    ],
    ids=repr,
)
def test_checks_the_kind_of_each_option(options: dict[str, Any], kind: Any, text: str) -> None:
    script = Script(reply_of(2))

    if kind is None:
        run(script, **{"count": 2, **options})
        assert len(script.requests) == 1
    else:
        with pytest.raises(kind, match=text):
            run(script, **options)
        assert script.requests == []


def test_refuses_a_model_that_is_not_a_client_before_it_asks_for_anything() -> None:
    with pytest.raises(TypeError, match=r"^generate_cases: model must be a ModelClient"):
        asyncio.run(generate_cases(model=object(), source=SOURCE, count=1))  # type: ignore[arg-type]


def test_a_failed_call_is_an_infrastructure_error_with_the_cause() -> None:
    boom = RuntimeError("boom")

    with pytest.raises(InfrastructureError) as caught:
        run(Script(boom))

    assert str(caught.value) == "case generation model call failed: boom"
    assert caught.value.__cause__ is boom
    assert is_infrastructure_error(caught.value)


def test_an_error_without_a_message_gives_its_class_name() -> None:
    with pytest.raises(InfrastructureError, match="model call failed: TimeoutError"):
        run(Script(TimeoutError()))


@pytest.mark.parametrize("reply", [None, "text", 5], ids=repr)
def test_a_reply_that_is_no_model_reply_is_an_infrastructure_error(reply: Any) -> None:
    async def generate(request: ModelRequest) -> Any:
        return reply

    model = from_function("fake:x", generate)

    with pytest.raises(
        InfrastructureError, match="reply unreadable: the reply must be a ModelReply"
    ):
        asyncio.run(generate_cases(model=model, source=SOURCE, count=1))


def test_a_structured_reply_that_is_not_json_is_an_infrastructure_error() -> None:
    json_reply = {"cases": [{"input": float("nan"), "expected": None}]}
    script = Script(ModelReply(text="", model="m", json=json_reply))

    with pytest.raises(
        InfrastructureError, match="reply unreadable: the structured output is not JSON"
    ):
        run(script)


def test_a_structured_output_of_another_kind_that_is_not_json_is_an_infrastructure_error() -> None:
    text = '{"cases":[{"input":"x","expected":null}]}'
    script = Script(ModelReply(text=text, model="m", json=float("nan")))

    with pytest.raises(
        InfrastructureError, match="reply unreadable: the structured output is not JSON"
    ):
        run(script)


def test_a_text_nested_beyond_the_parser_is_an_infrastructure_error_not_a_recursion_error() -> None:
    deep = "[" * 30_000 + "]" * 30_000

    with pytest.raises(InfrastructureError, match="reply unreadable"):
        run(Script(f'{{"cases":[{{"input":{deep},"expected":null}}]}}'))


def test_keeps_the_parse_error_as_the_cause() -> None:
    with pytest.raises(InfrastructureError) as caught:
        run(Script("nope"))

    assert isinstance(caught.value.__cause__, ValueError)


def test_the_deadline_cancels_a_call_that_never_answers() -> None:
    cancelled = False

    async def generate(request: ModelRequest) -> ModelReply:
        nonlocal cancelled
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled = True
            raise
        raise AssertionError("unreachable")

    async def call() -> None:
        await generate_cases(
            model=from_function("fake:hang", generate), source=SOURCE, count=1, request_timeout_ms=5
        )

    # The client never answers, so the outcome does not depend on how long the timer takes.
    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(call())

    assert str(caught.value) == "case generation model call failed: timed out after 5 ms"
    assert isinstance(caught.value.__cause__, TimeoutError)
    assert cancelled


def test_the_deadline_does_not_wait_for_a_client_that_ignores_the_cancellation() -> None:
    release = asyncio.Event

    async def stubborn(request: ModelRequest) -> ModelReply:
        gate = release()
        while True:
            try:
                await gate.wait()
            except asyncio.CancelledError:
                continue

    async def call() -> None:
        await generate_cases(
            model=from_function("fake:stubborn", stubborn),
            source=SOURCE,
            count=1,
            request_timeout_ms=5,
        )

    with pytest.raises(InfrastructureError, match="timed out after 5 ms"):
        asyncio.run(call())


def test_a_late_failure_after_the_deadline_is_not_reported() -> None:
    late: list[asyncio.Future[None]] = []
    unhandled: list[dict[str, Any]] = []

    async def slow(request: ModelRequest) -> ModelReply:
        future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        late.append(future)
        await future
        raise RuntimeError("failed after the deadline")

    async def call() -> None:
        asyncio.get_running_loop().set_exception_handler(
            lambda _loop, context: unhandled.append(context)
        )
        with pytest.raises(InfrastructureError, match="timed out after 5 ms"):
            await generate_cases(
                model=from_function("fake:slow", slow), source=SOURCE, count=1, request_timeout_ms=5
            )
        for future in late:
            if not future.done():
                future.set_result(None)
        for _ in range(5):
            await asyncio.sleep(0)

    asyncio.run(call())

    assert unhandled == []


@pytest.mark.parametrize("error", [KeyboardInterrupt, SystemExit, asyncio.CancelledError], ids=repr)
def test_the_cancellation_and_process_control_pass_through_unwrapped(
    error: type[BaseException],
) -> None:
    async def generate(request: ModelRequest) -> ModelReply:
        raise error

    async def call() -> None:
        await generate_cases(model=from_function("fake:x", generate), source=SOURCE, count=1)

    if error is asyncio.CancelledError:
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(call())
    else:
        # The loop re-raises these two out of `run`; they are not an InfrastructureError.
        with pytest.raises(error):
            asyncio.run(call())


def test_cancelling_the_task_cancels_the_model_call() -> None:
    state = {"cancelled": False}
    entered = asyncio.Event()

    async def generate(request: ModelRequest) -> ModelReply:
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            state["cancelled"] = True
            raise
        raise AssertionError("unreachable")

    async def call() -> None:
        task = asyncio.ensure_future(
            generate_cases(model=from_function("fake:x", generate), source=SOURCE, count=1)
        )
        try:
            await entered.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
        finally:
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(call())

    assert state["cancelled"]
