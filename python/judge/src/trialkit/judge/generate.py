"""Draft eval cases with one model call, for a person to review.

`generate_cases` asks a model once for new cases and returns them as rows. `write_cases` in
`trialkit.cases` writes them to a draft file. A person edits the draft and copies the cases that
they approve into the dataset. The references that the model writes are not ground truth.
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any

from trialkit.core import EvalCase, InfrastructureError, cases_from_rows
from trialkit.core.util import (
    canonical_json,
    case_row,
    describe_value,
    error_message,
    js_number,
    json_levels,
    sha256_hex,
    whole_number,
)

from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest
from ._reply import fields_problem, is_model_client, read_object, reply_unreadable
from ._templates import cases_v1, render

__all__ = ["GeneratedCases", "generate_cases"]

_WHO = "generate_cases"
_SUBJECT = "case generation"
_TAG = "generated"
_MAX_COUNT = 100
_MAX_SEED = 2**32 - 1
_DEFAULT_MAX_OUTPUT_TOKENS = 4096
_MAX_OUTPUT_TOKENS = 32_768
_MAX_TEMPERATURE = 2
_DEFAULT_TIMEOUT_MS = 120_000
# The longest delay that a timer of JavaScript takes. The TypeScript twin cannot take a longer one.
_MAX_TIMER_MS = 2**31 - 1
# The most bytes of the rendered prompts together. The reply text and the structured output each
# have at most as many.
_MAX_BYTES = 64 * 1024
# The case-file limit of trialkit-cases: a draft that has more levels cannot be a YAML file.
_MAX_CASE_FILE_DEPTH = 64
# A case file is a mapping (level 1) that holds the `cases` array (level 2) of the case objects.
_LEVELS_ABOVE_ROW = 2


@dataclass(frozen=True, slots=True)
class GeneratedCases:
    """The result of `generate_cases`."""

    # The new cases, in reply order. Each has the id `generated-<sha256 of its input>`, the tag
    # `generated` and the metadata `generated`, `generation.model`, `generation.replyModel`,
    # `generation.template`, `generation.seed`, `generation.sourceHash` and
    # `generation.promptHash`.
    rows: list[EvalCase[Any, Any]]
    # How many candidates were dropped because they repeated an existing case or an earlier one.
    discarded: int
    # The usage that the reply reported (`input_tokens`, `output_tokens`, ...). `None` when it
    # reported none: the cost is then unknown, never zero.
    usage: Mapping[str, float] | None = None


@dataclass(frozen=True, slots=True)
class _Options:
    """The options as the caller gave them."""

    model: ModelClient
    source: Mapping[str, Any]
    count: int
    existing: Sequence[Any] | None
    seed: int
    max_output_tokens: int
    temperature: float | None
    request_timeout_ms: float


@dataclass(frozen=True, slots=True)
class _Settings:
    """The options after the checks. `source` is what the model sees of the source."""

    model: ModelClient
    source: dict[str, Any]
    count: int
    ids: set[str]
    inputs: set[str]
    seed: int
    max_output_tokens: int
    temperature: float | None
    request_timeout_ms: float


@dataclass(frozen=True, slots=True)
class _Prompt:
    request: ModelRequest
    source_hash: str
    prompt_hash: str


async def generate_cases(  # noqa: PLR0913 - one keyword for each documented option
    *,
    model: ModelClient,
    source: Mapping[str, Any],
    count: int,
    existing: Sequence[Any] | None = None,
    seed: int = 0,
    max_output_tokens: int = _DEFAULT_MAX_OUTPUT_TOKENS,
    temperature: float | None = None,
    request_timeout_ms: float = _DEFAULT_TIMEOUT_MS,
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
    settings = _check(
        _Options(
            model, source, count, existing, seed, max_output_tokens, temperature, request_timeout_ms
        )
    )
    prompt = _render(settings)
    reply = await _ask(settings.model, prompt.request, settings.request_timeout_ms)
    return _read_reply(reply, settings, prompt)


def _check(options: _Options) -> _Settings:
    """Checks the options in the order of their documentation: the first problem wins."""
    if not is_model_client(options.model):
        raise TypeError(
            f"{_WHO}: model must be a ModelClient (an id and a generate function), "
            f"got {describe_value(options.model)}"
        )
    shown, seeds = _read_source(options.source)
    count = _integer("count", options.count, 1, _MAX_COUNT)
    existing = _existing_cases(options.existing)
    seed = _integer("seed", options.seed, 0, _MAX_SEED)
    max_output_tokens = _integer(
        "max_output_tokens", options.max_output_tokens, 1, _MAX_OUTPUT_TOKENS
    )
    temperature = _temperature(options.temperature)
    timeout = _timeout(options.request_timeout_ms)
    taken = [*existing, *seeds]
    return _Settings(
        model=options.model,
        source=shown,
        count=count,
        ids={case.id for case in taken},
        inputs={canonical_json(case.input) for case in taken},
        seed=seed,
        max_output_tokens=max_output_tokens,
        temperature=temperature,
        request_timeout_ms=timeout,
    )


def _read_source(source: object) -> tuple[dict[str, Any], list[EvalCase[Any, Any]]]:
    """The exactly one of `cases`, `documents` and `description`, as the model sees it."""
    if isinstance(source, Mapping) and len(source) == 1:
        if "cases" in source:
            seeds = _rows_to_cases(source["cases"], "source.cases")
            shown = [{"input": case.input, "expected": case.expected} for case in seeds]
            return {"cases": shown}, seeds
        if "documents" in source:
            return {"documents": _read_documents(source["documents"])}, []
        if "description" in source:
            _require_text("source.description", source["description"])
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
        _require_text(f"{path}.id", document["id"])
        _require_text(f"{path}.text", document["text"])
        if document["id"] in ids:
            raise TypeError(f"{_WHO}: two documents have the id {describe_value(document['id'])}")
        ids.add(document["id"])
        checked.append({"id": document["id"], "text": document["text"]})
    return checked


def _require_text(name: str, value: object) -> None:
    if not isinstance(value, str) or value == "":
        raise TypeError(f"{_WHO}: {name} must be a non-empty string, got {describe_value(value)}")


def _existing_cases(existing: Sequence[Any] | None) -> list[EvalCase[Any, Any]]:
    if existing is None:
        return []
    if not isinstance(existing, list | tuple):
        raise TypeError(
            f"{_WHO}: existing must be an array of cases, got {describe_value(existing)}"
        )
    return _rows_to_cases(existing, "existing") if existing else []


def _rows_to_cases(rows: object, source: str) -> list[EvalCase[Any, Any]]:
    """Validates cases or rows with `cases_from_rows`, the rule of the case files."""
    if isinstance(rows, list | tuple):
        rows = [case_row(row) if isinstance(row, EvalCase) else row for row in rows]
    return cases_from_rows(rows, source=source)


def _integer(name: str, value: object, low: int, high: int) -> int:
    number = whole_number(value)
    if number is None or not low <= number <= high:
        raise ValueError(
            f"{_WHO}: {name} must be an integer from {low} to {high}, got {describe_value(value)}"
        )
    return number


def _temperature(value: float | None) -> float | None:
    """A number from 0 to 2, or nothing: the request then has no temperature."""
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int | float) or not 0 <= value <= 2:
        raise ValueError(
            f"{_WHO}: temperature must be a number from 0 to {_MAX_TEMPERATURE}, "
            f"got {describe_value(value)}"
        )
    return value


def _timeout(value: float) -> float:
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not 0 < value <= _MAX_TIMER_MS
    ):
        raise ValueError(
            f"{_WHO}: request_timeout_ms must be a number above 0 and at most {_MAX_TIMER_MS}, "
            f"got {describe_value(value)}"
        )
    return value


def _render(settings: _Settings) -> _Prompt:
    """Renders the prompts, and hashes what the model sees.

    `source_hash` is the hash of the canonical JSON of the source, and `prompt_hash` the hash of
    the canonical JSON of the two messages.
    """
    source = _source_text(settings.source)
    system, user = render(
        cases_v1,
        {"count": str(settings.count), "seed": str(settings.seed), "source": source},
    )
    size = len(system.encode("utf-8")) + len(user.encode("utf-8"))
    if size > _MAX_BYTES:
        raise ValueError(
            f"{_WHO}: the rendered prompt has {size} bytes, and the limit is {_MAX_BYTES}. "
            "Use a shorter source"
        )
    messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    return _Prompt(
        request=ModelRequest(
            messages=(ModelMessage("system", system), ModelMessage("user", user)),
            json_schema={"name": cases_v1.id, "schema": cases_v1.schema},
            temperature=settings.temperature,
            max_output_tokens=settings.max_output_tokens,
        ),
        source_hash="sha256:" + sha256_hex(source),
        prompt_hash="sha256:" + sha256_hex(canonical_json(messages)),
    )


def _source_text(source: dict[str, Any]) -> str:
    """The canonical JSON of the source. A text that has a lone surrogate has none."""
    try:
        return canonical_json(source)
    except TypeError as error:
        reason = str(error).removeprefix("canonical_json: ")
        raise TypeError(f"{_WHO}: the source is not text that JSON can hold: {reason}") from error


async def _ask(model: ModelClient, request: ModelRequest, timeout_ms: float) -> ModelReply:
    """Calls the model once, and waits at most `timeout_ms`.

    After that it cancels the call and stops waiting, so a client that ignores the cancellation
    cannot hold the caller, and its late reply goes nowhere. Whatever goes wrong is raised as an
    infrastructure error with the cause. The cancellation of the awaiting task passes through, as
    in a judge.
    """

    async def call() -> ModelReply:
        return await model.generate(request)

    task = asyncio.ensure_future(call())
    task.add_done_callback(_retrieve)
    try:
        done, _ = await asyncio.wait({task}, timeout=timeout_ms / 1000)
        if not done:
            raise TimeoutError(f"timed out after {js_number(timeout_ms)} ms")
        return task.result()
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise InfrastructureError(
            f"{_SUBJECT} model call failed: {error_message(error)}"
        ) from error
    finally:
        await _cancel(task)


def _retrieve(task: asyncio.Future[Any]) -> None:
    """Marks the error of a task as read, so that a call that nobody awaits logs nothing."""
    if not task.cancelled():
        task.exception()


async def _cancel(task: asyncio.Task[Any]) -> None:
    """Cancels a task without waiting for one that ignores the cancellation."""
    if task.done():
        return
    task.cancel()
    # One loop turn for ordinary cleanup. A client that catches the cancellation and waits again
    # gets a second one, and its coroutine is closed.
    await asyncio.sleep(0)
    if task.done():
        return
    task.cancel()
    task.get_coro().close()


def _read_reply(reply: object, settings: _Settings, prompt: _Prompt) -> GeneratedCases:
    """Checks the whole reply, then drops the candidates that repeat a case.

    One candidate that is not valid rejects the reply: nothing is kept from it.
    """
    if not isinstance(reply, ModelReply):
        raise _unreadable(f"the reply must be a ModelReply, got {describe_value(reply)}")
    if not isinstance(reply.model, str):
        raise _unreadable(f"the reply model must be a string, got {describe_value(reply.model)}")
    candidates = _read_candidates(reply, settings.count)
    rows = _check_rows(candidates, _provenance(settings, prompt, reply.model))
    kept = _without_repeats(rows, settings)
    if not kept:
        raise InfrastructureError(
            f"{_SUBJECT} produced no new case: all {len(rows)} candidates repeat an existing "
            "case or an earlier candidate"
        )
    return GeneratedCases(rows=kept, discarded=len(rows) - len(kept), usage=reply.usage)


def _unreadable(detail: str) -> InfrastructureError:
    return reply_unreadable(_SUBJECT, detail)


def _read_candidates(reply: ModelReply, count: int) -> list[tuple[Any, Any]]:
    """The cases of the reply: exactly `{cases}`, `count` items of exactly `{input, expected}`."""
    data = _reply_object(reply)
    problem = fields_problem(data, ("cases",))
    if problem is not None:
        raise _unreadable(problem)
    cases = data["cases"]
    if not isinstance(cases, list):
        raise _unreadable(f'"cases" must be an array, got {describe_value(cases)}')
    if len(cases) != count:
        raise _unreadable(f'"cases" must have exactly {count} items, got {len(cases)}')
    return [_candidate(item, index) for index, item in enumerate(cases)]


def _reply_object(reply: ModelReply) -> dict[str, Any]:
    """The reply as an object, as a judge reads it.

    The reply text and the structured output each have at most 64 KiB, and each is checked on its
    own, also when the reader takes the other. The structured output is the `json` of the reply,
    whatever its kind: the reader takes only a `dict`, but any value that is supplied must be JSON
    and counts.
    """
    if isinstance(reply.text, str) and _size(reply.text) > _MAX_BYTES:
        raise _unreadable(f"the reply text has more than {_MAX_BYTES} bytes")
    if reply.json is not None:
        try:
            structured = canonical_json(reply.json)
        except TypeError as error:
            raise _unreadable(
                f"the structured output is not JSON: {error_message(error)}"
            ) from error
        if _size(structured) > _MAX_BYTES:
            raise _unreadable(f"the structured output has more than {_MAX_BYTES} bytes")
    return read_object(reply, _SUBJECT)


def _size(text: str) -> int:
    """The bytes of the text in UTF-8. A lone surrogate counts as 3, as in the TypeScript twin."""
    return len(text.encode("utf-8", errors="surrogatepass"))


def _candidate(item: object, index: int) -> tuple[Any, Any]:
    if not isinstance(item, dict):
        raise _unreadable(f"cases[{index}] must be an object, got {describe_value(item)}")
    problem = fields_problem(item, ("input", "expected"))
    if problem is not None:
        raise _unreadable(f"cases[{index}]: {problem}")
    return item["input"], item["expected"]


def _provenance(settings: _Settings, prompt: _Prompt, reply_model: str) -> dict[str, Any]:
    """What every row records about the call that made it."""
    return {
        "generated": True,
        "generation.model": settings.model.id,
        "generation.replyModel": reply_model,
        "generation.template": f"{cases_v1.id}@{cases_v1.version}",
        "generation.seed": settings.seed,
        "generation.sourceHash": prompt.source_hash,
        "generation.promptHash": prompt.prompt_hash,
    }


def _check_rows(
    candidates: Sequence[tuple[Any, Any]], metadata: Mapping[str, Any]
) -> list[EvalCase[Any, Any]]:
    """Validates every candidate with `cases_from_rows`, the rule of the case files.

    A candidate gets its id from its input only after the check, because a candidate that repeats
    an input would repeat its id and fail the check. Until then the id is the number of the
    candidate. A draft must also fit in a case file, so it must not have more levels than a case
    file may have.
    """
    rows = [
        {
            "id": str(index + 1),
            "input": input_value,
            **({"expected": expected} if expected is not None else {}),
            "tags": [_TAG],
            "metadata": dict(metadata),
        }
        for index, (input_value, expected) in enumerate(candidates)
    ]
    try:
        checked = cases_from_rows(rows, source="cases")
    except TypeError as error:
        raise _unreadable(str(error)) from error
    for index, case in enumerate(checked):
        if _LEVELS_ABOVE_ROW + json_levels(case_row(case)) > _MAX_CASE_FILE_DEPTH:
            raise _unreadable(
                f"cases: row {index + 1}: nested deeper than {_MAX_CASE_FILE_DEPTH} levels"
            )
    return checked


def _without_repeats(
    rows: Sequence[EvalCase[Any, Any]], settings: _Settings
) -> list[EvalCase[Any, Any]]:
    """Gives each row the id `generated-` and the SHA-256 of the canonical JSON of its input, and
    keeps the first row of each input.

    A row is dropped when its id or its canonical input is taken by an existing case or an earlier
    row. There is no trimming, no case folding and no similarity.
    """
    ids, inputs = settings.ids, settings.inputs
    kept: list[EvalCase[Any, Any]] = []
    for row in rows:
        canonical = canonical_json(row.input)
        row_id = f"generated-{sha256_hex(canonical)}"
        if row_id in ids or canonical in inputs:
            continue
        ids.add(row_id)
        inputs.add(canonical)
        kept.append(replace(row, id=row_id))
    return kept
