# trialkit-core

Run LLM eval cases as repeated trials, apply verdict rules and set checks, and record events. Python runs use the same JSON Lines format as [`@trialkit/core`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md), so the `trialkit` CLI can report and compare them.

Writing tests in pytest? Start with [`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) instead of calling `run_eval` directly.

## Install

```sh
pip install trialkit-core
```

Requires Python 3.11 or later (`import trialkit.core`). No dependencies.

## Example: the definition form

```python
import asyncio

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    console_reporter,
    jsonl_file,
    rate,
    run_eval,
    scorer,
)

CAPITALS = {"France": "Paris", "Japan": "Tokyo"}


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")


def task(country: str) -> str:  # a plain function runs in a worker thread
    return CAPITALS.get(country, "")


definition = EvalDefinition(
    name="capital-cities",
    dataset=Dataset(
        id="capitals-v1",
        cases=[
            EvalCase(id="france", input="France", expected="Paris"),
            EvalCase(id="japan", input="Japan", expected="Tokyo"),
        ],
    ),
    task=task,
    scorers=[exact],
    checks=[rate("pass rate").at_least(0.9)],
)

result = asyncio.run(
    run_eval(definition, reporters=[console_reporter(), jsonl_file(dir="eval-results")])
)
for error in result.reporter_errors:  # a reporter can fail without changing an outcome
    print(f"reporter error: {error.name}: {error.message}")
raise SystemExit(0 if result.summary.ok and not result.reporter_errors else 1)
```

- For ordinary pytest tests, use [`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) instead of building a definition.
- Infrastructure problems and trialkit misuse are `error`, never quality failures. Other task, scorer, and test-body exceptions are `fail`; see [the error classification spec](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md#error-classification).

## Submodules

| Submodule               | Purpose                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `trialkit.core`         | Definitions, `run_eval`, `TrialContext`, `rate`, `ModelClient`, `DecisionClient`, `read_cases`, `cases_from_rows`, `from_async_stream`, and `read_runs`. |
| `trialkit.core.testing` | `trial_context` and `TestTrialContext` for scorer and task unit tests.                                                                                   |
| `trialkit.core.otel`    | `spans_of` to convert collected OpenTelemetry spans.                                                                                                     |
| `trialkit.core.util`    | `canonical_json`, `sha256_hex`, `trim_text`, `to_fixed`, `score_interval`, `describe_value`, `error_message`, and `is_plain_object`.                     |
| `trialkit.core.adapter` | `start_run`, `create_suite`, `eval_settings`, `create_eval_suite`, and helpers for runner adapters.                                                      |

## Definitions

- Exported definitions are frozen dataclasses, except protocols and `TrialContext`.
- `EvalDefinition` stores `None` for omitted policy fields. A run applies defaults from the policy table below, and a bound pytest suite can supply its own defaults.
- Integral floats such as `3.0` count as integers.

| Name                                                                                                                         | Options and defaults                                         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `EvalCase(id, input, expected=None, tags=(), metadata={}, skip=None, xfail=None)`                                            | `id` and `input` required                                    | A unique, non-empty id. `input`, `expected` and `metadata` must be JSON; `metadata` maps strings to strings, finite numbers or booleans. `tags` is a list or tuple of strings; `None` for `tags` or `metadata` means empty. `skip` and `xfail`, when set, are non-empty reasons; `xfail` turns `fail` into `xfail` and `pass` into `xpass`.                                                                                                                                                                              |
| `Dataset(*, cases, id=None)`                                                                                                 | `cases` required; `id` defaults to the eval name             | A non-empty ordered sequence of cases. The id is not part of the dataset hash.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `EvalDefinition(name, dataset, task, scorers, *, trials=None, verdict=None, early_stop=None, error_retries=None, checks=())` | First four required                                          | Scorer names are unique. Policy fields are keyword-only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `Task`                                                                                                                       | `(input)` or `(input, ctx)`                                  | A plain or async callable. Core passes `ctx` when the task can take two arguments.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Scorer`, `scorer(*, name, version)`                                                                                         | `name` and `version` required                                | A scorer has `name`, `version` and `score(case, output, ctx)`; the decorator makes one from a plain or async function. Change the version when the logic changes. Core reads all three once, when the run starts.                                                                                                                                                                                                                                                                                                        |
| `ScoreValue(value, passed, reason=None, data=None)`                                                                          | `value` and `passed` required                                | A scorer value is 0–1; a set-check value is any finite number. `passed` is a `bool`; `data` must be JSON. An invalid result is an `error`.                                                                                                                                                                                                                                                                                                                                                                               |
| `SetCheck`, `CasePredicate`                                                                                                  | A check has `name`, `evaluate(results)` and optional `where` | Check functions run synchronously in a worker thread. Predicates select cases by truthiness. Async functions and awaitable results are misuse.                                                                                                                                                                                                                                                                                                                                                                           |
| `rate(name, *, where=None, over="cases").at_least(threshold)`                                                                | `threshold` required, 0–1                                    | `over` is `"cases"` or `"trials"`; set `early_stop=False` for a fixed trial count. `rate(...)` alone is not a check. `tag(name)` selects cases with that tag.                                                                                                                                                                                                                                                                                                                                                            |
| `rate(name, *, where=None, over="cases").not_worse_than(baseline)`                                                           | `baseline` required                                          | Fails only when the whole 95% Newcombe interval of the change from `Rate(passes, n)` is below zero. Counts must be integers with `0 <= passes <= n` and `n >= 1`.                                                                                                                                                                                                                                                                                                                                                        |
| `mean(name, *, scorer, where=None).at_least(threshold)`                                                                      | `scorer` and `threshold` required, `threshold` 0–1           | Gates the mean `value` of the scorer named `scorer` over the pass and fail trials of the covered cases. Check data holds `mean`, `n` and `threshold`. Set `early_stop=False` for a fixed trial count. A trial without a score from the scorer (a wrong name, a task that raised, a test that did not score) ends the check in `error` (misuse); a missing score never counts as 0. No counted trial is `error`, never `skip`. It passes when the mean is at least `threshold - 1e-12`. `mean(...)` alone is not a check. |
| `with_usage(task, usage)`                                                                                                    | Both required                                                | Wraps a task and adds the `TokenUsage` that the synchronous `usage(output)` returns; the output is unchanged. Async usage functions and awaitable results are misuse.                                                                                                                                                                                                                                                                                                                                                    |

- **Snapshots and isolation:**
  - Core snapshots accepted scorer and set-check `data`, preserving dictionary insertion order; later edits cannot rewrite it.
  - An unreadable result (such as a failing dictionary access) is misuse, not a counted failure. A scorer's own `TypeError` stays a quality failure.
  - Distinct containers returned by dictionary reads keep their own values in score data and the automatic `run` attachment.
  - Each scorer receives the task output by reference and must treat it as read-only.
- **Validation and registration:**
  - `rate` requires a non-empty `name` and validates it before `where` and `over`.
  - Baseline counts must fit finite double-precision numbers. Both interval rules assume independent observations.
  - `over="trials"` and `mean(...)` are refused when `early_stop=True` and `trials > 1` because stopping changes case weights. Use fixed trials for trial-rate drift; case rates suit must-pass slices while majority verdicts can hide drift.
  - `Metadata` maps string keys to strings, finite numbers, or booleans. Invalid nested values fail without reading or formatting their contents.
  - Synchronous callback options refuse callable objects with an async `__call__` method at supply time. Plain callables returning an awaitable are misuse when called.
  - When a synchronous callback returns an awaitable, core closes an unstarted coroutine or cancels a pending `Task` or `Future` on its owner loop (or before a paused loop resumes). The same applies when a worker thread returns after its waiter leaves.
  - Registration captures ordered case IDs and declared marks before hashing (at declaration for a suite).
  - Use built-in `str` values for dataset and case IDs, tags, metadata keys, and skip/xfail reasons. Pass tags in a built-in `list` or `tuple` and metadata in a mapping with built-in `str`, `int`, `float`, or `bool` values; subclasses of those built-ins are refused.
  - `filter`, scorers, and `where` receive case views with tuple tags and read-only metadata; mutating a view cannot change registered IDs or marks.
  - An `EvalCase` subclass may add properties and methods, but cannot add instance fields or override base fields or their reads.
  - `run_case` resolves the supplied built-in `str` ID to the registered row and ignores replacement inputs, expected answers, or marks.
  - Policy counts (`trials`, `error_retries`, and `AtLeast.n`) must fit a finite double (at most `1.7976931348623157e308`); larger integers fail before reporters or tasks start.

| Policy option         | Default | Meaning                                                             |
| --------------------- | ------- | ------------------------------------------------------------------- |
| `trials`              | `1`     | Maximum counted pass/fail trials per case; an integer ≥ 1.          |
| `verdict` / `Verdict` | `"all"` | `"all"`, `"majority"`, or `AtLeast(n)` where 1 ≤ `n` ≤ `trials`.    |
| `early_stop`          | `True`  | Stop when remaining trials cannot change the verdict.               |
| `error_retries`       | `0`     | Extra trials for `error` only; errors do not count toward `trials`. |
| `checks`              | `()`    | Set checks evaluated after the cases.                               |

- When early stop ends a failing case early, the case reason says `earlyStop ended the case`. Set `early_stop=False` to request all counted trials.

## Set checks

- A trial-rate check (`over="trials"`, or `mean`) requires every requested counted observation from each covered `pass` or `fail` case.
- Missing observations make the check partial (`partial_checks`) and keep the run non-OK. The reason gives case coverage first when both are partial; otherwise it gives observed/requested trial counts.
- A requested observation total beyond the finite-double range is misuse; use fewer cases or trials.
- A check over only `xfail` or `xpass` cases is not partial.
- Only runtime skips inside a partial check's slice count. Suite `close()` reports each skip once in dataset order.
- `close()` reports failed or errored checks that the checks test missed, and names incomplete skipped checks with observed/requested counts.
- If a set-check callback raises `asyncio.CancelledError`, `evaluate` records `infrastructure` and `where` records `misuse`; reporters still close. Caller cancellation propagates.

## Running

- `await run_eval(definition, ...)` runs the dataset and returns `RunResult`.
- Adapter authors import `start_run` and `Run` from `trialkit.core.adapter` to run cases individually. Both entries check the definition and options first (`TypeError` for wrong types, `ValueError` for out-of-range values).
- Each definition-form trial gets fresh copies of exact built-in `dict`, `list`, and `tuple` containers in its case `input`. Container subclasses stay shared and untraversed; mutating one changes the dataset for later trials.
- Non-`dict` mappings are refused in inputs and expected values; `metadata` accepts mappings.

| Keyword option                     | Default   | Meaning                                                                                                                                                         |
| ---------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reporters`                        | `()`      | Reporters for the events. Core alone writes no file.                                                                                                            |
| `redact`                           | `None`    | Synchronous `redact(record) -> record` that replaces private evidence before every reporter sees it. See [Redact recorded evidence](#redact-recorded-evidence). |
| `concurrency`                      | `1`       | `run_eval` only: concurrent cases, an integer ≥ 1 or `math.inf`. A case's trials stay sequential.                                                               |
| `trial_timeout_ms`                 | `120_000` | Trial deadline in milliseconds, 1–2,147,483,647. A timeout is an `error`.                                                                                       |
| `run_timeout_ms`                   | `None`    | Whole-run case-execution deadline in milliseconds, 1–2,147,483,647. Stops in-flight trials and new work, not set checks or reporter closing.                    |
| `max_errors`                       | `None`    | Positive limit on error trials, retries included; stops in-flight and new work.                                                                                 |
| `labels`                           | `None`    | String-to-string run labels.                                                                                                                                    |
| `config`                           | `None`    | JSON object copied to `RunStarted` with its canonical `configHash`. Keep secrets out.                                                                           |
| `filter`                           | `None`    | Synchronous case predicate; non-matching cases skip with `filtered out`. Async functions and awaitable results are misuse.                                      |
| `sample`                           | `None`    | `SampleOptions`, `{"cases": n, "seed": s}`: keep at most `n` cases, spread over tag sets and chosen by `seed`, before `filter`.                                 |
| `partial_checks` / `PartialChecks` | `"skip"`  | `"skip"` or `"fail"` for checks with cases that did not run.                                                                                                    |
| `token_budget`                     | `None`    | Positive token limit. Once reached, no new trial starts; concurrent work can overshoot it. Report usage with `ctx.add_usage`.                                   |

- **Options and stop causes:**
  - Every optional keyword accepts `None` as its default. Pass reporters in a list or tuple, such as `[reporter]`.
  - Use snake_case options (`early_stop`, `trial_timeout_ms`). Unknown camelCase keywords and nearby typos suggest the Python spelling.
  - Return `ScoreValue(value, passed)`, not a dictionary; `pass` is the event field, not the constructor argument.
  - Python uses asyncio task cancellation, not a `signal` run option.
  - `summary.stopped_by` is `"tokenBudget"`, `"runTimeout"`, `"maxErrors"`, `"signal"`, or `"error"`, set only when that cause blocked or cut work; the run is then not `ok`.
  - Settled work keeps its result. A run with no case verdict, or a check made partial by a covered runtime skip, is also not `ok`.
  - A trial returning in response to its own deadline still records a timeout with no scores.
  - `filter` is synchronous; async functions and returned awaitables are refused before truthiness conversion. When `filter` raises, `run_eval` finishes the run and reraises. Before it reraises, and before a cancellation of the caller propagates, it waits for the bounded cleanup of the cases that it cut short.
  - `sample` takes `cases` (an integer from 1 to 2^53 − 1) and `seed` (a non-empty string), and refuses unknown keys. The same seed keeps the same cases of the same dataset in Python and TypeScript. A dropped case has no events or result, and neither `filter` nor set checks see it. `RunStarted.sample` records the rule, the dataset size and the kept ids.
  - The library reads no environment variable. Your app chooses the rule, for example `sample={"cases": 20, "seed": "pr"} if os.environ.get("CI_EVENT") == "pull_request" else None` ([guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#sample-cases-on-pull-requests)).
  - Caller cancellation that cuts work makes the run not `ok`, including trial one with no retries or a decided case. It records `stopped_by="signal"` unless an earlier cause stopped work; aborts after all work settled add no stop flag.
- **Adapter `Run` and snapshots:**
  - Adapter interface: `Run.id`, `await Run.run_case(case)`, and `await Run.finish()`.
  - A case must be in `run.cases`, the kept cases in dataset order, and can start only once. `run_case` raises a `RuntimeError` for a case that `sample` dropped.
  - `finish()` is idempotent: it evaluates checks and closes reporters even if a caller cancels its wait. Cases still running at `finish()` start no new trial and record no result; guards that already cut an unsettled trial still count in `summary.stopped_by`.
  - Cancelling `run_eval` or `run_case` propagates cancellation and leaves no completion events for interrupted cases or trials.
  - Core keeps the validated task and ordered lists of scorers and set checks at launch (or at declaration for a definition suite); later list edits do not alter the run.

### Redact recorded evidence

To keep passing outputs out of your history, use `omit_passing_outputs()` as `redact`:

```python
import asyncio

from triage_eval import definition  # your EvalDefinition

from trialkit.core import jsonl_file, omit_passing_outputs, run_eval

result = asyncio.run(
    run_eval(definition, reporters=[jsonl_file(dir="eval-results")], redact=omit_passing_outputs())
)
```

- Pass `redact` to `run_eval`, `start_run`, `create_suite`, `eval_settings`, and in pytest to `describe_eval` or `eval_suite`. `omit_passing_outputs(max_chars=...)` also clips long non-passing outputs. The default is no cap.
- A custom hook (`Redact`) takes a record (`RedactionRecord`, a `dict`) and returns its replacement synchronously. Compose policies with `redact=lambda record: omit(scrub(record))`, where `omit = omit_passing_outputs()` and `scrub` is your hook.
- Tasks, scorers, judges and set checks see the original data, and `RunResult` holds it. Reporters and core's runner diagnostics use the replacement. A hook that raises, returns an awaitable or returns invalid data replaces the affected evidence with `REDACTION_MARKER` (`[redaction failed]`) and makes the run not `ok` (`summary.error`, a `RunError`), without changing a verdict. See the [redaction contract](https://github.com/lzehrung/trialkit/blob/main/spec/redaction.md) for the records and limits.

### The config of a run

- Core snapshots and validates nested `config` containers before dataset hashing.
- That JSON object sets `RunStarted.config` and its canonical `configHash`; later source edits cannot alter them. Keep secrets out of `config`.

## The test form

- [`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) runs each test body as trials of a case via `trialkit.core.adapter` (its README documents `run`, `score`, and fixtures).
- Each trial records the implicit score `assert@1` (`assert` is a reserved score name).
- Each task call records a `run` attachment with a copy of its input and, if returned, its output. The first input sets `input_hash` and must match across every trial ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#fixtures)).
- Concurrent calls of the same suite test join one in-flight execution and get the same report or original error; later calls replay it. Cancelling one waiter cancels the shared execution and propagates to all waiters.
- Suite `close()` cancels active definition cases and test bodies (including serial work), waits for bounded cleanup, closes reporters, and blocks later task or body calls.
- Scheduled case or set-check tests skip without opening a run after closing. If initialization already started, `close()` joins it, waits for reporters, and returns problems. `Run.finish()` alone does not cancel active cases.
- Closing is the designed end of the suite, not caller cancellation: it adds no `stopped_by="signal"`, even with `concurrency > 1`. Unfinished cases and trials emit no completion events.
- `close()` reports completed look-ahead failures that their runner tests missed. It does not repeat native pytest failures or count close-cancelled cases as failures.
- Requested definition cases and look-ahead share capacity. At the default of `1`, overlapping requests run sequentially without look-ahead. When slots are full, requested cases wait rather than skip.

## Trial context

| Member                                                                                                            | Meaning                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `case_id`, `trial`                                                                                                | Case id and trial number, starting at 1.                                                                                                                                                         |
| `trace_id`                                                                                                        | String trace id, or `None` to clear it. Other values are misuse.                                                                                                                                 |
| `attach(name, value)`                                                                                             | Snapshots a JSON value and records it. `run` is reserved; convert dataclasses and other non-JSON values first.                                                                                   |
| `log(message, *, data=None)`                                                                                      | Emits a bounded trial log with optional JSON data.                                                                                                                                               |
| `add_usage(input_tokens=None, output_tokens=None, *, cached_input_tokens=None, reasoning_tokens=None, cost=None)` | Adds finite, non-negative counts and USD cost; counts round half up. `None` is not given and an empty call records nothing. A missing input or output count is zero when another field is given. |
| `metric(name, value)`                                                                                             | Records a finite number under a string name; the last value for a name wins. A non-string name is misuse.                                                                                        |
| `span(span)`, `spans`                                                                                             | Records finished agent operations; `spans` returns a tuple of detached copies in record order.                                                                                                   |
| `skip(reason)`                                                                                                    | Ends the case as skipped unless its verdict is already decided. The reason must be a string. Usage before the skip still counts.                                                                 |

- Task and scorer usage add to totals; `usage_by` separates them when a scorer reports usage.
- Context methods are thread-safe and do nothing after the trial ends; `skip` still raises a `BaseException`. Python has no context signal: cancellation reaches the asyncio task.
- Only reported contributions affect usage. An explicit zero-token call without details makes those details unknown; a silent trial does not. Only details known throughout a trial enter the run aggregate, tracked separately for totals and each source.
- `TokenUsage` fields default to `None` (unknown); trial and run totals zero-fill missing input and output counts.
- Cumulative usage and attribution sums must stay finite. Overflowing additions fail atomically and leave earlier totals and the token budget unchanged.
- A trial-to-run overflow ends the case in `error`, even after a verdict or `ctx.skip()`, and stops other work.
- Misuse trials keep attachments, logs, metrics, trace id, and finished spans. Duration clamps to zero if the clock moves backwards.
- The runner creates real trial contexts (`TrialContext` constructor parameters are private). For unit tests, call `trial_context(*, case_id="case", trial=1)` from `trialkit.core.testing` to create a `TestTrialContext` (exposing `attachments`, `usage`, `metrics`, `spans`, `case_id`, and `trial`; unseen by runs or reporters).
- `ctx.log("Retrieved documents", data={"count": 3})` records a `trialkit.log.v1` attachment with a one-based sequence and trial-relative microsecond offset. Limits: 8 KiB per entry, 1,000 entries and 256 KiB total per trial; invalid or excess input is misuse ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/trial-logs.md)). Use [run redaction](#redact-recorded-evidence) to remove private data from logs before reporters see them.

## Agent spans

- `Span` and `SpanAttributes` use event keys `name`, `spanId`, `attributes`, `status`, and optional `parentSpanId`, `start`, and `end`.
- Constraints: non-empty `name`; unique 1–64 code-point `spanId` per trial; parent recorded first; `status` is `"ok"` or `"error"`; finite non-negative trial-relative millisecond times with `start <= end`.
- Trial limits: at most 1,000 spans, 1,048,576 compact UTF-8 bytes, and 496 attribute nesting levels. Invalid spans are misuse ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/agent-spans.md)).
- Append-time ID checks scan the accepted ID set. Rejected spans reserve no ID or parent, so a retry may reuse the ID.
- Span snapshots and results support `copy.copy` and pickle using ordinary dicts and lists. `copy.deepcopy` uses Python's recursion limit and may raise `RecursionError` near ~200 levels.
- `tool_calls_of(spans)` projects `execute_tool` spans in record order to `ToolCall` (`name`, `arguments`, `hasArguments`, `result`, `hasResult`, `spanId`, `index`, optional `error=True`). Absent attributes and JSON `null` both read `None`; `hasArguments` and `hasResult` distinguish them.
- `model_calls_of(spans)` projects `chat` and `generate_content` spans in record order to `ModelCall` (`name`, `model`, `spanId`, `index`). Spans add no token usage.

### OpenTelemetry import

- `trialkit.core.otel.spans_of(readable_spans, *, origin_ns=None)` converts collected finished spans from one trace.
- `ReadableSpan`, `SpanContext`, `SpanStatus`, and `SpanStatusCode` are structural protocols: no OpenTelemetry SDK or global provider is needed.
- With `origin_ns`, times are relative milliseconds; without it, times are omitted. Parents come first, uncollected parents are detached, and resources, events, and links are ignored.
- JSON decoding runs only on `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.definitions`, `gen_ai.tool.call.arguments`, and `gen_ai.tool.call.result`. Malformed JSON and other strings stay text. Captured messages and tool data can hold secrets.

## Plain functions and threads

- Plain tasks, scorers, and set checks run in daemon worker threads; async tasks and scorers run on the event loop.
- Timed-out threads can continue with their results discarded and cannot keep the process alive; set SDK timeouts.
- Never call a blocking SDK inside an `async def`: it blocks the trial timer and cannot be interrupted. `asyncio.to_thread` uses the loop's default executor and can delay loop shutdown, so use it only for bounded work.
- Any task, scorer, or test body settling after its deadline ends in `error` with `trial timed out after <n> ms`, even if it blocked the timer.
- The captured clock decides expiry, not timer delivery; exact deadline settlement is on time. The first observed cutoff wins (including at worker entry); published run guards beat unchecked deadlines; when both deadlines expire in one check, the earlier deadline wins.
- Caller cancellation propagates without replacing a run guard that already cut the trial.
- `Run.finish()` disarms the run deadline and stops accepting trial evidence, usage, and stop causes before set checks start. Active trials keep their own deadlines and return their evidence and any earlier run cutoff to their callers.
- Core checks the captured clock at callback or worker entry and before awaiting returned work. Tasks settling after a trial or run cutoff skip their scorers.
- Core waits up to 0.25 seconds for cancelled async work to clean up (even if the caller cancels during cleanup), then cancels again and closes the coroutine. Cleanup errors do not end the run.
- Python-level fakes of `time.monotonic` or `time.perf_counter` (including default `freezegun`) fail as misuse before a run starts. The guard cannot detect native-level fakes or frozen OS clocks; keep real timers enabled so asyncio deadlines fire.

## Streaming tasks

`from_async_stream(stream, collect)` makes a task from a function that returns an async iterable of chunks, such as an async generator over an SDK stream. It reads every chunk, records the trial metric `firstChunkMs`, and returns `collect(chunks)`.

```python
import asyncio
from collections.abc import AsyncIterator

from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    from_async_stream,
    run_eval,
    scorer,
)


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    return ScoreValue(float(output == case.expected), output == case.expected)


async def tokens(question: str) -> AsyncIterator[str]:  # your app's own stream
    for word in ("Paris", " is", " the", " capital"):
        yield word


definition = EvalDefinition(
    name="streamed-answers",
    dataset=Dataset(cases=[EvalCase("france", "Capital of France?", "Paris is the capital")]),
    task=from_async_stream(tokens, "".join),
    scorers=[exact],
)
result = asyncio.run(run_eval(definition))
```

- `stream(input)` or `stream(input, ctx)` is a plain function. An `async def` function without `yield` returns a coroutine, which is misuse.
- `collect(chunks)` is a plain function of the list of chunks. `firstChunkMs` is the milliseconds from the start of the task to the first chunk; a stream with no chunk records none.
- When the trial times out or the run stops, the runner cancels the task, and the cancellation ends a read in progress. The task checks for the end of the trial after each read, after the close and before `collect`, and does not call `collect` after the end.
- The task closes the source (`aclose()`) on every exit, inline. It ignores an error of the close, a cancellation included, when it has another outcome; after a clean end, that error is the error of the task. A source with no close method, or `None` for it, closes as a no-op. A read or close that never settles ends with the trial timeout.
- `from_stream(stream, collect)` is the same for a blocking iterable. Core runs it in a worker thread, and it checks for the end of the trial before each read: a source stuck in `next()` cannot be interrupted. Use `from_async_stream` when the SDK has an async API.
- An error that `stream`, the source or `collect` raises passes unchanged to [the error contract](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md). The [contract](https://github.com/lzehrung/trialkit/blob/main/spec/streams.md) is the same as `fromStream` in TypeScript.

## Outcomes and results

- Trial outcomes (`TrialOutcome`) are `pass`, `fail`, and `error`. Case outcomes (`CaseOutcome`) add `skip`, `xfail`, and `xpass`; check outcomes (`CheckOutcome`) are `pass`, `fail`, `error`, and `skip`.
- The [shared verdict rules](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes) exclude errors from pass rates.
- Case and trial results are frozen dataclasses; score data, attachments, metric maps, and finished spans use ordinary Python containers.
- Each reporter, check, body score call, and result caller gets its own evidence, including on repeat `Run.finish()` calls.
- Validation and recording share one bounded snapshot, reading each member once and preserving source key order. A `run` attachment snapshot does not replace the task's output.
- Custom checks in adapter runs receive the name and message of `TrialResult.exception`. This field is `None` for `run_eval` and `start_run`, and events never record it. With `redact`, the runner does not receive the original traceback.
- Skipped cases keep earlier trial counts; skipped trials emit no `TrialCompleted`.

| Result type   | Constructor fields and defaults                                                                                                                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TokenUsage`  | `input_tokens=None`, `output_tokens=None`, `cached_input_tokens=None`, `reasoning_tokens=None`, `cost=None`                                                                                                             |
| `UsageBy`     | `task=None`, `scorers=None`                                                                                                                                                                                             |
| `ErrorInfo`   | Required `name`, `message`; `stack=None`, `cause=None`                                                                                                                                                                  |
| `Attachment`  | Required `name`, `value`                                                                                                                                                                                                |
| `Score`       | Required `name`, `version`, `value`, `passed`; `reason=None`, `data=None`                                                                                                                                               |
| `TrialResult` | Required `trial`, `outcome`, `scores`, `duration_ms`; `usage=None`, `metrics=None`, `error=None`, `trace_id=None`, `attachments=()`, `spans=()`, `exception=None`, `usage_by=None`, `error_class=None`                  |
| `CaseResult`  | Required `case_id`, `tags`, `outcome`, `trials`, `passes`, `failures`, `errors`; `reason=None`, `input_hash=None`                                                                                                       |
| `CheckResult` | Required `name`, `outcome`; `value=None`, `reason=None`, `data=None`, `error_class=None`                                                                                                                                |
| `RunSummary`  | Required `cases`, `checks`, `ok`, `duration_ms`, `usage`; `stopped_by=None`, `usage_by=None`, `error=None` (a `RunError` with `error_class="misuse"` and a `message`, from a failed `redact` hook; it makes `ok` false) |
| `RunResult`   | Required `run_id`, `eval_name`, `dataset_id`, `dataset_hash`, `cases`, `checks`, `summary`, `reporter_errors`                                                                                                           |

### Errors

- Infrastructure errors include timeouts, connection errors, and HTTP `400`–`599` responses.
- `InfrastructureError` brands your own outage errors. `is_infrastructure_error(value)` applies the bounded cause-chain rule, including `BaseExceptionGroup.exceptions`.
- Scorer-initiated cancellation is `infrastructure`: it records no score even if the scorer returns with cancellation pending or the body shields/catches cancellation.
- If a wait times out before the score coroutine starts, the call stays unawaited unless the scorer already ended cancelled. The first sticky problem remains the trial error, and unfinished scorer siblings stop.
- `ErrorInfo.stack` holds that error's traceback without frames marked hidden by core. Explicit causes keep separate `cause` stacks.
- Without an explicit cause, an unsuppressed Python exception context becomes the cause (`raise ... from None` omits it). JavaScript has no implicit context and records only explicit `cause`.

## JSON values

- Accepted types: `None`, booleans, finite numbers, strings, lists or tuples, and dicts with string keys.
- Dataset and config values forbid lone surrogates; attachments and score data keep them (escaped by the writer).
- Numbers use ECMAScript double semantics, so large integers round. Invalid values fail at supply time rather than during recording.
- Nesting limits (500 levels total per JSON line): `canonical_json` allows 500; config, attachment, and set-check data allow 499; case fields allow 498; scorer data allows 497 ([levels](https://github.com/lzehrung/trialkit/blob/main/spec/values.md#values-that-are-not-json)).

## Events and reporters

- Events are dicts using camelCase fields from the [event schema](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/events.schema.json).
- Exports: `Event`, `RunStarted`, `CaseStarted`, `TrialStarted`, `TrialCompleted`, `AttachmentAdded`, `CaseCompleted`, `CheckCompleted`, `RunCompleted`, `ScoreEvent`, `ErrorEvent`, and `SCHEMA_VERSION`. `RunStarted.library` holds the library version.
- A `CaseCompleted` event can include `test`, the selector supplied by the runner, and `tags` for a sampled case that skipped before `CaseStarted`.
- Event `time` uses a monotonic clock (`perf_counter_ns` plus a captured wall-time offset), so clock changes cannot reorder events.
- `RunCompleted.openCaseIds` lists started cases that had not completed when `finish()` closed the run (omitted when empty). Earlier trial events stay in the history, and open cases do not enter terminal counts; `finish()` neither waits for them nor admits late work.
- Error outcomes record optional `errorClass: "infrastructure" | "misuse"` on `TrialCompleted` and `CheckCompleted` before serialization strips brands and HTTP status fields.
- Results expose `TrialResult.error_class` and `CheckResult.error_class` (`None` when absent). Ordinary failures and older histories stay unclassified; schema version 1 is unchanged.

| Export                                           | Options and defaults                  | Meaning                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Reporter`                                       | `on_event(event)`, optional `close()` | Events are ordered; async methods run on the event loop. Synchronous callbacks, including `close()`, share one daemon worker thread per run and run in reporter list order. A reporter error is recorded once in `RunResult.reporter_errors`, stops its events, and never changes a verdict.        |
| `console_reporter(*, write=None, verbose=False)` | `write=None` prints to the console    | Prints a run summary; `verbose=True` includes passing cases and bounded trial logs.                                                                                                                                                                                                                 |
| `jsonl_file(*, dir=None, path=None)`             | Give exactly one of `dir` or `path`   | Writes one JSON event per line. `dir` makes a file per run; `path` must not already exist.                                                                                                                                                                                                          |
| `junit_file(*, dir=None, path=None)`             | Give exactly one of `dir` or `path`   | Writes one JUnit XML file per run when it completes: a test case for each case and each set check, as `junitFile` of `@trialkit/core/node` writes it ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md)). File names and options are those of `jsonl_file`, with `.xml`. |

- Optional `close` must be callable when present and not `None` (async `close` is valid); core validates this before work starts.
- With `dir`, writers name files `<slug>.<run id>.<extension>`. The run id keeps names unique across pytest-xdist workers; the slug replaces characters outside Unicode letters, numbers, `_`, `.`, and `-` with `-`, capped at 200 UTF-8 bytes and 100 characters. Explicit `path` values are not slugged.
- See the [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) for JSONL delivery and error handling, and the [reporter contract](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md) for JUnit XML output. JUnit requires hard links to publish without replacing existing files; use JSONL for full logs and check data.
- Each reporter gets its own [drain deadline](https://github.com/lzehrung/trialkit/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters) after the run. Check `reporter_errors` even on passing runs; timed-out synchronous callbacks continue in their daemon thread.
- A reporter cancelling its own callback records one `reporter_errors` entry. Further `on_event` calls stop, `close()` still runs unless the queue timed out, and caller cancellation still propagates.

## Statistics and hashing

- `wilson(passes, n)` returns `Interval(low, high)`; `rate_difference(a, b)` takes `Rate(passes, n)` values and returns `RateDifference(difference, low, high)`; `pass_rates(results)` returns `PassRates(cases, trials)`. They match TypeScript and validate counts.
- `dataset_hash(dataset)` returns `sha256:<hex>` of the canonical case JSON (omitting absent optional fields and empty tags or metadata), matching TypeScript hashes.
- `pass_at_k(passes, n, k)` estimates at least one pass in `k` trials; `pass_hat_k(passes, n, k)` estimates all `k` pass. Both sample without replacement and require integers `0 <= passes <= n` and `1 <= k <= n` (else `ValueError`). `pass_hat_k` returns at once for `passes < k` and for `passes == n`; `pass_at_k` returns at once for `passes == 0`, `k == 1` and `k > n - passes`. Otherwise the work grows with `k`.
- `pass_at_k` sums rare success chances directly to avoid rounding to zero when subtracting failure chances from `1`.
- Do not apply `pass_at_k` or `pass_hat_k` to multi-trial cases with `early_stop`: stopping biases the sample. The CLI `--k` option refuses those estimates.

## Cases from a file

- `read_cases(path)` reads a UTF-8 `.jsonl` or `.csv` file into ordered `EvalCase` values.
- JSON Lines requires `id` and `input`, and accepts `expected`, `tags`, `metadata`, `skip`, and `xfail`.
- CSV requires `id` and `input` columns. `expected` and semicolon-separated `tags` are optional; empty cells are absent; other columns become string metadata.
- Invalid or empty files, duplicate ids, or empty ids raise `TypeError` naming path and physical line; unreadable files raise `OSError` naming the path ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-a-file)).

## Cases from rows

- `cases_from_rows(rows, *, source, lines=None)` validates in-memory rows (from a database or API) using [`read_cases`](#cases-from-a-file) rules and the built-in ID/mark rules of registration.
- It returns new `EvalCase` values in row order without reading files or modifying `rows`. Tags and metadata are copied; `input` and `expected` stay shared. Optional `None` fields count as absent.

| Argument | Default  | Meaning                                                                                                                |
| -------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `rows`   | Required | A `list` of dicts with string keys.                                                                                    |
| `source` | Required | A non-empty `str` that says where the rows came from: a file path, `tickets-api`, or a table name.                     |
| `lines`  | `None`   | A sequence with one positive `int` per row: the line of the row in the source. Without it, messages give a row number. |

```python
from trialkit.core import Dataset, cases_from_rows

rows = [{"id": "refund", "input": "Refund my order.", "expected": "billing", "tags": None}]
dataset = Dataset(id="tickets", cases=cases_from_rows(rows, source="tickets table"))
```

- Validation errors raise `TypeError`: `<source>:<line>: <reason>` with `lines`, or `<source>: row <n>: <reason>` (1-based) without `lines`.
- Non-list or empty inputs raise `<source>: cases must be an array` or `<source>: no cases` ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-rows)).

## Reading JSON Lines files

- `read_runs(paths, *, attachments=None, run_ids=None, check=None, attachment_names_for_case=None)` returns an iterator of `FileRuns(file, runs, problems)`.
- `paths` is a list or tuple of files or directories; missing named paths raise `FileNotFoundError`. See the [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) for discovery, resolved paths, and event validation.
- `ReadRun` holds `run_id`, raw `events` (starting with `RunStarted`), selected `attachments`, and `complete` (`RunCompleted` tag present, not necessarily a valid summary).
- `run_ids` is a list of non-empty run ids (`None` selects all; empty list selects none). Unselected runs are omitted silently before checking event fields; invalid JSON or missing run ids still become line problems.
- `ReadProblem(reason, line=None)` explains omitted content; unreadable files produce a problem without a line.
- `ReadEvent` guarantees a string `type`, non-empty `runId`, and supported `schemaVersion`. The reader checks required-field presence (not payload types), keeps future event types, and passes only non-attachment events to synchronous `check` (returning a rejection reason or `None`).
- Selected attachments have the `AttachmentAdded` tag and a matched string `name`.
- `attachment_names_for_case` keeps attachment headers without their values for one case id. Explicitly named `attachments` still keep their values.
- `FileRuns.status` defaults to `None`: `"unreadable"` (read failed), `"empty"` (no nonblank line), or `"unusable"` (nonempty rejected content with no usable run; duplicate-only files stay usable).

Use `.get()` and narrow the payload before using it:

```python
from trialkit.core import ReadRun


def recorded_evidence(run: ReadRun) -> tuple[bool | None, int | None]:
    summary = next(
        (event.get("summary") for event in run.events if event["type"] == "RunCompleted"),
        None,
    )
    ok = summary.get("ok") if isinstance(summary, dict) else None
    trial = run.attachments[0].get("trial") if run.attachments else None
    return (
        ok if isinstance(ok, bool) else None,
        trial if isinstance(trial, int) and not isinstance(trial, bool) else None,
    )
```

## Model port

`ModelClient` connects judges and the `trialkit-judge` case generator (which re-exports it and adds `openai_model` and `anthropic_model`) to providers, matching `ModelClient` in `@trialkit/core`.

| Export                        | Contract                                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `ModelClient`                 | Protocol with `id` (`<provider>:<model>`) and `async generate(request) -> ModelReply`.                                                 |
| `ModelMessage`                | `ModelMessage(role, content)` message item.                                                                                            |
| `ModelRequest`                | `ModelRequest(messages, json_schema=None, temperature=None, max_output_tokens=None)`; `JsonSchema` is a dict with `name` and `schema`. |
| `ModelReply`                  | `ModelReply(text, model, json=None, usage=None)` with `TokenUsage`.                                                                    |
| `from_function(id, generate)` | Adapts a plain or async function into a `ModelClient`; plain functions run in a worker thread.                                         |

- A client returns text only for a finished answer. Cut, refused, filtered, failed, or empty replies raise `InfrastructureError`.

The decision port is separate from text generation. See [Decision models](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md).

| Export                               | Contract                                                                                                                                                                                             |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DecisionClient`                     | Protocol with `id` and `async decide(request) -> DecisionReply`.                                                                                                                                     |
| `DecisionRequest`                    | `DecisionRequest(state, questions)` with JSON `state` and named `DecisionQuestion` dicts (`yesNo`, `score` with ordered `levels`, or `choice` with `options`).                                       |
| `DecisionReply`                      | `DecisionReply(model, answers, usage=None)` with named `DecisionAnswer` dicts (yes probability or probability distribution, plus optional confidence for `score` and `choice`) and optional `usage`. |
| `from_decision_function(id, decide)` | Adapts a plain or async function into a `DecisionClient`; plain functions run in a worker thread.                                                                                                    |

## Utilities

Import these from `trialkit.core.util`, not from the package root. They match the [TypeScript utilities](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#utilities) with a smaller surface.

| Export                    | Meaning                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `canonical_json(value)`   | Canonical JSON with UTF-16 key ordering and ECMAScript numbers; rejects non-JSON, lone surrogates, and depth over 500.                      |
| `sha256_hex(text)`        | SHA-256 of UTF-8 text as 64 lowercase hex digits; rejects lone surrogates.                                                                  |
| `trim_text(text)`         | Removes ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C–U+001F.                                                            |
| `to_fixed(value, digits)` | `Number.prototype.toFixed`: rounds the exact value of the double, a tie to the larger magnitude.                                            |
| `score_interval(rate, n)` | Wilson's 95% interval for a rate and any finite `n > 0`; `wilson` for a whole count.                                                        |
| `describe_value(value)`   | Total value description for messages, clipped to 200 characters.                                                                            |
| `error_message(error)`    | Total error message; an empty exception message gives the class name (unlike TypeScript `errorMessage(new Error(""))`, which returns `""`). |
| `is_plain_object(value)`  | True for a mapping with string keys.                                                                                                        |

- `score_interval` returns finite, ordered bounds in `[0, 1]` for every positive finite effective sample size, including subnormals.
- `trialkit.core.internal` holds internal helpers shared across same-release trialkit packages with no compatibility guarantee ([`@trialkit/core/internal`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#utilities)).
- `discover_jsonl_files(paths, *, on_empty_directory=None)` in `trialkit.core.internal` shares history and trace discovery (matching `@trialkit/core/internal/node`). The optional callback receives each empty directory before path deduplication.

## Runner adapters

`trialkit.core.adapter` is runner-independent, powers [`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md), and matches the [TypeScript runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters).

| Export                                                                         | Contract                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start_run(definition, ...)` / `Run`                                           | Low-level adapter run entry exposing `id`, `run_case`, and `finish`.                                                                                                                                                                                                                |
| `create_suite(definition, *, name=None, ...)`                                  | Validates definition, captures its trial policy, and prepares a `Suite` (`name` defaults to eval name; other options match `run_eval`). Case IDs must be unique and cannot be `set checks` when checks exist.                                                                       |
| `Suite`, `SuiteTest`, `TestReport`                                             | `suite.tests` lists cases and optional `set checks`; `suite.unskipped_case_ids` lists unskipped IDs; `select(names)` passes selection; `new_session(reporter, *, serial=False)` creates a fresh session; `await test.run()` runs once; `await suite.close()` returns failure lines. |
| `eval_settings(name, *, task, ...)` / `EvalSettings`                           | Validates test-form settings (policy, `checks`, `run_eval` options without `name`/`concurrency`, plus `assertion_errors=(AssertionError,)`).                                                                                                                                        |
| `create_eval_suite(settings, cases, *, reporters=(), case_paths=None)`         | Builds `EvalSuite` (`cases` of `(id, CaseMarks)`, optional `checks`, `case_paths`, `new_session(reporter)`, `close()`); `await EvalTest.run(body)` runs trials.                                                                                                                     |
| `EvalTestContext`, `Body`, `CaseMarks`                                         | Async test-body interface (`run`, `score`, `skip`, `log`, `span`, `spans`, `task`); sync bodies use `run_from_thread` and `score_from_thread` (blocking calls on an event loop end the trial in `error` for misuse).                                                                |
| `Metadata`, `check_case_marks`, `misuse`                                       | Case metadata type, mark validation (naming `path` on error), and misuse exception branding.                                                                                                                                                                                        |
| `trial_counts`, `named_cases`, `LOG_ATTACHMENT`, `is_log_entry`, `format_logs` | Output formatting and v1 trial-log helpers.                                                                                                                                                                                                                                         |
| Constants                                                                      | `CHECKS_TEST="set checks"`, `DEFAULT_TRIAL_TIMEOUT_MS=120_000`.                                                                                                                                                                                                                     |

- **Policy sharing and validation:**
  - `resolve_policy(trials, verdict, early_stop, error_retries)` validates fields and returns a resolved `TrialPolicy`.
  - Pass it as the optional second argument to `create_suite` or `eval_settings` to set per-field defaults (built-in defaults apply when omitted). Both validate policy after applying defaults.
  - Suite registration and run start require real monotonic clocks.
  - Ordinary errors reading case metadata raise `TypeError` naming the case with the original error as `__cause__`. `KeyboardInterrupt` and `SystemExit` propagate unchanged.
- **Suite lifecycle:**
  - Run all tests and `close()` of one suite on the same event loop. Keep `set checks` last, and disable runner timeouts and retries.
  - Call `suite.set_test_targets(targets)` before the first test to record `RunnerTest` selectors by case id. Skip this step when no selectors are available.
  - Use `suite.diagnostic_labels()` for collection diagnostics only. It applies `redact` when set. Use the original labels for suite identity.
  - `close()` reports reporter errors, stopped runs, no verdict, unexpected partial checks, and a token budget without reported usage. Selecting only `set checks` deliberately does not fail.
  - After finishing a suite, `await suite.partial_cases()` returns covered and missing case ids for genuinely partial skipped checks in dataset order, helping adapters tell worker splits from intentional runner skips without re-evaluating `where`.
