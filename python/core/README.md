# trialkit-core

Run LLM eval cases as repeated trials, apply verdict rules and set checks, and record events. Python runs use the same JSON Lines format as [`@trialkit/core`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md), so the `trialkit` CLI can report and compare them.

## Install

```sh
pip install trialkit-core
```

Python 3.11 or later; import `trialkit.core`. No dependencies.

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
- Infrastructure problems and trialkit misuse are `error`, never quality failures. Other task, scorer and test-body exceptions are `fail`; see [the error classification spec](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md#error-classification).

## Definitions

The exported definitions are frozen dataclasses, except protocols and `TrialContext`. `EvalDefinition` stores `None` for omitted policy fields. A run applies the effective defaults in the policy table below, and a bound pytest suite can supply its own defaults. Integral floats such as `3.0` count as integers.

| Name                                                                                                                         | Options and defaults                                         | Meaning                                                                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EvalCase(id, input, expected=None, tags=(), metadata={}, skip=None, xfail=None)`                                            | `id` and `input` required                                    | A unique, non-empty id. `input`, `expected` and `metadata` must be JSON; `metadata` maps strings to strings, finite numbers or booleans. `tags` is a list or tuple of strings; `None` for `tags` or `metadata` means empty. `skip` and `xfail`, when set, are non-empty reasons; `xfail` turns `fail` into `xfail` and `pass` into `xpass`. |
| `Dataset(*, cases, id=None)`                                                                                                 | `cases` required; `id` defaults to the eval name             | A non-empty ordered sequence of cases. The id is not part of the dataset hash.                                                                                                                                                                                                                                                              |
| `EvalDefinition(name, dataset, task, scorers, *, trials=None, verdict=None, early_stop=None, error_retries=None, checks=())` | First four required                                          | Scorer names are unique. Policy fields are keyword-only.                                                                                                                                                                                                                                                                                    |
| `Task`                                                                                                                       | `(input)` or `(input, ctx)`                                  | A plain or async callable. Core passes `ctx` when the task can take two arguments.                                                                                                                                                                                                                                                          |
| `Scorer`, `scorer(*, name, version)`                                                                                         | `name` and `version` required                                | A scorer has `name`, `version` and `score(case, output, ctx)`; the decorator makes one from a plain or async function. Change the version when the logic changes.                                                                                                                                                                           |
| `ScoreValue(value, passed, reason=None, data=None)`                                                                          | `value` and `passed` required                                | A scorer value is 0–1; a set-check value is any finite number. `passed` is a `bool`; `data` must be JSON. An invalid result is an `error`.                                                                                                                                                                                                  |
| `SetCheck`, `CasePredicate`                                                                                                  | A check has `name`, `evaluate(results)` and optional `where` | Check functions run synchronously in a worker thread. Predicates select cases by truthiness. Async functions and awaitable results are misuse.                                                                                                                                                                                              |
| `rate(name, *, where=None, over="cases").at_least(threshold)`                                                                | `threshold` required, 0–1                                    | `over` is `"cases"` or `"trials"`; set `early_stop=False` for a fixed trial count. `rate(...)` alone is not a check. `tag(name)` selects cases with that tag.                                                                                                                                                                               |
| `rate(name, *, where=None, over="cases").not_worse_than(baseline)`                                                           | `baseline` required                                          | Fails only when the whole 95% Newcombe interval of the change from `Rate(passes, n)` is below zero. Counts must be integers with `0 <= passes <= n` and `n >= 1`.                                                                                                                                                                           |
| `with_usage(task, usage)`                                                                                                    | Both required                                                | Wraps a task and adds the `TokenUsage` that the synchronous `usage(output)` returns; the output is unchanged. Async usage functions and awaitable results are misuse.                                                                                                                                                                       |

Core snapshots accepted scorer and set-check `data`, preserving dictionary insertion order; later mutations cannot rewrite it. An unreadable result (for example, a dictionary access that raises) is misuse, not a counted failure. A scorer's own `TypeError` remains a quality failure.
Distinct containers returned by dictionary reads keep their own values in score data and in the automatic `run` attachment.
Each scorer receives the task's original output as its own argument. Reassigning it does not change another scorer's argument. Nested application values remain shared.

Baseline counts must fit finite double-precision numbers. `over="trials"` is refused when `early_stop=True` and `trials > 1`, because stopping changes case weights. Use fixed trials for trial-rate drift. Case rates suit must-pass slices, but a majority verdict can hide drift. Both interval rules assume independent observations.

`rate` requires a non-empty name and checks it before `where` and `over`.

`Metadata` is a mapping from string keys to strings, finite numbers or booleans. Invalid nested values are rejected without reading or formatting their contents.

Synchronous callback options also refuse callable objects with an async `__call__` method when supplied. A plain callable that returns an awaitable is misuse when called.
When a synchronous callback returns an awaitable, core closes an unstarted coroutine or cancels a pending Task or Future on its owner loop, or before a paused loop resumes. The same rule applies when work in a thread returns after its waiter is gone.

`run_case` resolves the supplied built-in `str` ID to the registered dataset row. It ignores replacement input, expected answers and marks, so the verdict uses the hashed dataset.
Registration captures ordered case IDs and declared marks before hashing. Use built-in `str` values for dataset and case IDs, tags, metadata keys, and skip and xfail reasons. Supply tags in a built-in `list` or `tuple` and metadata in a mapping with built-in `str`, `int`, `float` or `bool` values. Registration refuses subclasses of those built-in types. A suite registers at declaration. `filter`, scorers and `where` receive case views with tuple tags and read-only metadata; changing a view cannot change the registered ID or marks. An `EvalCase` subclass may add properties and methods, but not extra instance fields or overrides of the base fields or their reads.

Policy counts (`trials`, `error_retries` and `AtLeast.n`) must fit a finite double. Larger integers fail before reporters or tasks start; use a count at most `1.7976931348623157e308`.

| Policy option         | Default | Meaning                                                             |
| --------------------- | ------- | ------------------------------------------------------------------- |
| `trials`              | `1`     | Maximum counted pass/fail trials per case; an integer ≥ 1.          |
| `verdict` / `Verdict` | `"all"` | `"all"`, `"majority"`, or `AtLeast(n)` where 1 ≤ `n` ≤ `trials`.    |
| `early_stop`          | `True`  | Stop when the remaining trials cannot change the verdict.           |
| `error_retries`       | `0`     | Extra trials for `error` only; errors do not count toward `trials`. |
| `checks`              | `()`    | Set checks evaluated after the cases.                               |

When early stop ends a failing case before its counted-trial limit, the case reason says `earlyStop ended the case`. Set `early_stop=False` to request all counted trials.

## Set checks

A trial-rate check needs every requested counted observation from each covered `pass` or `fail` case. Missing observations make the check partial (`partial_checks`) and keep the run non-OK. The reason gives case coverage first when both are partial; otherwise it gives the observed/requested trial counts. A requested observation total beyond the finite-double range is misuse; use fewer cases or trials.

A check over only `xfail` or `xpass` cases is not partial. Only runtime skips inside a partial check's slice count; suite close reports each such skip once, in dataset order. Close reports failed or errored checks that the checks test did not report, and names any incomplete skipped checks with their observed/requested counts.

If a set-check callback raises `asyncio.CancelledError`, `evaluate` records infrastructure and `where` records misuse; reporters still close. Caller cancellation propagates.

## Running

`await run_eval(definition, ...)` runs the dataset and returns a `RunResult`. Adapter authors import `start_run` and `Run` from `trialkit.core.adapter` to run cases one by one. Both entry points check the definition and the options first: a wrong type raises `TypeError`, and an out-of-range value raises `ValueError`.

Each definition-form trial gets fresh copies of the exact built-in `dict`, `list` and `tuple` containers in its case input. Container subclasses are shared and not traversed, so a task or scorer that mutates one changes the dataset and what later trials see. Non-`dict` mappings are refused in inputs and expected values; metadata accepts mappings.

| Keyword option                     | Default   | Meaning                                                                                                                                         |
| ---------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `reporters`                        | `()`      | Reporters for the events. Core alone writes no file.                                                                                            |
| `concurrency`                      | `1`       | `run_eval` only: concurrent cases, an integer ≥ 1 or `math.inf`. A case's trials stay sequential.                                               |
| `trial_timeout_ms`                 | `120_000` | Trial deadline in milliseconds, 1–2,147,483,647. A timeout is an `error`.                                                                       |
| `run_timeout_ms`                   | `None`    | Whole-run case-execution deadline in milliseconds, 1–2,147,483,647. It stops in-flight trials and new work, not set checks or reporter closing. |
| `max_errors`                       | `None`    | Positive limit on error trials, retries included; stops in-flight and new work.                                                                 |
| `labels`                           | `None`    | String-to-string run labels.                                                                                                                    |
| `config`                           | `None`    | JSON object copied to `RunStarted` with its canonical `configHash`. Keep secrets out.                                                           |
| `filter`                           | `None`    | Synchronous case predicate; non-matching cases skip with `filtered out`. Async functions and awaitable results are misuse.                      |
| `partial_checks` / `PartialChecks` | `"skip"`  | `"skip"` or `"fail"` for checks with cases that did not run.                                                                                    |
| `token_budget`                     | `None`    | Positive token limit. Once reached, no new trial starts; concurrent work can overshoot it. Report usage with `ctx.add_usage`.                   |

Every optional keyword accepts `None` as its default. `summary.stopped_by` is `"tokenBudget"`, `"runTimeout"`, `"maxErrors"`, `"signal"` or `"error"`, set only when that cause prevented or cut work; the run is then not `ok`. Work that settled before a guard fired keeps its result. A run with no case verdict or a check made partial by a covered runtime skip is also not `ok`.
A trial that returns in response to its own deadline still records a timeout, with no scores.

`filter` is synchronous. Async functions and returned awaitables are refused before truthiness conversion. When `filter` raises, `run_eval` finishes the run and reraises.

Pass reporters in a list or tuple, such as `[reporter]`. Python uses asyncio task cancellation, not a `signal` run option.
Use snake_case options, such as `early_stop` and `trial_timeout_ms`. Unknown camelCase keywords and nearby typos suggest the Python spelling. Return `ScoreValue(value, passed)`, not a dictionary; `pass` is the event field, not the constructor argument.

Caller cancellation that cuts work makes the run not `ok`, including trial one with no retries or a case whose verdict was already decided. It records `stopped_by="signal"` unless an earlier cause stopped work. An abort after all work settled adds no stop flag.

`Run.id`, `await Run.run_case(case)` and `await Run.finish()` are the adapter interface. A case id must belong to the dataset and can start only once. `finish()` is idempotent: it evaluates checks and closes reporters even if a caller cancels its own wait. A case still running at `finish()` starts no new trial, and its result is not recorded. A guard that already cut an unsettled trial still counts in `summary.stopped_by`. Cancelling `run_eval` or `run_case` propagates the cancellation and leaves no completion events for the interrupted case or trial.

Core keeps the validated task and ordered lists of scorers and set checks at launch, or at declaration for a definition suite. Later list edits do not change the registered run.

### The config of a run

Core snapshots and validates nested `config` containers before dataset hashing. The same JSON object determines `RunStarted.config` and its canonical `configHash`; later source changes cannot alter them.

## The test form

[`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) runs each test body as the trials of a case, through `trialkit.core.adapter`; its README has `run`, `score` and the fixtures. Each trial records the implicit score `assert@1` (`assert` is a reserved score name). Each task call records a `run` attachment with a copy of its input and, if the task returned, its output; the first input gives the case's `input_hash` and must be the same in every trial ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#fixtures)).


Concurrent calls of the same suite test join one in-flight execution and get the same report or original error. Later calls replay it. Cancelling one waiter cancels the shared execution and propagates to all waiters.

Suite `close()` cancels active definition cases and test bodies, including serial work. It waits for the trial's bounded cleanup before closing reporters and prevents later task or body calls. A scheduled case or set-check test skips without opening a run after closing. If run initialization has already begun, `close()` joins it, waits for its reporters and returns its problems. `Run.finish()` alone does not cancel active cases.
Closing is the designed end of the suite, not caller cancellation: it adds no `stopped_by="signal"`, including with concurrency above one. Unfinished cases and trials have no completion events.
`close()` reports completed look-ahead failures that their runner tests did not report. It does not repeat a native pytest failure or count a case cancelled by close as a failure.
Requested definition cases and look-ahead share the same capacity. At the default of one, overlapping requests run one at a time without look-ahead. When all slots are in use, a requested case waits for a slot rather than skipping.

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

Task and scorer usage add to the totals; `usage_by` separates them when a scorer reports usage. Context methods are thread-safe and do nothing after the trial ends; `skip` raises a `BaseException`, also after the trial ended. Python has no context signal: cancellation reaches the asyncio task.

Only reported contributions affect usage. An explicit zero-token call without details makes those details unknown; a trial that records nothing does not. Only details known throughout a trial enter the run aggregate, separately for total and each source. `TokenUsage` fields default to `None` (unknown); trial and run totals zero-fill missing input and output counts.

Cumulative usage and attribution sums must stay finite. A contribution is refused atomically, leaving earlier totals and the token budget unchanged. A trial-to-run overflow ends the case in `error`, even after a verdict or `ctx.skip()`, and stops other work. The misuse trial retains attachments and logs, metrics, trace id and finished spans. Its duration is clamped to zero if the clock moves backwards.

The runner makes the context of a real trial, and the parameters of the `TrialContext` constructor are private. To call a scorer in a test, make a `TestTrialContext` with `trial_context(*, case_id="case", trial=1)` from `trialkit.core.testing`. No run or reporter sees what it records. A test reads back `attachments`, `usage`, `metrics`, `spans`, `case_id` and `trial`.

`ctx.log("Retrieved documents", data={"count": 3})` records a `trialkit.log.v1` attachment with a one-based sequence and a trial-relative offset rounded to microseconds. An entry is at most 8 KiB; a trial accepts at most 1,000 entries and 256 KiB in total; invalid or excess input is misuse ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/trial-logs.md)). Log data can hold secrets: redact it first.

## Agent spans

`Span` and `SpanAttributes` use the event keys `name`, `spanId`, `attributes`, `status` and the optional `parentSpanId`, `start` and `end`. A name is non-empty, an id has 1–64 code points and is unique per trial, and a parent is recorded first. Status is `"ok"` or `"error"`; times are finite, non-negative milliseconds since the trial start, with `start <= end`. A trial accepts at most 1,000 spans and 1,048,576 compact UTF-8 bytes; attribute values nest at most 496 levels. An invalid span is misuse ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/agent-spans.md)). Span snapshots, and results that contain them, support `copy.copy` and pickle. `copy.deepcopy` uses Python's recursion limit and may raise `RecursionError` for deep attributes (around 200 levels at the default limit). Copies use ordinary dicts and lists.

Append-time ID checks use the accepted ID set rather than scanning earlier spans. Rejected spans reserve no ID or parent, so a corrected append may reuse the ID.

`tool_calls_of(spans)` projects `execute_tool` spans to `ToolCall` entries (`name`, `arguments`, `hasArguments`, `result`, `hasResult`, `spanId`, `index` and an optional `error=True`). An absent attribute and a JSON `null` both read `None`; `hasArguments` and `hasResult` tell them apart. `model_calls_of(spans)` projects `chat` and `generate_content` spans to `ModelCall` entries (`name`, `model`, `spanId`, `index`). Both keep record order. Spans add no token usage.

### OpenTelemetry import

`trialkit.core.otel.spans_of(readable_spans, *, origin_ns=None)` converts finished spans that you collected, from one trace. `ReadableSpan`, `SpanContext`, `SpanStatus` and `SpanStatusCode` are structural protocols: no OpenTelemetry SDK or global provider is needed. With `origin_ns`, times are relative milliseconds; without it, they are omitted. Parents come first, a parent that you did not collect is detached, and resources, events and links are ignored.

The importer decodes JSON only in the attributes `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.definitions`, `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`; malformed JSON and other strings stay text. Captured messages and tool data can hold secrets.

## Plain functions and threads

Plain tasks, scorers and set checks run in daemon worker threads; async tasks and scorers run on the event loop. A timed-out thread can continue, but its result is discarded and it cannot keep the process alive: set SDK timeouts. Do not call a blocking SDK directly in an `async def`: it blocks the trial timer and cannot be interrupted if it never returns. A task, scorer or test body that settles after the deadline ends in `error` with `trial timed out after <n> ms`, even if it blocked the timer. `asyncio.to_thread` uses the loop's default executor, which can delay loop shutdown: use it only for bounded work.

The captured clock decides expiry, not timer delivery. Settlement exactly at the deadline is on time. The first observed cutoff wins, including at worker entry. A published run guard wins over an unchecked deadline. When one clock check finds both deadlines overdue, the earlier deadline wins. Caller cancellation propagates without replacing a run guard that already cut the trial.
`Run.finish()` disarms the run deadline and stops accepting trial evidence, usage and new stop causes before set checks start. An active trial keeps its own deadline and returns its evidence to its caller, including any earlier run cutoff.

Core checks the captured clock at actual callback or worker entry and before awaiting returned work. A task that settles after a trial or run cutoff does not start its scorers. Core waits up to 0.25 seconds for cancelled async work to clean up, even if the caller cancels during cleanup. If still pending, it cancels again and closes the coroutine. Cleanup errors do not end the run.

Python-level replacements of `time.monotonic` or `time.perf_counter`, including the default `freezegun` clock, are refused as misuse before a run starts. The guard cannot detect a native-level fake or a frozen underlying system clock. Keep real timers enabled; otherwise an asyncio trial deadline cannot fire.

## Outcomes and results

Trial outcomes are `pass`, `fail` and `error`; case outcomes add `skip`, `xfail` and `xpass`; check outcomes add `skip`. The [shared verdict rules](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes) exclude errors from pass rates.

Case and trial results are frozen dataclasses. Score data, attachments, metric maps and finished spans use ordinary Python containers. Each reporter, check, body score call and result caller gets its own evidence, including on repeat calls to `Run.finish()`. Validation and recording use the same bounded snapshot, reading each member once and preserving source key order. A `run` attachment snapshot does not replace the task's output.

Custom checks in adapter runs get the name and message of a retained `TrialResult.exception`; only the adapter retains its traceback for the runner. The field is `None` for `run_eval` and `start_run`, and no event records it. A skipped case keeps earlier trial counts; the skipped trial emits no `TrialCompleted`.

| Result type   | Constructor fields and defaults                                                                                                                                                    |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TokenUsage`  | `input_tokens=None`, `output_tokens=None`, `cached_input_tokens=None`, `reasoning_tokens=None`, `cost=None`                                                                        |
| `UsageBy`     | `task=None`, `scorers=None`                                                                                                                                                        |
| `ErrorInfo`   | Required `name`, `message`; `stack=None`, `cause=None`                                                                                                                             |
| `Attachment`  | Required `name`, `value`                                                                                                                                                           |
| `Score`       | Required `name`, `version`, `value`, `passed`; `reason=None`, `data=None`                                                                                                          |
| `TrialResult` | Required `trial`, `outcome`, `scores`, `duration_ms`; `usage=None`, `metrics=None`, `error=None`, `trace_id=None`, `attachments=()`, `spans=()`, `exception=None`, `usage_by=None` |
| `CaseResult`  | Required `case_id`, `tags`, `outcome`, `trials`, `passes`, `failures`, `errors`; `reason=None`, `input_hash=None`                                                                  |
| `CheckResult` | Required `name`, `outcome`; `value=None`, `reason=None`, `data=None`                                                                                                               |
| `RunSummary`  | Required `cases`, `checks`, `ok`, `duration_ms`, `usage`; `stopped_by=None`, `usage_by=None`                                                                                       |
| `RunResult`   | Required `run_id`, `eval_name`, `dataset_id`, `dataset_hash`, `cases`, `checks`, `summary`, `reporter_errors`                                                                      |

### Errors

Infrastructure errors include timeouts, connection errors and HTTP 400–599 responses. `InfrastructureError` brands your own, and `is_infrastructure_error(value)` applies the bounded cause-chain rule, including `BaseExceptionGroup.exceptions`. Scorer-initiated cancellation is infrastructure: it records no score even if the scorer returns with cancellation pending, or the body shields the score or catches cancellation. If the wait times out before the score coroutine starts, the call is unawaited unless the scorer already ended cancelled. The first sticky problem stays the trial error; unfinished scorer siblings stop.

`ErrorInfo.stack` contains that error's own traceback, without frames marked hidden by core. Explicit causes have separate `cause` stacks. When there is no explicit cause, an unsuppressed Python exception context is recorded as the cause; `raise ... from None` omits it. JavaScript has no implicit exception context: TypeScript records only an error's explicit `cause`.

## JSON values

Inputs, expected values, config, attachment values and score data must be JSON: `None`, booleans, finite numbers, strings, lists or tuples, and dicts with string keys. A dataset or config cannot hold a lone surrogate; attachments and score data can, and the writer escapes it. Numbers have ECMAScript double semantics, so large integers round. An invalid value fails where you supply it, not in the record.

A JSON line has at most 500 nested arrays and objects, and the event around a value uses some of them: a case field has at most 498 levels, config, attachment and set-check data 499, and scorer data 497. `canonical_json` itself allows 500 ([levels](https://github.com/lzehrung/trialkit/blob/main/spec/values.md#values-that-are-not-json)).

## Events and reporters

Events are dicts with the camelCase fields of the [event schema](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/events.schema.json). Exports: `Event`, `RunStarted`, `CaseStarted`, `TrialStarted`, `TrialCompleted`, `AttachmentAdded`, `CaseCompleted`, `CheckCompleted`, `RunCompleted`, `ScoreEvent`, `ErrorEvent` and `SCHEMA_VERSION`. The library version is in `RunStarted.library`.

`RunCompleted.openCaseIds` lists started cases that had not completed when `finish()` closed the run. It is omitted when there are none. Earlier trial events stay in the history, but the open cases do not enter the terminal case counts. `finish()` does not wait for these cases or admit late work events.

Error outcomes record optional `errorClass: "infrastructure" | "misuse"` on `TrialCompleted` and
`CheckCompleted`, before serialization loses exception brands and HTTP status fields. Results
expose `TrialResult.error_class` and `CheckResult.error_class` (`None` when absent). Ordinary
failures do not have a class. Older histories without it remain unclassified. This additive field
keeps schema version 1.

| Export                                           | Options and defaults                  | Meaning                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Reporter`                                       | `on_event(event)`, optional `close()` | Events are ordered; async methods run on the event loop. Synchronous callbacks, including `close()`, share one daemon worker thread per run and run in reporter list order. A reporter error is recorded once in `RunResult.reporter_errors`, stops its events, and never changes a verdict. |
| `console_reporter(*, write=None, verbose=False)` | `write=None` prints to the console    | Prints a run summary; `verbose=True` includes passing cases and bounded trial logs.                                                                                                                                                                                                          |
| `jsonl_file(*, dir=None, path=None)`             | Give exactly one of `dir` or `path`   | Writes one JSON event per line. `dir` makes a file per run; `path` must not already exist.                                                                                                                                                                                                   |
| `junit_file(*, dir=None, path=None)`             | Give exactly one of `dir` or `path`   | Writes one JUnit XML file per run when it completes: a test case for each case and each set check, as `@trialkit/report-junit` writes it ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md)). File names and options are those of `jsonl_file`, with `.xml`.      |

An optional reporter `close` must be callable when present and not `None`; async close callbacks are valid. Core refuses an invalid callback before work starts.

With `dir`, a writer names each file `<slug>.<run id>.<extension>`. The run id keeps each name unique, even across pytest-xdist workers. The slug replaces runs of characters other than Unicode letters, numbers, `_`, `.` and `-` with `-` and stops within 200 UTF-8 bytes and 100 characters. Explicit `path` values are not slugged.

See the [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) for JSONL delivery and error handling. JUnit needs filesystem hard links to publish without replacing an existing file. Use JSONL for full logs and check data. The [reporter contract](https://github.com/lzehrung/trialkit/blob/main/spec/reporters.md) defines XML identity, output and publication.

Each reporter gets its own [drain deadline](https://github.com/lzehrung/trialkit/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters) after the run. Check `reporter_errors` even when the run passed. A synchronous callback that outlives the deadline continues in its daemon thread.
A reporter that cancels its own callback records one `reporter_errors` entry. When `on_event` fails this way, no further events arrive, but `close()` still runs if the queue has not timed out. Cancelling the run from the caller still propagates.

Event `time` comes from a monotonic clock (`perf_counter_ns` plus a captured wall-time offset), so a changed system clock cannot reorder events.

## Statistics and hashing

`wilson(passes, n)` returns an `Interval(low, high)`; `rate_difference(a, b)` takes `Rate(passes, n)` values and returns `RateDifference(difference, low, high)`; `pass_rates(results)` returns `PassRates(cases, trials)`. They match TypeScript and validate their counts. `dataset_hash(dataset)` returns `sha256:<hex>` of the canonical case JSON, omitting absent optional fields and empty tags or metadata, so equivalent Python and TypeScript datasets hash alike.

`pass_at_k(passes, n, k)` estimates the chance that at least one of `k` trials passes; `pass_hat_k(passes, n, k)` estimates the chance that all pass. Both sample without replacement, require whole numbers `0 <= passes <= n` and `1 <= k <= n`, and raise `ValueError` otherwise. Do not apply them to multi-trial cases with early stop: the stopping rule biases the sample. The CLI `--k` option refuses those estimates.
`pass_at_k` sums the success chances directly when success is rare, avoiding a rounded zero from subtracting the failure chance from 1.

## Cases from a file

`read_cases(path)` reads a UTF-8 `.jsonl` or `.csv` file into ordered `EvalCase` values. JSON Lines needs `id` and `input` and accepts `expected`, `tags`, `metadata`, `skip` and `xfail`. CSV needs the columns `id` and `input`; `expected` and semicolon-separated `tags` are optional, an empty cell is absent, and other columns become string metadata. An invalid or empty file, a duplicate id or an empty id raises `TypeError` with the path and the physical line; an unreadable file raises `OSError` that names the path ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-a-file)).

## Cases from rows

`cases_from_rows(rows, *, source, lines=None)` validates case rows that your app already has (a database, an API) with the rules of [`read_cases`](#cases-from-a-file) and the same built-in ID and mark types as registration. It returns new `EvalCase` values in row order. It reads no file and does not change `rows`. It copies tags and metadata; input and expected values are shared with the row. An optional field that is `None` counts as not given.

| Argument | Default  | Meaning                                                                                                                |
| -------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `rows`   | Required | A `list` of dicts with string keys.                                                                                    |
| `source` | Required | A non-empty `str` that says where the rows came from: a file path, `tickets-api` or a table name.                      |
| `lines`  | `None`   | A sequence with one positive `int` per row: the line of the row in the source. Without it, messages give a row number. |

```python
from trialkit.core import Dataset, cases_from_rows

rows = [{"id": "refund", "input": "Refund my order.", "expected": "billing", "tags": None}]
dataset = Dataset(id="tickets", cases=cases_from_rows(rows, source="tickets table"))
```

A problem raises `TypeError`: `<source>:<line>: <reason>` with `lines`, or `<source>: row <n>: <reason>` without them (`n` counts from 1). Rows that are not a list, or are empty, raise `<source>: cases must be an array` or `<source>: no cases` ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-rows)).

## Reading JSON Lines files

`read_runs(paths, *, attachments=None, run_ids=None, check=None)` returns an iterator of `FileRuns(file, runs, problems)`. `paths` is a list or tuple of files or directories. A named path that does not exist raises `FileNotFoundError`. Give `check` a synchronous function that returns a reason to reject an event, or `None` to keep it. See the [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md) for directory discovery, resolved paths and event validation.

A `ReadRun` has `run_id`, raw `events` beginning with the `RunStarted` tag, selected `attachments` and `complete`. `run_ids` is a list of non-empty run ids (`None` selects all, an empty list none); unselected runs are omitted silently, before the event fields are checked. Invalid JSON or a missing run id still becomes a line problem. A `ReadProblem(reason, line=None)` explains omitted content; an unreadable file becomes a problem without a line.

`ReadEvent` guarantees only a string `type`, a non-empty `runId` and a supported `schemaVersion`. The reader checks required-field presence, not payload types. Future types are kept, and `check` only sees non-attachment events. Selected attachments also have the `AttachmentAdded` tag and a matched string `name`. `complete` means the run has a `RunCompleted` tag, not a valid summary. See the [run-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md).
`FileRuns.status` defaults to `None`: `unreadable` means reading failed, `empty` means no nonblank line, and `unusable` means nonempty rejected content with no usable run. Duplicate-only files stay usable.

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

`ModelClient` is the port to a model provider, for the judges and the case generator of `trialkit-judge`, which re-exports it and adds `openai_model` and `anthropic_model`. A client has an `id` (`<provider>:<model>`) and `async generate(request) -> ModelReply`. `ModelRequest(messages, json_schema=None, temperature=None, max_output_tokens=None)` takes `ModelMessage(role, content)` items and an optional `JsonSchema`: a dict with a `name` and a `schema`. `ModelReply(text, model, json=None, usage=None)` gives its usage as a `TokenUsage`. A client returns text only for a finished answer: a reply that is cut at a limit, refused, filtered, failed or empty raises `InfrastructureError`. `from_function(id, generate)` makes a client from a function; a plain function runs in a worker thread. The port matches `ModelClient` in `@trialkit/core`.

The separate decision port is `DecisionClient`, a protocol with `id` and async `decide(request)`. `DecisionRequest(state, questions)` carries JSON state and named `DecisionQuestion` dictionaries: `yesNo`, `score` with ordered `levels`, or `choice` with `options`. `DecisionReply(model, answers, usage=None)` holds named `DecisionAnswer` dictionaries and optional usage. Answers carry a yes probability or a probability distribution, with optional confidence for score and choice. `from_decision_function(id, decide)` adapts a plain or async function; a plain function runs in a worker thread. See [Decision models](https://github.com/lzehrung/trialkit/blob/main/spec/decisions.md).

## Utilities

Import these from `trialkit.core.util`, not from the package root. They are the Python counterpart of the [TypeScript utilities](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#utilities), with a smaller surface. `error_message(TimeoutError())` returns `"TimeoutError"` where TypeScript `errorMessage(new Error(""))` returns `""`.

| Export                    | Meaning                                                                                                               |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `canonical_json(value)`   | Canonical JSON with UTF-16 key ordering and ECMAScript numbers; rejects non-JSON, lone surrogates and depth over 500. |
| `sha256_hex(text)`        | SHA-256 of UTF-8 text as 64 lowercase hex digits; rejects lone surrogates.                                            |
| `trim_text(text)`         | Removes ECMAScript whitespace, including U+FEFF but not U+0085 or U+001C–U+001F.                                      |
| `to_fixed(value, digits)` | `Number.prototype.toFixed`: rounds the exact value of the double, a tie to the larger magnitude.                      |
| `score_interval(rate, n)` | Wilson's 95% interval for a rate and any finite `n > 0`; `wilson` for a whole count.                                  |
| `describe_value(value)`   | Total value description for messages, clipped to 200 characters.                                                      |
| `error_message(error)`    | Total error message; an empty exception message gives the class name.                                                 |
| `is_plain_object(value)`  | True for a mapping with string keys.                                                                                  |

`score_interval` returns finite, ordered bounds within `[0, 1]` for every positive finite effective sample size, including subnormal values.

`trialkit.core.internal` holds the helpers that the trialkit packages share: `MAX_CASE_FILE_DEPTH`, `MAX_LOG_BYTES`, `case_row_too_deep`, `case_row`, `js_number`, `json_text`, `javascript_items`, `whole_number`, `utf16_order`, `check_paths`, `validate_spans`, `call_in_thread`, `retrieve_exception`, `nests_too_deep` (scans JSON text for excess depth) and `valid_json_syntax` (checks an entire JSON string without recursion). It is for those packages and has no compatibility promise: a release may change it, and the packages need the same release of core. Its TypeScript counterpart is [`@trialkit/core/internal`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#utilities).

The history and trace readers share `discover_jsonl_files(paths, *, on_empty_directory=None)` through this module. The optional callback receives an empty directory before real-path deduplication. The TypeScript equivalent is `@trialkit/core/internal/node`.

## Runner adapters

`trialkit.core.adapter` is runner-independent. [`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) uses it, and the shared behavior matches the [TypeScript runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters). `start_run(definition, ...)` starts a run for an adapter; its `Run` exposes `id`, `run_case` and `finish`.

- `create_suite(definition, *, name=None, ...)` validates the definition, captures its trial policy and prepares a `Suite`; the run starts when a test first runs. It takes `name` (default: the eval name) and the keyword options of `run_eval` with the same defaults, `concurrency=1` included. Case ids must be unique and cannot be `set checks` when checks exist.
- `Suite`, `SuiteTest` and `TestReport(status, message="", warning=None)`: `suite.tests` lists the case tests and the optional `set checks`; `suite.select(names)` supplies the runner's selection. `await test.run()` reports pass or skip, or raises for a failure; a repeated call returns the first result. `await suite.close()` returns the failure lines.
- `suite.unskipped_case_ids` gives the declared case IDs without a skip mark, in dataset order. `suite.new_session(reporter, *, serial=False)` makes a fresh suite from the same registration and validates its appended reporter immediately. `serial=True` disables look-ahead. Core hashes the definition dataset at declaration; each new suite hashes its registered payloads again when its first test starts the run.
- `eval_settings(name, *, task, ...)` validates test-form settings. It takes the policy fields and `checks` of `EvalDefinition`, the run options of `create_suite` (without `name` and `concurrency`), and `assertion_errors=(AssertionError,)`: a tuple or list of exception classes that mean a body failed (`None` uses the default). A runner adds its own, for example `pytest.fail.Exception`.
- `create_eval_suite(settings, cases, *, reporters=(), case_paths=None)` makes an `EvalSuite` with `cases` (one `(id, CaseMarks)` each), optional `checks` and `close()`. Optional `case_paths` gives one diagnostic path per case. The suite captures the config and its hash, and the labels, from `settings`. Pass a sequence of extra reporters, or `None` to add none. `suite.new_session(reporter)` reuses that identity and the checked cases, appends the reporter, and starts fresh state without hashing the inventory again. `await EvalTest.run(body)` runs a body as trials. `CaseMarks(tags=(), metadata={}, skip=None, xfail=None)` holds the marks of a case.
- `EvalTestContext` and `Body` are the async body interface: `run(input)`, `score(scorer, output, expected=None)`, `skip(reason)`, `log(message, *, data=None)`, `span(span)` and `spans`. A sync body uses `run_from_thread` and `score_from_thread`.
  The blocking calls start no work on an event loop and end the trial in `error` for misuse, even if the body catches the refusal.
- `trial_counts(passes, failures, errors=0, needs=None)` formats the counts for a runner, `named_cases(names)` formats a bounded list of case names, and `misuse(error)` brands a trialkit misuse exception.
- `Metadata` types case metadata; `check_case_marks(tags, metadata, skip, xfail, path)` validates marks and names their `path` in an error.
- `LOG_ATTACHMENT`, `is_log_entry(value)` and `format_logs(attachments)` recognize v1 log attachments and format bounded diagnostics.
- `EvalSettings` is the settings type. The constants are `CHECKS_TEST="set checks"`, `DEFAULT_TRIAL_TIMEOUT_MS=120_000`, `ASSERT_SCORE="assert"` and `ASSERT_VERSION="1"`.

To share a policy, call `resolve_policy(trials, verdict, early_stop, error_retries)`. It validates the fields and returns a resolved `TrialPolicy`. Pass it as the optional second argument to `create_suite` or `eval_settings` to set the fallback for each field. When you omit it, core uses the built-in defaults. Both helpers validate the policy after applying defaults.

Suite registration and run start both require real monotonic clocks. An ordinary error reading case metadata raises a `TypeError` naming the case, with the original error as its cause. `KeyboardInterrupt` and `SystemExit` propagate unchanged.

Run all tests and `close()` of one suite on the same event loop. Keep set checks last, and disable the runner's timeouts and retries: a case may run several trials, and reporter closing may upload. `close()` reports reporter errors, stopped runs, no verdict, unexpected partial checks and a token budget without reported usage. It does not fail a deliberate selection of only `set checks`.

After finishing a suite, `await suite.partial_cases()` returns covered and missing case ids for genuinely partial skipped checks, in dataset order. Adapters use these ids to distinguish worker splits from intentional runner skips without re-evaluating `where`.
