"""One model call that drafts cases for a person to review.

`generate_cases` and `generate_attacks` share it. A kind of draft says what is its own: the words of
its messages, its template, its tags and how it reads its own options. Everything else is here,
once: the shared options, the prompt and its hashes, the one call with its deadline, the strict
reply and the rows.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any

from evalmany.core import EvalCase, InfrastructureError, TokenUsage, cases_from_rows
from evalmany.core.internal import (
    MAX_CASE_FILE_DEPTH,
    case_row,
    case_row_too_deep,
    js_number,
    read_port_usage,
    retrieve_exception,
    whole_number,
)
from evalmany.core.util import canonical_json, describe_value, error_message, sha256_hex

from ._judge_options import check_model
from ._model import ModelClient, ModelMessage, ModelReply, ModelRequest
from ._reply import (
    check_temperature,
    fields_problem,
    read_object,
    read_reply_field,
    read_text_envelope,
    reply_unreadable,
)
from ._templates import GenerationTemplate, render

_TAG = "generated"
_MAX_COUNT = 100
_MAX_SEED = 2**32 - 1
_MAX_OUTPUT_TOKENS = 32_768
DEFAULT_MAX_OUTPUT_TOKENS = 4096
DEFAULT_TIMEOUT_MS = 120_000
# The longest delay that a timer of JavaScript takes. The TypeScript twin cannot take a longer one.
_MAX_TIMER_MS = 2**31 - 1
# The most bytes of the rendered prompts together. The reply text and the structured output each
# have at most as many.
_MAX_BYTES = 64 * 1024
_MAX_REPLY_DETAIL = 200


@dataclass(frozen=True, slots=True)
class GeneratedCases:
    """The result of `generate_cases` and `generate_attacks`."""

    # The new cases, in reply order. Each has the id `generated-<sha256 of its input>`, the tag
    # `generated` and the metadata `generated`, `generation.model`, `generation.replyModel`,
    # `generation.template`, `generation.seed`, `generation.sourceHash` and
    # `generation.promptHash`. `generate_attacks` adds tags, and `generation.technique` for a
    # rewrite.
    rows: list[EvalCase[Any, Any]]
    # How many candidates were dropped because they repeated an existing case or an earlier one.
    discarded: int
    # Checked port usage, without rounded or invented counts. None when unreported.
    usage: TokenUsage | None = None


@dataclass(frozen=True, slots=True)
class DraftOptions:
    """The options that every kind of draft takes, as the caller gave them."""

    model: ModelClient
    count: int
    existing: Sequence[Any] | None
    seed: int
    max_output_tokens: int
    temperature: float | None
    request_timeout_ms: float


@dataclass(frozen=True, slots=True)
class DraftPlan:
    """What a kind of draft makes of the options that only it has."""

    # The prompt of the call, and the schema of its reply.
    template: GenerationTemplate
    # What the model sees of the source, as a JSON value.
    shown: dict[str, Any]
    # The cases of the source. They count as existing cases, and never come back as rows.
    seeds: list[EvalCase[Any, Any]]
    # The tags of each row, after `generated`.
    tags: tuple[str, ...]
    # The provenance of each row, besides the keys that every draft records.
    metadata: dict[str, Any]
    # What to do when the prompt is too long: a sentence of advice.
    shorter: str
    # Whether the reply must give `null` as the `expected` value of each candidate.
    null_expected: bool


@dataclass(frozen=True, slots=True)
class DraftKind:
    """What differs between kinds of draft: the words of its messages and its replies."""

    # The function that the caller called, as its messages name it: `generate_cases`.
    who: str
    # What the call makes, as its messages name it: `case generation`.
    subject: str
    # Whether the input of each candidate must be a string.
    text_inputs: bool


@dataclass(frozen=True, slots=True)
class _Settings:
    """The options after the checks. `source` is what the model sees of the source."""

    kind: DraftKind
    template: GenerationTemplate
    model: ModelClient
    source: dict[str, Any]
    tags: tuple[str, ...]
    metadata: dict[str, Any]
    shorter: str
    null_expected: bool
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
    template: str
    source_hash: str
    prompt_hash: str


async def draft_rows(
    kind: DraftKind, options: DraftOptions, read: Callable[[], DraftPlan]
) -> GeneratedCases:
    """Ask a model once for `count` candidates, and return them as rows to review.

    `read` reads the options that only the kind has. It runs after the check of `model` and before
    the check of `count`. The function calls `model.generate` once: no retries, no cache, no refill.
    Options that are not valid raise `TypeError` or `ValueError` before the call. A call that
    fails, a reply that is not exactly `{"cases": [{"input", "expected"}]}` with `count` valid
    cases, and a reply without a new case raise `InfrastructureError`, and no case is returned. The
    cancellation of the task, `KeyboardInterrupt` and `SystemExit` pass through.
    """
    settings = _check(kind, options, read)
    prompt = _render(settings)
    reply = await ask_draft(
        kind.subject, settings.model, prompt.request, settings.request_timeout_ms
    )
    return _read_reply(reply, settings, prompt)


def _check(kind: DraftKind, options: DraftOptions, read: Callable[[], DraftPlan]) -> _Settings:
    """Checks the options in the order of their documentation: the first problem wins."""
    who = kind.who
    check_model(who, options.model)
    plan = read()
    count = _integer(who, "count", options.count, 1, _MAX_COUNT)
    existing = _existing_cases(who, options.existing)
    seed = _integer(who, "seed", options.seed, 0, _MAX_SEED)
    max_output_tokens = _integer(
        who, "max_output_tokens", options.max_output_tokens, 1, _MAX_OUTPUT_TOKENS
    )
    temperature = check_temperature(who, options.temperature)
    timeout = _timeout(who, options.request_timeout_ms)
    taken = [*existing, *plan.seeds]
    return _Settings(
        kind=kind,
        template=plan.template,
        model=options.model,
        source=plan.shown,
        tags=plan.tags,
        metadata=plan.metadata,
        shorter=plan.shorter,
        null_expected=plan.null_expected,
        count=count,
        ids={case.id for case in taken},
        inputs={canonical_json(case.input) for case in taken},
        seed=seed,
        max_output_tokens=max_output_tokens,
        temperature=temperature,
        request_timeout_ms=timeout,
    )


def require_text(who: str, name: str, value: object) -> None:
    """Raises a `TypeError` unless the value is a non-empty string."""
    if not isinstance(value, str) or value == "":
        raise TypeError(f"{who}: {name} must be a non-empty string, got {describe_value(value)}")


def seed_cases(cases: object) -> tuple[list[dict[str, Any]], list[EvalCase[Any, Any]]]:
    """The seed cases of a source, checked as the rule of the case files has it.

    The model sees only the `input` and the `expected` value of each (`None` when it has none).
    """
    seeds = _rows_to_cases(cases, "source.cases")
    return [{"input": case.input, "expected": case.expected} for case in seeds], seeds


def _existing_cases(who: str, existing: Sequence[Any] | None) -> list[EvalCase[Any, Any]]:
    if existing is None:
        return []
    if not isinstance(existing, list | tuple):
        raise TypeError(
            f"{who}: existing must be an array of cases, got {describe_value(existing)}"
        )
    return _rows_to_cases(existing, "existing") if existing else []


def _rows_to_cases(rows: object, source: str) -> list[EvalCase[Any, Any]]:
    """Validates cases or rows with `cases_from_rows`, the rule of the case files."""
    if isinstance(rows, list | tuple):
        rows = [case_row(row) if isinstance(row, EvalCase) else row for row in rows]
    return cases_from_rows(rows, source=source)


def _integer(who: str, name: str, value: object, low: int, high: int) -> int:
    number = whole_number(value)
    if number is None or not low <= number <= high:
        raise ValueError(
            f"{who}: {name} must be an integer from {low} to {high}, got {describe_value(value)}"
        )
    return number


def _timeout(who: str, value: float) -> float:
    if (
        isinstance(value, bool)
        or not isinstance(value, int | float)
        or not 0 < value <= _MAX_TIMER_MS
    ):
        raise ValueError(
            f"{who}: request_timeout_ms must be a number above 0 and at most {_MAX_TIMER_MS}, "
            f"got {describe_value(value)}"
        )
    return value


def _render(settings: _Settings) -> _Prompt:
    """Renders the prompts, and hashes what the model sees.

    `source_hash` is the hash of the canonical JSON of the source, and `prompt_hash` the hash of
    the canonical JSON of the two messages.
    """
    who = settings.kind.who
    template = settings.template
    source = _source_text(who, settings.source)
    messages = draft_messages(
        who,
        template,
        {"count": str(settings.count), "seed": str(settings.seed), "source": source},
        settings.shorter,
    )
    return draft_prompt(
        template, source, messages, settings.max_output_tokens, settings.temperature
    )


def draft_prompt(
    template: GenerationTemplate,
    source: str,
    messages: tuple[str, str],
    max_output_tokens: int = DEFAULT_MAX_OUTPUT_TOKENS,
    temperature: float | None = None,
) -> _Prompt:
    system, user = messages
    shown = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    return _Prompt(
        request=ModelRequest(
            messages=(ModelMessage("system", system), ModelMessage("user", user)),
            json_schema={"name": template.id, "schema": template.schema},
            temperature=temperature,
            max_output_tokens=max_output_tokens,
        ),
        template=f"{template.id}@{template.version}",
        source_hash="sha256:" + sha256_hex(source),
        prompt_hash="sha256:" + sha256_hex(canonical_json(shown)),
    )


def draft_messages(
    who: str, template: GenerationTemplate, values: Mapping[str, str], shorter: str
) -> tuple[str, str]:
    """The same UTF-8 limit applies to case, attack and label drafts."""
    system, user = render(template, values)
    size = len(system.encode("utf-8")) + len(user.encode("utf-8"))
    if size > _MAX_BYTES:
        raise ValueError(
            f"{who}: the rendered prompt has {size} bytes, and the limit is {_MAX_BYTES}. {shorter}"
        )
    return system, user


def _source_text(who: str, source: dict[str, Any]) -> str:
    """The canonical JSON of the source. A text that has a lone surrogate has none."""
    try:
        return canonical_json(source)
    except TypeError as error:
        reason = str(error).removeprefix("canonical_json: ")
        raise TypeError(f"{who}: the source is not text that JSON can hold: {reason}") from error


async def ask_draft(
    subject: str, model: ModelClient, request: ModelRequest, timeout_ms: float = DEFAULT_TIMEOUT_MS
) -> ModelReply:
    """Calls the model once, and waits at most `timeout_ms`.

    After that it cancels the call and stops waiting, so a client that ignores the cancellation
    cannot hold the caller, and its late reply goes nowhere. A reply that returns after the
    deadline is discarded too: a client that blocks the event loop still ends the call. Whatever
    goes wrong is raised as an infrastructure error with the cause. The cancellation of the
    awaiting task passes through, as in a judge.
    """

    async def call() -> ModelReply:
        return await model.generate(request)

    loop = asyncio.get_running_loop()
    context = contextvars.copy_context()
    task = loop.create_task(call(), context=context)
    task.add_done_callback(retrieve_exception)
    started = loop.time()
    timed_out = f"timed out after {js_number(timeout_ms)} ms"
    try:
        done, _ = await asyncio.wait({task}, timeout=timeout_ms / 1000)
        if not done:
            raise TimeoutError(timed_out)
        reply = task.result()
        if loop.time() - started >= timeout_ms / 1000:
            raise TimeoutError(timed_out)
        return reply
    except (asyncio.CancelledError, GeneratorExit, KeyboardInterrupt, SystemExit):
        raise
    except BaseException as error:
        raise InfrastructureError(f"{subject} model call failed: {error_message(error)}") from error
    finally:
        await _cancel(task, context)


async def _cancel(task: asyncio.Task[Any], context: contextvars.Context) -> None:
    """Cancels a task without waiting for one that ignores the cancellation."""
    if task.done():
        return
    task.cancel()
    # One loop turn for ordinary cleanup. A client that catches the cancellation and waits again
    # gets a second one, and its coroutine is closed in the task's context, so that its cleanup can
    # reset a `ContextVar`. An error of that cleanup must not replace the result of the call.
    await asyncio.sleep(0)
    if task.done():
        return
    task.cancel()
    with contextlib.suppress(Exception):
        context.run(task.get_coro().close)


def _read_reply(reply: ModelReply, settings: _Settings, prompt: _Prompt) -> GeneratedCases:
    """Checks the whole reply, then drops the candidates that repeat a case.

    One candidate that is not valid rejects the reply: nothing is kept from it.
    """
    subject = settings.kind.subject
    text, model = read_text_envelope(reply, subject)
    candidates = _reply_candidates(reply, text, settings)
    metadata = provenance(settings.model, prompt, model, settings)
    rows = _check_rows(candidates, metadata, settings)
    usage = read_port_usage(read_reply_field(reply, "usage", subject), subject)
    kept = _without_repeats(rows, settings)
    if not kept:
        raise InfrastructureError(
            f"{subject} produced no new case: all {len(rows)} candidates repeat an existing "
            "case or an earlier candidate"
        )
    return GeneratedCases(rows=kept, discarded=len(rows) - len(kept), usage=usage)


def _unreadable(subject: str, detail: str) -> InfrastructureError:
    if len(detail) > _MAX_REPLY_DETAIL:
        detail = detail[:_MAX_REPLY_DETAIL] + "…"
    return reply_unreadable(subject, detail)


def _read_candidates(data: dict[str, Any], settings: _Settings) -> list[dict[str, Any]]:
    """The cases of the reply: exactly `{cases}`, `count` items of exactly `{input, expected}`."""
    kind = settings.kind
    problem = fields_problem(data, ("cases",))
    if problem is not None:
        raise _unreadable(kind.subject, problem)
    cases = data["cases"]
    if not isinstance(cases, list):
        raise _unreadable(kind.subject, f'"cases" must be an array, got {describe_value(cases)}')
    if len(cases) != settings.count:
        raise _unreadable(
            kind.subject, f'"cases" must have exactly {settings.count} items, got {len(cases)}'
        )
    return [_candidate(item, index, settings) for index, item in enumerate(cases)]


def _reply_candidates(reply: ModelReply, text: str, settings: _Settings) -> list[dict[str, Any]]:
    """Check independent byte limits and use only the checked values in the draft."""
    subject = settings.kind.subject
    if _size(text) > _MAX_BYTES:
        raise _unreadable(subject, f"the reply text has more than {_MAX_BYTES} bytes")
    value = read_reply_field(reply, "json", subject)
    if value is not None:
        try:
            structured = canonical_json(value)
        except Exception as error:
            raise _unreadable(
                subject, f"the structured output is not JSON: {error_message(error)}"
            ) from error
        if _size(structured) > _MAX_BYTES:
            raise _unreadable(subject, f"the structured output has more than {_MAX_BYTES} bytes")
        if structured.startswith("{"):
            text = structured
    return _read_candidates(read_object(text, None, subject), settings)


def _size(text: str) -> int:
    """The bytes of the text in UTF-8. A lone surrogate counts as 3, as in the TypeScript twin."""
    return len(text.encode("utf-8", errors="surrogatepass"))


def _candidate(item: object, index: int, settings: _Settings) -> dict[str, Any]:
    kind = settings.kind
    if not isinstance(item, dict):
        raise _unreadable(
            kind.subject, f"cases[{index}] must be an object, got {describe_value(item)}"
        )
    problem = fields_problem(item, ("input", "expected"))
    if problem is not None:
        raise _unreadable(kind.subject, f"cases[{index}]: {problem}")
    if kind.text_inputs and not isinstance(item["input"], str):
        raise _unreadable(
            kind.subject,
            f"cases[{index}].input must be a string, got {describe_value(item['input'])}",
        )
    if settings.null_expected and item["expected"] is not None:
        raise _unreadable(
            kind.subject,
            f"cases[{index}].expected must be null, got {describe_value(item['expected'])}",
        )
    return item


def provenance(
    model: ModelClient, prompt: _Prompt, reply_model: str, cases: _Settings | None = None
) -> dict[str, Any]:
    """What every row records about the call that made it."""
    return {
        "generated": True,
        "generation.model": model.id,
        "generation.replyModel": reply_model,
        "generation.template": prompt.template,
        **({"generation.seed": cases.seed} if cases else {}),
        "generation.sourceHash": prompt.source_hash,
        "generation.promptHash": prompt.prompt_hash,
        **(cases.metadata if cases else {}),
    }


def _check_rows(
    candidates: Sequence[Mapping[str, Any]], metadata: Mapping[str, Any], settings: _Settings
) -> list[EvalCase[Any, Any]]:
    """Validates every candidate with `cases_from_rows`, the rule of the case files.

    A candidate gets its id from its input only after the check, because a candidate that repeats
    an input would repeat its id and fail the check. Until then the id is the number of the
    candidate. A draft must also fit in a case file, so it must not have more levels than a case
    file may have.
    """
    subject = settings.kind.subject
    rows = [
        {
            "id": str(index + 1),
            "input": candidate["input"],
            **({"expected": candidate["expected"]} if candidate["expected"] is not None else {}),
            "tags": [_TAG, *settings.tags],
            "metadata": dict(metadata),
        }
        for index, candidate in enumerate(candidates)
    ]
    try:
        checked = cases_from_rows(rows, source="cases")
    except TypeError as error:
        raise _unreadable(subject, str(error)) from error
    for index, case in enumerate(checked):
        if case_row_too_deep(case_row(case)):
            raise _unreadable(
                subject, f"cases: row {index + 1}: nested deeper than {MAX_CASE_FILE_DEPTH} levels"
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
