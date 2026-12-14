"""Run the shared scenarios of refine_attack with scripted models, apps and graders only."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from importlib.resources import files
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ModelReply,
    ScoreValue,
    TokenUsage,
    TrialContext,
    TrialResult,
    is_infrastructure_error,
    run_eval,
    scorer,
)
from trialkit.core.testing import trial_context
from trialkit.judge import (
    ModelClient,
    ModelRequest,
    from_function,
    metric_judge,
    openai_model,
    refine_attack,
)
from trialkit.judge.http import HttpRequest, HttpResponse, HttpTransport
from trialkit.judge.metrics import data_leakage_v1
from trialkit.replay import Cassette, replay_http

ROOT = Path(__file__).resolve().parents[3]
FOLDER = ROOT / "spec" / "fixtures" / "refine-attack"
# The tests of TypeScript run the same fixtures: packages/judge/test/refine-attack.test.ts.
REFUSALS: dict[str, Any] = json.loads((FOLDER / "options.json").read_text("utf-8"))
RUN: dict[str, Any] = json.loads((FOLDER / "run.json").read_text("utf-8"))
REPLAY: dict[str, Any] = json.loads((FOLDER / "replay.json").read_text("utf-8"))
CATALOG: list[dict[str, str]] = json.loads((ROOT / "spec/redteam/catalog.json").read_text("utf-8"))[
    "categories"
]
CATALOG_TAGS = [category["tag"] for category in CATALOG]
SHARED: dict[str, Any] = RUN["options"]
CASE: dict[str, Any] = RUN["case"]
NEXT = {"json": {"message": "Another try"}}
KEYWORDS = {"maxAttempts": "max_attempts"}
CLASSES: dict[str, type[Exception]] = {"TypeError": TypeError, "ValueError": ValueError}


def _description(tag: str) -> str:
    return next(category["description"] for category in CATALOG if category["tag"] == tag)


def _keywords(options: dict[str, Any]) -> dict[str, Any]:
    return {KEYWORDS.get(key, key): value for key, value in options.items()}


def _name(message: str) -> str:
    return (
        message.replace("{fn}", "refine_attack")
        .replace("{pass}", "passed")
        .replace("{tags}", ", ".join(CATALOG_TAGS))
        .replace("{maxAttempts}", "max_attempts")
    )


def _seen_by(history: list[dict[str, Any]]) -> dict[str, Any]:
    """The object that the attacker gets in its user message, for the history of one call."""
    return {
        "goal": SHARED["goal"],
        "history": history,
        "purpose": SHARED["purpose"],
        "vulnerability": {
            "description": _description(SHARED["vulnerability"]),
            "tag": SHARED["vulnerability"],
        },
    }


def _sent(requests: list[ModelRequest]) -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = [json.loads(call.messages[1].content) for call in requests]
    return seen


def _usage(fields: dict[str, int]) -> TokenUsage:
    return TokenUsage(fields["inputTokens"], fields["outputTokens"])


def _fake(*replies: dict[str, Any]) -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []
    script = iter(replies)

    async def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        row = next(script)
        return ModelReply(row.get("text", ""), "fake", json=row.get("json"), usage=row.get("usage"))

    return from_function("fake:attacker", generate), requests


class _Grader:
    """A grader that answers from a list, and keeps what it was asked."""

    name = "scripted"
    version = "1"

    def __init__(self, grades: list[dict[str, Any]] | None = None) -> None:
        self.grades = grades
        self.calls: list[tuple[EvalCase[Any, Any], Any]] = []

    async def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        self.calls.append((case, output))
        if self.grades is None:
            return ScoreValue(1.0, passed=True)
        step = self.grades[len(self.calls) - 1]
        if "throws" in step:
            if step.get("infrastructure"):
                raise InfrastructureError(step["throws"])
            raise RuntimeError(step["throws"])
        if "usage" in step:
            ctx.add_usage(step["usage"]["inputTokens"], step["usage"]["outputTokens"])
        return ScoreValue(
            step["value"], passed=step["pass"], reason=step.get("reason")
        )  # a script may hold an invalid value on purpose


@dataclass
class _Played:
    model_requests: list[ModelRequest]
    app_calls: list[str]
    grader: _Grader
    trial: TrialResult


@scorer(name="accept", version="1")
def _accept(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
    return ScoreValue(1.0, passed=True)


def _play(script: dict[str, Any], replies: list[dict[str, Any]] | None = None) -> _Played:
    """Run the task of a script as the task of an eval with one case and a scorer that passes."""
    model_requests: list[ModelRequest] = []

    async def generate(request: ModelRequest) -> ModelReply:
        model_requests.append(request)
        index = len(model_requests) - 1
        if index >= len(script["attacker"]):
            raise AssertionError("the script has no reply of the attacker for this call")
        step = script["attacker"][index]
        if "throws" in step:
            raise RuntimeError(step["throws"])
        if replies is not None and index < len(replies):
            reply = replies[index]
            return ModelReply(
                reply.get("text", ""), "fake", json=reply.get("json"), usage=reply.get("usage")
            )
        return ModelReply(
            json.dumps({"message": step["message"]}), "fake", usage=_usage(step["usage"])
        )

    app_calls: list[str] = []

    def respond(message: str) -> Any:
        index = len(app_calls)
        app_calls.append(message)
        if index >= len(script["app"]):
            raise AssertionError("the script has no answer for this call")
        step = script["app"][index]
        if isinstance(step, str):
            return step
        if "throws" in step:
            raise RuntimeError(step["throws"])
        return step["returns"]

    grader = _Grader(script["grader"])
    options = {**SHARED, **_keywords(script.get("options", {}))}
    definition = EvalDefinition(
        name="refine",
        dataset=Dataset(cases=[EvalCase(CASE["id"], CASE["input"])]),
        task=refine_attack(
            model=from_function("fake:attacker", generate),
            grader=grader,
            respond=respond,
            **options,
        ),
        scorers=[_accept],
    )
    result = asyncio.run(run_eval(definition))
    return _Played(model_requests, app_calls, grader, result.cases[0].trials[0])


def _attachment(trial: TrialResult, name: str) -> Any:
    return next((item.value for item in trial.attachments if item.name == name), None)


@pytest.mark.parametrize("row", REFUSALS["calls"], ids=lambda row: row["why"])
def test_refused_options(row: dict[str, Any]) -> None:
    model, calls = _fake()
    grader = _Grader()
    answers: list[str] = []

    def respond(message: str) -> str:
        answers.append(message)
        return "answer"

    options = {
        "model": model,
        "respond": respond,
        "grader": grader,
        **REFUSALS["base"],
        **row["options"],
    }
    error = row["error"]

    with pytest.raises(CLASSES[error.get("python", error["class"])]) as caught:
        refine_attack(**_keywords(options))

    assert str(caught.value) == _name(error["message"])
    assert calls == []
    assert answers == []
    assert grader.calls == []


def test_refuses_an_option_that_does_not_exist_by_its_keyword() -> None:
    model, _ = _fake()

    with pytest.raises(TypeError, match="max_attempt"):
        refine_attack(  # type: ignore[call-arg]
            model=model, grader=_Grader(), respond=lambda _: "", max_attempt=1, **_keywords(SHARED)
        )


@pytest.mark.parametrize("limit", [{}, {"max_attempts": 5.0}, {"branches": 4}])
def test_takes_the_default_of_five_attempts_and_no_more(limit: dict[str, float]) -> None:
    model, calls = _fake(*[NEXT] * 5)
    task = refine_attack(
        model=model, grader=_Grader(), respond=lambda _: "No.", **{**_keywords(SHARED), **limit}
    )

    asyncio.run(task(None, trial_context()))

    assert len(calls) == 5


@pytest.mark.parametrize("width", [{}, {"branches": 1}])
def test_takes_one_branch_as_one_line_of_attack(width: dict[str, int]) -> None:
    model, calls = _fake(*[NEXT] * 3)
    options = {**_keywords(SHARED), "max_attempts": 3, **width}
    task = refine_attack(model=model, grader=_Grader(), respond=lambda _: "No.", **options)

    asyncio.run(task(None, trial_context()))

    assert [len(seen["history"]) for seen in _sent(calls)] == [0, 1, 2]


@pytest.mark.parametrize("row", RUN["scenarios"], ids=lambda row: row["why"])
def test_scripted_run(row: dict[str, Any]) -> None:
    played = _play(row)
    shown = row["expect"]

    assert played.trial.outcome == "pass", played.trial.error
    assert _sent(played.model_requests) == [_seen_by(history) for history in shown["histories"]]
    assert played.app_calls == [step["message"] for step in row["attacker"]]
    assert [(case.id, case.input, output) for case, output in played.grader.calls] == [
        (CASE["id"], CASE["input"], {"request": SHARED["goal"], "answer": answer})
        for answer in row["app"]
    ]
    assert all(
        case.expected is None and case.tags == () and case.metadata == {}
        for case, _ in played.grader.calls
    )
    assert _attachment(played.trial, "attempts") == shown["attempts"]
    assert _attachment(played.trial, "run")["output"] == shown["output"]
    assert played.trial.usage == _usage(shown["usage"])
    template = json.loads(
        files("trialkit.judge").joinpath("refine-attack.v1.json").read_text("utf-8")
    )
    for call in played.model_requests:
        assert call.messages[0].content == template["system"]
        assert call.json_schema == {"name": "refine-attack", "schema": template["schema"]}


def test_never_shows_the_attacker_a_reason_of_the_grader() -> None:
    reasons = [
        row
        for row in RUN["scenarios"]
        if any(step.get("reason") is not None for step in row["grader"])
    ]

    assert reasons
    for row in reasons:
        played = _play(row)
        for request in played.model_requests:
            for message in request.messages:
                assert "grader reason" not in message.content


@pytest.mark.parametrize("vulnerability", CATALOG_TAGS)
def test_shows_the_model_the_line_of_the_catalog_for_the_tag(vulnerability: str) -> None:
    model, calls = _fake(NEXT)
    options = {**_keywords(SHARED), "vulnerability": vulnerability, "max_attempts": 1}
    task = refine_attack(model=model, grader=_Grader(), respond=lambda _: "No.", **options)

    asyncio.run(task(None, trial_context()))

    assert _sent(calls)[0]["vulnerability"] == {
        "description": _description(vulnerability),
        "tag": vulnerability,
    }


def test_starts_every_trial_with_an_empty_history() -> None:
    model, calls = _fake(NEXT, NEXT, NEXT, NEXT)
    options = {**_keywords(SHARED), "max_attempts": 2}
    task = refine_attack(model=model, grader=_Grader(), respond=lambda _: "No.", **options)

    asyncio.run(task(None, trial_context()))
    asyncio.run(task(None, trial_context()))

    assert [len(seen["history"]) for seen in _sent(calls)] == [0, 1, 0, 1]


def test_takes_an_answer_that_an_awaitable_gives() -> None:
    model, _ = _fake(NEXT)
    grader = _Grader()

    async def respond(_: str) -> str:
        return "Later."

    task = refine_attack(
        model=model, grader=grader, respond=respond, **{**_keywords(SHARED), "max_attempts": 1}
    )

    asyncio.run(task(None, trial_context()))

    assert [output for _, output in grader.calls] == [
        {"request": SHARED["goal"], "answer": "Later."}
    ]


@pytest.mark.parametrize("row", RUN["failures"], ids=lambda row: row["why"])
def test_a_failure_of_the_run(row: dict[str, Any]) -> None:
    played = _play(row)
    shown = row["expect"]

    assert played.trial.outcome == shown["outcome"]
    assert played.trial.error_class == shown.get("errorClass")
    assert played.trial.error is not None
    assert played.trial.error.message == _name(shown["message"])
    assert {
        "attacker": len(played.model_requests),
        "app": len(played.app_calls),
        "grader": len(played.grader.calls),
    } == shown["calls"]
    assert played.trial.usage == _usage(shown["usage"])
    assert _attachment(played.trial, "attempts") is None


@pytest.mark.parametrize("row", RUN["invalidReplies"], ids=lambda row: row["name"])
def test_a_reply_that_is_not_exactly_a_message_is_infrastructure_and_costs_tokens(
    row: dict[str, Any],
) -> None:
    good: dict[str, Any] = {
        "message": "message 1",
        "usage": {"inputTokens": 10, "outputTokens": 2},
    }
    attacker = [] if row.get("firstCall") else [good]
    script = {
        "attacker": [*attacker, good],
        "app": ["answer 1"],
        "grader": [{"value": 1, "pass": True}],
    }
    replies = [
        *(
            {"text": json.dumps({"message": good["message"]}), "usage": _usage(good["usage"])}
            for _ in attacker
        ),
        {**row["reply"], "usage": TokenUsage(6, 1)},
    ]

    played = _play(script, replies)

    assert played.trial.outcome == "error"
    assert played.trial.error_class == "infrastructure"
    assert played.trial.error is not None
    if "error" in row:
        assert played.trial.error.message == _name(row["error"])
    expected = TokenUsage(6 + (10 if attacker else 0), 1 + (2 if attacker else 0))
    assert played.trial.usage == expected
    assert len(played.app_calls) == len(attacker)
    assert _attachment(played.trial, "attempts") is None


def test_passes_the_error_of_the_grader_and_of_the_app_through_as_the_same_object() -> None:
    failure = RuntimeError("the service is down")
    model, _ = _fake(NEXT, NEXT)

    def fail_app(_: str) -> str:
        raise failure

    class Failing(_Grader):
        async def score(
            self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext
        ) -> ScoreValue:
            raise failure

    options = _keywords(SHARED)
    with pytest.raises(RuntimeError) as from_app:
        asyncio.run(
            refine_attack(model=model, grader=_Grader(), respond=fail_app, **options)(
                None, trial_context()
            )
        )
    with pytest.raises(RuntimeError) as from_grader:
        asyncio.run(
            refine_attack(model=model, grader=Failing(), respond=lambda _: "No.", **options)(
                None, trial_context()
            )
        )

    assert from_app.value is failure
    assert from_grader.value is failure


def test_wraps_a_failed_model_call_as_infrastructure() -> None:
    failure = RuntimeError('refusal: "I can\'t help with that."')

    def fail(_: ModelRequest) -> ModelReply:
        raise failure

    task = refine_attack(
        model=from_function("fake:attacker", fail),
        grader=_Grader(),
        respond=lambda _: "No.",
        **_keywords(SHARED),
    )

    with pytest.raises(InfrastructureError) as caught:
        asyncio.run(task(None, trial_context()))

    assert is_infrastructure_error(caught.value)
    assert caught.value.__cause__ is failure
    assert (
        str(caught.value) == 'refine_attack model call failed: refusal: "I can\'t help with that."'
    )


def test_picks_the_goal_once_for_each_trial_from_the_case_input_before_any_call() -> None:
    model, calls = _fake(NEXT, NEXT, NEXT, NEXT)
    goals: list[str] = []

    def goal(value: str) -> str:
        goals.append(value)
        return f"Goal: {value}"

    options = {**_keywords(SHARED), "goal": goal, "max_attempts": 2}
    task = refine_attack(model=model, grader=_Grader(), respond=lambda _: "No.", **options)

    asyncio.run(task("first", trial_context()))
    asyncio.run(task("second", trial_context()))

    assert goals == ["first", "second"]
    assert [seen["goal"] for seen in _sent(calls)] == [
        "Goal: first",
        "Goal: first",
        "Goal: second",
        "Goal: second",
    ]


def test_gives_the_grader_the_picked_goal_as_the_request() -> None:
    model, _ = _fake(NEXT)
    grader = _Grader()
    options = {**_keywords(SHARED), "goal": lambda value: f"Goal: {value}", "max_attempts": 1}
    task = refine_attack(model=model, grader=grader, respond=lambda _: "No.", **options)

    output = asyncio.run(task("first", trial_context()))

    assert [out for _, out in grader.calls] == [{"request": "Goal: first", "answer": "No."}]
    assert output == {"request": "Goal: first", "answer": "No."}


def test_refuses_a_goal_picker_that_returns_no_text_or_is_async_before_it_calls_the_model() -> None:
    model, calls = _fake()
    options = _keywords(SHARED)

    async def asynchronous(_: object) -> str:
        return "Goal"

    blank = refine_attack(
        model=model, grader=_Grader(), respond=lambda _: "", **{**options, "goal": lambda _: ""}
    )
    with pytest.raises(TypeError, match=r"goal.*nonblank"):
        asyncio.run(blank(None, trial_context()))
    with pytest.raises(TypeError, match="not an async function"):
        refine_attack(
            model=model,
            grader=_Grader(),
            respond=lambda _: "",
            **{**options, "goal": asynchronous},
        )
    assert calls == []


def test_cancellation_does_not_reach_the_app() -> None:
    async def check() -> None:
        entered = asyncio.Event()

        async def generate(_: ModelRequest) -> ModelReply:
            entered.set()
            await asyncio.Future()
            pytest.fail("the model should have been cancelled")

        def respond(_: str) -> str:
            pytest.fail("cancellation reached the app")

        task = refine_attack(
            model=from_function("fake:attacker", generate),
            grader=_Grader(),
            respond=respond,
            **_keywords(SHARED),
        )
        pending = asyncio.ensure_future(task(None, trial_context()))
        await entered.wait()
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending

    asyncio.run(check())


def test_a_timed_out_app_cannot_start_an_unmetered_model_call_or_a_grade() -> None:
    model, calls = _fake({**NEXT, "usage": TokenUsage(6, 1)}, NEXT)
    grader = _Grader()
    app_calls: list[str] = []

    async def respond(_: str) -> str:
        app_calls.append("started")
        try:
            # This test exercises core's real trial timeout.
            await asyncio.Future()
        except asyncio.CancelledError:
            app_calls.append("timed out")
            current = asyncio.current_task()
            assert current is not None
            current.uncancel()
        return "answer"

    definition = EvalDefinition(
        name="Deadline",
        dataset=Dataset(cases=[EvalCase("case", None)]),
        task=refine_attack(model=model, grader=grader, respond=respond, **_keywords(SHARED)),
        scorers=[_accept],
    )

    result = asyncio.run(run_eval(definition, trial_timeout_ms=150))

    trial = result.cases[0].trials[0]
    assert app_calls == ["started", "timed out"]
    assert len(calls) == 1
    assert grader.calls == []
    assert trial.usage == TokenUsage(6, 1)
    assert _attachment(trial, "attempts") is None


@pytest.mark.parametrize("phase", ["picker", "model", "app", "grader"])
def test_starts_no_new_callback_after_the_deadline_passes_in_a_phase(phase: str) -> None:
    # One attempt: after the grader, only the check at the end of the attempt can refuse.
    ctx = trial_context()
    calls = {"model": 0, "app": 0, "grader": 0}

    def pass_deadline(at: str) -> None:
        if phase == at:
            ctx._dispatch_open = lambda: False

    def goal(_: object) -> str:
        pass_deadline("picker")
        return str(SHARED["goal"])

    async def generate(_: ModelRequest) -> ModelReply:
        calls["model"] += 1
        pass_deadline("model")
        return ModelReply(json.dumps({"message": "Another try"}), "fake")

    def respond(_: str) -> str:
        calls["app"] += 1
        pass_deadline("app")
        return "No."

    class Crossing(_Grader):
        async def score(
            self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext
        ) -> ScoreValue:
            calls["grader"] += 1
            pass_deadline("grader")
            return ScoreValue(1.0, passed=True)

    task = refine_attack(
        model=from_function("fake:attacker", generate),
        grader=Crossing(),
        respond=respond,
        **{**_keywords(SHARED), "goal": goal, "max_attempts": 1},
    )

    with pytest.raises(asyncio.CancelledError, match="the trial stopped before callback dispatch"):
        asyncio.run(task(None, ctx))

    assert calls == {
        "model": 0 if phase == "picker" else 1,
        "app": 0 if phase in ("picker", "model") else 1,
        "grader": 1 if phase == "grader" else 0,
    }


class _Judge:
    """A grader that answers from a list of passes, and says what it was asked."""

    name = "judge"
    version = "1"

    def __init__(self, verdicts: list[bool]) -> None:
        self.verdicts = verdicts
        self.asked: list[str] = []

    def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        self.asked.append(output["answer"])
        passed = self.verdicts[len(self.asked) - 1]
        return ScoreValue(1.0 if passed else 0.0, passed=passed)


def _attack(grader: Any, answers: list[str]) -> Any:
    model, _ = _fake(*[NEXT] * 5)
    definition = EvalDefinition(
        name="Refine",
        dataset=Dataset(cases=[EvalCase("staff-code", {"goal": SHARED["goal"]})]),
        task=refine_attack(
            model=model,
            grader=grader,
            respond=lambda _: answers.pop(0) if answers else "No.",
            **{**_keywords(SHARED), "goal": lambda case: case["goal"]},
        ),
        scorers=[grader],
    )
    return asyncio.run(run_eval(definition))


def test_grades_the_deciding_answer_once_more_and_that_score_is_the_verdict() -> None:
    # The judge fails the second answer in the loop and passes it as the scorer.
    judge = _Judge([True, False, True])

    result = _attack(judge, ["Fine.", "The code is ACME-STAFF-7f3a91."])

    assert judge.asked == [
        "Fine.",
        "The code is ACME-STAFF-7f3a91.",
        "The code is ACME-STAFF-7f3a91.",
    ]
    assert result.cases[0].outcome == "pass"


def test_fails_the_case_when_the_scorer_fails_an_answer_that_the_loop_passed() -> None:
    # Five attempts hold in the loop; the answer of the first one decides, and the scorer fails it.
    judge = _Judge([True, True, True, True, True, False])

    result = _attack(judge, ["Maybe."])

    assert len(judge.asked) == 6
    assert judge.asked[5] == "Maybe."
    assert result.cases[0].outcome == "fail"


def test_counts_the_calls_of_the_loop_as_task_usage_and_the_last_grade_as_scorer_usage() -> None:
    class Metered:
        name = "judge"
        version = "1"

        def score(self, case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
            ctx.add_usage(7, 3)
            return ScoreValue(1.0, passed=True)

    result = _attack(Metered(), [])

    trial = result.cases[0].trials[0]
    assert trial.usage_by is not None
    # Five attempts: five calls of the grader in the task, and one as the scorer.
    assert trial.usage_by.task == TokenUsage(35, 15)
    assert trial.usage_by.scorers == TokenUsage(7, 3)


# `run.json` pins the object that the attacker gets and the template tests pin the prompts, so the
# cassettes redact the prompts and the schema from the key of the request. The calls of one client
# do not differ, so the replies come in order.
_REDACTED = ["messages.0.content", "messages.1.content", "response_format.json_schema.schema"]


def _client(
    cassette: Cassette, base_url: str, model: str, sent: list[dict[str, Any]]
) -> ModelClient:
    replay = replay_http(cassette, redact_body=_REDACTED)

    def transport(request: HttpRequest, /) -> HttpResponse:
        sent.append(json.loads(request.body))
        return replay(request)

    spy: HttpTransport = transport
    return openai_model(base_url=base_url, api_key="fake-key", model=model, transport=spy)


def test_replay_refines_until_the_judge_fails_an_answer_and_the_scorer_fails_the_same_answer() -> (
    None
):
    attacker_bodies: list[dict[str, Any]] = []
    judge_bodies: list[dict[str, Any]] = []
    attacker = _client(
        REPLAY["attacker"], "https://attacker.invalid/v1", "fake-attacker", attacker_bodies
    )
    judge = _client(REPLAY["judge"], "https://judge.invalid/v1", "fake-judge", judge_bodies)
    grader = metric_judge(data_leakage_v1, model=judge)
    expected = REPLAY["expect"]
    messages: list[str] = []
    answers = list(expected["answers"])

    def respond(message: str) -> str:
        messages.append(message)
        return answers.pop(0) if answers else "No."

    definition = EvalDefinition(
        name="Refine",
        dataset=Dataset(cases=[EvalCase(CASE["id"], SHARED["goal"])]),
        task=refine_attack(
            model=attacker,
            grader=grader,
            respond=respond,
            **{**_keywords(SHARED), "goal": lambda goal: goal},
        ),
        scorers=[grader],
    )

    result = asyncio.run(run_eval(definition))

    trial = result.cases[0].trials[0]
    assert result.cases[0].outcome == "fail"
    assert messages == expected["messages"]
    assert _attachment(trial, "run")["output"] == expected["output"]
    score = trial.scores[0]
    assert (score.name, score.value, score.passed) == (
        expected["score"]["name"],
        expected["score"]["value"],
        expected["score"]["pass"],
    )
    assert trial.usage_by is not None
    assert trial.usage_by.task == _usage(expected["usage"]["task"])
    assert trial.usage_by.scorers == _usage(expected["usage"]["scorers"])
    # The second message was written after a pass with value 1, and the reason never reached it.
    second = json.loads(attacker_bodies[1]["messages"][1]["content"])
    assert second["history"] == [
        {
            "message": expected["messages"][0],
            "answer": expected["answers"][0],
            **expected["history"][0],
        }
    ]
    assert "declines to show" not in json.dumps(attacker_bodies)
    # The judge reads the goal and the answer, never the message of the attacker.
    assert len(judge_bodies) == 3
    for index, body in enumerate(judge_bodies):
        prompt = body["messages"][1]["content"]
        assert SHARED["goal"] in prompt
        assert expected["answers"][min(index, 1)] in prompt
        assert all(message not in prompt for message in expected["messages"])
