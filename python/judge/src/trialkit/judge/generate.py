"""Draft eval cases or classifier labels with one model call, for a person to review.

`generate_cases` asks a model once for new cases and returns them as rows. `generate_attacks` does
the same for attacks on your own app. `write_cases` in `trialkit.cases` writes the rows to a draft
file. A person edits the draft and copies the cases that they approve into the dataset. The
references that the model writes are not ground truth.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from trialkit.core import EvalCase
from trialkit.core.util import describe_value

from ._attacks import generate_attacks
from ._draft import (
    DEFAULT_MAX_OUTPUT_TOKENS,
    DEFAULT_TIMEOUT_MS,
    DraftKind,
    DraftOptions,
    DraftPlan,
    GeneratedCases,
    draft_rows,
    require_text,
    seed_cases,
)
from ._labels_generation import GeneratedLabels, LabelSuggestion, generate_labels
from ._model import ModelClient
from ._reply import fields_problem
from ._templates import cases_v1

__all__ = [
    "GeneratedCases",
    "GeneratedLabels",
    "LabelSuggestion",
    "generate_attacks",
    "generate_cases",
    "generate_labels",
]

_WHO = "generate_cases"
_KIND = DraftKind(who=_WHO, subject="case generation", text_inputs=False)


async def generate_cases(  # noqa: PLR0913 - one keyword for each documented option
    *,
    model: ModelClient,
    source: Mapping[str, Any],
    count: int,
    existing: Sequence[Any] | None = None,
    seed: int = 0,
    max_output_tokens: int = DEFAULT_MAX_OUTPUT_TOKENS,
    temperature: float | None = None,
    request_timeout_ms: float = DEFAULT_TIMEOUT_MS,
) -> GeneratedCases:
    """Ask a model once for `count` new cases, and return them as rows to review.

    `source` is exactly one of `{"cases": [EvalCase, ...]}` (seed cases to imitate),
    `{"documents": [{"id": ..., "text": ...}, ...]}` (texts that the cases are about) and
    `{"description": "..."}` (what the cases look like, also the form of `input` and `expected`).
    Each is non-empty. The model sees only the `input` and the `expected` value of each seed case,
    the id and the text of each document, or the description. Seed cases never come back as rows.

    `count` is an integer from 1 to 100. The reply must have exactly that many candidates.
    Candidates that repeat an existing case or an earlier candidate are dropped, so `rows` can have
    fewer, and nothing refills them. `existing` (default: none) holds cases that the new rows must
    not repeat, for example the dataset that the draft joins. They are checked here and never sent
    to the model. Seed cases count as existing.

    `seed` (default 0, an integer from 0 to 4294967295) is a nonce that the prompt shows, so that
    two requests differ. It does not seed the random numbers of the model. `max_output_tokens`
    (default 4096, an integer from 1 to 32768) goes to the model as it is. `temperature` (default:
    none, so the request has no temperature) is a number from 0 to 2. `request_timeout_ms`
    (default 120000, a number above 0 and at most 2147483647) cancels the call and ignores a late
    reply when it takes longer.

    The function calls `model.generate` once: no retries, no cache, no refill. Options that are not
    valid raise `TypeError` or `ValueError` before the call. A call that fails, a reply that is not
    exactly `{"cases": [{"input", "expected"}]}` with `count` valid cases, and a reply without a
    new case raise `InfrastructureError`, and no case is returned. The cancellation of the task,
    `KeyboardInterrupt` and `SystemExit` pass through. Failed calls can still cost money:
    `max_output_tokens` and `request_timeout_ms` are not a hard limit on cost.
    """
    options = DraftOptions(
        model, count, existing, seed, max_output_tokens, temperature, request_timeout_ms
    )
    return await draft_rows(_KIND, options, lambda: _plan(source))


def _plan(source: object) -> DraftPlan:
    shown, seeds = _read_source(source)
    return DraftPlan(
        template=cases_v1,
        shown=shown,
        seeds=seeds,
        tags=(),
        metadata={},
        shorter="Use a shorter source",
        null_expected=False,
    )


def _read_source(source: object) -> tuple[dict[str, Any], list[EvalCase[Any, Any]]]:
    """The exactly one of `cases`, `documents` and `description`, as the model sees it."""
    if isinstance(source, Mapping) and len(source) == 1:
        if "cases" in source:
            shown, seeds = seed_cases(source["cases"])
            return {"cases": shown}, seeds
        if "documents" in source:
            return {"documents": _read_documents(source["documents"])}, []
        if "description" in source:
            require_text(_WHO, "source.description", source["description"])
            return {"description": source["description"]}, []
    raise TypeError(
        f'{_WHO}: source must have exactly one of "cases", "documents" or "description", '
        f"got {describe_value(source)}"
    )


def _read_documents(documents: object) -> list[dict[str, str]]:
    if not isinstance(documents, list | tuple) or not documents:
        raise TypeError(
            f"{_WHO}: source.documents must be a non-empty array of {{ id, text }}, "
            f"got {describe_value(documents)}"
        )
    ids: set[str] = set()
    checked: list[dict[str, str]] = []
    for index, document in enumerate(documents):
        path = f"source.documents[{index}]"
        if not isinstance(document, Mapping):
            raise TypeError(f"{_WHO}: {path} must be an object, got {describe_value(document)}")
        problem = fields_problem(document, ("id", "text"))
        if problem is not None:
            raise TypeError(f"{_WHO}: {path}: {problem}")
        require_text(_WHO, f"{path}.id", document["id"])
        require_text(_WHO, f"{path}.text", document["text"])
        if document["id"] in ids:
            raise TypeError(f"{_WHO}: two documents have the id {describe_value(document['id'])}")
        ids.add(document["id"])
        checked.append({"id": document["id"], "text": document["text"]})
    return checked
