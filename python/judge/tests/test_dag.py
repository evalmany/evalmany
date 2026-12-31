"""Decision graphs use shared fixtures and fake models only; no network or paid calls."""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
from collections import UserList
from collections.abc import Awaitable, Mapping, Sequence
from pathlib import Path
from typing import Any, cast

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    ScoreValue,
    TokenUsage,
    TrialContext,
    run_eval,
    scorer,
)
from evalmany.core._errors import to_error_info
from evalmany.core.util import canonical_json, sha256_hex
from evalmany.judge import (
    DagNode,
    LabeledOutput,
    ModelClient,
    ModelReply,
    ModelRequest,
    calibrate,
    conversation_dag_judge,
    dag_judge,
    from_function,
)
from python.judge.tests.support import score_judge

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/dag.json").read_text(encoding="utf-8"))
GRAPH: list[DagNode] = FIXTURE["graph"]
GOOD: dict[str, Any] = FIXTURE["paths"][1]
CASE: EvalCase[str, Any] = EvalCase("case", FIXTURE["input"])


def _script(rows: Sequence[Mapping[str, Any]]) -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake-model-1", json=dict(rows[len(requests) - 1]))

    return from_function("fake:judge", generate), requests


def _ctx() -> TrialContext:
    return TrialContext("case", 1, lambda *_: None)


async def _score_async(
    judge: Scorer[Any, Any, Any],
    output: Any = FIXTURE["output"],
    ctx: TrialContext | None = None,
    case: EvalCase[Any, Any] = CASE,
) -> ScoreValue:
    result = judge.score(case, output, ctx if ctx is not None else _ctx())
    return await cast("Awaitable[ScoreValue]", result)


def _score(judge: Scorer[Any, Any, Any], output: Any = FIXTURE["output"]) -> ScoreValue:
    return asyncio.run(_score_async(judge, output))


def _evidence(request: ModelRequest) -> dict[str, Any]:
    content = request.messages[1].content
    return cast(
        "dict[str, Any]",
        json.loads(content.split("<evidence>\n", 1)[1].rsplit("\n</evidence>", 1)[0]),
    )


def _heading_model() -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        shown = _evidence(request)
        row = next((item for item in FIXTURE["paths"] if item["output"] == shown["output"]), None)
        assert row is not None, "the prompt has no matching heading output"
        assert request.json_schema is not None
        index = row["calls"].index(request.json_schema["name"])
        return ModelReply(text="", model="fake-model-1", json=row["replies"][index])

    return from_function("fake:judge", generate), requests


def _binary(question: str = "Is it correct?") -> list[DagNode]:
    return [
        {
            "id": "q",
            "kind": "judgment",
            "question": question,
            "edges": {"true": "yes", "false": "no"},
        },
        {"id": "yes", "kind": "verdict", "score": 1},
        {"id": "no", "kind": "verdict", "score": 0},
    ]


def _chain(size: int) -> list[DagNode]:
    return [
        {"id": f"n{index}", "kind": "verdict", "score": 1}
        if index == size - 1
        else {"id": f"n{index}", "kind": "task", "question": "Extract.", "next": f"n{index + 1}"}
        for index in range(size)
    ]


@pytest.mark.parametrize("row", FIXTURE["paths"], ids=lambda row: row["id"])
def test_selected_path_records_questions_answers_reasons_and_strict_requests(
    row: dict[str, Any],
) -> None:
    model, requests = _heading_model()
    judge = dag_judge(model=model, graph=GRAPH)
    result = _score(judge, row["output"])
    assert len({item["output"] for item in FIXTURE["paths"]}) == len(FIXTURE["paths"])
    assert row["replies"][0]["text"] == ", ".join(row["output"].split("\n"))
    assert (judge.name, judge.version, result.value, result.passed) == (
        "dag",
        "dag@1:reply",
        row["value"],
        row["pass"],
    )
    assert [entry["id"] for entry in result.data["path"]] == row["nodes"]
    assert result.data["label"] == row["label"]
    for index, entry in enumerate(result.data["path"]):
        node = next(node for node in GRAPH if node["id"] == entry["id"])
        assert entry["question"] == (node["id"] if node["kind"] == "verdict" else node["question"])
        if index == len(row["replies"]):
            assert entry["answer"] == row["value"]
            assert entry["reason"] == f"Fixed score {canonical_json(row['value'])}."
        else:
            reply = row["replies"][index]
            answer_key = next(key for key in ("text", "pass", "label") if key in reply)
            assert entry["answer"] == reply[answer_key]
            assert entry["reason"] == reply["reason"]
        assert entry["reason"] in (result.reason or "")
    assert [request.json_schema["name"] for request in requests if request.json_schema] == row[
        "calls"
    ]
    for index, request in enumerate(requests):
        assert _evidence(request) == {
            "input": FIXTURE["input"],
            "output": row["output"],
            "expected": "(none)",
            "path": result.data["path"][:index],
        }
        assert request.temperature is None
        assert request.json_schema is not None
        assert request.json_schema["schema"]["additionalProperties"] is False
    identity = result.data["judge"]
    assert identity["model"] == model.id
    assert identity["template"] == "dag@1"
    assert identity["temperature"] is None
    assert identity["threshold"] == 0.5
    assert identity["graphHash"] == "sha256:" + sha256_hex(
        canonical_json(sorted(GRAPH, key=lambda node: node["id"]))
    )
    templates = [
        json.loads((ROOT / "spec" / name).read_text(encoding="utf-8"))
        for name in (
            "generation-templates/dag-task.v1.json",
            "judge-templates/dag-verdict.v1.json",
            "judge-templates/dag-choice.v1.json",
        )
    ]
    assert identity["templates"] == [
        {
            "template": f"{template['id']}@{template['version']}",
            "hash": "sha256:" + sha256_hex(canonical_json(template)),
        }
        for template in templates
    ]


@pytest.mark.parametrize("row", FIXTURE["badGraphs"], ids=lambda row: row["id"])
def test_bad_graph_is_refused_at_creation(row: dict[str, Any]) -> None:
    model, requests = _script([])
    with pytest.raises((TypeError, ValueError), match=row["error"]):
        dag_judge(model=model, graph=row["graph"])
    assert requests == []


@pytest.mark.parametrize("row", FIXTURE["badReplies"])
def test_strict_node_reply_stops_before_next_call(row: dict[str, Any]) -> None:
    prefix = (
        [] if row["node"] == "task" else GOOD["replies"][: 1 if row["node"] == "judgment" else 2]
    )
    model, requests = _script([*prefix, row["reply"]])
    with pytest.raises(InfrastructureError, match="reply unreadable"):
        _score(dag_judge(model=model, graph=GRAPH))
    assert len(requests) == len(prefix) + 1
    trial_model, trial_requests = _script([*prefix, row["reply"]])
    report = asyncio.run(
        run_eval(
            EvalDefinition(
                name="unreadable DAG reply",
                dataset=Dataset(cases=[CASE]),
                task=lambda value, ctx: FIXTURE["output"],
                scorers=[dag_judge(model=trial_model, graph=GRAPH)],
            )
        )
    )
    assert report.cases[0].outcome == "error"
    assert "reply unreadable" in (report.cases[0].reason or "")
    assert len(trial_requests) == len(prefix) + 1


def test_reads_one_json_fence_and_never_caches_calls() -> None:
    requests = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        row = GOOD["replies"][(len(requests) - 1) % 3]
        return ModelReply(text="\ufeff\n```json\n" + json.dumps(row) + "\n```", model="fake")

    judge = dag_judge(model=from_function("fake:judge", generate), graph=GRAPH)
    assert _score(judge).passed
    assert _score(judge).passed
    assert len(requests) == 6


@pytest.mark.parametrize(
    "text", ["not JSON", "```\n{}\n```", '{"reason":"r","text":"x"} trailing', "NaN"]
)
def test_refuses_malformed_task_text(text: str) -> None:
    model = from_function("fake:judge", lambda request: ModelReply(text=text, model="fake"))
    with pytest.raises(InfrastructureError, match="reply unreadable"):
        _score(dag_judge(model=model, graph=GRAPH))


@pytest.mark.parametrize("graph", ["x", b"x", bytearray(b"x")])
def test_graph_refuses_text_and_binary_sequences(graph: Any) -> None:
    model, requests = _script([])
    with pytest.raises(TypeError, match="graph must contain"):
        dag_judge(model=model, graph=graph)
    assert requests == []


def test_graph_accepts_non_text_sequences_beyond_lists_and_tuples() -> None:
    for graph in (tuple(GRAPH), UserList(GRAPH)):
        model, requests = _heading_model()
        result = _score(dag_judge(model=model, graph=graph))
        assert result.value == GOOD["value"]
        assert result.passed == GOOD["pass"]
        assert len(requests) == len(GOOD["calls"])


def test_longest_path_and_node_limits_accept_boundaries_and_shared_children() -> None:
    model, _ = _script([])
    dag_judge(model=model, graph=_chain(32))
    with pytest.raises(TypeError, match="depth"):
        dag_judge(model=model, graph=_chain(33))
    with pytest.raises(TypeError, match="128"):
        dag_judge(model=model, graph=_chain(129))
    graph: list[DagNode] = [
        {
            "id": "root",
            "kind": "judgment",
            "question": "Choose.",
            "labels": [f"label{i}" for i in range(127)],
            "edges": {f"label{i}": f"v{i}" for i in range(127)},
        }
    ]
    graph.extend({"id": f"v{i}", "kind": "verdict", "score": 1} for i in range(127))
    dag_judge(model=model, graph=graph)
    dag_judge(model=model, graph=GRAPH)


@pytest.mark.parametrize(
    "value", [float("nan"), float("inf"), -float("inf"), -0.1, 1.1, "1", None, True]
)
def test_threshold_and_score_refuse_nonunit_values(value: Any) -> None:
    model, _ = _script([])
    with pytest.raises((TypeError, ValueError), match="threshold"):
        dag_judge(model=model, graph=GRAPH, threshold=value)
    with pytest.raises((TypeError, ValueError)):
        dag_judge(model=model, graph=[{"id": "v", "kind": "verdict", "score": value}])


@pytest.mark.parametrize(
    ("option", "value"),
    [
        ("name", " "),
        ("model", {}),
        ("input", False),
        ("output", 1),
        ("expected", {}),
        ("temperature", float("nan")),
        ("decisions", {}),
        ("typo", True),
    ],
)
def test_options_are_validated_at_creation(option: str, value: Any) -> None:
    model, requests = _script([])
    options = {"model": model, "graph": GRAPH, option: value}
    with pytest.raises((TypeError, ValueError)):
        dag_judge(**options)
    assert requests == []


def test_pick_text_reference_temperature_threshold_and_private_expected() -> None:
    model, requests = _script([{"reason": "r", "pass": True}])
    judge = dag_judge(
        model=model,
        graph=_binary(),
        name="selected",
        input=lambda value: value["text"],
        output=lambda value: value["answer"],
        expected=lambda value: value["reference"],
        temperature=0,
        threshold=1,
    )
    result = asyncio.run(
        _score_async(
            judge,
            {"answer": "answer", "private": "secret-output"},
            case=EvalCase(
                "c",
                {"text": "input", "private": "secret-input"},
                {"reference": "reference", "private": "secret-reference"},
            ),
        )
    )
    assert judge.name == "selected"
    assert result.passed
    assert _evidence(requests[0]) == {
        "input": "input",
        "output": "answer",
        "expected": "reference",
        "path": [],
    }
    assert requests[0].temperature == 0
    fixed = dag_judge(
        model=model, graph=[{"id": "v", "kind": "verdict", "score": 0.5}], threshold=0.6
    )
    assert not _score(fixed).passed
    model2, requests2 = _script([{"reason": "r", "pass": True}])
    asyncio.run(
        _score_async(
            dag_judge(model=model2, graph=_binary()),
            {"z": 4, "a": 3},
            case=EvalCase("c", {"z": 2, "a": 1}, {"private": "secret"}),
        )
    )
    assert _evidence(requests2[0]) == {
        "input": '{"a":1,"z":2}',
        "output": '{"a":3,"z":4}',
        "expected": "(none)",
        "path": [],
    }
    model3, requests3 = _script([{"reason": "r", "pass": True}])
    _score(dag_judge(model=model3, graph=_binary(), expected="fixed"))
    assert _evidence(requests3[0])["expected"] == "fixed"


def test_bad_evidence_is_error_and_picker_exception_is_quality_failure() -> None:
    for option in ("input", "output", "expected"):
        model, requests = _script([])
        options: dict[str, Any] = {option: lambda value: None}
        judge = dag_judge(model=model, graph=_binary(), **options)
        result = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="bad evidence",
                    dataset=Dataset(cases=[EvalCase("c", "input", "reference")]),
                    task=lambda value, ctx: "output",
                    scorers=[judge],
                )
            )
        )
        assert result.cases[0].outcome == "error"
        assert requests == []

    def failed(value: Any) -> str:
        raise ValueError("bad answer")

    model, _ = _script([])
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="picker",
                dataset=Dataset(cases=[CASE]),
                task=lambda value, ctx: "output",
                scorers=[dag_judge(model=model, graph=_binary(), output=failed)],
            )
        )
    )
    assert result.cases[0].outcome == "fail"


def test_dag_uses_one_read_of_each_delegated_score_field() -> None:
    reads: dict[str, int] = {}

    class Reply(ScoreValue):
        def __getattribute__(self, name: str) -> Any:
            if name in {"value", "passed", "reason", "data"}:
                reads[name] = reads.get(name, 0) + 1
                if reads[name] > 1:
                    return {"value": 0, "passed": False, "reason": "stale", "data": None}[name]
            return super().__getattribute__(name)

    @scorer(name="delegate", version="1")
    def delegate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return Reply(1, passed=True, reason="graded", data={"source": "delegate"})

    model, sent = _script([])
    graph: list[DagNode] = [{"id": "leaf", "kind": "verdict", "scorer": delegate}]
    result = _score(dag_judge(model=model, graph=graph))
    [leaf] = result.data["path"]
    assert result.passed
    assert result.value == leaf["answer"] == 1
    assert result.reason == leaf["reason"] == "graded"
    assert result.data["delegated"]["data"] == {"source": "delegate"}
    assert reads == {"value": 1, "passed": 1, "reason": 1, "data": 1}
    assert sent == []


def test_model_errors_keep_cause_and_usage_counts_before_parsing() -> None:
    cause = ValueError("offline")

    def failed(request: ModelRequest) -> ModelReply:
        raise cause

    with pytest.raises(InfrastructureError) as caught:
        _score(dag_judge(model=from_function("fake:judge", failed), graph=GRAPH))
    assert caught.value.__cause__ is cause
    usage = TokenUsage(7, 2)
    calls = []

    def generate(request: ModelRequest) -> ModelReply:
        calls.append(request)
        return ModelReply(
            text="",
            model="fake",
            json=GOOD["replies"][0] if len(calls) == 1 else {"reason": "r", "pass": "bad"},
            usage=usage,
        )

    report = asyncio.run(
        run_eval(
            EvalDefinition(
                name="unreadable usage",
                dataset=Dataset(cases=[CASE]),
                task=lambda value, ctx: "output",
                scorers=[dag_judge(model=from_function("fake:judge", generate), graph=GRAPH)],
            )
        )
    )
    assert report.cases[0].outcome == "error"
    assert report.summary.usage.input_tokens == 14
    assert report.summary.usage.output_tokens == 4


def test_cancellation_stops_before_child_or_delegate() -> None:
    calls: list[ModelRequest] = []
    delegated: list[str] = []

    @scorer(name="not after cancellation", version="1")
    async def delegate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        delegated.append("called")
        return ScoreValue(1, passed=True)

    graph = _binary()
    graph[1] = {"id": "yes", "kind": "verdict", "scorer": delegate}

    async def generate(request: ModelRequest) -> ModelReply:
        calls.append(request)
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        return ModelReply(text="", model="fake", json={"reason": "r", "pass": True})

    with pytest.raises(asyncio.CancelledError):
        _score(dag_judge(model=from_function("fake:judge", generate), graph=graph))
    assert len(calls) == 1
    assert delegated == []


def test_delegates_original_arguments_preserves_score_and_snapshots_identity() -> None:
    model, requests = _script([])
    ctx = _ctx()
    output = {"answer": "a"}
    calls = []

    class Delegate:
        name = "delegate"
        version = "1"

        def score(self, case: EvalCase[Any, Any], raw: Any, context: TrialContext) -> ScoreValue:
            calls.append(raw)
            assert case is CASE
            assert raw is output
            assert context is ctx
            return ScoreValue(
                value=0.9,
                passed=False,
                reason="Delegate says no.",
                data={"judge": "not the graph", "detail": 4},
            )

    delegate = Delegate()
    judge = dag_judge(
        model=model, graph=[{"id": "v", "kind": "verdict", "scorer": delegate}], threshold=0
    )
    delegate.version = "changed"
    result = asyncio.run(_score_async(judge, output, ctx))
    assert (result.value, result.passed, result.reason) == (0.9, False, "Delegate says no.")
    assert result.data["delegated"] == {
        "name": "delegate",
        "version": "1",
        "data": {"judge": "not the graph", "detail": 4},
    }
    assert result.data["path"] == [
        {
            "id": "v",
            "kind": "verdict",
            "question": "v",
            "answer": 0.9,
            "reason": "Delegate says no.",
        }
    ]
    assert result.data["judge"]["template"] == "dag@1"
    assert len(calls) == 1
    assert requests == []


@pytest.mark.parametrize(
    "result",
    [
        None,
        ScoreValue(2, passed=True),
        ScoreValue(1, cast("bool", "yes")),
        ScoreValue(1, passed=True, data={"bad": float("inf")}),
    ],
)
def test_invalid_delegate_result_remains_an_error(result: Any) -> None:
    @scorer(name="invalid", version="1")
    def delegate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        return cast("ScoreValue", result)

    model, _ = _script([])
    judge = dag_judge(model=model, graph=[{"id": "v", "kind": "verdict", "scorer": delegate}])
    report = asyncio.run(
        run_eval(
            EvalDefinition(
                name="invalid delegate",
                dataset=Dataset(cases=[CASE]),
                task=lambda value, ctx: "output",
                scorers=[judge],
            )
        )
    )
    assert report.cases[0].outcome == "error"


def test_unselected_delegate_is_not_called() -> None:
    @scorer(name="not called", version="1")
    def delegate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        raise AssertionError("must not run")

    graph = _binary()
    graph[1] = {"id": "yes", "kind": "verdict", "scorer": delegate}
    model, _ = _script([{"reason": "r", "pass": False}])
    assert _score(dag_judge(model=model, graph=graph)).value == 0


def test_identity_is_path_and_order_independent_but_covers_settings_graph_and_delegate() -> None:
    model, _ = _script([reply for row in FIXTURE["paths"] for reply in row["replies"]])
    judge = dag_judge(model=model, graph=GRAPH)
    identities = [_score(judge, row["output"]).data["judge"] for row in FIXTURE["paths"]]
    assert len({identity["settingsHash"] for identity in identities}) == 1
    model2, _ = _script(GOOD["replies"])
    assert (
        _score(dag_judge(model=model2, graph=list(reversed(GRAPH)))).data["judge"]["promptHash"]
        == identities[0]["promptHash"]
    )
    changed_graph = copy.deepcopy(GRAPH)
    assert changed_graph[0]["kind"] == "task"
    changed_graph[0]["question"] = "Different task."
    changes: tuple[dict[str, Any], ...] = (
        {"threshold": 0.8},
        {"temperature": 0},
        {"graph": changed_graph},
    )
    for options in changes:
        fake, _ = _script(GOOD["replies"])
        changed = dag_judge(**{"model": fake, "graph": GRAPH, **options})
        assert _score(changed).data["judge"]["settingsHash"] != identities[0]["settingsHash"]
    mutable = copy.deepcopy(GRAPH)
    fake, _ = _script(GOOD["replies"])
    snapshot = dag_judge(model=fake, graph=mutable)
    assert mutable[0]["kind"] == "task"
    mutable[0]["question"] = "Changed externally."
    assert _score(snapshot).data["judge"]["graphHash"] == identities[0]["graphHash"]
    for version in ("1", "2"):

        @scorer(name="d", version=version)
        def delegate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
            return ScoreValue(1, passed=True)

        fake, _ = _script([])
        identities.append(
            _score(
                dag_judge(model=fake, graph=[{"id": "v", "kind": "verdict", "scorer": delegate}])
            ).data["judge"]
        )
    assert identities[-1]["settingsHash"] != identities[-2]["settingsHash"]


def test_calibrate_accepts_different_paths_and_label_calibration() -> None:
    model, _ = _heading_model()
    judge = dag_judge(model=model, graph=GRAPH)
    report = asyncio.run(
        calibrate(
            judge,
            [
                LabeledOutput(
                    EvalCase(row["id"], FIXTURE["input"]), row["output"], label=row["pass"]
                )
                for row in FIXTURE["paths"]
            ],
        )
    )
    assert report.n == len(FIXTURE["paths"])
    assert not report.errors
    assert report.agreement == 1
    assert report.judge is not None
    assert report.judge.template == "dag@1"
    assert (
        asyncio.run(calibrate(judge, [LabeledOutput(CASE, GOOD["output"], "complete")])).agreement
        == 1
    )


def test_conversation_window_keeps_original_numbers_and_excludes_other_turns() -> None:
    model, requests = _script([{"reason": "r", "pass": True}])
    result = _score(
        conversation_dag_judge(model=model, graph=_binary(), window=FIXTURE["window"]),
        FIXTURE["conversation"],
    )
    selected = json.loads(_evidence(requests[0])["output"])
    assert [(turn["id"], turn["number"]) for turn in selected["turns"]] == [("u2", 3), ("a2", 4)]
    assert "private turn" not in requests[0].messages[1].content
    assert result.data["window"] == {**FIXTURE["window"], "turnIds": FIXTURE["turnIds"]}
    all_model, all_requests = _script([{"reason": "r", "pass": True}])
    full = _score(conversation_dag_judge(model=all_model, graph=_binary()), FIXTURE["conversation"])
    assert len(json.loads(_evidence(all_requests[0])["output"])["turns"]) == 6
    assert result.data["judge"]["settingsHash"] != full.data["judge"]["settingsHash"]
    picked, picked_requests = _script([{"reason": "r", "pass": True}])
    _score(
        conversation_dag_judge(
            model=picked,
            graph=_binary(),
            conversation=lambda raw: raw["conversation"],
            window={"start": 3},
        ),
        {"conversation": FIXTURE["conversation"]},
    )
    assert len(json.loads(_evidence(picked_requests[0])["output"])["turns"]) == 4


def test_conversation_defaults_window_input_and_explicit_picker_selects_extra_context() -> None:
    for original in (
        FIXTURE["conversation"],
        {"conversation": FIXTURE["conversation"], "private": "hidden metadata"},
    ):
        model, requests = _script([{"reason": "r", "pass": True}])
        judge = conversation_dag_judge(model=model, graph=_binary(), window=FIXTURE["window"])
        asyncio.run(_score_async(judge, FIXTURE["conversation"], case=EvalCase("window", original)))
        shown = _evidence(requests[0])
        assert shown["input"] == shown["output"]
        assert "Earlier" not in requests[0].messages[1].content
        assert "Future" not in requests[0].messages[1].content
        assert "hidden metadata" not in requests[0].messages[1].content
        assert [turn["id"] for turn in json.loads(shown["input"])["turns"]] == FIXTURE["turnIds"]
    model, requests = _script([{"reason": "r", "pass": True}])
    original = {"conversation": FIXTURE["conversation"], "task": "Additional task context."}

    def pick_input(value: Any) -> str:
        assert value is original
        return cast("str", value["task"])

    judge = conversation_dag_judge(
        model=model,
        graph=_binary(),
        window=FIXTURE["window"],
        input=pick_input,
        expected="Explicit reference.",
    )
    asyncio.run(_score_async(judge, FIXTURE["conversation"], case=EvalCase("picked", original)))
    assert _evidence(requests[0])["input"] == original["task"]
    assert _evidence(requests[0])["expected"] == "Explicit reference."


def test_conversation_validates_all_turns_and_window_before_any_call() -> None:
    model, requests = _script([])
    for window in (
        {"start": 0},
        {"end": float("nan")},
        {"start": 3, "end": 2},
        {"start": 1.5},
        {"typo": 1},
    ):
        with pytest.raises((ValueError, TypeError)):
            conversation_dag_judge(model=model, graph=_binary(), window=cast("Any", window))
    with pytest.raises(TypeError, match="window"):
        _score(
            conversation_dag_judge(model=model, graph=_binary(), window={"end": 99}),
            FIXTURE["conversation"],
        )
    invalid = copy.deepcopy(FIXTURE["conversation"])
    invalid["turns"][-1]["role"] = "unknown"
    with pytest.raises(TypeError):
        _score(
            conversation_dag_judge(model=model, graph=_binary(), window=FIXTURE["window"]), invalid
        )
    assert requests == []


def test_conversation_dag_discards_invalid_evidence_context() -> None:
    model, requests = _script([])
    judge = conversation_dag_judge(model=model, graph=_binary())

    async def check() -> None:
        try:
            raise RuntimeError("private caller")
        except RuntimeError:
            with pytest.raises(TypeError, match=r"conversation\.turns") as caught:
                await _score_async(judge, {"turns": object()})
        assert caught.value.__cause__ is None
        assert caught.value.__context__ is None
        assert to_error_info(caught.value).cause is None

    asyncio.run(check())
    assert requests == []


BOUNDARY_GRAPH = _binary("Correct?")


def test_returned_dag_identity_cannot_change_window_or_templates() -> None:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(copy.deepcopy(request))
        return ModelReply(text="", model="snapshot", json={"pass": True, "reason": "yes"})

    conversation = {
        "turns": [
            {"id": "private", "role": "user", "content": "private first turn"},
            {"id": "selected", "role": "assistant", "content": "selected answer"},
        ]
    }
    judge = conversation_dag_judge(
        model=from_function("fake:judge", generate),
        graph=BOUNDARY_GRAPH,
        window={"start": 2, "end": 2},
    )
    first = score_judge(judge, output=conversation)
    identity = first.data["judge"]
    before = copy.deepcopy(identity)
    for target, key, value in [
        (identity["window"], "start", 1),
        (identity["templates"][0], "hash", "edited"),
    ]:
        with contextlib.suppress(TypeError):
            target[key] = value
    second = score_judge(judge, output=conversation)
    assert requests[1].messages == requests[0].messages
    assert "private first turn" not in requests[1].messages[1].content
    assert second.data["judge"] == before


CONVERSATION_JSON = json.loads(
    (ROOT / "spec/fixtures/conversation-json.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("placement", CONVERSATION_JSON["placements"])
@pytest.mark.parametrize("kind", CONVERSATION_JSON["invalid"])
def test_complete_conversation_json_is_validated_before_call(placement: str, kind: str) -> None:
    value: Any = float("nan") if kind == "nan" else float("inf") if kind == "infinity" else "\ud800"
    if kind == "cycle":
        value = {}
        value["self"] = value
    elif kind == "depth":
        value = None
        for _ in range(501):
            value = [value]
    assistant = {
        "id": "a",
        "role": "assistant",
        "content": "a",
        "availableTools": [
            {
                "name": "f",
                "description": "Read.",
                "inputSchema": {"minimum": value if placement == "hiddenSchema" else 0},
            }
        ],
        "toolCalls": [
            {
                "id": "c",
                "name": "f",
                "arguments": {"minimum": value if placement == "displayedArguments" else 0},
            }
        ],
    }
    calls = 0

    def generate(request: ModelRequest) -> ModelReply:
        nonlocal calls
        calls += 1
        return ModelReply(text="", model="snapshot", json={"pass": True, "reason": "yes"})

    judge = conversation_dag_judge(
        model=from_function("fake:judge", generate), graph=BOUNDARY_GRAPH
    )
    with pytest.raises(TypeError):
        score_judge(
            judge, output={"turns": [{"id": "u", "role": "user", "content": "q"}, assistant]}
        )
    assert calls == 0


FREE_TEXT = json.loads((ROOT / "spec/fixtures/dag-free-text.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("slot", FREE_TEXT["slots"])
def test_dag_free_text_surrogates_are_escaped(slot: str) -> None:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="snapshot", json={"pass": True, "reason": "yes"})

    options: Any = {}
    if slot.endswith("Picker"):
        options[slot.removesuffix("Picker")] = lambda value: FREE_TEXT["text"]
    judge = dag_judge(model=from_function("fake:judge", generate), graph=BOUNDARY_GRAPH, **options)
    result = score_judge(
        judge,
        input=FREE_TEXT["text"] if slot == "input" else "q",
        output=FREE_TEXT["text"] if slot == "output" else "a",
        expected=FREE_TEXT["text"] if slot == "expected" else "reference",
    )
    assert result.passed
    evidence = json.loads(
        requests[0].messages[1].content.split("<evidence>\n")[1].split("\n</evidence>")[0]
    )
    field = (
        "input"
        if slot.startswith("input")
        else "output"
        if slot.startswith("output")
        else "expected"
    )
    assert evidence[field] == FREE_TEXT["text"]


def test_dag_structured_defaults_remain_strict_json() -> None:
    judge = dag_judge(
        model=from_function("unused:model", lambda request: pytest.fail("model called")),
        graph=BOUNDARY_GRAPH,
    )
    with pytest.raises(TypeError):
        score_judge(judge, output={"invalid": float("nan")})
