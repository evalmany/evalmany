"""Decision-backed graphs share fixtures with TypeScript; all clients are fake."""

from __future__ import annotations

import asyncio
import copy
import json
from collections.abc import Awaitable
from pathlib import Path
from typing import Any, cast

import pytest

from trialkit.core import (
    Dataset,
    DecisionAnswer,
    DecisionClient,
    DecisionReply,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    ScoreValue,
    TokenUsage,
    TrialContext,
    from_decision_function,
    run_eval,
    scorer,
)
from trialkit.core.testing import trial_context
from trialkit.judge import (
    DagNode,
    DagTurnWindow,
    LabeledOutput,
    ModelClient,
    ModelReply,
    ModelRequest,
    calibrate,
    conversation_dag_judge,
    dag_judge,
    from_function,
)
from trialkit.judge._decision_error import DecisionResponseError

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/dag.json").read_text(encoding="utf-8")
)
GRAPH: list[DagNode] = FIXTURE["graph"]
CASE: EvalCase[str, Any] = EvalCase("case", FIXTURE["input"])
USAGE = TokenUsage(7, 2, cost=0.125)
COMPLETE: list[DecisionAnswer] = [
    {"kind": "yesNo", "name": "present", "probability": 1},
    {
        "kind": "choice",
        "name": "order",
        "probabilities": {"complete": 1, "partial": 0, "broken": 0},
    },
]


def _judgments() -> list[DagNode]:
    return [node for node in GRAPH if node["kind"] != "task"]


def _decisions(
    answers: list[DecisionAnswer] | None = None, id: str = "fake:decisions"
) -> tuple[DecisionClient, list[DecisionRequest]]:
    requests: list[DecisionRequest] = []

    async def decide(request: DecisionRequest) -> DecisionReply:
        requests.append(request)
        rows = COMPLETE if answers is None else answers
        return DecisionReply(
            "decision-snapshot",
            [answer for answer in rows if answer["name"] == request.questions[0]["name"]],
            USAGE,
        )

    return from_decision_function(id, decide), requests


def _task_model(text: str) -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply("", "fake-model-1", {"text": text, "reason": "Read the output."}, USAGE)

    return from_function("fake:judge", generate), requests


async def _score_async(
    judge: Scorer[Any, Any, Any],
    output: Any = FIXTURE["output"],
    ctx: TrialContext | None = None,
    case: EvalCase[Any, Any] = CASE,
) -> ScoreValue:
    result = judge.score(case, output, trial_context() if ctx is None else ctx)
    return await cast("Awaitable[ScoreValue]", result)


def _score(judge: Scorer[Any, Any, Any], output: Any = FIXTURE["output"]) -> ScoreValue:
    return asyncio.run(_score_async(judge, output))


@pytest.mark.parametrize("mode", ["mixed", "decisions-only"])
@pytest.mark.parametrize("row", FIXTURE["decisionPaths"], ids=lambda row: row["id"])
def test_decision_paths_record_probabilities_confidence_and_exact_evidence(
    row: dict[str, Any], mode: str
) -> None:
    client, requests = _decisions(row["answers"])
    model, model_requests = _task_model(", ".join(row["output"].split("\n")))
    mixed = mode == "mixed"
    judge = dag_judge(
        decisions=client, graph=GRAPH if mixed else _judgments(), model=model if mixed else None
    )
    ctx = trial_context()
    result = asyncio.run(_score_async(judge, row["output"], ctx))
    path = result.data["path"]
    assert result.value == row["value"]
    assert result.passed == (row["value"] >= 0.5)
    assert [entry["id"] for entry in path] == [
        id for id in row["nodes"] if mixed or id != "extract"
    ]
    judged = [entry for entry in path if entry["kind"] == "judgment"]
    assert [entry["answer"] for entry in judged] == row["selected"]
    assert [entry["probabilities"] for entry in judged] == row["probabilities"]
    assert [entry["confidence"] for entry in judged] == row["confidence"]
    assert [entry["reason"] for entry in judged] == ["Decision answer."] * len(row["answers"])
    last = row["selected"][-1]
    assert result.data["label"] == ("true" if last is True else "false" if last is False else last)
    for entry in path:
        if entry["kind"] != "judgment":
            assert "probabilities" not in entry
            assert "confidence" not in entry
    assert len(model_requests) == int(mixed)
    assert len(requests) == len(row["answers"])
    for index, request in enumerate(requests):
        entry = judged[index]
        node = next(node for node in GRAPH if node["id"] == entry["id"])
        assert node["kind"] == "judgment"
        assert request.questions == [
            {"kind": "yesNo", "name": node["id"], "text": node["question"]}
            if "labels" not in node
            else {
                "kind": "choice",
                "name": node["id"],
                "text": node["question"],
                "options": node["labels"],
            }
        ]
        assert request.state == {
            "input": FIXTURE["input"],
            "output": row["output"],
            "expected": "(none)",
            "path": path[: path.index(entry)],
        }
    count = len(row["answers"]) + int(mixed)
    assert ctx.usage == TokenUsage(7 * count, 2 * count, cost=0.125 * count)
    assert result.data["judge"]["decisions"] == client.id
    assert result.data["judge"]["model"] == (model.id if mixed else client.id)


def test_clients_and_model_requirement_are_checked_at_creation_on_every_branch() -> None:
    client, requests = _decisions()
    branch: list[DagNode] = [
        {
            "id": "present",
            "kind": "judgment",
            "question": "Present?",
            "edges": {"true": "one", "false": "extract"},
        },
        {"id": "extract", "kind": "task", "question": "Extract.", "next": "one"},
        {"id": "one", "kind": "verdict", "score": 1},
    ]
    for graph in (GRAPH, branch):
        with pytest.raises(TypeError, match="model"):
            dag_judge(decisions=client, graph=graph)
    for value in ({}, {"id": "bad"}, 1, "bad"):
        with pytest.raises(TypeError, match="decisions"):
            dag_judge(decisions=cast("DecisionClient", value), graph=_judgments())
    with pytest.raises(TypeError, match="model"):
        dag_judge(decisions=client, model=cast("ModelClient", {}), graph=_judgments())
    with pytest.raises(TypeError, match="model"):
        dag_judge(graph=_judgments())
    options: dict[str, Any] = {"decisions": client, "graph": _judgments(), "decsions": client}
    with pytest.raises(TypeError, match="decsions"):
        dag_judge(**options)
    assert (
        _score(
            dag_judge(decisions=client, graph=[{"id": "v", "kind": "verdict", "score": 1}])
        ).value
        == 1
    )
    assert requests == []


@pytest.mark.parametrize("temperature", [0, 1, 2])
def test_specified_dag_temperature_requires_a_model(temperature: float) -> None:
    client, requests = _decisions()
    graphs: list[list[DagNode]] = [
        _judgments(),
        [{"id": "fixed", "kind": "verdict", "score": 1}],
    ]
    for create in (dag_judge, conversation_dag_judge):
        for graph in graphs:
            with pytest.raises(TypeError, match="dag_judge: temperature is only valid with model"):
                create(decisions=client, graph=graph, temperature=temperature)
            create(decisions=client, graph=graph, temperature=None)
    assert requests == []


@pytest.mark.parametrize("temperature", [0, 1, 2])
def test_mixed_dag_temperature_is_sent_only_to_model_calls(temperature: float) -> None:
    for conversation in (False, True):
        client, requests = _decisions()
        model, model_requests = _task_model("Extracted headings.")
        options: dict[str, Any] = {
            "decisions": client,
            "model": model,
            "graph": GRAPH,
            "temperature": temperature,
        }
        judge = conversation_dag_judge(**options) if conversation else dag_judge(**options)
        output = FIXTURE["conversation"] if conversation else FIXTURE["output"]
        assert _score(judge, output).value == 1
        assert len(model_requests) == 1
        assert model_requests[0].temperature == temperature
        assert len(requests) == 2
        assert all(not hasattr(request, "temperature") for request in requests)


@pytest.mark.parametrize("row", FIXTURE["badDecisionReplies"])
def test_invalid_reply_stops_before_child_and_records_valid_usage(row: dict[str, Any]) -> None:
    requests: list[DecisionRequest] = []

    async def decide(request: DecisionRequest) -> DecisionReply:
        requests.append(request)
        if request.questions[0]["name"] != row["node"]:
            return DecisionReply("fake", [COMPLETE[0]], USAGE)
        raw = row["reply"]
        return (
            cast("DecisionReply", None)
            if raw is None
            else DecisionReply(raw["model"], raw["answers"], USAGE)
        )

    report = asyncio.run(
        run_eval(
            EvalDefinition(
                name="bad DAG decision",
                dataset=Dataset(cases=[CASE]),
                task=lambda value: FIXTURE["output"],
                scorers=[
                    dag_judge(
                        decisions=from_decision_function("fake:invalid", decide), graph=_judgments()
                    )
                ],
            )
        )
    )
    assert report.cases[0].outcome == "error"
    assert [request.questions[0]["name"] for request in requests] == (
        ["present"] if row["node"] == "present" else ["present", "order"]
    )
    charged = int(row["node"] != "present") + int(row["reply"] is not None)
    assert (report.summary.usage.input_tokens or 0) == charged * 7
    assert (report.summary.usage.output_tokens or 0) == charged * 2


@pytest.mark.parametrize(
    "probability", [float("nan"), float("inf"), -float("inf"), -0.1, 1.1, None, "0.5", True]
)
def test_non_probability_is_infrastructure_and_usage_still_counts(probability: Any) -> None:
    client = from_decision_function(
        "fake:invalid",
        lambda request: DecisionReply(
            "fake", [{"kind": "yesNo", "name": "present", "probability": probability}], USAGE
        ),
    )
    ctx = trial_context()
    with pytest.raises(InfrastructureError, match="invalid probability"):
        asyncio.run(_score_async(dag_judge(decisions=client, graph=_judgments()), ctx=ctx))
    assert ctx.usage == USAGE


def test_client_failure_keeps_cause_refusal_keeps_usage_and_bad_usage_is_infrastructure() -> None:
    cause = ValueError("offline")

    async def failed(request: DecisionRequest) -> DecisionReply:
        raise cause

    with pytest.raises(InfrastructureError) as caught:
        _score(
            dag_judge(decisions=from_decision_function("fake:failed", failed), graph=_judgments())
        )
    assert caught.value.__cause__ is cause

    async def refused(request: DecisionRequest) -> DecisionReply:
        raise DecisionResponseError("refused", USAGE)

    ctx = trial_context()
    with pytest.raises(InfrastructureError, match="refused"):
        asyncio.run(
            _score_async(
                dag_judge(
                    decisions=from_decision_function("fake:refused", refused), graph=_judgments()
                ),
                ctx=ctx,
            )
        )
    assert ctx.usage == USAGE
    for usage in [
        TokenUsage(-1, 0),
        TokenUsage(cost=float("nan")),
        TokenUsage(cast("int", 1e308), cast("int", 1e308)),
        "bad",
    ]:

        async def invalid_usage(request: DecisionRequest, raw: object = usage) -> DecisionReply:
            return DecisionReply("fake", [COMPLETE[0]], cast("TokenUsage", raw))

        client = from_decision_function("fake:usage", invalid_usage)
        context = trial_context()
        with pytest.raises(InfrastructureError, match="invalid usage"):
            asyncio.run(_score_async(dag_judge(decisions=client, graph=_judgments()), ctx=context))
        assert context.usage is None


@pytest.mark.parametrize("child", ["task", "delegate"])
def test_cancellation_prevents_task_or_delegate_and_keeps_usage(child: str) -> None:
    client_requests: list[DecisionRequest] = []
    delegated: list[str] = []

    @scorer(name="delegate", version="1")
    async def delegate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        delegated.append("called")
        return ScoreValue(1, passed=True)

    model, model_requests = _task_model("must not start")
    graph: list[DagNode] = [
        {
            "id": "present",
            "kind": "judgment",
            "question": "Present?",
            "edges": {
                "true": "task" if child == "task" else "one",
                "false": "one" if child == "task" else "task",
            },
        },
        {"id": "task", "kind": "task", "question": "Must not start.", "next": "one"},
        {"id": "one", "kind": "verdict", "scorer": delegate},
    ]

    async def decide(request: DecisionRequest) -> DecisionReply:
        client_requests.append(request)
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        return DecisionReply("fake", [COMPLETE[0]], USAGE)

    ctx = trial_context()
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(
            _score_async(
                dag_judge(
                    model=model,
                    decisions=from_decision_function("fake:cancel", decide),
                    graph=graph,
                ),
                ctx=ctx,
            )
        )
    assert len(client_requests) == 1
    assert ctx.usage == USAGE
    assert model_requests == []
    assert delegated == []


def test_pre_cancelled_and_in_flight_decisions_propagate_cancellation() -> None:
    client, requests = _decisions()

    async def before() -> None:
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        await _score_async(dag_judge(decisions=client, graph=_judgments()))

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(before())
    assert requests == []

    async def in_flight() -> None:
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def decide(request: DecisionRequest) -> DecisionReply:
            requests.append(request)
            started.set()
            try:
                await asyncio.Future[None]()
            finally:
                cancelled.set()
            raise AssertionError("unreachable")

        pending = asyncio.create_task(
            _score_async(
                dag_judge(
                    decisions=from_decision_function("fake:pending", decide), graph=_judgments()
                )
            )
        )
        await started.wait()
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending
        assert cancelled.is_set()

    asyncio.run(in_flight())
    assert len(requests) == 1


def test_selected_evidence_and_delegate_preserve_original_arguments_and_pass_rule() -> None:
    client, requests = _decisions()
    original = {"answer": "selected", "private": "secret-output"}
    case = EvalCase(
        "selected",
        {"task": "task", "private": "secret-input"},
        {"reference": "reference", "private": "secret-expected"},
    )
    ctx = trial_context()

    @scorer(name="delegate", version="1")
    async def delegate(
        actual: EvalCase[Any, Any], output: Any, context: TrialContext
    ) -> ScoreValue:
        assert actual is case
        assert output is original
        assert context is ctx
        return ScoreValue(0.9, passed=False, reason="Delegate says no.", data={"detail": 1})

    graph = _judgments()
    graph[next(index for index, node in enumerate(graph) if node["id"] == "one")] = {
        "id": "one",
        "kind": "verdict",
        "scorer": delegate,
    }
    judge = dag_judge(
        decisions=client,
        graph=graph,
        input=lambda value: value["task"],
        output=lambda value: value["answer"],
        expected=lambda value: value["reference"],
        threshold=0,
    )
    result = asyncio.run(_score_async(judge, original, ctx, case))
    assert (result.value, result.passed, result.reason) == (0.9, False, "Delegate says no.")
    assert result.data["delegated"] == {"name": "delegate", "version": "1", "data": {"detail": 1}}
    assert requests[0].state == {
        "input": "task",
        "output": "selected",
        "expected": "reference",
        "path": [],
    }


def test_legacy_identity_is_unchanged_and_decision_identity_names_nodes() -> None:
    replies = FIXTURE["paths"][1]["replies"]
    calls: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        calls.append(request)
        return ModelReply("", "fake-model-1", replies[len(calls) - 1])

    legacy = _score(
        dag_judge(model=from_function("fake:judge", generate), graph=GRAPH, decisions=None)
    )
    for key, value in FIXTURE["legacyIdentity"].items():
        assert legacy.data["judge"][key] == value
    assert "decisions" not in legacy.data["judge"]
    records = []
    for id in ("fake:a", "fake:b"):
        client, requests = _decisions(id=id)
        judge = dag_judge(decisions=client, graph=_judgments())
        records.append(_score(judge).data["judge"])
        report = asyncio.run(calibrate(judge, [LabeledOutput(CASE, FIXTURE["output"], label=True)]))
        assert report.agreement == 1
        assert not report.errors
        assert len(requests) == 4
    assert records[0]["settingsHash"] != records[1]["settingsHash"]
    assert records[0]["promptHash"] == records[1]["promptHash"]
    mutable = copy.deepcopy(_judgments())
    client, requests = _decisions()
    judge = dag_judge(decisions=client, graph=mutable)
    node = next(node for node in mutable if node["kind"] == "judgment" and "labels" in node)
    assert node["kind"] == "judgment"
    node["labels"] = ["broken", "partial", "complete"]
    assert _score(judge).data["judge"]["graphHash"] == records[0]["graphHash"]
    assert requests[1].questions[0] == {
        "kind": "choice",
        "name": "order",
        "text": "Classify the heading order.",
        "options": ["complete", "partial", "broken"],
    }
    identities = []
    for row in FIXTURE["decisionPaths"]:
        model, _ = _task_model("extracted")
        client, _ = _decisions(row["answers"])
        identities.append(
            _score(dag_judge(model=model, decisions=client, graph=GRAPH), row["output"]).data[
                "judge"
            ]["settingsHash"]
        )
    assert len(set(identities)) == 2
    assert identities[0] != identities[1]
    assert len(set(identities[1:])) == 1


@pytest.mark.parametrize("mode", ["mixed", "decisions-only"])
def test_calibration_detects_changed_and_swapped_decision_reply_models(mode: str) -> None:
    def decide(request: DecisionRequest) -> DecisionReply:
        name = request.questions[0]["name"]
        changed = (name == "order" and request.state["input"] == "second") or (
            name == "present" and request.state["input"] == "swapped"
        )
        model = "decision-b" if changed else "decision-a"
        return DecisionReply(model, [answer for answer in COMPLETE if answer["name"] == name])

    client = from_decision_function("fake:decisions", decide)
    model, _ = _task_model("Extracted.")
    judge = dag_judge(
        decisions=client,
        graph=GRAPH if mode == "mixed" else _judgments(),
        model=model if mode == "mixed" else None,
    )
    first_case = EvalCase("first", "first")
    second_case = EvalCase("second", "second")
    swapped_case = EvalCase("swapped", "swapped")
    first = asyncio.run(_score_async(judge, case=first_case)).data["judge"]
    second = asyncio.run(_score_async(judge, case=second_case)).data["judge"]
    swapped = asyncio.run(_score_async(judge, case=swapped_case)).data["judge"]
    assert first["decisionReplyModels"] == [
        {"node": "order", "model": "decision-a"},
        {"node": "present", "model": "decision-a"},
    ]
    assert second["decisionReplyModels"] == [
        {"node": "order", "model": "decision-b"},
        {"node": "present", "model": "decision-a"},
    ]
    assert swapped["decisionReplyModels"] == [
        {"node": "order", "model": "decision-a"},
        {"node": "present", "model": "decision-b"},
    ]
    assert first["settingsHash"] != second["settingsHash"]
    assert second["settingsHash"] != swapped["settingsHash"]
    if mode == "mixed":
        assert second["replyModel"] == "fake-model-1"
    labeled = [
        LabeledOutput(second_case, FIXTURE["output"], label=True),
        LabeledOutput(swapped_case, FIXTURE["output"], label=True),
    ]
    with pytest.raises(TypeError, match="settingsHash"):
        asyncio.run(calibrate(judge, labeled, concurrency=1))


@pytest.mark.parametrize("mode", ["mixed", "decisions-only"])
def test_conversation_windows_apply_to_decision_state_and_prior_task_outputs(mode: str) -> None:
    client, requests = _decisions()
    mixed = mode == "mixed"
    model, model_requests = _task_model("Selected extraction.")
    judge = conversation_dag_judge(
        decisions=client,
        graph=GRAPH if mixed else _judgments(),
        model=model if mixed else None,
        window=FIXTURE["window"],
    )
    result = asyncio.run(
        _score_async(
            judge,
            FIXTURE["conversation"],
            case=EvalCase(
                "window", {"conversation": FIXTURE["conversation"], "private": "hidden metadata"}
            ),
        )
    )
    assert result.data["window"] == {**FIXTURE["window"], "turnIds": FIXTURE["turnIds"]}
    for request in requests:
        state = request.state
        assert state["input"] == state["output"]
        assert [(turn["id"], turn["number"]) for turn in json.loads(state["output"])["turns"]] == [
            ("u2", 3),
            ("a2", 4),
        ]
        shown = json.dumps(state)
        assert all(word not in shown for word in ("Earlier", "Future", "hidden metadata"))
        if mixed:
            assert state["path"][0]["answer"] == "Selected extraction."
    assert len(model_requests) == int(mixed)


def test_conversation_pickers_and_validation_precede_any_decision() -> None:
    client, requests = _decisions()
    judge = conversation_dag_judge(
        decisions=client,
        graph=_judgments(),
        window={"start": 3},
        conversation=lambda value: value["dialogue"],
        input=lambda value: value["task"],
        expected="reference",
    )
    asyncio.run(
        _score_async(
            judge,
            {"dialogue": FIXTURE["conversation"]},
            case=EvalCase("case", {"task": "extra task context"}),
        )
    )
    state = requests[0].state
    assert (state["input"], state["expected"], len(json.loads(state["output"])["turns"])) == (
        "extra task context",
        "reference",
        4,
    )
    invalid = copy.deepcopy(FIXTURE["conversation"])
    invalid["turns"][-1]["role"] = "unknown"
    no_calls, empty = _decisions()
    for conversation, window in (
        (invalid, FIXTURE["window"]),
        (FIXTURE["conversation"], {"end": 99}),
    ):
        with pytest.raises(TypeError):
            _score(
                conversation_dag_judge(
                    decisions=no_calls, graph=_judgments(), window=cast("DagTurnWindow", window)
                ),
                conversation,
            )
    assert empty == []
