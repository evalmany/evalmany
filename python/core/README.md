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

The exported definitions are frozen dataclasses, except protocols and `TrialContext`. Optional policy fields accept `None` as their default, and integral floats such as `3.0` count as integers.

| Name                                                                                                                    | Options and defaults                                         | Meaning                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EvalCase(id, input, expected=None, tags=(), metadata={}, skip=None, xfail=None)`                                       | `id` and `input` required                                    | A unique, non-empty id. `input`, `expected` and `metadata` must be JSON; `metadata` maps strings to strings, finite numbers or booleans. `tags` is a list or tuple of strings; `None` for `tags` or `metadata` means empty. `skip` and `xfail`, when set, are non-empty reasons; `xfail` turns `fail` into `xfail` and `pass` into `xpass`. |
| `Dataset(*, cases, id=None)`                                                                                            | `cases` required; `id` defaults to the eval name             | A non-empty ordered sequence of cases. The id is not part of the dataset hash.                                                                                                                                                                                                                                                              |
| `EvalDefinition(name, dataset, task, scorers, *, trials=1, verdict="all", early_stop=True, error_retries=0, checks=())` | First four required                                          | Scorer names are unique. Policy fields are keyword-only.                                                                                                                                                                                                                                                                                    |
| `Task`                                                                                                                  | `(input)` or `(input, ctx)`                                  | A plain or async callable. Core passes `ctx` when the task can take two arguments.                                                                                                                                                                                                                                                          |
| `Scorer`, `scorer(*, name, version)`                                                                                    | `name` and `version` required                                | A scorer has `name`, `version` and `score(case, output, ctx)`; the decorator makes one from a plain or async function. Change the version when the logic changes.                                                                                                                                                                           |
| `ScoreValue(value, passed, reason=None, data=None)`                                                                     | `value` and `passed` required                                | A scorer value is 0–1; a set-check value is any finite number. `passed` is a `bool`; `data` must be JSON. An invalid result is an `error`.                                                                                                                                                                                                  |
| `SetCheck`, `CasePredicate`                                                                                             | A check has `name`, `evaluate(results)` and optional `where` | Check functions run synchronously in a worker thread. Predicates select cases by truthiness. Async functions and awaitable results are misuse.                                                                                                                                                                                              |
| `rate(name, *, where=None, over="cases").at_least(threshold)`                                                           | `threshold` required, 0–1                                    | `over` is `"cases"` or `"trials"`; set `early_stop=False` for a fixed trial count. `rate(...)` alone is not a check. `tag(name)` selects cases with that tag.                                                                                                                                                                               |
| `rate(name, *, where=None, over="cases").not_worse_than(baseline)`                                                      | `baseline` required                                          | Fails only when the whole 95% Newcombe interval of the change from `Rate(passes, n)` is below zero. Counts must be integers with `0 <= passes <= n` and `n >= 1`.                                                                                                                                                                           |
| `with_usage(task, usage)`                                                                                               | Both required                                                | Wraps a task and adds the `TokenUsage` that the synchronous `usage(output)` returns; the output is unchanged. Async usage functions and awaitable results are misuse.                                                                                                                                                                       |

Core snapshots accepted scorer and set-check `data`, preserving dictionary insertion order; later mutations cannot rewrite it. An unreadable result (for example, a dictionary access that raises) is misuse, not a counted failure. A scorer's own `TypeError` remains a quality failure.

Baseline counts must fit finite double-precision numbers. `over="trials"` is refused when `early_stop=True` and `trials > 1`, because stopping changes case weights. Use fixed trials for trial-rate drift. Case rates suit must-pass slices, but a majority verdict can hide drift. Both interval rules assume independent observations.

`rate` requires a non-empty name and checks it before `where` and `over`.

`Metadata` is a mapping from string keys to strings, finite numbers or booleans. Invalid nested values are rejected without reading or formatting their contents.

Synchronous callback options also refuse callable objects with an async `__call__` method when supplied. A plain callable that returns an awaitable is misuse when called.

`run_case` resolves the supplied ID to the registered dataset row. It ignores replacement input, expected answers and marks, so the verdict uses the hashed dataset.
Registration snapshots ordered case membership, tags and metadata before hashing. The run uses the marks that it validated and hashed. Later edits to the caller's case list, tags or metadata cannot change dispatch, results or check coverage.
Built-in trial-rate checks require fixed trials when the requested count exceeds one.
The JSONL file reporter writes complete event lines. Write failure closes the file and appears in `reporter_errors`.
Only reported contributions affect usage totals. A task-free or no-usage trial keeps known cost and token details; an explicit zero-token call without details makes those details unknown.
`with_usage` requires a synchronous picker. Await asynchronous work in the task, then return `TokenUsage` from the picker.
A built-in trial-rate check needs every requested counted observation from each covered `pass` or `fail` case. Missing observations make it partial (`partial_checks`), and keep the run non-OK even when a separate case is unselected. The public reason reports case coverage first when both are partial; otherwise it reports the observed/requested trial counts.
Suite close reports a check's `fail` or `error` if the `set checks` test never began awaiting run finalization. After that test starts waiting, it owns the failure; close does not report it, even if the test is interrupted. If a trial-rate check skipped for an incomplete sample, close always names it and gives the observed/requested trial counts.
A runtime skip outside a check's slice does not make its deliberate selection non-OK. Only skips covered by a partial check count.
Completed case and trial results are frozen dataclasses. A set check cannot change their verdicts or counts.
Score data, attachments, metric maps and finished spans use ordinary Python containers. Each reporter, custom check, body score call and result caller gets its own evidence. Editing one view cannot change another, including later calls to `Run.finish()`.
Core checks the effective deadline and stop state at callback dispatch, including queued cases, bodies and scorer workers. Equality at the deadline is on time.
A synchronous set check that raises `asyncio.CancelledError` ends in `error` and reporters still close. `evaluate` classifies it as infrastructure; `where` classifies it as misuse. Caller cancellation still propagates.
In both eval forms, a cancelled scorer records no score, even if its callback returned a value with cancellation still pending. A timed-out waiter, a shielded await or a caught cancellation cannot hide the scorer's cancellation. If a wait times out before the score coroutine starts, the call is unawaited unless the scorer has already ended cancelled. The first sticky problem stays the trial error; unfinished scorer siblings stop. Caller and suite cancellation keep their own propagation rules.
Set-check `evaluate` and `read_runs`'s `check` are synchronous. Return a plain score or reader reason; async functions and returned awaitables are misuse.
Usage updates stage the total and every source before committing. A source overflow cannot add refused tokens to the summary or token-budget counter.
TypeScript `addUsage` reads each usage field once, including prototype getters, and shares one normalized contribution between total and source counters; unreadable fields are misuse.
Score data and attachment snapshots read each user field and member once. Validation and recording use that same bounded, cycle-aware snapshot and preserve source key order.
Config validation, recording and hashing use the same JSON object snapshot. Python does not support JavaScript serialization hooks.
Text scorer case and trim flags require booleans at creation. Pass `False`, not the string `"false"`.

Policy counts (`trials`, `error_retries` and `AtLeast.n`) must fit a finite double. Larger integers fail before reporters or tasks start; use a count at most `1.7976931348623157e308`.

A reporter's optional `close` must be callable when present and not `None`. Invalid values fail before reporter events or tasks start; absent, `None` and async close callbacks are valid.

History directory discovery ignores nonregular entries such as named pipes and links to them. Broken or unreadable targets still produce file problems.

Directory readers collect paths without passing a whole listing as function arguments. They sort once and read each real file once, including when input directories repeat.

JSONL short-write offsets count UTF-8 bytes, not characters. The JavaScript counterpart supports Node.js, Bun and Deno without Node globals.

A trial-rate check refuses a requested observation total beyond the finite-double range as misuse. Only eligible `pass`/`fail` cases contribute; `xfail`/`xpass` cases are excluded, and a check covering only them skips. Use fewer cases or trials; no non-finite count is written to the history.

Test bodies and scorer callbacks recheck the effective deadline when their async callback or worker starts, and again before awaiting returned work. A refused native coroutine is closed without running it. A refused Task or Future is cancelled and its exception observed when done; other awaitables are not awaited. Work queued on time cannot start after the cut; equality at the deadline is on time.

Config validation deep-snapshots nested containers before dataset hashing. Later source changes cannot alter the recorded config or its hash; cycles and depth limits are checked while copying.

| Policy option         | Default | Meaning                                                             |
| --------------------- | ------- | ------------------------------------------------------------------- |
| `trials`              | `1`     | Maximum counted pass/fail trials per case; an integer ≥ 1.          |
| `verdict` / `Verdict` | `"all"` | `"all"`, `"majority"`, or `AtLeast(n)` where 1 ≤ `n` ≤ `trials`.    |
| `early_stop`          | `True`  | Stop when the remaining trials cannot change the verdict.           |
| `error_retries`       | `0`     | Extra trials for `error` only; errors do not count toward `trials`. |
| `checks`              | `()`    | Set checks evaluated after the cases.                               |

When early stop ends a failing case before its counted-trial limit, the case reason says `earlyStop ended the case`. Set `early_stop=False` to request all counted trials.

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

Every optional keyword accepts `None` as its default. A guard keeps work that settled before it fired, and it sets `summary.stopped_by` (`"tokenBudget"`, `"runTimeout"`, `"maxErrors"`, `"signal"` or `"error"`) only when it stopped work; the run is then not `ok`. A task that returns after the trial deadline or after the run-time or error-limit guard fires does not start its scorers. Core cancels unfinished async user work at the end of a trial and waits up to 0.25 seconds for cleanup before returning. A task still pending after that grace is cancelled again and its coroutine is closed. Cleanup errors do not end the run. A run with no case verdict is not `ok`, and neither is a run with a check that is partial because a case skipped while running.

Core checks the absolute whole-run deadline before new work and when work settles, even if blocking code delayed its timer. Settlement exactly at the deadline is on time. Later settlement stops the run, sets `stopped_by="runTimeout"` and starts no scorer or later task.
`filter` and set-check `where` are synchronous. Async functions are refused at creation; returned awaitables are refused before truthiness conversion and coroutines are closed. Use a synchronous predicate.

Caller cancellation during cleanup does not cancel the cleanup again. Core lets cleanup finish within the same grace, then propagates `CancelledError`.
Pass reporters in a list or tuple, such as `[reporter]`. Python uses asyncio task cancellation, not a `signal` run option.
Use snake_case options, such as `early_stop` and `trial_timeout_ms`. Unknown camelCase keywords and nearby typos suggest the Python spelling. Return `ScoreValue(value, passed)`, not a dictionary; `pass` is the event field, not the constructor argument.

Caller cancellation that cuts work makes the run not `ok`, including trial one with no retries or a case whose verdict was already decided. It records `stopped_by="signal"` unless an earlier cause stopped work. An abort after all work settled adds no stop flag.

`Run.id`, `await Run.run_case(case)` and `await Run.finish()` are the adapter interface. A case id must belong to the dataset and can start only once. `finish()` is idempotent: it evaluates the checks and closes the reporters, even if one caller cancels its own wait. A case still running at `finish()` starts no new trial, and its result is not recorded. `run_eval` finishes the run even when `filter` raises, then reraises. Cancelling the asyncio task that awaits `run_eval` or `run_case` propagates the cancellation. An interrupted case has no result or `CaseCompleted` event, and its interrupted trial has no `TrialCompleted` event. The run records `signal` unless another stop cause was recorded first.

## The test form

[`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) runs each test body as the trials of a case, through `trialkit.core.adapter`; its README has `run`, `score` and the fixtures. Each trial records the implicit score `assert@1` (`assert` is a reserved score name). Each task call records a `run` attachment with a copy of its input and, if the task returned, its output; the first input gives the case's `input_hash` and must be the same in every trial ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#fixtures)).


Concurrent calls of the same suite test join one in-flight execution and get the same report or original error. Later calls replay it. Cancelling one waiter cancels the shared execution and propagates to all waiters.

Suite `close()` cancels active definition cases and test bodies, including serial work. It waits for the trial's bounded cleanup before closing reporters and prevents later task or body calls. A scheduled case or set-check test skips without opening a run after closing. If run initialization has already begun, `close()` joins it, waits for its reporters and returns its problems. `Run.finish()` alone does not cancel active cases.
Closing is the designed end of the suite, not caller cancellation: it adds no `stopped_by="signal"`, including with concurrency above one. Unfinished cases and trials have no completion events.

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

Cumulative usage and attribution sums must stay finite. An overflowing contribution is refused atomically as misuse. A trial-to-run overflow makes its case an error, even after a decided verdict, omits the refused usage and retains earlier totals. It stops running and later work. `stopped_by="error"` is set only when work was cut or prevented; a refusal in the last requested work has no stop flag.
This also applies when a trial reports usage and then calls `ctx.skip()`: refused aggregate usage records a misuse error trial, not a skip, and the case completes in `error`.
That error trial retains its recorded attachments and logs, metrics, trace id and finished spans.
Its recorded duration is clamped to zero if the clock moves backwards.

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

Python-level replacements of `time.monotonic` or `time.perf_counter`, including the default `freezegun` clock, are refused as misuse before a run starts. The guard cannot detect a native-level fake or a frozen underlying system clock. Keep real timers enabled; otherwise an asyncio trial deadline cannot fire.

## Outcomes and results

Trial outcomes are `pass`, `fail` and `error`; case outcomes add `skip`, `xfail` and `xpass`; check outcomes add `skip`. The [TypeScript outcomes](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes) have the shared verdict rules. An error is in no pass rate. Infrastructure errors include timeouts, connection errors and HTTP 400–599 responses; `InfrastructureError` brands your own, and `is_infrastructure_error(value)` applies the shared bounded cause-chain rule. That rule also follows `BaseExceptionGroup.exceptions`, including the `ExceptionGroup` of `asyncio.TaskGroup`, under the same depth and value bounds.

The result types are `RunResult`, `CaseResult`, `TrialResult`, `CheckResult`, `RunSummary`, `Score`, `Attachment`, `TokenUsage`, `UsageBy`, `ErrorInfo`, `TrialOutcome`, `CaseOutcome` and `CheckOutcome`. Custom checks in adapter runs get the name and message of a retained `TrialResult.exception`; only the adapter retains its traceback for the runner. The field is `None` for `run_eval` and `start_run`, and no event records it. Each reporter, custom check and caller gets separate evidence, including on repeat calls to `Run.finish()`. A skipped case keeps the counts of its earlier trials.

A normal `ctx.skip()` has no `TrialCompleted` event and is not an error trial; its accepted usage still counts toward the run total. The exception is aggregate usage overflow: core records a misuse error trial and `TrialCompleted`, increments `errors`, and completes the case in `error` instead of skipping. The refused usage is omitted; `stopped_by="error"` is set only if work was cut or prevented.

`ErrorInfo.stack` contains that error's own traceback, without frames marked hidden by core. Explicit causes have separate `cause` stacks. When there is no explicit cause, an unsuppressed Python exception context is recorded as the cause; `raise ... from None` omits it. JavaScript has no implicit exception context: TypeScript records only an error's explicit `cause`.

`TokenUsage.input_tokens` and `output_tokens` now default to `None`, matching TypeScript's optional fields: absent is unknown, not measured zero. A measured zero remains `0`. Trial and run totals still zero-fill missing input and output counts.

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

## JSON values

Inputs, expected values, config, attachment values and score data must be JSON: `None`, booleans, finite numbers, strings, lists or tuples, and dicts with string keys. A dataset or config cannot hold a lone surrogate; attachments and score data can, and the writer escapes it. Numbers have ECMAScript double semantics, so large integers round. An invalid value fails where you supply it, not in the record.

A JSON line has at most 500 nested arrays and objects, and the event around a value uses some of them: a case field has at most 498 levels, config, attachment and set-check data 499, and scorer data 497. `canonical_json` itself allows 500 ([levels](https://github.com/lzehrung/trialkit/blob/main/spec/values.md#values-that-are-not-json)).

## Events and reporters

Events are dicts with the camelCase fields of the [event schema](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/events.schema.json). Exports: `Event`, `RunStarted`, `CaseStarted`, `TrialStarted`, `TrialCompleted`, `AttachmentAdded`, `CaseCompleted`, `CheckCompleted`, `RunCompleted`, `ScoreEvent`, `ErrorEvent` and `SCHEMA_VERSION`. The library version is in `RunStarted.library`.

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

JUnit cases use the eval name as `classname`. Set checks use `<eval name> [set checks]` with name `set checks > <check name>`, so a case with that display name keeps a separate identity and outcome.

JUnit label properties use JavaScript property order: array-index keys sort numerically, then other keys keep insertion order (`01` and `4294967295` are not array indices).

JUnit identity fields encode XML-forbidden characters as `_xhhhh_` (lowercase hex). An underscore before `x` and four ASCII hex digits becomes `_x005f_`, even without a closing underscore, so names stay distinct. Other name text stays unchanged. Diagnostic text still drops forbidden characters.

JUnit retains only the testcase and its bounded per-trial log excerpt after a case or set check completes. Failure and error elements include the check value when present. Keep JSONL for full log payloads and check data.

JUnit writes and closes a same-directory draft, then atomically publishes it without replacement. A write or close failure leaves no final file, so the path can be retried; a concurrent winner stays unchanged. Publication requires filesystem hard links. A cleanup failure names the remaining draft to remove.

Each reporter has at most the greater of `trial_timeout_ms` and 120 seconds to deliver its events and close after the run. A reporter that does not settle is recorded as an error; a synchronous callback that outlives the limit continues in its daemon thread.

Event `time` comes from a monotonic clock (`perf_counter_ns` plus a captured wall-time offset), so a changed system clock cannot reorder events. With `dir`, `jsonl_file` writes `<slug>.<run id>.jsonl`. The slug is the eval name with each run of characters other than Unicode letters, digits, `_`, `.` and `-` replaced by `-`, cut to 100 characters. The [TypeScript writer](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#node-files) has a separate byte limit. The run id keeps each name unique, so pytest-xdist workers never share a file.

## Statistics and hashing

`wilson(passes, n)` returns an `Interval(low, high)`; `rate_difference(a, b)` takes `Rate(passes, n)` values and returns `RateDifference(difference, low, high)`; `pass_rates(results)` returns `PassRates(cases, trials)`. They match TypeScript and validate their counts. `dataset_hash(dataset)` returns `sha256:<hex>` of the canonical case JSON, omitting absent optional fields and empty tags or metadata, so equivalent Python and TypeScript datasets hash alike.

`pass_at_k(passes, n, k)` estimates the chance that at least one of `k` trials passes; `pass_hat_k(passes, n, k)` estimates the chance that all pass. Both sample without replacement, require whole numbers `0 <= passes <= n` and `1 <= k <= n`, and raise `ValueError` otherwise. Do not apply them to multi-trial cases with early stop: the stopping rule biases the sample. The CLI `--k` option refuses those estimates.

## Cases from a file

`read_cases(path)` reads a UTF-8 `.jsonl` or `.csv` file into ordered `EvalCase` values. JSON Lines needs `id` and `input` and accepts `expected`, `tags`, `metadata`, `skip` and `xfail`. CSV needs the columns `id` and `input`; `expected` and semicolon-separated `tags` are optional, an empty cell is absent, and other columns become string metadata. An invalid or empty file, a duplicate id or an empty id raises `TypeError` with the path and the physical line; an unreadable file raises `OSError` that names the path ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#cases-from-a-file)).

## Cases from rows

`cases_from_rows(rows, *, source, lines=None)` validates case rows that your app already has (a database, an API) with the rules of [`read_cases`](#cases-from-a-file), and returns new `EvalCase` values in row order. It reads no file and does not change `rows`. It copies tags and metadata; input and expected values are shared with the row. An optional field that is `None` counts as not given.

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

`read_runs(paths, *, attachments=None, run_ids=None, check=None)` returns an iterator of `FileRuns(file, runs, problems)`. `paths` is a list or tuple of files or directories; a directory is searched recursively for `.jsonl`, and a directory symlink found there is not followed. Files sort by UTF-16 path order, and each real path is read once. A named path that does not exist raises `FileNotFoundError`. The synchronous `check(event)` returns why an event cannot be used, or `None`: the reader leaves that event out and reports the reason with its line, as the `check` option of `readRuns` does. Async functions and awaitable results are misuse.

A `ReadRun` has `run_id`, `events` (typed `ReadEvent`), `attachments` and `complete`. Attachments are omitted unless you name them. `run_ids` is a list of non-empty run ids (`None` selects all, an empty list none); the reader omits an unselected run silently, before it checks event fields, but still reports invalid JSON and lines without a usable run id. A `ReadProblem(reason, line=None)` explains omitted content; an unreadable file becomes a problem. The reader validates required fields, not field types or values. Its other rules match [`readRuns`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#reading-json-lines-files) ([contract](https://github.com/lzehrung/trialkit/blob/main/spec/run-files.md)).
`FileRuns.status` defaults to `None`: `unreadable` means reading failed, `empty` means no nonblank line, and `unusable` means nonempty rejected content with no usable run. Duplicate-only files stay usable.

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

- `create_suite(definition, *, name=None, ...)` validates the definition and prepares a `Suite`; the run starts when a test first runs. It takes `name` (default: the eval name) and the keyword options of `run_eval` with the same defaults, `concurrency=1` included. Case ids must be unique and cannot be `set checks` when checks exist.
- `Suite`, `SuiteTest` and `TestReport(status, message="", warning=None)`: `suite.tests` lists the case tests and the optional `set checks`; `suite.select(names)` supplies the runner's selection. `await test.run()` reports pass or skip, or raises for a failure; a repeated call returns the first result. `await suite.close()` returns the failure lines.
- `eval_settings(name, *, task, ...)` validates test-form settings. It takes the policy fields and `checks` of `EvalDefinition`, the run options of `create_suite` (without `name` and `concurrency`), and `assertion_errors=(AssertionError,)`: a tuple or list of exception classes that mean a body failed (`None` uses the default). A runner adds its own, for example `pytest.fail.Exception`.
- `create_eval_suite(settings, cases, *, reporters=())` makes an `EvalSuite` with `cases` (one `(id, CaseMarks)` each), optional `checks` and `close()`. `await EvalTest.run(body)` runs a body as trials. `CaseMarks(tags=(), metadata={}, skip=None, xfail=None)` holds the marks of a case.
- `EvalTestContext` and `Body` are the async body interface: `run(input)`, `score(scorer, output, expected=None)`, `skip(reason)`, `log(message, *, data=None)`, `span(span)` and `spans`. A sync body uses `run_from_thread` and `score_from_thread`.
- `trial_counts(passes, failures, errors=0, needs=None)` formats the counts for a runner, `named_cases(names)` formats a bounded list of case names, and `misuse(error)` brands a trialkit misuse exception.
- `Metadata` types case metadata; `check_case_marks(tags, metadata, skip, xfail, path)` validates marks and names their `path` in an error.
- `LOG_ATTACHMENT`, `is_log_entry(value)` and `format_logs(attachments)` recognize v1 log attachments and format bounded diagnostics.
- `EvalSettings` is the settings type. The constants are `CHECKS_TEST="set checks"`, `DEFAULT_TRIAL_TIMEOUT_MS=120_000`, `ASSERT_SCORE="assert"` and `ASSERT_VERSION="1"`.

Run all tests and `close()` of one suite on the same event loop. Keep set checks last, and disable the runner's timeouts and retries: a case may run several trials, and reporter closing may upload. `close()` reports reporter errors, stopped runs, no verdict, unexpected partial checks and a token budget without reported usage. It does not fail a deliberate selection of only `set checks`.

A check that skips because all its covered cases are `xfail` or `xpass` is not partial. An unrelated runtime skip outside its `where` does not fail `close()` or make `RunSummary.ok` false.

After finishing a suite, `await suite.partial_cases()` returns covered and missing case ids for genuinely partial skipped checks, in dataset order. Adapters use these ids to distinguish worker splits from intentional runner skips without re-evaluating `where`.
