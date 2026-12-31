"""HTTP adapters for TypeSafe System One and OpenAI Decisions."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Literal, cast

from evalmany.core import (
    DecisionAnswer,
    DecisionClient,
    DecisionQuestion,
    DecisionReply,
    DecisionRequest,
    InfrastructureError,
    TokenUsage,
)
from evalmany.core.internal import MeteredResponseError, whole_number
from evalmany.core.util import canonical_json

from ._dialects import _is_count, _tokens
from ._http import Transport, check_transport
from ._model import _check_connection, _timeout_seconds
from .http import HttpTransport

Provider = Literal["typesafe", "openai"]


def _questions(provider: Provider, questions: list[DecisionQuestion]) -> Any:
    rows: list[dict[str, Any]] = []
    for q in questions:
        kind = q["kind"]
        row: dict[str, Any] = {
            "type": ("noul" if provider == "typesafe" else "predicate")
            if kind == "yesNo"
            else kind,
            "instructions": q["text"],
        }
        if provider == "openai":
            row["name"] = q["name"]
        if q["kind"] == "score":
            row["criteria" if provider == "typesafe" else "levels"] = (
                list(q["levels"])
                if provider == "typesafe"
                else [{"label": label} for label in q["levels"]]
            )
        elif q["kind"] == "choice":
            row["criteria" if provider == "typesafe" else "choices"] = (
                {label: label for label in q["options"]}
                if provider == "typesafe"
                else [{"value": label} for label in q["options"]]
            )
        rows.append(row)
    return (
        {q["name"]: row for q, row in zip(questions, rows, strict=True)}
        if provider == "typesafe"
        else rows
    )


def _probabilities(provider: Provider, id: str, raw: Any, q: DecisionQuestion) -> Any:
    if q["kind"] == "yesNo":
        raise InfrastructureError(f"{id}: invalid answer probabilities")
    expected: list[Any] = (
        list(range(len(q["levels"]))) if q["kind"] == "score" else list(q["options"])
    )
    if provider == "typesafe":
        if not isinstance(raw, dict):
            raise InfrastructureError(f"{id}: invalid answer probabilities")
        keys = [str(key) for key in expected]
        if set(raw) != set(keys):
            raise InfrastructureError(f"{id}: answer probability values do not match the question")
        values = [raw[key] for key in keys]
    else:
        if not isinstance(raw, list):
            raise InfrastructureError(f"{id}: invalid answer probabilities")
        entries: dict[Any, Any] = {}
        for item in raw:
            if not isinstance(item, dict):
                raise InfrastructureError(f"{id}: invalid probability value")
            key = item.get("value")
            if q["kind"] == "score":
                key = whole_number(key)
            if isinstance(key, bool) or not isinstance(key, str | int) or key in entries:
                raise InfrastructureError(f"{id}: invalid or duplicate probability value")
            if (
                q["kind"] == "score"
                and "label" in item
                and (
                    not isinstance(key, int)
                    or not 0 <= key < len(q["levels"])
                    or item["label"] != q["levels"][key]
                )
            ):
                raise InfrastructureError(f"{id}: answer level label does not match the question")
            entries[key] = item.get("probability")
        if set(entries) != set(expected):
            raise InfrastructureError(f"{id}: answer probability values do not match the question")
        values = [entries[key] for key in expected]
    return values if q["kind"] == "score" else dict(zip(expected, values, strict=True))


def _read_answer(
    provider: Provider, id: str, questions: dict[str, DecisionQuestion], name: Any, answer: Any
) -> DecisionAnswer:
    if not isinstance(name, str) or not isinstance(answer, dict):
        raise InfrastructureError(f"{id}: invalid decision answer")
    if answer.get("type") == "refusal":
        raise InfrastructureError(f"{id}: decision refused: {name}")
    q = questions.get(name)
    if q is None:
        raise InfrastructureError(f"{id}: unknown decision answer: {name}")
    kind = q["kind"]
    expected = ("noul" if provider == "typesafe" else "predicate") if kind == "yesNo" else kind
    if provider == "typesafe" and q["kind"] == "score" and "legend" in answer:
        legend = answer["legend"]
        levels = q["levels"]
        if not isinstance(legend, dict) or legend != {
            str(index): label for index, label in enumerate(levels)
        }:
            raise InfrastructureError(f"{id}: answer level labels do not match: {name}")
    if answer.get("type") != expected:
        raise InfrastructureError(f"{id}: wrong answer type: {name}")
    parsed: dict[str, Any] = {"kind": kind, "name": name}
    if kind == "yesNo":
        parsed["probability"] = answer.get("noul" if provider == "typesafe" else "probability")
    else:
        parsed["probabilities"] = _probabilities(provider, id, answer.get("probabilities"), q)
    if "confidence" in answer:
        parsed["confidence"] = answer["confidence"]
    return cast(DecisionAnswer, parsed)


def _provider_usage(id: str, value: Any) -> TokenUsage | None:
    if value is None:
        return None
    if not isinstance(value, dict):
        raise InfrastructureError(f"{id}: invalid usage")
    input_details = value.get("input_tokens_details")
    output_details = value.get("output_tokens_details")
    if input_details is not None and not isinstance(input_details, dict):
        raise InfrastructureError(f"{id}: invalid usage input_tokens_details")
    if output_details is not None and not isinstance(output_details, dict):
        raise InfrastructureError(f"{id}: invalid usage output_tokens_details")
    inputs = input_details if input_details is not None else {}
    outputs = output_details if output_details is not None else {}
    counts = {
        "input_tokens": value.get("input_tokens"),
        "output_tokens": value.get("output_tokens"),
        "total_tokens": value.get("total_tokens"),
        "cached_tokens": inputs.get("cached_tokens"),
        "cache_write_tokens": inputs.get("cache_write_tokens"),
        "reasoning_tokens": outputs.get("reasoning_tokens"),
    }
    for name, count in counts.items():
        if count is not None and not _is_count(count):
            raise InfrastructureError(f"{id}: invalid usage {name}")
    return _tokens(
        input_tokens=counts["input_tokens"],
        output_tokens=counts["output_tokens"],
        cached_input_tokens=counts["cached_tokens"],
        reasoning_tokens=counts["reasoning_tokens"],
    )


def _reply(provider: Provider, id: str, request: DecisionRequest, raw: Any) -> DecisionReply:
    tokens = _provider_usage(id, raw.get("usage") if isinstance(raw, dict) else None)
    try:
        if not isinstance(raw, dict) or not isinstance(raw.get("model"), str) or not raw["model"]:
            raise InfrastructureError(f"{id}: invalid decision reply")
        source = raw.get("answers")
        if provider == "typesafe" and isinstance(source, dict):
            rows = list(source.items())
        elif provider == "openai" and isinstance(source, list):
            rows = [(a.get("name") if isinstance(a, dict) else None, a) for a in source]
        else:
            raise InfrastructureError(f"{id}: invalid decision answers")
        questions = {question["name"]: question for question in request.questions}
        answers = [_read_answer(provider, id, questions, name, answer) for name, answer in rows]
        return DecisionReply(raw["model"], answers, tokens)
    except Exception as error:
        raise MeteredResponseError(str(error), tokens) from error


def _openai_part(state: Any) -> dict[str, Any]:
    if isinstance(state, str):
        return {"type": "input_text", "text": state}
    if isinstance(state, dict) or (
        isinstance(state, list) and all(isinstance(item, dict) for item in state)
    ):
        return {"type": "input_json", "data": state}
    return {"type": "input_text", "text": canonical_json(state)}


@dataclass(frozen=True, slots=True)
class _DecisionHttp:
    id: str
    model: str
    provider: Provider
    transport: Transport

    async def decide(self, request: DecisionRequest) -> DecisionReply:
        questions = list(request.questions)
        if self.provider == "typesafe":
            body = {
                "model": self.model,
                "state": request.state,
                "questions": _questions(self.provider, questions),
            }
        else:
            body = {
                "model": self.model,
                "input": [{"role": "user", "content": [_openai_part(request.state)]}],
                "questions": _questions(self.provider, questions),
            }
        return _reply(self.provider, self.id, request, await self.transport.post(body))


def _client(  # noqa: PLR0913 - provider and documented connection options
    provider: Provider,
    api_key: str,
    model: str,
    base_url: str,
    transport: HttpTransport | None,
    request_timeout_ms: float,
    headers: Mapping[str, str],
) -> DecisionClient:
    who = f"{provider}_decisions"
    base_url, _, _ = _check_connection(who, base_url, api_key, model)
    check_transport(who, transport)
    timeout = _timeout_seconds(who, request_timeout_ms)
    if request_timeout_ms > 2147483647:
        raise ValueError(
            f"{who}: request_timeout_ms must be at most 2147483647, "
            f"got {request_timeout_ms}; use a shorter request deadline"
        )
    id = f"{provider}:{model}"
    path = "/systemone" if provider == "typesafe" else "/decisions"
    return _DecisionHttp(
        id,
        model,
        provider,
        Transport(
            id,
            base_url + path,
            {**headers, "Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
            timeout,
            transport,
            api_key=api_key,
            base_url=base_url,
        ),
    )


def typesafe_decisions(
    *,
    api_key: str,
    model: str,
    base_url: str = "https://api.typesafe.ai/v1",
    transport: HttpTransport | None = None,
    request_timeout_ms: float = 120_000,
) -> DecisionClient:
    """Make a TypeSafe System One decision client."""
    return _client("typesafe", api_key, model, base_url, transport, request_timeout_ms, {})


def openai_decisions(
    *,
    api_key: str,
    model: str,
    base_url: str = "https://api.openai.com/v1",
    transport: HttpTransport | None = None,
    request_timeout_ms: float = 120_000,
) -> DecisionClient:
    """Make an OpenAI Decisions client."""
    return _client("openai", api_key, model, base_url, transport, request_timeout_ms, {})
