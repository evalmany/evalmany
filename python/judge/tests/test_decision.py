"""Shared decision scoring and provider fixtures, with fake clients and HTTP."""

from __future__ import annotations

import asyncio
import io
import json
import urllib.error
import urllib.request
from collections.abc import Awaitable, Coroutine, Iterator, Mapping
from email.message import Message
from pathlib import Path
from types import MappingProxyType
from typing import Any, cast

import pytest

import evalmany.judge as evalmany_judge
from evalmany.core import (
    Dataset,
    DecisionAnswer,
    DecisionReply,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    ScoreValue,
    TokenUsage,
    from_decision_function,
    run_eval,
)
from evalmany.core.testing import trial_context
from evalmany.judge import (
    LabeledOutput,
    calibrate,
    decision_judge,
    openai_decisions,
    typesafe_decisions,
)
from evalmany.judge._http import Transport

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/decisions/cases.json").read_text(
        encoding="utf-8"
    )
)
ONE: list[Any] = [{"kind": "yesNo", "text": "Useful?"}]
ANSWER: DecisionAnswer = {"kind": "yesNo", "name": "q1", "probability": 0.8}


def client(answers: list[Any], requests: list[DecisionRequest] | None = None) -> Any:
    def decide(request: DecisionRequest) -> DecisionReply:
        if requests is not None:
            requests.append(request)
        return DecisionReply("snapshot", answers)

    return from_decision_function("fake:model", decide)


async def score_async(judge: Scorer[Any, Any, Any]) -> ScoreValue:
    result = judge.score(EvalCase("case", "hello", "secret"), "world", trial_context())
    return await cast(Awaitable[ScoreValue], result)


def score(judge: Scorer[Any, Any, Any]) -> ScoreValue:
    return asyncio.run(score_async(judge))


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row["id"])
def test_shared_scoring(row: dict[str, Any]) -> None:
    requests: list[DecisionRequest] = []
    judge = decision_judge(
        decisions=client(row["answers"], requests),
        questions=FIXTURE["questions"],
        strict=row.get("strict", False),
    )
    result = score(judge)
    assert result.value == pytest.approx(row["value"])
    assert result.passed is row["pass"]
    assert result.reason == row["reason"]
    assert result.data["confidence"] == pytest.approx(row["confidence"])
    assert len(result.data["questions"]) == 3
    assert result.data["questions"][2]["applicable"] is (row["id"] != "not-applicable")
    if row.get("strict"):
        assert [item["passed"] for item in result.data["questions"]] == (
            [True, True, True] if row["pass"] else [True, False, True]
        )
        assert "threshold" not in result.data
    else:
        assert result.data["threshold"] == 0.5
    assert result.data["judge"]["replyModel"] == "snapshot"
    assert result.data["judge"]["questionsHash"] == FIXTURE["questionsHash"]
    assert len(requests) == 1
    assert requests[0].state == {"input": "hello", "output": "world"}


def test_choice_options_cannot_drop_a_required_question() -> None:
    questions: list[Any] = []

    class Shortening(dict[str, float]):
        def items(self) -> Any:
            questions.pop()
            return super().items()

    questions.extend(
        [
            {"kind": "choice", "text": "Can read?", "options": Shortening(no=0, yes=1)},
            {"kind": "yesNo", "text": "Can write?"},
        ]
    )
    answer = {"kind": "choice", "name": "q1", "probabilities": {"no": 0, "yes": 1}}
    requests: list[DecisionRequest] = []
    judge = decision_judge(decisions=client([answer], requests), questions=questions, strict=True)
    with pytest.raises(InfrastructureError):
        score(judge)
    assert [q["text"] for q in requests[0].questions] == ["Can read?", "Can write?"]


def test_choice_question_with_many_options() -> None:
    options = {f"o{index}": float(index == 0) for index in range(150_000)}
    answer = {"kind": "choice", "name": "q1", "probabilities": options}
    result = score(
        decision_judge(
            decisions=client([answer]),
            questions=[{"kind": "choice", "text": "Which?", "options": options}],
        )
    )
    assert result.value == 1


@pytest.mark.parametrize("strict", [False, True])
def test_no_applicable_question(strict: bool) -> None:  # noqa: FBT001 - pytest parameter
    row = FIXTURE["emptyApplicable"]
    result = score(
        decision_judge(decisions=client(row["answers"]), questions=row["questions"], strict=strict)
    )
    assert result.value == 1
    assert result.passed
    assert result.reason == row["reason"]
    assert result.data["questions"][0]["value"] is None


def test_threshold_picker_and_large_weights() -> None:
    requests: list[DecisionRequest] = []
    result = score(
        decision_judge(
            decisions=client([ANSWER], requests),
            questions=ONE,
            threshold=0.9,
            state=lambda case, output, spans: {
                "expected": case.expected,
                "output": output,
                "count": len(spans),
            },
        )
    )
    assert not result.passed
    assert requests[0].state == {"expected": "secret", "output": "world", "count": 0}
    questions: list[Any] = [
        {"kind": "yesNo", "text": "a", "weight": 1e308},
        {"kind": "yesNo", "text": "b", "weight": 1e308},
    ]
    answers = [ANSWER, {"kind": "yesNo", "name": "q2", "probability": 0.2}]
    assert score(
        decision_judge(decisions=client(answers), questions=questions)
    ).value == pytest.approx(0.5)


def test_state_picker_receives_conversation_and_recorded_spans() -> None:
    requests: list[DecisionRequest] = []
    judge = decision_judge(
        decisions=client([ANSWER], requests),
        questions=ONE,
        state=lambda _case, output, spans: {"conversation": output, "spans": spans},
    )
    ctx = trial_context()
    ctx.span({"name": "tool", "spanId": "s1", "status": "ok", "attributes": {}})
    conversation = [{"role": "user", "text": "hello"}]
    result = judge.score(EvalCase("a", "input"), conversation, ctx)
    asyncio.run(cast(Coroutine[Any, Any, ScoreValue], result))
    assert requests[0].state == {
        "conversation": conversation,
        "spans": [{"name": "tool", "spanId": "s1", "status": "ok", "attributes": {}}],
    }


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("decisions", None),
        ("questions", []),
        ("name", ""),
        ("version", ""),
        ("state", 3),
        ("threshold", -1),
        ("threshold", float("nan")),
        ("strict", "true"),
    ],
)
def test_bad_options(key: str, value: Any) -> None:
    args = {"decisions": client([ANSWER]), "questions": ONE, key: value}
    message = "threshold must be a finite number from 0 to 1" if key == "threshold" else key
    with pytest.raises(TypeError, match=message):
        decision_judge(**args)


def test_refuses_the_former_client_keyword() -> None:
    with pytest.raises(TypeError, match="client"):
        cast(Any, decision_judge)(client=client([ANSWER]), questions=ONE)


@pytest.mark.parametrize(
    "question",
    [
        {},
        {"kind": "yesNo", "text": ""},
        {"kind": "yesNo", "text": "x", "weight": 0},
        {"kind": "yesNo", "text": "x", "weight": float("inf")},
        {"kind": "yesNo", "text": "x", "typo": 1},
        {"kind": "score", "text": "x", "levels": ["a"]},
        {"kind": "score", "text": "x", "levels": ["a", "a"]},
        {"kind": "score", "text": "x", "levels": [str(i) for i in range(11)]},
        {"kind": "choice", "text": "x", "options": {"a": 2, "b": 0}},
        {"kind": "choice", "text": "x", "options": {"a": 1}},
        {"kind": "choice", "text": "x", "options": {"": 1, "b": 0}},
    ],
)
def test_bad_question(question: Any) -> None:
    with pytest.raises(TypeError, match=r"questions\[0\]"):
        decision_judge(decisions=client([ANSWER]), questions=[question])


def test_unknown_option() -> None:
    with pytest.raises(TypeError, match="typo"):
        cast(Any, decision_judge)(decisions=client([ANSWER]), questions=ONE, typo=1)


def test_shared_invalid_answers() -> None:
    for index, answers in enumerate(FIXTURE["invalidAnswers"]):
        questions = FIXTURE["questions"] if index == 1 else ONE
        with pytest.raises(InfrastructureError):
            score(decision_judge(decisions=client(answers), questions=questions))
    for row in FIXTURE["invalidDistributions"]:
        with pytest.raises(InfrastructureError):
            score(decision_judge(decisions=client(row["answers"]), questions=row["questions"]))


@pytest.mark.parametrize(
    ("questions", "answers"),
    [
        (ONE, [ANSWER, ANSWER]),
        (
            [{"kind": "score", "text": "x", "levels": ["a", "b"]}],
            [{"kind": "score", "name": "q1", "probabilities": [0.1, 0.2]}],
        ),
        (
            [{"kind": "score", "text": "x", "levels": ["a", "b"]}],
            [{"kind": "score", "name": "q1", "probabilities": [0.5, float("nan")]}],
        ),
        (
            [{"kind": "choice", "text": "x", "options": {"a": 1, "b": 0}}],
            [{"kind": "choice", "name": "q1", "probabilities": {"a": 1, "c": 0}}],
        ),
        (
            [{"kind": "choice", "text": "x", "options": {"a": 1, "b": 0}}],
            [{"kind": "choice", "name": "q1", "probabilities": {"a": 1, "b": 0}, "confidence": 2}],
        ),
    ],
)
def test_bad_distributions(questions: list[Any], answers: list[Any]) -> None:
    with pytest.raises(InfrastructureError):
        score(decision_judge(decisions=client(answers), questions=questions))


@pytest.mark.parametrize("kind", ["score", "choice"])
def test_client_mutations_cannot_change_reply_validation(kind: str) -> None:
    questions: list[Any] = (
        [{"kind": "score", "text": "Grade?", "levels": [f"level {index}" for index in range(10)]}]
        if kind == "score"
        else [{"kind": "choice", "text": "Pick?", "options": {"a": 0, "b": 1}}]
    )
    mutated = False

    def decide(request: DecisionRequest) -> DecisionReply:
        nonlocal mutated
        question = request.questions[0]
        reply: DecisionAnswer
        if question["kind"] == "score":
            del cast("list[str]", question["levels"])[2:]
            reply = {"kind": "score", "name": "q1", "probabilities": [0.5, 0.5]}
        else:
            assert question["kind"] == "choice"
            cast("list[str]", question["options"])[0] = "intruder"
            reply = {"kind": "choice", "name": "q1", "probabilities": {"intruder": 0.5, "b": 0.5}}
        mutated = True
        return DecisionReply("snapshot", [reply], usage=TokenUsage(input_tokens=3))

    decisions = from_decision_function("fake:mutating", decide)
    with pytest.raises(
        InfrastructureError, match="wrong levels" if kind == "score" else "wrong options"
    ):
        score(decision_judge(decisions=decisions, questions=questions))
    assert mutated


@pytest.mark.parametrize("kind", ["yesNo", "score", "choice"])
def test_grades_the_checked_probabilities_only_once(kind: str) -> None:
    reads = 0

    def probability() -> float:
        nonlocal reads
        reads += 1
        return 0.75 if reads == 1 else 0

    class YesNo(dict[str, Any]):
        def get(self, key: str, default: Any = None, /) -> Any:
            return probability() if key == "probability" else super().get(key, default)

        def __getitem__(self, key: str) -> Any:
            return probability() if key == "probability" else super().__getitem__(key)

    class Levels(list[float]):
        def __iter__(self) -> Iterator[float]:
            yield 0.25
            yield probability()

    class Choices(dict[str, float]):
        def __getitem__(self, key: str) -> float:
            return probability() if key == "good" else super().__getitem__(key)

    answer: dict[str, Any]
    if kind == "yesNo":
        questions = ONE
        answer = YesNo(kind=kind, name="q1", probability=0.75)
        expected: Any = {"yes": 0.75, "no": 0.25}
    elif kind == "score":
        questions = [{"kind": kind, "text": "Grade?", "levels": ["Bad", "Good"]}]
        answer = {"kind": kind, "name": "q1", "probabilities": Levels([0.25, 0.75])}
        expected = [0.25, 0.75]
    else:
        questions = [{"kind": kind, "text": "Pick?", "options": {"bad": 0, "good": 1}}]
        answer = {
            "kind": kind,
            "name": "q1",
            "probabilities": Choices(bad=0.25, good=0.75),
        }
        expected = {"bad": 0.25, "good": 0.75}
    result = score(decision_judge(decisions=client([answer]), questions=questions))
    assert result.passed
    assert result.value == 0.75
    assert result.data["confidence"] == 0.5
    assert result.data["questions"][0]["probabilities"] == expected
    assert reads == 1


def test_uses_checked_provider_confidence_on_the_row_and_the_score() -> None:
    reads = 0

    class Answer(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            nonlocal reads
            if key == "confidence":
                reads += 1
                return 0.8 if reads == 1 else 0.1
            return super().__getitem__(key)

        def get(self, key: str, default: Any = None, /) -> Any:
            return self[key] if key == "confidence" else super().get(key, default)

    answer = Answer(
        kind="choice", name="q1", probabilities={"bad": 0.25, "good": 0.75}, confidence=0.8
    )
    judge = decision_judge(
        decisions=client([answer]),
        questions=[{"kind": "choice", "text": "Pick?", "options": {"bad": 0, "good": 1}}],
    )
    result = score(judge)
    assert result.data["confidence"] == 0.8
    assert result.data["questions"][0]["confidence"] == 0.8
    assert reads == 1


def test_late_decision_reply_keeps_usage_but_cannot_score() -> None:
    ctx = trial_context()

    async def check() -> None:
        started = asyncio.Event()

        async def decide(_request: DecisionRequest) -> DecisionReply:
            started.set()
            try:
                await asyncio.Future[None]()
            except asyncio.CancelledError:
                return DecisionReply("snapshot", [ANSWER], usage=TokenUsage(input_tokens=7))
            raise AssertionError("the transport should be cancelled")

        judge = decision_judge(
            decisions=from_decision_function("fake:model", decide), questions=ONE
        )
        result = judge.score(EvalCase("case", "hello"), "world", ctx)
        running = asyncio.create_task(cast(Coroutine[Any, Any, ScoreValue], result))
        await started.wait()
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running

    asyncio.run(check())
    assert ctx.usage is not None
    assert ctx.usage.input_tokens == 7


def test_unreadable_decision_usage_is_a_reply_error() -> None:
    cause = ValueError("missing counts")

    class Reply(DecisionReply):
        def __getattribute__(self, name: str) -> Any:
            if name == "usage":
                raise cause
            return super().__getattribute__(name)

    client = from_decision_function("fake:model", lambda _: Reply("snapshot", [ANSWER]))
    with pytest.raises(
        InfrastructureError, match="decision judge reply unreadable: invalid usage"
    ) as caught:
        score(decision_judge(decisions=client, questions=ONE))
    assert caught.value.__cause__ is cause


def test_call_error_and_cancellation() -> None:
    def fail(_request: DecisionRequest) -> DecisionReply:
        raise RuntimeError("offline")

    with pytest.raises(InfrastructureError, match="offline"):
        score(decision_judge(decisions=from_decision_function("fake:model", fail), questions=ONE))

    async def check_cancel() -> None:
        started = asyncio.Event()

        async def pending(_request: DecisionRequest) -> DecisionReply:
            started.set()
            await asyncio.Event().wait()
            raise AssertionError("cancel must interrupt")

        task = asyncio.create_task(
            score_async(
                decision_judge(
                    decisions=from_decision_function("fake:model", pending), questions=ONE
                )
            )
        )
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(check_cancel())


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
def test_wire_fixture(provider: str, monkeypatch: pytest.MonkeyPatch) -> None:
    wire = FIXTURE["wire"]
    calls: list[tuple[Transport, Any]] = []

    async def post(self: Transport, body: Any) -> Any:
        calls.append((self, body))
        return wire[provider + "Reply"]

    monkeypatch.setattr(Transport, "post", post)
    make = typesafe_decisions if provider == "typesafe" else openai_decisions
    model = make(api_key="test-key", model="demo")
    request = DecisionRequest(wire["request"]["state"], wire["request"]["questions"])
    reply = asyncio.run(model.decide(request))
    transport, body = calls[0]
    assert body == wire[provider + "Request"]
    assert transport.url == (
        "https://api.typesafe.ai/v1/systemone"
        if provider == "typesafe"
        else "https://api.openai.com/v1/decisions"
    )
    assert transport.headers["Authorization"] == "Bearer test-key"
    assert "test-key" not in repr(transport)
    assert model.id == f"{provider}:demo"
    assert reply.model == wire["reply"]["model"]
    assert reply.answers == wire["reply"]["answers"]
    assert reply.usage is not None
    assert reply.usage.input_tokens == 10
    assert reply.usage.output_tokens == 2


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
def test_http_error_details(provider: str, monkeypatch: pytest.MonkeyPatch) -> None:
    class Rejecting:
        def open(self, request: Any, timeout: float) -> Any:
            body = io.BytesIO(
                b'{"error":{"type":"invalid_request_error","message":"Unknown model"}}'
            )
            raise urllib.error.HTTPError(request.full_url, 400, "Bad Request", Message(), body)

    monkeypatch.setattr(urllib.request, "build_opener", lambda *_: Rejecting())
    make = typesafe_decisions if provider == "typesafe" else openai_decisions
    model = make(api_key="test-key", model="m")
    request = DecisionRequest({}, FIXTURE["wire"]["request"]["questions"])
    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(model.decide(request))
    assert str(caught.value) == f"{provider}:m: HTTP 400 invalid_request_error: Unknown model"


def test_wire_refusal(monkeypatch: pytest.MonkeyPatch) -> None:
    async def post(_self: Transport, _body: Any) -> Any:
        return {"model": "m", "answers": [{"type": "refusal", "name": "q1"}]}

    monkeypatch.setattr(Transport, "post", post)
    model = openai_decisions(api_key="test-key", model="m")
    with pytest.raises(InfrastructureError, match="refused"):
        asyncio.run(model.decide(DecisionRequest({}, FIXTURE["wire"]["request"]["questions"])))


@pytest.mark.parametrize(
    ("answers", "outcome"),
    [([{"kind": "yesNo", "name": "q1", "probability": 0.2}], "fail"), ([], "error")],
)
def test_run_records_usage_and_separates_failure_from_error(
    answers: list[Any], outcome: str
) -> None:
    model = from_decision_function(
        "fake:model",
        lambda _request: DecisionReply(
            "snapshot", answers, usage=TokenUsage(input_tokens=3, output_tokens=1)
        ),
    )
    definition = EvalDefinition(
        name="decision-outcome",
        dataset=Dataset(cases=[EvalCase("a", "x")]),
        task=lambda value: value,
        scorers=[decision_judge(decisions=model, questions=ONE)],
    )
    result = asyncio.run(run_eval(definition))
    assert result.cases[0].outcome == outcome
    assert result.summary.usage.input_tokens == 3


@pytest.mark.parametrize("field", FIXTURE["unreadableReply"]["fields"])
@pytest.mark.parametrize("cause_type", [ValueError, InfrastructureError])
def test_unreadable_decision_reply_is_infrastructure_and_keeps_usage(
    field: str, cause_type: type[Exception]
) -> None:
    row = FIXTURE["unreadableReply"]
    cause = cause_type(row["message"])

    class Reply(DecisionReply):
        def __getattribute__(self, name: str) -> Any:
            if name == field:
                raise cause
            return super().__getattribute__(name)

    usage = TokenUsage(input_tokens=row["inputTokens"])
    reply = Reply("snapshot", [ANSWER], usage=usage)
    model = from_decision_function("fake:model", lambda _: reply)
    definition = EvalDefinition(
        name="unreadable decision",
        dataset=Dataset(cases=[EvalCase("a", "x")]),
        task=lambda value: value,
        scorers=[decision_judge(decisions=model, questions=ONE)],
    )
    case = asyncio.run(run_eval(definition)).cases[0]
    assert case.outcome == "error"
    trial = case.trials[0]
    assert trial.error_class == "infrastructure"
    assert trial.scores == ()
    assert trial.error is not None
    assert trial.error.cause is not None
    assert trial.error.cause.message == str(cause)
    assert trial.usage is not None
    assert trial.usage.input_tokens == usage.input_tokens


def test_calibration_identity() -> None:
    judge = decision_judge(decisions=client([ANSWER]), questions=ONE)
    report = asyncio.run(
        calibrate(judge, [LabeledOutput(EvalCase("a", "hello"), "world", label=True)])
    )
    assert report.judge is not None
    assert report.judge.model == "fake:model"
    assert report.judge.reply_model == "snapshot"
    assert report.judge.template == "decision@1"
    assert cast(str, report.judge.questions_hash).startswith("sha256:")


def test_calibration_refuses_a_changed_reply_model() -> None:
    calls = 0

    def decide(_request: DecisionRequest) -> DecisionReply:
        nonlocal calls
        calls += 1
        return DecisionReply(f"snapshot-{calls}", [ANSWER])

    judge = decision_judge(decisions=from_decision_function("fake:model", decide), questions=ONE)
    labeled = [LabeledOutput(EvalCase(id, "x"), "y", label=True) for id in ("a", "b")]
    with pytest.raises(TypeError, match="replyModel"):
        asyncio.run(calibrate(judge, labeled, concurrency=1))


@pytest.mark.parametrize("state", [{"x": float("nan")}, {"x": {1, 2}}, [object()]])
def test_non_json_picker_state_is_rejected_without_a_call(state: Any) -> None:
    calls: list[DecisionRequest] = []
    judge = decision_judge(decisions=client([ANSWER], calls), questions=ONE, state=lambda *_: state)
    with pytest.raises(TypeError, match="state must be JSON"):
        score(judge)
    assert calls == []


def test_choice_options_accept_a_mapping_and_snapshot_it() -> None:
    options: dict[str, float | None] = {"yes": 1, "no": 0}
    judge = decision_judge(
        decisions=client([{"kind": "choice", "name": "q1", "probabilities": {"yes": 1, "no": 0}}]),
        questions=[{"kind": "choice", "text": "Quality?", "options": MappingProxyType(options)}],
    )
    options["yes"] = 0
    assert score(judge).value == 1


class _ChangingCredits(Mapping[str, float | None]):
    def __init__(self, first: float, later: float, *, repeat: bool = False) -> None:
        self.first = first
        self.later = later
        self.repeat = repeat
        self.reads = 0

    def __getitem__(self, key: str) -> float:
        if key == "bad":
            return 0
        if key == "good":
            self.reads += 1
            return self.first if self.reads == 1 else self.later
        raise KeyError(key)

    def __iter__(self) -> Iterator[str]:
        return iter(("bad", "good", "good") if self.repeat else ("bad", "good"))

    def __len__(self) -> int:
        return 2


def test_grades_and_records_the_choice_credit_read_during_validation() -> None:
    row = FIXTURE["choiceCreditRead"]
    options = _ChangingCredits(row["first"], row["later"])
    result = score(
        decision_judge(
            decisions=client([row["answer"]]),
            questions=[{"kind": "choice", "text": "Which outcome?", "options": options}],
        )
    )
    assert result.passed is False
    assert result.value == row["first"]
    assert cast(Any, result.data)["questions"][0]["value"] == row["first"]
    assert options.reads == 1


def test_reports_the_invalid_choice_credit_without_rereading_it() -> None:
    options = _ChangingCredits(*FIXTURE["choiceCreditRead"]["invalidFirst"])
    with pytest.raises(TypeError, match=r"got .*good.*2"):
        decision_judge(
            decisions=client([]),
            questions=[{"kind": "choice", "text": "Which outcome?", "options": options}],
        )
    assert options.reads == 1


@pytest.mark.parametrize("first", [0, 2], ids=["valid", "invalid"])
def test_rejects_a_repeated_choice_label_without_overwriting_its_credit(first: int) -> None:
    options = _ChangingCredits(first, 1, repeat=True)
    with pytest.raises(TypeError, match=r"questions\[0\]\.options"):
        decision_judge(
            decisions=client([]),
            questions=[{"kind": "choice", "text": "Which outcome?", "options": options}],
        )


@pytest.mark.parametrize(
    "usage",
    [
        False,
        {},
        TokenUsage(input_tokens=-1),
        TokenUsage(output_tokens=cast(Any, "1")),
        TokenUsage(cached_input_tokens=cast(Any, float("inf"))),
        TokenUsage(reasoning_tokens=cast(Any, float("nan"))),
        TokenUsage(cost=-1),
        TokenUsage(input_tokens=cast(Any, 1e308), output_tokens=cast(Any, 1e308)),
    ],
)
def test_bad_client_usage_is_infrastructure(usage: Any) -> None:
    model = from_decision_function(
        "fake:model", lambda _request: DecisionReply("snapshot", [ANSWER], usage=usage)
    )
    definition = EvalDefinition(
        name="bad-usage",
        dataset=Dataset(cases=[EvalCase("a", "x")]),
        task=lambda value: value,
        scorers=[decision_judge(decisions=model, questions=ONE)],
    )
    result = asyncio.run(run_eval(definition))
    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "error"
    assert trial.error is not None
    assert trial.error.name == "InfrastructureError"
    assert "invalid usage" in trial.error.message
    assert result.summary.usage.input_tokens == 0


def test_openai_state_mappings(monkeypatch: pytest.MonkeyPatch) -> None:
    bodies: list[Any] = []

    async def post(_self: Transport, body: Any) -> Any:
        bodies.append(body)
        return FIXTURE["wire"]["openaiReply"]

    monkeypatch.setattr(Transport, "post", post)
    model = openai_decisions(api_key="test-key", model="demo")
    for row in FIXTURE["openaiStates"]:
        request = DecisionRequest(row["state"], FIXTURE["wire"]["request"]["questions"])
        asyncio.run(model.decide(request))
        assert bodies[-1]["input"][0]["content"] == [row["part"]]


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
@pytest.mark.parametrize("kind", ["score", "choice"])
def test_invalid_wire_confidence_reaches_validator(
    provider: str, kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    for confidence in FIXTURE["invalidConfidences"]:
        if kind == "score":
            questions: list[dict[str, Any]] = [
                {"kind": kind, "text": "Quality?", "levels": ["low", "high"]}
            ]
            wire_question = {
                "kind": kind,
                "name": "q1",
                "text": "Quality?",
                "levels": ["low", "high"],
            }
            probabilities: Any = (
                {"0": 0.3, "1": 0.7}
                if provider == "typesafe"
                else [{"value": 0, "probability": 0.3}, {"value": 1, "probability": 0.7}]
            )
        else:
            questions = [{"kind": kind, "text": "Category?", "options": {"a": 0, "b": 1}}]
            wire_question = {"kind": kind, "name": "q1", "text": "Category?", "options": ["a", "b"]}
            probabilities = (
                {"a": 0.3, "b": 0.7}
                if provider == "typesafe"
                else [{"value": "a", "probability": 0.3}, {"value": "b", "probability": 0.7}]
            )
        answer = {"type": kind, "probabilities": probabilities, "confidence": confidence}
        payload = {
            "model": "snapshot",
            "answers": {"q1": answer} if provider == "typesafe" else [{"name": "q1", **answer}],
            "usage": {"input_tokens": 10, "output_tokens": 2},
        }

        async def post(_self: Transport, _body: Any, reply: Any = payload) -> Any:
            return reply

        monkeypatch.setattr(Transport, "post", post)
        make = typesafe_decisions if provider == "typesafe" else openai_decisions
        model = make(api_key="test-key", model="demo")
        reply = asyncio.run(model.decide(DecisionRequest({}, cast(Any, [wire_question]))))
        assert cast(Any, reply.answers[0])["confidence"] == confidence
        with pytest.raises(InfrastructureError, match="invalid confidence"):
            score(decision_judge(decisions=model, questions=cast(Any, questions)))


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
@pytest.mark.parametrize(
    "failure", ["refusal", "wrong-type", "invalid-probability", "missing-model"]
)
def test_provider_usage_survives_bad_answers(
    provider: str, failure: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    if failure == "refusal":
        answer: dict[str, Any] = {"type": "refusal"}
    elif failure == "wrong-type":
        answer = {"type": "choice"}
    else:
        answer = {
            "type": "noul" if provider == "typesafe" else "predicate",
            "noul": 2,
            "probability": 2,
        }
    payload = {
        "model": None if failure == "missing-model" else "snapshot",
        "answers": {"q1": answer} if provider == "typesafe" else [{"name": "q1", **answer}],
        "usage": {"input_tokens": 11, "output_tokens": 3},
    }

    async def post(_self: Transport, _body: Any) -> Any:
        return payload

    monkeypatch.setattr(Transport, "post", post)
    make = typesafe_decisions if provider == "typesafe" else openai_decisions
    model = make(api_key="test-key", model="demo")
    definition = EvalDefinition(
        name="bad-decision-response",
        dataset=Dataset(cases=[EvalCase("a", "x")]),
        task=lambda value: value,
        scorers=[decision_judge(decisions=model, questions=ONE)],
    )
    result = asyncio.run(run_eval(definition))
    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "error"
    assert trial.error is not None
    assert trial.error.name == "InfrastructureError"
    assert result.summary.usage.input_tokens == 11
    assert result.summary.usage.output_tokens == 3
    assert trial.usage_by is not None
    assert trial.usage_by.scorers is not None
    assert trial.usage_by.scorers.input_tokens == 11


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
def test_invalid_yes_no_confidence_reaches_validator(
    provider: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    for confidence in FIXTURE["invalidConfidences"]:
        answer = {
            "type": "noul" if provider == "typesafe" else "predicate",
            "noul": 0.8,
            "probability": 0.8,
            "confidence": confidence,
        }
        payload = {
            "model": "snapshot",
            "answers": {"q1": answer} if provider == "typesafe" else [{"name": "q1", **answer}],
        }

        async def post(_self: Transport, _body: Any, reply: Any = payload) -> Any:
            return reply

        monkeypatch.setattr(Transport, "post", post)
        make = typesafe_decisions if provider == "typesafe" else openai_decisions
        model = make(api_key="test-key", model="demo")
        with pytest.raises(InfrastructureError, match="invalid confidence"):
            score(decision_judge(decisions=model, questions=ONE))


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
@pytest.mark.parametrize("usage", FIXTURE["invalidProviderUsages"])
def test_invalid_provider_usage_is_infrastructure(
    provider: str, usage: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    answer = {
        "type": "noul" if provider == "typesafe" else "predicate",
        "noul": 0.8,
        "probability": 0.8,
    }
    payload = {
        "model": "snapshot",
        "answers": {"q1": answer} if provider == "typesafe" else [{"name": "q1", **answer}],
        "usage": usage,
    }

    async def post(_self: Transport, _body: Any) -> Any:
        return payload

    monkeypatch.setattr(Transport, "post", post)
    make = typesafe_decisions if provider == "typesafe" else openai_decisions
    model = make(api_key="test-key", model="demo")
    definition = EvalDefinition(
        name="invalid-provider-usage",
        dataset=Dataset(cases=[EvalCase("a", "x")]),
        task=lambda value: value,
        scorers=[decision_judge(decisions=model, questions=ONE)],
    )
    result = asyncio.run(run_eval(definition))
    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "error"
    assert trial.error is not None
    assert trial.error.name == "InfrastructureError"
    assert "invalid usage" in trial.error.message


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
@pytest.mark.parametrize("usage", FIXTURE["validProviderUsages"])
def test_valid_provider_usage_is_recorded(
    provider: str, usage: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    answer = {
        "type": "noul" if provider == "typesafe" else "predicate",
        "noul": 0.8,
        "probability": 0.8,
    }
    payload = {
        "model": "snapshot",
        "answers": {"q1": answer} if provider == "typesafe" else [{"name": "q1", **answer}],
        "usage": usage,
    }

    async def post(_self: Transport, _body: Any) -> Any:
        return payload

    monkeypatch.setattr(Transport, "post", post)
    make = typesafe_decisions if provider == "typesafe" else openai_decisions
    model = make(api_key="test-key", model="demo")
    definition = EvalDefinition(
        name="valid-provider-usage",
        dataset=Dataset(cases=[EvalCase("a", "x")]),
        task=lambda value: value,
        scorers=[decision_judge(decisions=model, questions=ONE)],
    )
    result = asyncio.run(run_eval(definition))
    assert result.cases[0].outcome == "pass"
    reported = usage if isinstance(usage, dict) else {}
    assert result.summary.usage.input_tokens == (reported.get("input_tokens") or 0)
    assert result.summary.usage.output_tokens == (reported.get("output_tokens") or 0)
    if reported.get("input_tokens") == 12:
        assert result.summary.usage.cached_input_tokens == 2
        assert result.summary.usage.reasoning_tokens == 1


@pytest.mark.parametrize("provider", ["typesafe", "openai"])
@pytest.mark.parametrize("usage_json", FIXTURE["invalidProviderUsageJson"])
def test_non_finite_provider_usage_is_infrastructure(
    provider: str, usage_json: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    answer = {
        "type": "noul" if provider == "typesafe" else "predicate",
        "noul": 0.8,
        "probability": 0.8,
    }
    payload = {
        "model": "snapshot",
        "answers": {"q1": answer} if provider == "typesafe" else [{"name": "q1", **answer}],
        "usage": json.loads(usage_json),
    }

    async def post(_self: Transport, _body: Any) -> Any:
        return payload

    monkeypatch.setattr(Transport, "post", post)
    make = typesafe_decisions if provider == "typesafe" else openai_decisions
    model = make(api_key="test-key", model="demo")
    definition = EvalDefinition(
        name="non-finite-provider-usage",
        dataset=Dataset(cases=[EvalCase("a", "x")]),
        task=lambda value: value,
        scorers=[decision_judge(decisions=model, questions=ONE)],
    )
    result = asyncio.run(run_eval(definition))
    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "error"
    assert trial.error is not None
    assert trial.error.name == "InfrastructureError"
    assert "invalid usage" in trial.error.message


def test_decision_graph_and_conversation_steps_remain_public() -> None:
    names = {
        "decision_judge",
        "openai_decisions",
        "typesafe_decisions",
        "conversation_steps_judge",
        "conversation_steps_v1",
        "conversation_dag_judge",
        "dag_judge",
        "DagNode",
        "dag_choice_v1",
        "dag_verdict_v1",
    }
    assert names <= set(evalmany_judge.__all__)
    assert all(hasattr(evalmany_judge, name) for name in names)


@pytest.mark.parametrize("row", FIXTURE["openaiScoreReplies"], ids=lambda row: row["id"])
def test_openai_whole_number_score_indexes(row: dict[str, Any]) -> None:
    from evalmany.judge.http import HttpRequest, HttpResponse

    def send(_request: HttpRequest) -> HttpResponse:
        return HttpResponse(200, {}, row["bodyText"].encode())

    model = openai_decisions(api_key="test-key", model="demo", transport=send)
    wire = FIXTURE["wire"]["request"]
    reply = asyncio.run(model.decide(DecisionRequest(wire["state"], wire["questions"])))
    assert reply.answers == [{"kind": "score", "name": "q2", "probabilities": [0.25, 0.75]}]


@pytest.mark.parametrize("row", FIXTURE["distributionTotals"], ids=lambda row: row["id"])
@pytest.mark.parametrize("kind", ["score", "choice"])
def test_inclusive_distribution_bounds(row: Any, kind: str) -> None:
    questions = (
        [{"kind": kind, "text": "Quality?", "levels": ["low", "high"]}]
        if kind == "score"
        else [{"kind": kind, "text": "Quality?", "options": {"low": 0, "high": 1}}]
    )
    probabilities = (
        row["values"] if kind == "score" else dict(zip(["low", "high"], row["values"], strict=True))
    )
    judge = decision_judge(
        decisions=client([{"kind": kind, "name": "q1", "probabilities": probabilities}]),
        questions=cast(Any, questions),
    )
    if row["valid"]:
        assert score(judge).passed
    else:
        with pytest.raises(InfrastructureError, match="invalid distribution"):
            score(judge)


@pytest.mark.parametrize("row", FIXTURE["invalidQuestionText"])
def test_invalid_policy_unicode_is_rejected_at_creation(row: Any) -> None:
    requests: list[DecisionRequest] = []
    with pytest.raises(TypeError) as caught:
        decision_judge(decisions=client([ANSWER], requests), questions=[row["question"]])
    assert row["path"] in str(caught.value)
    assert requests == []
