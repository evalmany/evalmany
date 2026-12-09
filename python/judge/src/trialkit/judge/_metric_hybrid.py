"""Two-stage metric recipes with bounded extraction and one decision batch."""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import asdict, dataclass, replace
from importlib.resources import files
from typing import Any, Literal, NotRequired, TypedDict, cast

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
from ._reply import (
    fields_problem,
    is_model_client,
    loads_strict,
    read_object,
    reply_unreadable,
)
from ._sentences import split_sentences
from ._templates import GenerationTemplate, JudgeTemplate, _as_data, _generation, render
from ._text_response import ask_text_model

_EXTRACTION = "hybrid extraction"
_DECISIONS = "hybrid decisions"
_FALLBACK = "hybrid fallback"
_SURROGATE = re.compile(r"[\ud800-\udfff]")
# Read the one member separately so a duplicate key cannot be silently overwritten.
_MEMBER = re.compile(
    r'[ \t\r\n]*\{[ \t\r\n]*("(?:[^"\\]|\\[\s\S])*")[ \t\r\n]*:([\s\S]*)\}[ \t\r\n]*'
)


class _Patterns(TypedDict):
    item: str
    sentence: str | None
    coverage: str | None


class _Bands(TypedDict):
    yesAbove: float
    noBelow: float


class _Recipe(TypedDict):
    version: str
    extractor: str
    fallback: str
    threshold: float
    maxItems: int
    maxItemBytes: int
    maxReplyBytes: int
    allowEmpty: bool
    aggregation: str
    patterns: _Patterns
    # Only faithfulness has these: the rules of its claims.
    scoreThreshold: NotRequired[float]
    penalizeAmbiguousClaims: NotRequired[bool]
    bands: NotRequired[_Bands]


_RECIPES: dict[str, _Recipe] = freeze(
    json.loads(files(__package__).joinpath("hybrid-recipes.v1.json").read_text(encoding="utf-8"))
)


@dataclass(frozen=True, slots=True, kw_only=True)
class HybridOptions:
    """The clients and rules of a hybrid judge.

    Faithfulness judges the `sentences` that code splits (the default, with no `extractor`), or
    the `claims` that its `extractor` returns when `items` is `"claims"`, which is DeepEval's
    hybrid mode and must be asked for. Answer relevance always has an `extractor` and has no
    `items`. `extractor` extracts the claims or statements. `fallback` answers every question in
    one request when `decisions` fails; there is none by default. `threshold` is the yes
    probability at which a check passes, above 0 and at most 1 (default 0.5); claims do not use
    it, because they decide by a fixed band. `score_threshold` is for claims only: the share of
    passing claims at which the verdict passes, above 0 and at most 1 (default 0.5).
    `penalize_ambiguous_claims` is for claims only: a claim with the verdict `idk` fails too
    (default `False`).
    """

    decisions: DecisionClient
    extractor: ModelClient | None = None
    fallback: ModelClient | None = None
    items: Literal["claims", "sentences"] | None = None
    threshold: float | None = None
    score_threshold: float | None = None
    penalize_ambiguous_claims: bool | None = None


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


def _check_client(value: object, option: str) -> None:
    if value is None or not is_model_client(value) or not _model_id(cast(ModelClient, value).id):
        raise TypeError(
            f"{option} must be a ModelClient with a nonblank Unicode id, got "
            f"{describe_value(value)}"
        )


def _check_rate(value: object, option: str) -> None:
    if value is not None and not (
        isinstance(value, (int, float)) and not isinstance(value, bool) and 0 < value <= 1
    ):
        raise TypeError(
            f"{option} must be a number above 0 and at most 1, got {describe_value(value)}"
        )


def _clients(options: object, prefix: str, recipe: _Recipe) -> HybridOptions:
    if not isinstance(options, HybridOptions):
        raise TypeError(f"{prefix}: hybrid must be HybridOptions, got {describe_value(options)}")
    chooses = recipe["patterns"]["sentence"] is not None
    items = options.items
    if items is not None and not (chooses and items in ("claims", "sentences")):
        raise TypeError(
            f"{prefix}: hybrid.items must be 'claims' or 'sentences', got {describe_value(items)}"
            if chooses
            else f"{prefix}: hybrid.items is not available: this recipe has one kind of item, "
            f"got {describe_value(items)}"
        )
    sentences = chooses and items != "claims"
    if sentences and options.extractor is not None:
        raise TypeError(
            f"{prefix}: hybrid.extractor is not available: items 'sentences' splits the answer "
            f"into sentences, so pass items: 'claims' to extract claims, "
            f"got {describe_value(options.extractor)}"
        )
    claims = chooses and not sentences
    for name, value in (
        ("score_threshold", options.score_threshold),
        ("penalize_ambiguous_claims", options.penalize_ambiguous_claims),
    ):
        if value is not None and not claims:
            raise TypeError(
                f"{prefix}: hybrid.{name} is only for faithfulness with items 'claims', "
                f"got {describe_value(value)}"
            )
    if options.threshold is not None and claims:
        raise TypeError(
            f"{prefix}: hybrid.threshold is not available: items 'claims' decides by a fixed "
            f"band, got {describe_value(options.threshold)}"
        )
    penalize = options.penalize_ambiguous_claims
    if penalize is not None and not isinstance(penalize, bool):
        raise TypeError(
            f"{prefix}: hybrid.penalize_ambiguous_claims must be a boolean, "
            f"got {describe_value(penalize)}"
        )
    if not sentences:
        _check_client(options.extractor, f"{prefix}: hybrid.extractor")
    if options.fallback is not None:
        _check_client(options.fallback, f"{prefix}: hybrid.fallback")
    decision_client_of(options.decisions, f"{prefix}: hybrid.decisions")
    if not _model_id(options.decisions.id):
        raise TypeError(
            f"{prefix}: hybrid.decisions.id must be nonblank Unicode, "
            f"got {describe_value(options.decisions.id)}"
        )
    _check_rate(options.threshold, f"{prefix}: hybrid.threshold")
    _check_rate(options.score_threshold, f"{prefix}: hybrid.score_threshold")
    # `sentences` is the default of faithfulness: later code reads the resolved value.
    return replace(options, items="sentences") if sentences and items is None else options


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


def _item_list(raw: object, recipe: _Recipe) -> list[str]:
    minimum = 0 if recipe["allowEmpty"] else 1
    if type(raw) is not list or not minimum <= len(raw) <= recipe["maxItems"]:
        raise ValueError(f"items must be an array of {minimum} to {recipe['maxItems']} strings")
    items: list[str] = []
    for index, item in enumerate(raw):
        maximum = recipe["maxItemBytes"]
        if type(item) is not str or not _bounded_utf8(item, maximum) or not trim_text(item):
            raise ValueError(
                f"items[{index}] must be a nonblank Unicode string of at most {maximum} UTF-8 bytes"
            )
        items.append(item)
    return items


def _read_items(reply: ModelReply, recipe: _Recipe) -> list[str]:
    raw_text = _text_items(reply.text, recipe) if reply.text else None
    try:
        if not _model_id(reply.model):
            raise ValueError("reply model must be nonblank Unicode")
        text = _item_list(raw_text, recipe) if reply.text else None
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
        items = _item_list(structured["items"], recipe)
        maximum = recipe["maxReplyBytes"]
        if not _bounded_utf8(canonical_json({"items": items}), maximum):
            raise ValueError(f"structured reply exceeds {maximum} UTF-8 bytes")
        if text is not None and text != items:
            raise ValueError("text and structured items must match")
        return items
    except (TypeError, ValueError, RecursionError) as error:
        raise reply_unreadable(_EXTRACTION, error_message(error)) from error


_VERDICT_PROBABILITY = {"yes": 1, "no": 0, "idk": 0.5}


def _read_answers(reply: ModelReply, questions: list[DecisionQuestion]) -> dict[str, float]:
    """The yes probability of each question: the one answer for each name, as the fallback gave."""
    data = read_object(reply.text, reply.json, _FALLBACK)
    problem = fields_problem(data, ["answers"])
    if problem is not None:
        raise reply_unreadable(_FALLBACK, problem)
    answers = data["answers"]
    if not isinstance(answers, list):
        raise reply_unreadable(_FALLBACK, '"answers" must be an array')
    found: dict[str, float] = {}
    for entry in answers:
        row = entry if isinstance(entry, dict) else {}
        name, answer = row.get("name"), row.get("answer")
        bad = fields_problem(row, ["name", "answer"])
        if bad is None and not isinstance(name, str):
            bad = "names must be strings"
        if bad is None and name in found:
            bad = "answers must have distinct names"
        if bad is None and answer not in _VERDICT_PROBABILITY:
            bad = f'"answer" must be "yes", "no" or "idk", got {describe_value(answer)}'
        if bad is not None:
            raise reply_unreadable(_FALLBACK, bad)
        found[str(name)] = _VERDICT_PROBABILITY[str(answer)]
    if len(found) != len(questions) or any(question["name"] not in found for question in questions):
        raise reply_unreadable(_FALLBACK, "every question must be answered exactly once")
    if not _model_id(reply.model):
        raise reply_unreadable(_FALLBACK, "reply model must be nonblank Unicode")
    return found


async def _ask(
    client: ModelClient,
    template: GenerationTemplate,
    values: dict[str, str],
    ctx: TrialContext,
    subject: str,
) -> ModelReply:
    system, user = render(template, values)
    _cancelled()
    try:
        return await ask_text_model(
            client,
            ModelRequest(
                messages=(ModelMessage("system", system), ModelMessage("user", user)),
                json_schema={"name": template.id, "schema": template.schema},
            ),
            ctx,
            subject,
            usage_first=True,
        )
    finally:
        _cancelled()


def _questions(recipe: _Recipe, *, sentences: bool, count: int) -> list[DecisionQuestion]:
    patterns = recipe["patterns"]
    pattern = cast(str, patterns["sentence"] if sentences else patterns["item"])
    questions: list[DecisionQuestion] = [
        {"kind": "yesNo", "name": f"q{n}", "text": pattern.replace("{{number}}", str(n))}
        for n in range(1, count + 1)
    ]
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


class _Claims(TypedDict):
    yesAbove: float
    noBelow: float
    penalize: bool
    scoreThreshold: float


class _Rule(TypedDict):
    """How a judge decides: one yes line for every check, or the verdict band of a claim."""

    threshold: float
    claims: NotRequired[_Claims]


def _verdict_of(p: float, claims: _Claims) -> str:
    """`yes` above the band, `no` below it, and `idk` in it, edges included."""
    if p > claims["yesAbove"]:
        return "yes"
    return "no" if p < claims["noBelow"] else "idk"


def _grade(
    rule: _Rule,
    count: int,
    questions: list[DecisionQuestion],
    answers: dict[str, DecisionAnswer],
) -> ScoreValue:
    claims = rule.get("claims")
    rows = []
    failed = []
    confidence = 1.0
    passed_items = 0
    for question in questions:
        name = question["name"]
        answer = answers[name]
        assert answer["kind"] == "yesNo"  # every answer was validated against its question
        p = answer["probability"]
        verdict = _verdict_of(p, claims) if claims else None
        passed = (
            p >= rule["threshold"]
            if claims is None
            else verdict == "yes" or (verdict == "idk" and not claims["penalize"])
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
                **({"verdict": verdict} if verdict else {}),
            }
        )
    reason = f"Hybrid: {passed_items}/{count} items passed."
    if failed:
        reason += f" Failed: {', '.join(failed)}."
    value = 1 if count == 0 else passed_items / count
    return ScoreValue(
        value,
        not failed if claims is None else value >= claims["scoreThreshold"],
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
    clients = _clients(options, prefix, recipe)
    sentences = clients.items == "sentences"
    rule: _Rule = {
        "threshold": recipe["threshold"] if clients.threshold is None else clients.threshold
    }
    if "bands" in recipe and not sentences:
        penalize = clients.penalize_ambiguous_claims
        score_threshold = clients.score_threshold
        rule["claims"] = {
            **recipe["bands"],
            "penalize": recipe["penalizeAmbiguousClaims"] if penalize is None else penalize,
            "scoreThreshold": recipe["scoreThreshold"]
            if score_threshold is None
            else score_threshold,
        }
    extraction = None if sentences else _generation(recipe["extractor"])
    fallback_template = _generation(recipe["fallback"])
    extractor_id = clients.extractor.id if clients.extractor is not None else None
    fallback_id = clients.fallback.id if clients.fallback is not None else None
    template_hash = _hash(
        {"metric": metric, **({"extractor": asdict(extraction)} if extraction else {})}
    )
    prompt_hash = _hash(
        {
            **({"system": extraction.system, "user": extraction.user} if extraction else {}),
            "patterns": recipe["patterns"],
            **(
                {
                    "fallback": {
                        "system": fallback_template.system,
                        "user": fallback_template.user,
                    }
                }
                if fallback_id is not None
                else {}
            ),
        }
    )
    settings_hash = _hash(
        {
            "mode": "hybrid",
            "evidence": EVIDENCE_RULE,
            "templateHash": template_hash,
            "promptHash": prompt_hash,
            "recipe": {
                **recipe,
                "threshold": rule["threshold"],
                **(
                    {
                        "scoreThreshold": rule["claims"]["scoreThreshold"],
                        "penalizeAmbiguousClaims": rule["claims"]["penalize"],
                    }
                    if "claims" in rule
                    else {}
                ),
            },
            **(
                {"items": "sentences" if sentences else "claims"}
                if recipe["patterns"]["sentence"] is not None
                else {}
            ),
            **({"extractor": extractor_id} if extractor_id is not None else {}),
            "decisions": clients.decisions.id,
            **({"fallback": fallback_id} if fallback_id is not None else {}),
        }
    )
    identity = {
        "template": recipe["version"],
        "model": clients.decisions.id if extractor_id is None else extractor_id,
        "decisions": clients.decisions.id,
        **({"fallback": fallback_id} if fallback_id is not None else {}),
        "promptSource": "built-in",
        "templateHash": template_hash,
        "promptHash": prompt_hash,
        "settingsHash": settings_hash,
    }

    def record(decision_reply: str | None, reply: str | None) -> dict[str, object]:
        """The identity of the configuration, and the models that answered this case."""
        return {
            **identity,
            **({"replyModel": reply} if reply is not None else {}),
            **({"decisionReplyModel": decision_reply} if decision_reply is not None else {}),
        }

    async def items_of(
        answer: str, case_id: str, ctx: TrialContext
    ) -> tuple[list[str], str | None]:
        if extraction is None or clients.extractor is None:
            split = split_sentences(answer)
            if len(split) > recipe["maxItems"]:
                raise misuse(
                    TypeError(
                        f"{prefix}: evidence.answer must have at most {recipe['maxItems']} "
                        f"sentences for case {case_id}, got {len(split)}"
                    )
                )
            return split, None
        reply = await _ask(
            clients.extractor,
            extraction,
            {"answer": canonical_json({"answer": answer})},
            ctx,
            _EXTRACTION,
        )
        return _read_items(reply, recipe), reply.model

    async def decide_by_fallback(
        client: ModelClient,
        state: dict[str, object],
        questions: list[DecisionQuestion],
        failure: Exception,
        ctx: TrialContext,
    ) -> tuple[dict[str, DecisionAnswer], dict[str, object]]:
        """One request with every question, because a provider that failed a batch may fail it
        again."""
        listed = [{"name": question["name"], "text": question["text"]} for question in questions]
        reply = await _ask(
            client,
            fallback_template,
            {"decision": canonical_json({"questions": listed, "state": state})},
            ctx,
            _FALLBACK,
        )
        probabilities = _read_answers(reply, questions)
        answers: dict[str, DecisionAnswer] = {
            question["name"]: {
                "kind": "yesNo",
                "name": question["name"],
                "probability": probabilities[question["name"]],
            }
            for question in questions
        }
        record: dict[str, object] = {
            "model": reply.model,
            "error": {"name": type(failure).__name__, "message": str(failure)},
        }
        return answers, record

    async def decide_items(
        state: dict[str, object], questions: list[DecisionQuestion], ctx: TrialContext
    ) -> tuple[dict[str, DecisionAnswer], str | None, dict[str, object] | None]:
        try:
            answers, model = await _decide(clients.decisions, state, questions, ctx)
            return answers, model, None
        except InfrastructureError as failure:
            if clients.fallback is None:
                raise
            _cancelled()
            answers, record = await decide_by_fallback(
                clients.fallback, state, questions, failure, ctx
            )
            return answers, None, record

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
        questions = _questions(recipe, sentences=sentences, count=len(items))
        # An answer with no claim has nothing to decide.
        answers: dict[str, DecisionAnswer] = {}
        model = None
        fallback_record = None
        if questions:
            answers, model, fallback_record = await decide_items(state, questions, ctx)
        result = _grade(rule, len(items), questions, answers)
        return ScoreValue(
            result.value,
            result.passed,
            result.reason,
            {
                **result.data,
                **({"fallback": fallback_record} if fallback_record else {}),
                "judge": record(
                    model or (str(fallback_record["model"]) if fallback_record else None),
                    reply_model,
                ),
            },
        )

    return evaluate
