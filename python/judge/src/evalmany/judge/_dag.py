"""Decision-graph scorers: one selected path, strict replies and stable calibration identity."""

from __future__ import annotations

import asyncio
import inspect
import json
from collections.abc import Callable, Mapping, Sequence
from dataclasses import asdict, dataclass
from typing import Any, NotRequired, TypedDict, cast

from evalmany.core import (
    DecisionClient,
    DecisionQuestion,
    EvalCase,
    Scorer,
    ScoreValue,
    TrialContext,
    scorer,
)
from evalmany.core.adapter import misuse
from evalmany.core.internal import call_in_thread, utf16_order
from evalmany.core.util import canonical_json, describe_value, sha256_hex

from ._conversation import Conversation, ConversationProblem, read_conversation
from ._dag_graph import CheckedGraph, DagNode, check_graph, graph_text, only_keys, unit_option
from ._decision_run import ask_decisions, confidence_of, decision_client_of
from ._frozen import freeze
from ._judge import read_choice
from ._judge_options import check_function, check_model, check_name, choices_text
from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest
from ._reply import check_temperature, fields_problem, read_object, reply_unreadable
from ._snapshot import raise_refusal
from ._templates import (
    GenerationTemplate,
    JudgeTemplate,
    _as_data,
    _generation,
    render,
)
from ._templates import (
    dag_choice_v1 as _CHOICE,
)
from ._templates import (
    dag_verdict_v1 as _VERDICT,
)
from ._text import check_well_formed, escape_surrogates
from ._text_response import ask_text_model

_TASK = _generation("dag-task.v1")
_TEMPLATES = [asdict(_TASK), _as_data(_VERDICT), _as_data(_CHOICE)]


class DagTurnWindow(TypedDict):
    """A 1-based inclusive turn window. Omitted bounds select first and last turns."""

    start: NotRequired[int]
    end: NotRequired[int]


class DagPathEntry(TypedDict):
    """A visited node and its answer with a concise evidence summary."""

    id: str
    kind: str
    question: str
    answer: str | bool | float
    reason: str
    probabilities: NotRequired[dict[str, float]]
    confidence: NotRequired[float]


@dataclass(frozen=True, slots=True, kw_only=True)
class _Options:
    model: ModelClient | None = None
    decisions: DecisionClient | None = None
    graph: Sequence[DagNode]
    name: str = "dag"
    input: Callable[[Any], str | None] | None = None
    output: Callable[[Any], str | None] | None = None
    expected: str | Callable[[Any], str | None] | None = None
    temperature: float | None = None
    threshold: float = 0.5


def _hash(value: object) -> str:
    return "sha256:" + sha256_hex(canonical_json(value))


def _cancelled() -> None:
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError


def _text(option: str, value: Any, *, picked: bool) -> str:
    if isinstance(value, str):
        return value
    if picked or value is None:
        raise misuse(
            TypeError(f"dag_judge: {option} must resolve to text, got {describe_value(value)}")
        )
    try:
        return canonical_json(value)
    except (TypeError, ValueError, RecursionError) as cause:
        raise misuse(
            TypeError(f"dag_judge: cannot render {option}; add an explicit {option} picker")
        ) from cause


def _reference(options: _Options, case: EvalCase[Any, Any]) -> str:
    expected = options.expected
    if isinstance(expected, str):
        return expected
    if expected is None:
        return case.expected if isinstance(case.expected, str) else "(none)"
    return (
        "(none)"
        if case.expected is None
        else _text("expected", expected(case.expected), picked=True)
    )


def _check_options(options: _Options) -> CheckedGraph:
    if options.decisions is not None:
        decision_client_of(options.decisions, "dag_judge: decisions")
    if options.model is not None or options.decisions is None:
        check_model("dag_judge", options.model)
    check_name("dag_judge", options.name)
    graph_text("name", options.name)
    for key in ("input", "output"):
        check_function("dag_judge", key, getattr(options, key))
    if options.expected is not None and not isinstance(options.expected, str):
        check_function("dag_judge", "expected", options.expected)
    if isinstance(options.expected, str):
        check_well_formed("dag_judge: expected", options.expected)
    if options.model is None and options.temperature is not None:
        raise TypeError("dag_judge: temperature is only valid with model")
    check_temperature("dag_judge", options.temperature)
    unit_option("threshold", options.threshold)
    graph = check_graph(options.graph)
    if options.model is None and any(node["kind"] == "task" for node in graph.nodes.values()):
        raise TypeError("dag_judge: model is required for task nodes")
    return graph


def _identity(
    options: _Options, graph: CheckedGraph, window: Mapping[str, int] | None
) -> dict[str, Any]:
    graph_hash = _hash(graph.description)
    templates = [
        {"template": f"{template['id']}@{template['version']}", "hash": _hash(template)}
        for template in _TEMPLATES
    ]
    settings = {
        "graphHash": graph_hash,
        "templates": templates,
        "temperature": options.temperature,
        "threshold": options.threshold,
        "evidence": "canonical-json" if window is None else "conversation-window@1",
        "window": window,
    }
    if options.decisions is not None:
        settings["decisions"] = options.decisions.id
    return {
        "template": "dag@1",
        "model": (
            options.model.id
            if options.model is not None
            else cast("DecisionClient", options.decisions).id
        ),
        "promptSource": "built-in",
        "promptHash": _hash({"graphHash": graph_hash, "templates": _TEMPLATES}),
        **freeze(settings),
        "settingsHash": _hash(settings),
    }


async def _ask(
    options: _Options,
    template: JudgeTemplate | GenerationTemplate,
    prompt: tuple[str, str],
    ctx: TrialContext,
) -> ModelReply:
    system, user = prompt
    _cancelled()
    reply = await ask_text_model(
        cast("ModelClient", options.model),
        ModelRequest(
            messages=(ModelMessage("system", system), ModelMessage("user", user)),
            json_schema={"name": template.id, "schema": template.schema},
            temperature=options.temperature,
        ),
        ctx,
        "dag_judge",
    )
    _cancelled()
    return reply


def _reply_text(*, answer: str | bool, reason: str) -> tuple[str | bool, str]:
    try:
        if isinstance(answer, str):
            check_well_formed("dag_judge reply answer", answer)
        check_well_formed("dag_judge reply reason", reason)
    except TypeError as cause:
        raise reply_unreadable(
            "dag_judge", "answer and reason must not contain a lone surrogate"
        ) from cause
    return answer, reason


def _answer(node: Mapping[str, Any], reply: ModelReply) -> tuple[str | bool, str]:
    if node["kind"] == "judgment" and "labels" in node:
        label, reason = read_choice(reply, dict.fromkeys(node["labels"]))
        return _reply_text(answer=label, reason=reason)
    field = "text" if node["kind"] == "task" else "pass"
    data = read_object(reply.text, reply.json, "dag_judge")
    problem = fields_problem(data, ("reason", field))
    if problem is not None:
        raise reply_unreadable("dag_judge", problem)
    expected_type = str if field == "text" else bool
    if not isinstance(data["reason"], str) or not isinstance(data[field], expected_type):
        raise reply_unreadable(
            "dag_judge", f"reason must be a string and {field} must be a {expected_type.__name__}"
        )
    answer: str | bool = data[field]
    return _reply_text(answer=answer, reason=data["reason"])


async def _verdict(
    node: Mapping[str, Any],
    options: _Options,
    case: EvalCase[Any, Any],
    output: Any,
    ctx: TrialContext,
) -> ScoreValue:
    if "scorer" not in node:
        value = node["score"]
        return ScoreValue(
            value, value >= options.threshold, f"Fixed score {canonical_json(value)}."
        )
    call = node["scorer"]["score"]
    result = (
        call(case, output, ctx)
        if inspect.iscoroutinefunction(call)
        else await call_in_thread(lambda: call(case, output, ctx))
    )
    if inspect.isawaitable(result):
        result = await result
    return cast("ScoreValue", result)  # core validates a delegated user result


def _finish(
    result: ScoreValue,
    node: Mapping[str, Any],
    path: list[DagPathEntry],
    record: Mapping[str, Any],
) -> ScoreValue:
    # A malformed delegate result must reach core's one validator, not become a quality failure.
    if not isinstance(result, ScoreValue):
        return result
    label, selected = record["label"], record["selected"]
    value, passed, reason, delegated_data = result.value, result.passed, result.reason, result.data
    path.append(
        {
            "id": node["id"],
            "kind": "verdict",
            "question": node["id"],
            "answer": value,
            "reason": reason if reason is not None else "",
        }
    )
    if "scorer" not in node:
        summaries = []
        for entry in path:
            answer = entry["answer"]
            shown = answer if isinstance(answer, str) else canonical_json(answer)
            summaries.append(f"{entry['question']}: {shown}. {entry['reason']}")
        reason = " ".join(summaries)
    data = {
        "path": path,
        **({"label": label} if label is not None else {}),
        **({"window": selected["window"]} if "window" in selected else {}),
        **(
            {
                "delegated": {
                    "name": node["scorer"]["name"],
                    "version": node["scorer"]["version"],
                    "data": delegated_data,
                }
            }
            if "scorer" in node
            else {}
        ),
        "judge": record["judge"],
    }
    return ScoreValue(value, passed, reason, data)


async def _decide(
    node: Mapping[str, Any], client: DecisionClient, context: str, ctx: TrialContext
) -> tuple[DagPathEntry, str]:
    question: DecisionQuestion = (
        {"kind": "yesNo", "name": node["id"], "text": node["question"]}
        if "labels" not in node
        else {
            "kind": "choice",
            "name": node["id"],
            "text": node["question"],
            "options": list(node["labels"]),
        }
    )
    answers, model = await ask_decisions(
        client=client, state=json.loads(context), questions=[question], ctx=ctx
    )
    _cancelled()
    reply = answers[node["id"]]
    answer: str | bool
    if reply["kind"] == "yesNo":
        answer = reply["probability"] >= 0.5
        probabilities = {"yes": reply["probability"], "no": 1 - reply["probability"]}
    else:
        choice = cast("Mapping[str, float]", reply["probabilities"])
        labels: Sequence[str] = node["labels"]
        answer = max(labels, key=lambda label: choice[label])
        probabilities = {label: choice[label] for label in labels}
    return {
        "id": node["id"],
        "kind": node["kind"],
        "question": node["question"],
        "answer": answer,
        "reason": "Decision answer.",
        "probabilities": probabilities,
        "confidence": confidence_of(reply),
    }, model


async def _visit(
    node: Mapping[str, Any], options: _Options, context: str, ctx: TrialContext
) -> tuple[DagPathEntry, str]:
    if node["kind"] == "judgment" and options.decisions is not None:
        return await _decide(node, options.decisions, context, ctx)
    template = _TASK if node["kind"] == "task" else _CHOICE if "labels" in node else _VERDICT
    prompt = render(
        template,
        {
            "question": node["question"],
            "evidence": context,
            "rubric": node["question"],
            "context": context,
            "choices": choices_text(node.get("labels", [])),
        },
    )
    reply = await _ask(options, template, prompt, ctx)
    answer, reason = _answer(node, reply)
    return {
        "id": node["id"],
        "kind": node["kind"],
        "question": node["question"],
        "answer": answer,
        "reason": reason,
    }, reply.model


def _create(
    options: _Options,
    select: Callable[[Any], dict[str, Any]],
    window: Mapping[str, int] | None = None,
) -> Scorer[Any, Any, Any]:
    graph = _check_options(options)
    identity: dict[str, Any] | None = None
    reads_text_reply = any(
        node["kind"] == "task" or (node["kind"] == "judgment" and options.decisions is None)
        for node in graph.nodes.values()
    )

    @scorer(name=options.name, version="dag@1:reply" if reads_text_reply else "dag@1")
    async def evaluate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        nonlocal identity
        selected = select(output)
        default_input = case.input if window is None else selected["text"]
        evidence = {
            "input": _text(
                "input",
                default_input if options.input is None else options.input(case.input),
                picked=options.input is not None,
            ),
            "output": selected["text"],
            "expected": _reference(options, case),
        }
        # Free-text leaves use JSON escaping; structured defaults were already canonicalized.
        context_prefix = escape_surrogates(
            json.dumps(evidence, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        )[:-1]
        path: list[DagPathEntry] = []
        node_id, label, reply_model = graph.root, None, None
        decision_reply_models: dict[str, str] | None = {} if options.decisions is not None else None
        while True:
            _cancelled()
            node = graph.nodes[node_id]
            if node["kind"] == "verdict":
                result = await _verdict(node, options, case, output, ctx)
                _cancelled()
                if identity is None:
                    identity = _identity(options, graph, window)
                judge = {
                    **identity,
                    **({"replyModel": reply_model} if reply_model is not None else {}),
                }
                if decision_reply_models is not None:
                    models = [
                        {"node": node_id, "model": decision_reply_models[node_id]}
                        for node_id in sorted(decision_reply_models, key=utf16_order)
                    ]
                    judge["decisionReplyModels"] = models
                    judge["settingsHash"] = _hash(
                        {"settingsHash": identity["settingsHash"], "decisionReplyModels": models}
                    )
                return _finish(
                    result,
                    node,
                    path,
                    {
                        "label": label,
                        "selected": selected,
                        "judge": judge,
                    },
                )
            context = f'{context_prefix},"path":{canonical_json(path)}}}'
            entry, model = await _visit(node, options, context, ctx)
            if node["kind"] == "judgment" and decision_reply_models is not None:
                decision_reply_models[node["id"]] = model
            if reply_model is None:
                reply_model = model
            path.append(entry)
            answer = entry["answer"]
            if node["kind"] == "task":
                node_id = node["next"]
            else:
                label = ("true" if answer else "false") if isinstance(answer, bool) else answer
                node_id = node["edges"][label]

    return evaluate


def dag_judge(  # noqa: PLR0913 - one keyword per documented judge option
    *,
    model: ModelClient | None = None,
    decisions: DecisionClient | None = None,
    graph: Sequence[DagNode],
    name: str = "dag",
    input: Callable[[Any], str | None] | None = None,
    output: Callable[[Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    temperature: float | None = None,
    threshold: float = 0.5,
) -> Scorer[Any, Any, Any]:
    """Execute a validated graph with model tasks and model or decision judgments."""
    options = _Options(
        model=model,
        decisions=decisions,
        graph=graph,
        name=name,
        input=input,
        output=output,
        expected=expected,
        temperature=temperature,
        threshold=threshold,
    )
    return _create(
        options,
        lambda raw: {
            "text": _text(
                "output", raw if output is None else output(raw), picked=output is not None
            )
        },
    )


def _check_window(window: DagTurnWindow | None) -> dict[str, int]:
    if window is None:
        return {}
    if not isinstance(window, Mapping):
        raise TypeError("conversation_dag_judge: window must be a mapping")
    only_keys("conversation_dag_judge: window", window, ("start", "end"))
    result: dict[str, int] = {}
    for key, value in window.items():
        if (
            isinstance(value, bool)
            or not isinstance(value, int | float)
            or not 1 <= value <= 9007199254740991
            or value % 1
        ):
            raise ValueError(
                f"conversation_dag_judge: window.{key} must be a positive safe integer, "
                f"got {describe_value(value)}"
            )
        result[key] = int(value)
    if result.get("start", 1) > result.get("end", 9007199254740991):
        raise ValueError("conversation_dag_judge: window.start must not exceed window.end")
    return result


def _select_conversation(value: Any, window: Mapping[str, int]) -> dict[str, Any]:
    try:
        read = read_conversation(value)
    except ConversationProblem as problem:
        refusal = misuse(TypeError(f"conversation_dag_judge: {problem}"))
        read = None
    if read is None:
        raise_refusal(refusal)
    start, end = window.get("start", 1), window.get("end", len(read.turns))
    if start > len(read.turns) or end > len(read.turns):
        raise misuse(
            TypeError(
                f"conversation_dag_judge: window {start}..{end} exceeds {len(read.turns)} turns"
            )
        )
    turns = json.loads(read.text)["turns"][start - 1 : end]
    return {
        "text": canonical_json({"turns": turns}),
        "window": {"start": start, "end": end, "turnIds": [turn["id"] for turn in turns]},
    }


def conversation_dag_judge(  # noqa: PLR0913 - one keyword per documented judge option
    *,
    model: ModelClient | None = None,
    decisions: DecisionClient | None = None,
    graph: Sequence[DagNode],
    name: str = "dag",
    input: Callable[[Any], str | None] | None = None,
    expected: str | Callable[[Any], str | None] | None = None,
    temperature: float | None = None,
    threshold: float = 0.5,
    conversation: Callable[[Any], Conversation | None] | None = None,
    window: DagTurnWindow | None = None,
) -> Scorer[Any, Any, Any]:
    """Execute a graph on a turn window, after validating the complete conversation."""
    check_function("conversation_dag_judge", "conversation", conversation)
    selected = _check_window(window)
    options = _Options(
        model=model,
        decisions=decisions,
        graph=graph,
        name=name,
        input=input,
        expected=expected,
        temperature=temperature,
        threshold=threshold,
    )
    return _create(
        options,
        lambda output: _select_conversation(
            output if conversation is None else conversation(output), selected
        ),
        selected,
    )
