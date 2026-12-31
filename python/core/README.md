# evalmany-core

Run eval cases, repeat trials, and record their verdicts. Core has no dependencies and separates wrong answers from outages and invalid evals.

## Example

Install with `pip install evalmany-core`.

```python
import asyncio

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(float(passed), passed)


capitals = EvalDefinition(
    name="capitals",
    dataset=Dataset(cases=[EvalCase("france", "France", "Paris")]),
    task=lambda country: "Paris" if country == "France" else "",
    scorers=[exact],
)
print(asyncio.run(run_eval(capitals)).summary.ok)  # True
```

- Writing tests? Use [`pytest-evalmany`](https://github.com/evalmany/evalmany/blob/main/python/pytest/README.md).
- To save a history, pass `reporters=[jsonl_file(dir="eval-results")]` ([file reporters](#file-reporters)).
- In a script that gates changes, check both `summary.ok` and `reporter_errors`.

## Submodules

Requires Python 3.11+. Core uses only the standard library.

| Import                  | Use                                                                        |
| ----------------------- | -------------------------------------------------------------------------- |
| `evalmany.core`         | Definitions, `run_eval`, checks, model ports, reporters, and file readers. |
| `evalmany.core.otel`    | [Import OpenTelemetry spans](#opentelemetry-import).                       |
| `evalmany.core.testing` | [Unit-test context](#unit-tests-of-a-scorer).                              |
| `evalmany.core.util`    | [JSON, error, and statistics helpers](#utilities).                         |
| `evalmany.core.adapter` | [Runner adapter API](#runner-adapters).                                    |

## API reference

### Definitions

`run_eval` and suite factories validate the definition before any case runs. Use keyword arguments for policy fields.

| Type or function                                    | Required fields and defaults                                                                                                                                                                    |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EvalDefinition`                                    | `name`, `dataset`, `task`, and at least one `scorers` entry; `checks=()`. Omitted policy fields store `None` until run or suite creation.                                                       |
| `Dataset(*, cases, id=None)`                        | Nonempty ordered `cases`. `id` defaults to the eval name and does not enter the dataset hash.                                                                                                   |
| `Task`                                              | Sync or async callable taking `(input)` or `(input, ctx)`. Call the path that production uses.                                                                                                  |
| `Scorer`, `scorer(*, name, version)`                | Unique `name`, `version`, and sync or async `score(case, output, ctx)`. The decorator wraps a function. Change `version` when scoring logic changes. Treat the shared task output as read-only. |
| `ScoreValue(value, passed, reason=None, data=None)` | `value` in `[0, 1]` (any finite number for a set check), boolean `passed`, optional reason and JSON data. Use `ScoreValue`, not a `dict`.                                                       |

| `EvalCase` field | Default  | Meaning                                                                                    |
| ---------------- | -------- | ------------------------------------------------------------------------------------------ |
| `id`, `input`    | Required | Unique nonempty id and JSON case input.                                                    |
| `expected`       | `None`   | JSON reference data for scorers.                                                           |
| `tags`           | `()`     | List or tuple of strings; `None` means empty.                                              |
| `metadata`       | `{}`     | `Metadata`: string keys with string, finite number, or boolean values. `None` means empty. |
| `skip`           | `None`   | Nonempty reason. Do not start the case.                                                    |
| `xfail`          | `None`   | Nonempty reason. A decided fail becomes `xfail`; a decided pass becomes `xpass`.           |

Core captures case IDs, marks, task, and scorer and check lists at registration (suite declaration for adapters). Use built-in strings, numbers and booleans for IDs and marks. Core copies built-in `dict`, `list`, and `tuple` containers in case input for each definition-form trial; container subclasses stay shared. See [registration and evidence rules](https://github.com/evalmany/evalmany/blob/main/spec/scenarios.md#case-registration) before using mutable inputs.

Core calls `task(input, ctx)` if the signature accepts both arguments. If Python cannot inspect the signature, as with some built-ins, core calls `task(input)`.

#### Trial policy

| Field           | Default | Meaning                                                                                    |
| --------------- | ------- | ------------------------------------------------------------------------------------------ |
| `trials`        | `1`     | Maximum counted trials, an integer of at least 1.                                          |
| `verdict`       | `"all"` | `Verdict`: `"all"`, `"majority"` (more than half), or `AtLeast(n)` (`1` through `trials`). |
| `early_stop`    | `True`  | Stop when remaining trials cannot change the verdict.                                      |
| `error_retries` | `0`     | Nonnegative integer; extra trials after `error`, which does not count toward `trials`.     |

`None` selects the inherited or built-in default. Integral floats count as integers for policy values; policy counts must fit a finite double. Set `early_stop=False` for fixed trial counts, including when comparing trial rates. Guard stops can still shorten a run.

### Audio model ports

Wrap an app's function with `from_transcription_function(id, transcribe)` or `from_audio_embedding_function(id, embed)`. The `id` is required and nonblank. The callback can be asynchronous or a plain function that runs in a worker thread.

- `TranscriptionClient` takes one `Pcm16` clip. `TranscriptionReply` has `text`; `segments` (clip-relative `SpeechSegment` intervals) and `usage` default to `None`.
- `AudioEmbeddingClient` takes a sequence of `Pcm16` clips. `AudioEmbeddingReply` has one vector per clip in input order; `usage` defaults to `None`.
- `Pcm16` holds `pcm`, `sample_rate_hz`, and `channels`. Use single-speaker clips. See the [audio port contract](https://github.com/evalmany/evalmany/blob/main/spec/model-clients.md#audio-model-ports) for formats and timing rules.

### Running

`await run_eval(definition, ...)` returns `RunResult` after cases, checks and reporters finish. Each case's trials run in sequence.

| Keyword option     | Default   | Meaning                                                                                                                      |
| ------------------ | --------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `concurrency`      | `1`       | Concurrent cases, an integer of at least 1 or `math.inf`. Not an option on `start_run`.                                      |
| `trial_timeout_ms` | `120_000` | Per-trial deadline (`1`–`2147483647` ms). A timeout is an `error`.                                                           |
| `run_timeout_ms`   | `None`    | Case-execution deadline (`1`–`2147483647` ms); stops running and new work, not checks or reporter closing.                   |
| `max_errors`       | `None`    | Positive integer limit on error trials including retries; stops running and new work.                                        |
| `token_budget`     | `None`    | Positive integer limit on input plus output tokens reported through `add_usage`. Running trials can finish and overshoot it. |
| `reporters`        | `()`      | List or tuple of `Reporter` values. Core writes no file by default.                                                          |
| `redact`           | `None`    | [Replace evidence](#redact-recorded-evidence) before delivery.                                                               |
| `filter`           | `None`    | Synchronous `CasePredicate`. Nonmatching cases skip.                                                                         |
| `sample`           | `None`    | `SampleOptions`: keys `cases` (positive safe integer) and `seed` (nonempty string). Select cases by tag set before `filter`. |
| `labels`           | `None`    | Run labels, with string values.                                                                                              |
| `config`           | `None`    | [Settings under test](#the-config-of-a-run), recorded with a hash.                                                           |
| `partial_checks`   | `"skip"`  | `PartialChecks`: `"skip"` or `"fail"` for incomplete checks.                                                                 |

- `None` takes the default. Cancel the awaiting asyncio task to cancel the run; there is no `signal` option.
- `filter` must not return an awaitable. If it raises, `run_eval` stops dispatch, closes the run, waits for bounded cleanup, and reraises. Caller cancellation also propagates after cleanup.
- A case left out by [`sample`](https://github.com/evalmany/evalmany/blob/main/spec/sampling.md) has no events or result and does not enter checks. Core does not read the environment to select a sample.
- `stopped_by` is `tokenBudget`, `runTimeout`, `maxErrors`, `signal`, or `error`, and appears when the cause cut or prevented work. Settled work keeps its result. Returning in response to a trial deadline still records a timeout, without scores.

#### Plain functions and threads

Core runs plain tasks, scorers and set checks in daemon worker threads. A blocked thread can outlive the trial, but cannot keep the process alive. Set SDK timeouts. Do not call a blocking SDK inside `async def`; it blocks the trial timer. Use `asyncio.to_thread` only for bounded work because the default executor can delay loop shutdown.

Core checks the captured clock at dispatch and settlement, including when the timer could not run. It gives canceled async work up to 0.25 seconds to clean up. Keep real monotonic clocks enabled; core refuses Python-level replacements. The [guard contract](https://github.com/evalmany/evalmany/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters) defines cutoff order and exact-deadline behavior.

#### Redact recorded evidence

`redact=omit_passing_outputs()` replaces passing task outputs in recorded `run` attachments. `omit_passing_outputs(max_chars=None)` can also clip other task outputs; `max_chars` takes a nonnegative safe integer and defaults to no cap.

A custom `Redact` synchronously returns a replacement `RedactionRecord`. Tasks, scorers, checks and returned case results use original evidence. Reporters and core runner diagnostics use the replacement. A failed hook substitutes a safe marker and sets `summary.error` without changing verdicts. Native runner assertion diffs are outside this hook. See the [record fields and limits](https://github.com/evalmany/evalmany/blob/main/spec/redaction.md).

#### The config of a run

`config` records settings; it does not apply them. Give a JSON object without secrets. Core snapshots it at run launch, or at suite declaration, and records `RunStarted.config` and `configHash`. [`evalmany report`](https://github.com/evalmany/evalmany/blob/main/packages/cli/README.md#report) groups by `model,prompt` by default. Use `--by config` to group by the hash. See [config values](https://github.com/evalmany/evalmany/blob/main/spec/values.md#values-that-are-not-json).

#### Compare configs

Use [pytest parametrization](https://github.com/evalmany/evalmany/blob/main/python/pytest/README.md#compare-configs-with-pytest) and give each configuration distinct string-valued `labels`. Use `report --by style` to show values of a `style` label in separate series. To compare different values, pass a history per config and use `compare --by=` to pair by eval name. See [config comparisons](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md#config-comparisons).

### Outcomes and results

| Subject        | Outcomes                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `TrialOutcome` | `pass` when all scores pass, `fail` for a failed score or ordinary uncaught exception, `error` for infrastructure, timeout, or misuse. |
| `CaseOutcome`  | `pass` or `fail` when the trial policy decides, `error` or `skip` when it cannot decide, plus `xfail` and `xpass` for marked verdicts. |
| `CheckOutcome` | `pass`, `fail`, `error`, or `skip`. See [Set checks](#set-checks).                                                                     |

`RunSummary.ok` is false for a failed or errored case or check, a stop flag, no case verdicts, a partial check caused by a covered runtime skip or missing required trial observations, or a run-level error. Fewer counted trials in a decided case do not by themselves make the run non-OK; a trial-rate or mean check can require those observations. Reporter errors are separate.

#### When a case stops

The [case outcome table](https://github.com/evalmany/evalmany/blob/main/packages/core/README.md#when-a-case-stops) gives guard and retry precedence. A decided verdict survives a later trial error or `ctx.skip()`, except a refused runner feature or cumulative usage overflow can turn it into `error`. A skipped trial has no `TrialCompleted`; accepted usage and earlier counts still count. Python propagates caller cancellation and records no completion events for interrupted cases or trials.

#### Results

| Type                               | Fields and defaults                                                                                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RunResult`                        | Required `run_id`, `eval_name`, `dataset_id`, `dataset_hash`, `cases`, `checks`, `summary`, `reporter_errors`.                                                                                          |
| `RunSummary`                       | Required `cases`, `checks`, `ok`, `duration_ms`, `usage`; `stopped_by`, `usage_by`, and `error` default to `None`. A `RunError` has `error_class` and `message`.                                        |
| `CaseResult`                       | Required `case_id`, `tags`, `outcome`, `trials`, `passes`, `failures`, `errors`; `reason` and `input_hash` default to `None`.                                                                           |
| `TrialResult`                      | Required `trial`, `outcome`, `scores`, `duration_ms`; `attachments` and `spans` default to `()`; `usage`, `usage_by`, `metrics`, `trace_id`, `error`, `exception`, and `error_class` default to `None`. |
| `CheckResult`                      | Required `name`, `outcome`; `value`, `reason`, `data`, and `error_class` default to `None`.                                                                                                             |
| `Attachment`, `Score`, `ErrorInfo` | Attachment `name` and `value`; score `name`, `version`, `value`, and `passed` with `reason` and `data` defaulting to `None`; error `name` and `message` with `stack` and `cause` defaulting to `None`.  |

Core snapshots accepted score and check data, preserving key order. An unreadable result is misuse; a scorer's own ordinary `TypeError` is `fail`. The result dataclasses are frozen, but consumers get their own evidence in ordinary containers. Custom checks in adapter runs can inspect the name and message of `TrialResult.exception`; standalone runs leave it `None` and events do not record it.

#### Errors

`InfrastructureError` brands outages. `is_infrastructure_error(value)` checks that class and known network, timeout and HTTP error shapes, including bounded causes and exception groups. See the [error classifier](https://github.com/evalmany/evalmany/blob/main/spec/errors.md#error-classification).

`TrialResult.error_class` and `CheckResult.error_class` record `infrastructure` or `misuse` when classified. Ordinary failures and older histories stay unclassified. Unhandled scorer-initiated cancellation is infrastructure, even when a test body catches it. `ErrorInfo.stack` hides core's marked frames. An unsuppressed implicit exception context is the cause when no explicit cause is set.

### Set checks

| Builder                                   | Options and defaults                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `rate(name, *, where=None, over="cases")` | Required unique name; `where=None` covers all non-skipped cases. Use `over="trials"` for counted trials. |
| `mean(name, *, scorer, where=None)`       | Required unique name and scorer name; `where=None` covers all non-skipped cases.                         |
| `tag(name)`                               | `CasePredicate` for the given tag; pass as `where`.                                                      |

Call `.at_least(threshold)` with a number in `[0, 1]` on either builder. For a rate comparison, use `.not_worse_than(Rate(passes, n))` with integer baseline counts (`0 <= passes <= n`, `n >= 1`); the check fails when the entire 95% Newcombe interval is below zero. Both interval rules assume independent observations.

When evaluated, an absolute rate check records `passes`, `n`, `low`, `high`, and `threshold` in `CheckResult.data`. A baseline check records `passes`, `n`, `baseline` (`passes`, `n`), and `change` (`difference`, `low`, `high`).

A trial-rate or mean check needs fixed trials: use `early_stop=False` with more than one trial. A mean uses only counted trials in covered, decided cases and errors when a counted trial has no matching scorer score. It does not substitute zero for a missing score. See [mean tolerance and returned data](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#mean-score-check).

A custom `SetCheck` has a unique `name`, synchronous `evaluate(results)`, and optional synchronous `where(case)` (default all non-skipped cases). Core handles coverage before calling `evaluate`, in this order:

| Situation                                                                 | Check outcome                                                                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| No cases match, excluding declaration `skip` marks                        | `error` (misuse).                                                                                |
| A covered case has no result or skipped at run time                       | Partial: `skip` or `fail` per `partial_checks`.                                                  |
| A covered case errored                                                    | `error`.                                                                                         |
| All covered cases are `xfail` or `xpass`                                  | `skip`, not partial.                                                                             |
| A covered, decided case has too few trials for a trial-rate or mean check | Partial. Missing trial observations keep the run non-OK, including under other partial coverage. |

A mean with no counted trials is `error` even if the table would skip it. Otherwise, evaluators get covered `pass` and `fail` cases. A raising `where` or invalid result is `error`; `evaluate` exceptions follow [standard classification](#errors). A callback that raises `CancelledError` counts as misuse in `where` and infrastructure in `evaluate`; caller cancellation still propagates. Set checks use results from the same process; run their test last. See [rates and coverage](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#rates).

### Trial context

The runner constructs `TrialContext` for each trial. There is no context signal; asyncio task cancellation handles interrupts.

| Member                                                                                                            | Use                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `case_id`, `trial`                                                                                                | Case id and one-based trial number, including errors.                                                  |
| `trace_id`                                                                                                        | String trace id, or `None` to clear it (initially `None`).                                             |
| `attach(name, value)`                                                                                             | Snapshots JSON evidence. `run` is reserved for core.                                                   |
| `log(message, *, data=None)`                                                                                      | Records a bounded message with optional JSON data.                                                     |
| `span(span)`, `spans`                                                                                             | Record and read detached copies of finished operations in record order.                                |
| `add_usage(input_tokens=None, output_tokens=None, *, cached_input_tokens=None, reasoning_tokens=None, cost=None)` | Add nonnegative finite token counts and USD cost. Counts round half up. An empty call records nothing. |
| `metric(name, value)`                                                                                             | Record a finite number under a string name. The last value wins.                                       |
| `skip(reason)`                                                                                                    | Ends the trial with a string reason. See [When a case stops](#when-a-case-stops).                      |

Context methods are thread-safe. Calls and assignments after trial end do nothing, except `skip` still raises. Misuse does not discard evidence already recorded. Logs are `evalmany.log.v1` attachments: up to 8 KiB per entry, 1,000 entries and 256 KiB per trial. See the [log contract](https://github.com/evalmany/evalmany/blob/main/spec/trial-logs.md) for ordering and timing.

- `TokenUsage` has the same five fields as `add_usage`, all defaulting to `None` (unreported). Totals zero-fill missing input and output counts. `UsageBy(task=None, scorers=None)` separates usage by source.
- An explicit zero-token contribution can change known details to unknown. An overflowing addition does not alter prior totals. A trial-to-run overflow ends the case in `error` and stops the run. See the [usage contract](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#usage-and-cost).
- `with_usage(task, usage)` wraps a task without changing its output. `usage(output)` must synchronously return `TokenUsage`.

#### Unit tests of a scorer

`trial_context(*, case_id="case", trial=1)` from `evalmany.core.testing` makes a `TestTrialContext` without a run. It validates records, tracks `attachments`, `usage`, `metrics`, and `spans`, and raises on `skip`.

### Streaming tasks

`from_async_stream(stream, collect)` builds a task from a function returning an async iterable, not a coroutine. `from_stream(stream, collect)` takes a blocking iterable and runs in a worker thread. Both callbacks are required. `stream` takes `(input)` or `(input, ctx)`; `collect(chunks)` is synchronous.

The task collects chunks in order, records `firstChunkMs` on the first chunk, and calls `collect` after a clean end. It closes the source inline (`aclose()` or `close()`) if present; a close error does not replace a prior error or abort. A blocked synchronous read cannot be interrupted. See the [streaming contract](https://github.com/evalmany/evalmany/blob/main/spec/streams.md).

### Agent spans

`ctx.span` snapshots a finished `Span`: `name`, `spanId`, `status` (`ok` or `error`), JSON `attributes` (`SpanAttributes`), and optional `parentSpanId`, `start`, and `end`. Record parents first. IDs have 1–64 code points and are unique within the trial. Optional times are trial-relative milliseconds. Limits: 1,000 spans and 1,048,576 compact UTF-8 bytes per trial. See [span validation](https://github.com/evalmany/evalmany/blob/main/spec/agent-spans.md). Redact captured messages, arguments and results before sending them to a judge.

- `tool_calls_of(spans)` projects `execute_tool` spans in record order to `ToolCall`. `hasArguments` and `hasResult` distinguish missing values from explicit JSON `null`.
- `model_calls_of(spans)` projects `chat` and `generate_content` spans to `ModelCall` in record order. Spans do not add usage.
- Span snapshots support `copy.copy` and pickle. `copy.deepcopy` may fail on deep attributes because of Python's recursion limit.

#### OpenTelemetry import

`spans_of(readable_spans, *, origin_ns=None)` from `evalmany.core.otel` imports finished OpenTelemetry spans from one trace. `ReadableSpan`, `SpanContext`, `SpanStatus`, and `SpanStatusCode` are structural interfaces; no SDK dependency or global provider is needed.

`origin_ns` is a nonnegative integer epoch nanosecond origin, no later than the earliest span start. Without it the converter omits times. Parents precede children; uncollected parents are detached. See [import ordering and attribute decoding](https://github.com/evalmany/evalmany/blob/main/spec/agent-spans.md#opentelemetry-imports).

### Model port

| Export                               | Contract                                                                                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `ModelClient`                        | Protocol with `id` (use `<provider>:<model>`) and `async generate(request) -> ModelReply`.                                                    |
| `ModelMessage`                       | `ModelMessage(role, content)`; `role` is `system`, `user`, or `assistant`.                                                                    |
| `ModelRequest`                       | `ModelRequest(messages, json_schema=None, temperature=None, max_output_tokens=None)`; `JsonSchema` has `name` and `schema`.                   |
| `ModelReply`                         | `ModelReply(text, model, json=None, usage=None)`.                                                                                             |
| `from_function(id, generate)`        | Wrap a sync or async callable as a `ModelClient`. Supply a nonempty string id. Plain functions run in a worker thread.                        |
| `DecisionClient`                     | Protocol with `id` and `async decide(request) -> DecisionReply`.                                                                              |
| `DecisionRequest`                    | `DecisionRequest(state, questions)` with JSON state and a sequence of `DecisionQuestion` dictionaries.                                        |
| `DecisionReply`                      | `DecisionReply(model, answers, usage=None)` with named `DecisionAnswer` entries (probabilities and optional confidence for score and choice). |
| `from_decision_function(id, decide)` | Wrap a sync or async callback as a `DecisionClient`. Both arguments required. Plain functions run in a worker thread.                         |

Each `DecisionQuestion` has `name` (a unique string within the request), `text` (the question), and `kind`: `"yesNo"`, `"score"` (also give `levels`, a sequence of strings), or `"choice"` (also give `options`, a sequence of strings).

Return finished replies or raise `InfrastructureError`. See the [client](https://github.com/evalmany/evalmany/blob/main/spec/model-clients.md) and [decision](https://github.com/evalmany/evalmany/blob/main/spec/decisions.md) contracts.

### Events and reporters

Each run emits `RunStarted`, case and trial events (`CaseStarted`, `TrialStarted`, `TrialCompleted`, `AttachmentAdded`, `CaseCompleted`), `CheckCompleted`, and finally `RunCompleted`. Each `Event` includes `schemaVersion` (`SCHEMA_VERSION = 1`), `runId`, and ISO-8601 `time` from a monotonic clock. Concurrent cases can interleave. Events use camelCase wire keys; see the [event schema](https://github.com/evalmany/evalmany/blob/main/spec/schemas/events.schema.json) for payloads, including `ScoreEvent` and `ErrorEvent` fields.

`CaseCompleted` records nonempty tags if the case did not emit `CaseStarted`, with or without sampling.

A `Reporter` provides `on_event(event)` and optional callable `close()`. Each reporter gets ordered, detached evidence and its own drain deadline. Synchronous callbacks share one daemon worker thread per run; async callbacks run on the event loop. An event error, including self-cancellation, stops delivery to that reporter, but `close()` still runs unless the queue timed out. Only its first error enters `reporter_errors`; case outcomes do not change. See [drain rules](https://github.com/evalmany/evalmany/blob/main/spec/scenarios.md#guards-late-work-and-late-reporters).

`console_reporter(*, write=None, verbose=False)` prints a run summary and non-passing cases. `write=None` uses the console; `verbose=True` also includes passing cases and bounded trial logs.

### File reporters

`jsonl_file(*, dir=None, path=None)` and `junit_file(*, dir=None, path=None)` take exactly one nonempty `dir` or `path`. `dir` creates `<slug>.<run id>.<extension>`; `path` writes to that exact path, which must not exist. Missing parent directories are created. JSON Lines records events as they arrive; a drain timeout can leave an incomplete file. See [file names, delivery and cleanup](https://github.com/evalmany/evalmany/blob/main/spec/run-files.md).

#### JUnit XML

Pass `reporters=[junit_file(dir="reports")]` for a CI test report. Include `jsonl_file` too if you need the full evidence.

The XML includes cases and checks, and can include a run failure even when no case failed. `xfail` is skipped; `xpass` is a pass with a diagnostic. Publishing needs hard links and does not replace an existing file. A failed write leaves no final XML. See [XML encoding and cleanup](https://github.com/evalmany/evalmany/blob/main/spec/reporters.md).

#### Cases from a file

`read_cases(path)` reads one UTF-8 `.jsonl` or `.csv` file. JSON Lines requires `id` and `input`; CSV also uses those required columns, with optional `expected` and semicolon-separated `tags`. Other CSV columns become string metadata. For YAML and other formats, see [evalmany-cases](https://github.com/evalmany/evalmany/blob/main/python/cases/README.md).

A bad row raises `TypeError` with path and physical line; an unreadable file raises `OSError` naming the path. See the [case file rules](https://github.com/evalmany/evalmany/blob/main/spec/cases.md#cases-from-a-file).

#### Cases from rows

`cases_from_rows(rows, *, source, lines=None)` validates a list of dicts without reading a file. It returns cases in row order, copies marks, and leaves `input` and `expected` shared. `None` optional fields count as absent.

| Argument | Default  | Meaning                                                                       |
| -------- | -------- | ----------------------------------------------------------------------------- |
| `source` | Required | Nonempty name of the row source, used in errors.                              |
| `lines`  | `None`   | One positive integer per row. Without it, errors give a one-based row number. |

See [row validation](https://github.com/evalmany/evalmany/blob/main/spec/cases.md#cases-from-rows).

#### Reading JSON Lines files

`read_runs(paths, ...)` yields `FileRuns` synchronously, one per file. A list or tuple of paths can name files or directories; a missing path raises `FileNotFoundError` on iteration. `FileRuns` includes `file`, `runs`, `problems` (`ReadProblem(reason, line=None)`), and `status` (`None`, `unreadable`, `empty`, `unusable`).

| Keyword option              | Default      | Meaning                                                                                                          |
| --------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| `check`                     | `None`       | Synchronous `(event) -> reason` or `None` to keep the event. Sees non-attachment events only.                    |
| `attachments`               | `None`       | Names whose attachment values should be kept, such as `["run"]`.                                                 |
| `run_ids`                   | `None` (all) | Include these IDs; `[]` selects none. Unselected IDs are omitted before event field checks.                      |
| `attachment_names_for_case` | `None`       | Include headers without values for this case id, except explicitly requested attachment names keep their values. |

`ReadRun` has `run_id`, raw `events`, `attachments`, and `complete`. The reader checks `ReadEvent` envelopes and required field presence, not payload types. `complete` indicates a `RunCompleted` tag, not a valid summary. Narrow payload fields before consuming them. See the [reader contract](https://github.com/evalmany/evalmany/blob/main/spec/run-files.md).

### Statistics and hashing

| Export                                                | Use                                                                                                                  |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `wilson(passes, n)`                                   | 95% Wilson `Interval(low, high)`; `n = 0` gives `[0, 1]`.                                                            |
| `rate_difference(a, b)`                               | 95% Newcombe `RateDifference` for independent `Rate` counts (`passes`, `n > 0`), with `difference = a - b` on rates. |
| `pass_rates(results)`                                 | `PassRates(cases, trials)` for decided `pass` and `fail` cases only.                                                 |
| `pass_at_k(passes, n, k)`, `pass_hat_k(passes, n, k)` | Chance of at least one pass or all passes in `k` trials sampled without replacement.                                 |
| `dataset_hash(dataset)`                               | `sha256:<hex>` of canonical case data, excluding the dataset id.                                                     |

Use whole counts with `0 <= passes <= n` and `1 <= k <= n` where applicable. Do not estimate pass at K or pass-hat K from an early-stopped multi-trial sample. See the [rates contract](https://github.com/evalmany/evalmany/blob/main/spec/usage-and-rates.md#rates).

### JSON values

Use `None`, strings, finite numbers, booleans, dicts with string keys, lists, and tuples. Numbers use ECMAScript double semantics, so large integers can round. Dataset and config hashes reject lone surrogates; attachments and score data keep them. The JSON Lines depth limit is 500 containers including the event envelope. See [per-field limits](https://github.com/evalmany/evalmany/blob/main/spec/values.md#values-that-are-not-json).

### Utilities

Import these from `evalmany.core.util`:

| Export                    | Use                                                                                                                 |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `canonical_json(value)`   | Canonical JSON with UTF-16 key order and ECMAScript number formatting. Rejects non-JSON values and lone surrogates. |
| `sha256_hex(text)`        | Lowercase SHA-256 hex of UTF-8 text; rejects lone surrogates.                                                       |
| `trim_text(text)`         | Trim ECMAScript whitespace.                                                                                         |
| `describe_value(value)`   | Total JSON-like description, capped at 200 characters.                                                              |
| `error_message(error)`    | Exception message; an empty message gives the class name.                                                           |
| `is_plain_object(value)`  | Recognize mappings with string keys.                                                                                |
| `score_interval(rate, n)` | 95% score interval for an effective sample size `n > 0`, including nonintegers.                                     |
| `to_fixed(value, digits)` | ECMAScript `toFixed` rounding of a double; ties round away from zero.                                               |

`evalmany.core.internal` has no compatibility guarantee. `discover_jsonl_files(paths, *, on_empty_directory=None)` shares history and trace discovery; its optional callback sees empty directories before real-path deduplication.

## Runner adapters

Use `evalmany.core.adapter` to map a runner's tests to eval cases. Declare cases in order; put `set checks` last. Disable runner retries and timeouts for evals. Pytest's file recording is documented in [pytest-evalmany](https://github.com/evalmany/evalmany/blob/main/python/pytest/README.md).

| Export                                                                       | Use                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `await start_run(definition, ...)`                                           | Begin a low-level `Run` with `id` and selected `cases`. `await run_case(case)` resolves by registered id and can run each case once. `await finish()` is idempotent; canceling a waiter does not cancel the shared checks or reporter drain. |
| `create_suite(definition, policy_defaults=None, *, name=None, ...)`          | Validate and register a definition-form `Suite`. `name=None` uses the eval name; other options match `run_eval`.                                                                                                                             |
| `eval_settings(name, policy_defaults=None, *, task, ...)`                    | Validate `EvalSettings`: trial policy, `checks=()`, and run keywords except `concurrency`. `assertion_errors` defaults to `(AssertionError,)`; `exit_errors` defaults to `()` and names exceptions to propagate to the runner.               |
| `create_eval_suite(settings, cases, *, reporters=(), case_paths=None)`       | Register an `EvalSuite` with `(id, CaseMarks)` rows. Extra reporters follow the settings reporters. `case_paths` gives one path per case for collection errors.                                                                              |
| `resolve_policy(trials, verdict, early_stop, error_retries)`                 | Validate and create a `TrialPolicy`; use `None` to take the built-in defaults.                                                                                                                                                               |
| `check_case_marks(tags, metadata, skip, xfail, path)`, `misuse(error)`       | Validate marks with a diagnostic path (`None` omits a mark), or classify an exception as misuse.                                                                                                                                             |
| `trial_counts(passes, failures, errors=0, needs=None)`, `named_cases(names)` | Format trial counts and lists of case names.                                                                                                                                                                                                 |
| `LOG_ATTACHMENT`, `is_log_entry(value)`, `format_logs(attachments)`          | Name, recognize and format trial-log attachments.                                                                                                                                                                                            |

Suite factories validate at declaration and start at the first test. If omitted, `policy_defaults` uses [Trial policy](#trial-policy). `CHECKS_TEST` is `"set checks"`; do not use that case id when checks exist. `DEFAULT_TRIAL_TIMEOUT_MS` is `120_000`.

### The test form

An `EvalTest` takes a `Body` with `EvalTestContext`: `run(input)`, `score(scorer, output, expected=None)`, `skip`, and trial evidence methods. A synchronous body uses `run_from_thread` and `score_from_thread`; calling these on the event loop is misuse. `run(input)` starts when awaited. Case marks are the same as [definition marks](#definitions).

Each task call records a `run` attachment. The first input sets `input_hash` and must match across all trials. The implicit `assert@1` score uses the reserved name `assert`. See the [test-form contract](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md).

### Suites

- `Suite.tests` contains `SuiteTest`s; `unskipped_case_ids` lists unskipped cases. `select(names)` passes runner selection. `set_test_targets(targets)` optionally supplies `RunnerTest` selectors by case id before the first test. Use `diagnostic_labels()` for display, not identity.
- `new_session(reporter, *, serial=False)` creates a definition-form session; the test-form variant takes just `reporter`. Run tests and `close()` on the same event loop.
- `await test.run()` (or `await test.run(body)` in the test form) returns a `TestReport`. Concurrent calls to the same test join its execution; canceling a waiter cancels that shared execution.

Call `await suite.close()` after tests. It blocks new work, cancels active trials, waits for bounded cleanup and finishes reporters. Closing alone does not set a signal stop flag or count close-canceled cases as failures. `Run.finish()` instead stops admitting evidence and disarms the run deadline without canceling active trials.

If the runner was interrupted, call `await suite.close(interrupted=True)` (default: `False`). Both suite forms record `signal` for an unfinished selected case unless another cause stopped the run first. Call `select(names)` before the first test to exclude cases the runner did not select. If assignment or skips change during the session, pass `owned` to `close()` with the case IDs this session was assigned and did not skip. The default (`None`) counts all selected cases. Cases the run started always count.

`close()` returns failure lines for reporter errors, guarded or verdictless runs, missing failure reports (including look-ahead failures), partial checks caused by covered runtime skips or missing counted trials, and a token budget with no usage. A check over only `xfail` or `xpass` is not partial. Selecting only `set checks` does not fail closing. `await suite.partial_cases()` reports covered and missing ids of partial checks after finish without rerunning predicates. See the [adapter lifecycle](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md#adapter-reports).
