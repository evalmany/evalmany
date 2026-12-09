"""Two-stage metric recipes with bounded extraction and one decision batch."""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import asdict, dataclass
from importlib.resources import files
from typing import Any, NotRequired, TypedDict, cast

from trialkit.core import (
    DecisionAnswer,
    DecisionClient,
    DecisionQuestion,
    EvalCase,
    InfrastructureError,
    ModelClient,
    ModelMessage,
    ModelReply,
    ModelRequest,
    Scorer,
    ScoreValue,
    TrialContext,
    scorer,
)
from trialkit.core.adapter import misuse
from trialkit.core.util import canonical_json, describe_value, error_message, sha256_hex, trim_text

from ._decision_run import ask_decisions, confidence_of, decision_client_of
from ._evidence import EVIDENCE_RULE, EvidenceSelector, decision_state
from ._frozen import freeze
from ._metric_decisions import SETS
from ._reply import is_model_client, loads_strict, reply_unreadable
from ._sentences import split_sentences
from ._templates import GenerationTemplate, JudgeTemplate, _as_data, _generation, render
from ._text_response import ask_text_model

_EXTRACTION = "hybrid extraction"
_DECISIONS = "hybrid decisions"
_SURROGATE = re.compile(r"[\ud800-\udfff]")
# Read the one member separately so a duplicate key cannot be silently overwritten.
_MEMBER = re.compile(
    r'[ \t\r\n]*\{[ \t\r\n]*("(?:[^"\\]|\\[\s\S])*")[ \t\r\n]*:([\s\S]*)\}[ \t\r\n]*'
)


class _ExtractionCheckError(InfrastructureError):
    """The extraction check failed. The metric-recipes calibration example reports such a case as
    unassessed; `calibrate` itself lists it in `errors`."""


def is_extraction_check_error(error: object) -> bool:
    """True for the error of a failed hybrid extraction check, and for no other error."""
    return isinstance(error, _ExtractionCheckError)


class _Patterns(TypedDict):
    item: str
    extraction: str | None
    coverage: str | None


class _Recipe(TypedDict):
    version: str
    threshold: float
    maxItems: int
    aggregation: str
    patterns: _Patterns
    # Only a recipe with an extractor has these.
    extractor: NotRequired[str]
    maxItemBytes: NotRequired[int]
    maxReplyBytes: NotRequired[int]
    allowEmpty: NotRequired[bool]


_RECIPES: dict[str, _Recipe] = freeze(
    json.loads(files(__package__).joinpath("hybrid-recipes.v1.json").read_text(encoding="utf-8"))
)


@dataclass(frozen=True, slots=True, kw_only=True)
class HybridOptions:
    """The clients of a hybrid judge, and the yes probability at which a check passes.

    Answer relevance has an `extractor`; faithfulness splits the answer into sentences in code and
    refuses one. `threshold` is above 0 and at most 1; the default is 0.8.
    """

    decisions: DecisionClient
    extractor: ModelClient | None = None
    threshold: float | None = None


def _hash(value: object) -> str:
    return "sha256:" + sha256_hex(canonical_json(value))


def _cancelled() -> None:
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError


def _model_id(text: str) -> bool:
    return not _SURROGATE.search(text) and bool(trim_text(text))


def _bounded_utf8(text: str, limit: int) -> bool:
    return len(text) <= limit and not _SURROGATE.search(text) and len(text.encode()) <= limit


def _clients(options: object, prefix: str, *, extracts: bool) -> HybridOptions:
    if not isinstance(options, HybridOptions):
        raise TypeError(f"{prefix}: hybrid must be HybridOptions, got {describe_value(options)}")
    extractor, decisions, threshold = options.extractor, options.decisions, options.threshold
    if extracts:
        if extractor is None or not is_model_client(extractor) or not _model_id(extractor.id):
            raise TypeError(
                f"{prefix}: hybrid.extractor must be a ModelClient with a nonblank Unicode id, "
                f"got {describe_value(extractor)}"
            )
    elif extractor is not None:
        raise TypeError(
            f"{prefix}: hybrid.extractor is not available: this recipe splits the answer into "
            f"sentences, got {describe_value(extractor)}"
        )
    decision_client_of(decisions, f"{prefix}: hybrid.decisions")
    if not _model_id(decisions.id):
        raise TypeError(
            f"{prefix}: hybrid.decisions.id must be nonblank Unicode, "
            f"got {describe_value(decisions.id)}"
        )
    if threshold is not None and not (
        isinstance(threshold, (int, float))
        and not isinstance(threshold, bool)
        and 0 < threshold <= 1
    ):
        raise TypeError(
            f"{prefix}: hybrid.threshold must be a number above 0 and at most 1, "
            f"got {describe_value(threshold)}"
        )
    return options


def _text_items(text: str, recipe: _Recipe) -> object:
    maximum = recipe["maxReplyBytes"]
    if not _bounded_utf8(text, maximum):
        raise reply_unreadable(
            _EXTRACTION, f"reply text must be Unicode and at most {maximum} UTF-8 bytes"
        )
    match = _MEMBER.fullmatch(text)
    try:
        if match is not None and loads_strict(match[1]) == "items":
            return loads_strict(match[2])
    except (ValueError, RecursionError):
        # Raise below, outside the handler: JSONDecodeError.doc contains the input.
        pass
    else:
        raise reply_unreadable(_EXTRACTION, "expected unfenced JSON with exactly one items field")
    raise reply_unreadable(_EXTRACTION, "invalid JSON")


def _excerpts(raw: object, answer: str, recipe: _Recipe) -> list[str]:
    minimum = 0 if recipe["allowEmpty"] else 1
    if type(raw) is not list or not minimum <= len(raw) <= recipe["maxItems"]:
        raise ValueError(f"items must be an array of {minimum} to {recipe['maxItems']} excerpts")
    items: list[str] = []
    end = 0
    for index, item in enumerate(raw):
        maximum = recipe["maxItemBytes"]
        if type(item) is not str or not _bounded_utf8(item, maximum) or not trim_text(item):
            raise ValueError(
                f"items[{index}] must be a nonblank Unicode string of at most {maximum} UTF-8 bytes"
            )
        start = answer.find(item, end)
        if start == -1:
            raise ValueError(f"items[{index}] must occur verbatim after the preceding excerpt")
        end = start + len(item)
        items.append(item)
    return items


def _read_items(reply: ModelReply, answer: str, recipe: _Recipe) -> list[str]:
    raw_text = _text_items(reply.text, recipe) if reply.text else None
    try:
        if not _model_id(reply.model):
            raise ValueError("reply model must be nonblank Unicode")
        text = _excerpts(raw_text, answer, recipe) if reply.text else None
        structured = reply.json
        if structured is None:
            if text is None:
                raise ValueError("missing items reply")
            return text
        if type(structured) is not dict or len(structured) != 1:
            raise ValueError("expected a structured object with exactly one items field")
        key = next(iter(structured))
        if type(key) is not str or key != "items":
            raise ValueError("expected a structured object with exactly one items field")
        items = _excerpts(structured["items"], answer, recipe)
        maximum = recipe["maxReplyBytes"]
        if not _bounded_utf8(canonical_json({"items": items}), maximum):
            raise ValueError(f"structured reply exceeds {maximum} UTF-8 bytes")
        if text is not None and text != items:
            raise ValueError("text and structured items must match")
        return items
    except (TypeError, ValueError, RecursionError) as error:
        raise reply_unreadable(_EXTRACTION, error_message(error)) from error


async def _extract(
    client: ModelClient, template: GenerationTemplate, answer: str, ctx: TrialContext
) -> ModelReply:
    system, user = render(template, {"answer": canonical_json({"answer": answer})})
    _cancelled()
    try:
        return await ask_text_model(
            client,
            ModelRequest(
                messages=(ModelMessage("system", system), ModelMessage("user", user)),
                json_schema={"name": template.id, "schema": template.schema},
            ),
            ctx,
            _EXTRACTION,
            usage_first=True,
        )
    finally:
        _cancelled()


def _questions(recipe: _Recipe, count: int) -> list[DecisionQuestion]:
    patterns = recipe["patterns"]
    questions: list[DecisionQuestion] = [
        {"kind": "yesNo", "name": f"q{n}", "text": patterns["item"].replace("{{number}}", str(n))}
        for n in range(1, count + 1)
    ]
    if patterns["extraction"] is not None:
        questions.append({"kind": "yesNo", "name": "extraction", "text": patterns["extraction"]})
    if patterns["coverage"] is not None:
        questions.append({"kind": "yesNo", "name": "coverage", "text": patterns["coverage"]})
    return questions


async def _decide(
    client: DecisionClient,
    state: dict[str, object],
    questions: list[DecisionQuestion],
    ctx: TrialContext,
) -> tuple[dict[str, DecisionAnswer], str]:
    _cancelled()
    try:
        answers, model = await ask_decisions(
            client=client, state=state, questions=questions, ctx=ctx
        )
        if not _model_id(model):
            raise ValueError("reply model must be nonblank Unicode")
        return answers, model
    except (InfrastructureError, ValueError) as error:
        raise InfrastructureError(f"{_DECISIONS}: {error_message(error)}") from error
    finally:
        _cancelled()


def _grade(
    threshold: float,
    count: int,
    questions: list[DecisionQuestion],
    answers: dict[str, DecisionAnswer],
) -> ScoreValue:
    rows = []
    failed = []
    confidence = 1.0
    passed_items = 0
    for question in questions:
        name = question["name"]
        answer = answers[name]
        assert answer["kind"] == "yesNo"  # the runner validated each answer against its question
        p = answer["probability"]
        passed = p >= threshold
        if not passed and name == "extraction":
            raise reply_unreadable(
                _EXTRACTION, "items do not cover the full answer", _ExtractionCheckError
            )
        if not passed:
            failed.append(name)
        elif name.startswith("q"):
            passed_items += 1
        certainty = confidence_of(answer)
        confidence = min(confidence, certainty)
        rows.append(
            {
                "name": name,
                "probabilities": {"yes": p, "no": 1 - p},
                "confidence": certainty,
                "passed": passed,
            }
        )
    reason = f"Hybrid: {passed_items}/{count} items passed."
    if failed:
        reason += f" Failed: {', '.join(failed)}."
    return ScoreValue(
        1 if count == 0 else passed_items / count,
        not failed,
        reason,
        {"questions": rows, "confidence": confidence},
    )


def metric_hybrid(
    template: JudgeTemplate, name: str, options: object, select: EvidenceSelector
) -> Scorer[Any, Any, Any]:
    key = f"{template.id}@{template.version}"
    prefix = f"metric_judge: {key}"
    recipe = _RECIPES.get(key)
    if recipe is None:
        raise TypeError(f"{prefix}: no built-in hybrid recipe")
    metric = _as_data(template)
    if _hash(metric) != SETS[key]["templateHash"]:
        raise TypeError(f"{prefix}: hybrid requires the unchanged built-in template")
    extractor_id = None
    extraction = None
    if "extractor" in recipe:
        extraction = _generation(recipe["extractor"])
    clients = _clients(options, prefix, extracts=extraction is not None)
    threshold = recipe["threshold"] if clients.threshold is None else clients.threshold
    if clients.extractor is not None:
        extractor_id = clients.extractor.id
    template_hash = _hash(
        {"metric": metric, **({"extractor": asdict(extraction)} if extraction else {})}
    )
    prompt_hash = _hash(
        {"system": extraction.system, "user": extraction.user, "patterns": recipe["patterns"]}
        if extraction
        else {"patterns": recipe["patterns"]}
    )
    settings_hash = _hash(
        {
            "mode": "hybrid",
            "evidence": EVIDENCE_RULE,
            "templateHash": template_hash,
            "promptHash": prompt_hash,
            "recipe": {**recipe, "threshold": threshold},
            **({"extractor": extractor_id} if extractor_id is not None else {}),
            "decisions": clients.decisions.id,
        }
    )
    identity = {
        "template": recipe["version"],
        "model": clients.decisions.id if extractor_id is None else extractor_id,
        "decisions": clients.decisions.id,
        "promptSource": "built-in",
        "templateHash": template_hash,
        "promptHash": prompt_hash,
    }

    def record(decision_reply: str, reply: str | None) -> dict[str, object]:
        snapshots = {
            **({"replyModel": reply} if reply is not None else {}),
            "decisionReplyModel": decision_reply,
        }
        return {
            **identity,
            **snapshots,
            "settingsHash": _hash({"settingsHash": settings_hash, **snapshots}),
        }

    async def items_of(
        answer: str, case_id: str, ctx: TrialContext
    ) -> tuple[list[str], str | None]:
        if extraction is None or clients.extractor is None:
            sentences = split_sentences(answer)
            if len(sentences) > recipe["maxItems"]:
                raise misuse(
                    TypeError(
                        f"{prefix}: evidence.answer must have at most {recipe['maxItems']} "
                        f"sentences for case {case_id}, got {len(sentences)}"
                    )
                )
            return sentences, None
        reply = await _extract(clients.extractor, extraction, answer, ctx)
        return _read_items(reply, answer, recipe), reply.model

    @scorer(name=name, version=recipe["version"])
    async def evaluate(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        _cancelled()
        state = decision_state(select(case, output, ctx.spans))
        _cancelled()
        for field in ("request", "answer"):
            text = str.__str__(cast(str, state[field]))
            if _SURROGATE.search(text):
                raise misuse(
                    TypeError(
                        f"{prefix}: evidence.{field} must be a string without a lone surrogate "
                        f"for case {case.id}, got {describe_value(text)}"
                    )
                )
            state[field] = text
        if "sources" in state:
            for source in cast(list[dict[str, object]], state["sources"]):
                source["text"] = str.__str__(cast(str, source["text"]))
        answer = cast(str, state["answer"])
        if not trim_text(answer):
            raise misuse(
                TypeError(
                    f"{prefix}: evidence.answer must be a nonblank string "
                    f"for case {case.id}, got {describe_value(answer)}"
                )
            )
        items, reply_model = await items_of(answer, case.id, ctx)
        state["items"] = [{"id": i, "text": text} for i, text in enumerate(items, 1)]
        questions = _questions(recipe, len(items))
        answers, model = await _decide(clients.decisions, state, questions, ctx)
        result = _grade(threshold, len(items), questions, answers)
        return ScoreValue(
            result.value,
            result.passed,
            result.reason,
            {
                **result.data,
                "judge": record(model, reply_model),
            },
        )

    return evaluate
