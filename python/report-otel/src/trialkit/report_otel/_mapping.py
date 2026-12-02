"""What the reporter exports for an event: the attributes of spans and of their events.

This is the Python twin of the helper functions in `index.ts` of `@trialkit/report-otel`. The files
in `spec/fixtures/otel-export` pin what both write.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any, TypeGuard

from opentelemetry.util.types import AttributeValue

from trialkit.core import CheckCompleted, RunStarted, SpanAttributes, TrialCompleted
from trialkit.core.internal import json_text
from trialkit.core.util import describe_value

OPERATION = "gen_ai.operation.name"
_METADATA = "_dd.ml_obs.metadata"
# A whole number that a double holds exactly is at most this large.
_EXACT_INTS = 2**53
_SURROGATE = re.compile(r"[\ud800-\udfff]")

Primitive = str | bool | int | float


def wire_text(value: str, *, errors: str = "replace") -> str:
    """Match JavaScript's UTF-8 encoder without changing valid supplementary characters."""
    if _SURROGATE.search(value) is None:
        return value
    return value.encode("utf-16-le", "surrogatepass").decode("utf-16-le", errors)


def _claim_key(key: str, spellings: dict[str, str]) -> str:
    """Keep the scalar spelling, but never merge distinct native keys."""
    try:
        scalar = wire_text(key, errors="strict")
    except UnicodeDecodeError:
        raise TypeError(
            f"OpenTelemetry attribute key {describe_value(key)} cannot be encoded losslessly "
            "as UTF-8; use Unicode scalar characters in attribute keys"
        ) from None
    previous = spellings.setdefault(scalar, key)
    if previous != key:
        raise TypeError(
            f"OpenTelemetry attribute key {describe_value(key)} has the same UTF-8 spelling as "
            f"{describe_value(previous)}; use one Unicode scalar spelling for each attribute key"
        )
    return scalar


def run_attributes(event: RunStarted) -> dict[str, AttributeValue]:
    attributes: dict[str, AttributeValue] = {
        "trialkit.eval": wire_text(event["evalName"]),
        "trialkit.run_id": wire_text(event["runId"]),
        "trialkit.dataset.hash": wire_text(event["dataset"]["hash"]),
    }
    config_hash = event.get("configHash")
    if config_hash is not None:
        attributes["trialkit.config_hash"] = wire_text(config_hash)
    spellings: dict[str, str] = {}
    for key, value in event["labels"].items():
        attributes[_claim_key(f"trialkit.label.{key}", spellings)] = wire_text(value)
    return attributes


def trial_attributes(event: TrialCompleted) -> dict[str, AttributeValue]:
    """The outcome, scores, tokens and task trace id of a finished trial."""
    attributes: dict[str, AttributeValue] = {"trialkit.outcome": event["outcome"]}
    spellings: dict[str, str] = {}
    for score in event["scores"]:
        name = _claim_key(score["name"], spellings)
        attributes[f"trialkit.score.{name}.value"] = score["value"]
        attributes[f"trialkit.score.{name}.pass"] = score["pass"]
    for name, count in token_counts(event).items():
        attributes[f"trialkit.tokens.{name}"] = count
    trace_id = event.get("traceId")
    if trace_id is not None:
        attributes["trialkit.task_trace_id"] = wire_text(trace_id)
    return attributes


def trial_gen_ai_attributes(
    event: TrialCompleted, identity: Mapping[str, Any]
) -> dict[str, AttributeValue]:
    """The tokens, error type and metadata of a finished trial, for Datadog."""
    attributes: dict[str, AttributeValue] = {
        f"gen_ai.usage.{name}_tokens": count for name, count in token_counts(event).items()
    }
    error = event.get("error")
    if event["outcome"] == "error" and error is not None:
        attributes["error.type"] = wire_text(error["name"])
    fields: dict[str, Any] = {
        "case_id": event["caseId"],
        "trial": event["trial"],
        "outcome": event["outcome"],
        "scores": {
            score["name"]: {"value": score["value"], "pass": score["pass"]}
            for score in event["scores"]
        },
    }
    trace_id = event.get("traceId")
    if trace_id is not None:
        fields["task_trace_id"] = trace_id
    return {**attributes, **metadata(identity, fields)}


def token_counts(event: TrialCompleted) -> dict[str, int]:
    """The `input` and `output` tokens of a trial, for the ones that it reports."""
    usage = event.get("usage")
    counts: dict[str, int] = {}
    if usage is None:
        return counts
    if (input_tokens := usage.get("inputTokens")) is not None:
        counts["input"] = input_tokens
    if (output_tokens := usage.get("outputTokens")) is not None:
        counts["output"] = output_tokens
    return counts


def metadata(identity: Mapping[str, Any], fields: Mapping[str, Any]) -> dict[str, AttributeValue]:
    """The JSON object that Datadog merges into the metadata of a span: the run, then the fields."""
    return {_METADATA: json_text({**identity, **fields})}


def check_attributes(event: CheckCompleted) -> dict[str, AttributeValue]:
    attributes: dict[str, AttributeValue] = {
        "trialkit.check.name": wire_text(event["name"]),
        "trialkit.check.outcome": event["outcome"],
    }
    value = event.get("value")
    if value is not None:
        attributes["trialkit.check.value"] = value
    reason = event.get("reason")
    if reason is not None:
        attributes["trialkit.check.reason"] = wire_text(reason)
    return attributes


def log_attributes(entry: Mapping[str, Any]) -> dict[str, AttributeValue]:
    """The attributes of a `trialkit.log.v1` entry that `is_log_entry` accepted."""
    attributes: dict[str, AttributeValue] = {
        "trialkit.log.sequence": entry["sequence"],
        "trialkit.log.message": wire_text(entry["message"]),
    }
    if "data" in entry:
        attributes["trialkit.log.data"] = json_text(entry["data"])
    return attributes


def recorded_attributes(attributes: SpanAttributes) -> dict[str, AttributeValue]:
    """The attributes of a recorded span.

    A string, a number, a boolean and a list of one of them stay attributes. An object, a list of
    mixed values and `null` become JSON text.
    """
    spellings: dict[str, str] = {}
    recorded: dict[str, AttributeValue] = {}
    for key, value in attributes.items():
        if not key:
            raise TypeError('OpenTelemetry recorded attribute key "" is empty; use a nonempty key')
        recorded[_claim_key(key, spellings)] = _recorded_value(value)
    return recorded


def _recorded_value(value: object) -> AttributeValue:
    if isinstance(value, str | bool | int | float):
        return _primitive(value)
    if isinstance(value, list) and _is_primitive_list(value):
        return [_primitive(item) for item in value]
    return json_text(value)


def _primitive(value: Primitive) -> Primitive:
    """The value. A whole number that a double does not hold exactly is the double that it becomes,
    as in JavaScript, so that no exporter has to take a number of more than 64 bits."""
    if isinstance(value, str):
        return wire_text(value)
    if type(value) is int and abs(value) > _EXACT_INTS:
        return float(value)
    return value


def _is_primitive_list(items: list[Any]) -> TypeGuard[list[Primitive]]:
    """True for an empty list, and for a list of strings, of numbers or of booleans."""
    kinds = {_kind(item) for item in items}
    return len(kinds) == 0 or (len(kinds) == 1 and None not in kinds)


def _kind(value: object) -> str | None:
    """The JavaScript type of a JSON value, or `None` for `null`, a list and an object."""
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int | float):
        return "number"
    return "string" if isinstance(value, str) else None
