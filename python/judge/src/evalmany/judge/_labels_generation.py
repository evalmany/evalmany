"""Draft classifier labels from selected text for a person to review."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from evalmany.core import TokenUsage
from evalmany.core.internal import read_port_usage
from evalmany.core.util import canonical_json, describe_value, error_message

from ._draft import ask_draft, draft_messages, draft_prompt, provenance
from ._judge_options import check_model
from ._model import ModelClient
from ._reply import (
    fields_problem,
    read_object,
    read_reply_field,
    read_text_envelope,
    reply_unreadable,
)
from ._templates import check_label, classifier_labels_v1
from ._text import nonblank_text

_WHO = "generate_labels"
_SUBJECT = "label generation"


@dataclass(frozen=True, slots=True)
class LabelSuggestion:
    """A candidate name and when to use it. A person supplies the score after review."""

    label: str
    description: str
    metadata: dict[str, str | bool]


@dataclass(frozen=True, slots=True)
class GeneratedLabels:
    """Suggestions in reply order and the checked usage of the call, if reported."""

    rows: list[LabelSuggestion]
    usage: TokenUsage | None = None


async def generate_labels(
    *, model: ModelClient, rubric: str, examples: Sequence[str]
) -> GeneratedLabels:
    """Ask once for suggestions to review. Redact examples first: the model sees every string."""
    check_model(_WHO, model)
    nonblank_text(_WHO, "rubric", rubric)
    if (
        isinstance(examples, str | bytes | bytearray)
        or not isinstance(examples, Sequence)
        or not examples
    ):
        raise TypeError(
            f"{_WHO}: examples must be a nonempty sequence of strings, "
            f"got {describe_value(examples)}"
        )
    selected = [
        nonblank_text(_WHO, f"examples[{index}]", text) for index, text in enumerate(examples)
    ]
    template = classifier_labels_v1
    messages = draft_messages(
        _WHO,
        template,
        {"rubric": rubric, "examples": canonical_json(selected)},
        "Shorten the examples or rubric.",
    )
    prompt = draft_prompt(
        template, canonical_json({"examples": selected, "rubric": rubric}), messages
    )
    reply = await ask_draft(_SUBJECT, model, prompt.request)
    text, reply_model = read_text_envelope(reply, _SUBJECT)
    data = read_object(text, read_reply_field(reply, "json", _SUBJECT), _SUBJECT)
    problem = fields_problem(data, ("labels",))
    if problem:
        raise reply_unreadable(_SUBJECT, problem)
    metadata = provenance(model, prompt, reply_model)
    try:
        rows = _suggestions(data["labels"], metadata)
    except TypeError as error:
        raise reply_unreadable(_SUBJECT, error_message(error)) from error
    usage = read_port_usage(read_reply_field(reply, "usage", _SUBJECT), _SUBJECT)
    return GeneratedLabels(rows=rows, usage=usage)


def _suggestions(labels: object, metadata: dict[str, str | bool]) -> list[LabelSuggestion]:
    if not isinstance(labels, list) or not labels:
        raise TypeError("labels must be a nonempty array")
    seen: set[str] = set()
    draft: list[LabelSuggestion] = []
    for index, item in enumerate(labels):
        where = f"labels[{index}]"
        if not isinstance(item, dict):
            raise TypeError(f"{where} must be an object")
        problem = fields_problem(item, ("label", "description"))
        if problem:
            raise TypeError(f"{where} {problem}")
        label = nonblank_text(where, "label", item["label"])
        check_label(where, label)
        if label in seen:
            raise TypeError(f"{where} has duplicate label {describe_value(label)}")
        seen.add(label)
        description = nonblank_text(where, "description", item["description"])
        draft.append(LabelSuggestion(label, description, metadata.copy()))
    return draft
