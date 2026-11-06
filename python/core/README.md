# trialkit-core

The Python twin of [`@trialkit/core`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md). It runs each case of an eval as repeated trials, decides the outcome of each case, evaluates set checks over the cases, and sends events to reporters. A trial is the body of a test in the test form, or a task and its scorers in the definition form. The package also has the pass-rate statistics, the dataset hash, a reader of JSON Lines files, helpers for other packages and for your scorers, and the code that every runner adapter shares. A Python run writes the same JSON events as a TypeScript run, so `trialkit report` and `trialkit compare` read both.

Pre-release: nothing is published yet.

- No runtime dependencies. Python 3.11 or later.
- Async: `run_eval` and `start_run` are coroutine functions. The task, the scorers and the set checks may be coroutine functions or plain functions. A plain function runs in a worker thread, so a call that blocks does not stop the time limit of its trial, the other cases or `Ctrl+C` (see [Plain functions and threads](#plain-functions-and-threads)).
- Typed: the package has `py.typed`, and `mypy --strict` passes. A user writes no generic arguments in the common case.
- Design: [docs/design.md](https://github.com/lzehrung/trialkit/blob/main/docs/design.md), sections 6, 7 and 11.

## Install

```sh
pip install trialkit-core
```

The distribution is `trialkit-core`. You import it as `trialkit.core`: `trialkit` is a PEP 420 namespace package, so other trialkit distributions can add `trialkit.scorers` and so on.

## The test form

The test form is the primary form: an eval is a set of tests in the style of your test runner. The body of each test runs as the trials of its case. The test calls your app through `run(input)` and scores its output with `score(scorer, output, expected)`. It passes when it returns, and fails when an assertion fails. [`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) has it for pytest (`describe_eval`), and you write no code of this package for it. A runner adapter uses `trialkit.core.adapter` (see [Runner adapters](#runner-adapters)).

How a trial ends, from what its body did:

| The body                                                                                                                                                                                                                               | The trial                                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| returns                                                                                                                                                                                                                                | `pass`                                                                               |
| raises an assertion error (a class of `assertion_errors`), or another error that is no infrastructure problem (`KeyError`, `TypeError`, a `JSONDecodeError`), also one that the task raised                                            | `fail`, and the message of the error is the reason (the score `assert@1`)            |
| raises an infrastructure error, or lets leave one that the task raised (a timeout, an HTTP error response, a lost connection)                                                                                                          | `error`                                                                              |
| calls `skip`                                                                                                                                                                                                                           | the case ends in `skip`; the trial has no `TrialCompleted`                           |
| calls `run` or `score` in a wrong way: an input that is not JSON, another input than the one of the first trial, a scorer that returns a bad result or raises an infrastructure error, a second score with one name, the name `assert` | `error`, also when the body catches the error                                        |
| returns before a `run` or a `score` call was awaited, or while it still runs; also when a score settled before the body returned                                                                                                       | `error`: `TypeError: run() was not awaited`, or `TypeError: score() was not awaited` |

- `run(input)` takes its input when you call it, and gives a coroutine of the output of the task, as the definition form calls it: await it. The input must be JSON: a bad input is raised when the body awaits the coroutine. The task starts when the body awaits the coroutine.
  - A `run` or `score` call that the body did not await, or that has not settled when the body returns, ends the trial in `error`. This also holds when the call settled before the body returned (nobody read its result, so a failing score would pass unseen). It also holds when the body then raises an error, because that error is often the result of the missing `await` (`assert run(text) == label`).
  - This check is first: it also wins over a wrong call that the body caught, and over a skip. The error has the line of the call in its traceback. A call that nobody awaits still gives the input of the case.
  - Each call records an attachment named `run` with `{"input": ..., "output": ...}` (no `output` when the task raised), also in the definition form, and `ctx.attach("run", ...)` raises a `TypeError`. The input of the first `run` call of a case gives `CaseCompleted.inputHash` and `CaseResult.input_hash`.
  - After its trial ended (a timeout), `run` and `score` raise a `RuntimeError` and call nothing, and the calls that still run are cancelled.
  - `run` and `score` are the calls for a body that is a coroutine function. A plain function calls `run_from_thread` and `score_from_thread`, and another thread than the one of the event loop gets a `RuntimeError` from them.
- A case that ended in `error` fails its test with an `InfrastructureError`: the task, a scorer or the body raised an infrastructure error (a timeout, an HTTP error response, a lost connection; see `is_infrastructure_error`), or the trial timed out.
  - When core refused a call, the test fails with an error of the class that core raised (a `TypeError`), and with the same one-line message. Such a call is a `run` that nobody awaited, an input that is not JSON, a scorer that is not valid, or a `ctx.attach` with a value that is not JSON. The mistake is in the test or in the eval, not in the infrastructure. Such an error carries the brand `trialkit = "misuse"` (`trialkit.core.errors.is_misuse`).
  - Any other error that the task or the body raises is a quality result, and the case fails: a `KeyError` for a field that the model left out, a `TypeError` in the code of the app, a `JSONDecodeError` for a reply that is not JSON. The test then fails with an `AssertionError`, and the message of the error is the reason.
- `score(scorer, output, expected=None)` records the `Score` of the scorer, and raises an `AssertionError` (`<scorer name>: <reason>`) when it does not pass.
  - It raises the same error when the scorer raised an error that is no infrastructure problem: that score fails, and the message of the error is its reason. A body that catches the error passes, with the failing score recorded, as for a score that did not pass.
  - A scorer that raised an infrastructure error ends the trial in `error`, also when the body catches the error.
  - Each trial that passes or fails also records the score `assert@1`: value 1 for a body that passed, and value 0 for a body that failed, with the message of the error as its reason (the name of the class when the message is empty). A trial in `error` has no scores.
- `trial_counts(passes, failures, errors=0, needs=None) -> str` is the text that a runner shows for a case: `2/3 trials passed`, then `, 1 error` or `, 2 errors`, then `, needs 2` when `needs` is given. `spec/fixtures/trial-counts.json` pins it in both languages.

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

`run_eval` returns a `RunResult`. `summary.ok` is `False` when a case or a check ended in `fail` or `error`, or when the token budget or a stop from outside stopped the run. It is also `False` when no case came to a verdict (`pass`, `fail`, `xfail` or `xpass`), including when `start_run(...).finish()` ran no case or only set checks ran. A selected subset can still be `ok` when a case reached a verdict; unselected cases alone do not stop the run. A set check that skipped because a case without a `skip` mark skipped while it ran (`ctx.skip`, `filter`, the token budget) also makes the run not `ok`.

## Definitions

All of these are frozen dataclasses with `__slots__`, except `TrialContext` and the protocols: you cannot assign to a field or add an attribute. Names are in `snake_case`. The events keep the `camelCase` keys of the schema.

- `EvalCase(id, input, expected=None, tags=(), metadata={}, skip=None, xfail=None)`. `id` is a non-empty string, unique in the dataset. `input`, `expected` and `metadata` must be JSON values (see [JSON values](#json-values)), because the run hashes the dataset. A value that is not JSON raises a `TypeError` that names the place (`dataset.cases[2].input must be a JSON value: a Ticket is not a JSON value`). `tags` is a list or a tuple of strings; `None` for `tags` or `metadata` counts as not given. `skip` is a reason: the case does not run, and its outcome is `skip`. `xfail` is a reason: the case is known to fail (a fail becomes `xfail`, a pass becomes `xpass`).
- `skip` and `xfail` of a case are `None` (not given) or a non-empty string, the reason. A `False`, a `0`, an empty string or any other value raises a `TypeError` that names the case and the field (`dataset.cases[2].xfail must be a non-empty string, got false`) when the run starts, so a row of data with `"xfail": false` cannot turn a failing case into a known failure. `CaseMarks` of the test form and `eval_case` follow the same rule.
- `Dataset(*, cases, id=None)`: give the arguments by keyword. `cases` has at least one case. `id` is a non-empty string that names the dataset. Default: `None`, which is the name of the eval. The `RunStarted` event and `RunResult.dataset_id` always have an id. The id is not part of the dataset hash.
- `Task`: `Callable[[I, TrialContext], O | Awaitable[O]]` or `Callable[[I], O | Awaitable[O]]`. A task takes `(input, ctx)` or only `(input)`: core reads the signature when the run starts, and a function that can take both gets both. A callable that takes neither raises a `TypeError` that shows its signature.
- `Scorer`: a protocol with `name`, `version` and `score(case, output, ctx) -> ScoreValue | Awaitable[ScoreValue]`. The signature is always `(case, output, ctx)`. `@scorer(name=..., version=...)` makes one from a function with that signature, a coroutine function or a plain function. Give each score a `reason`: a failed test shows it. Change `version` when the logic changes. The names of the scorers of one eval must differ.
- `ScoreValue(value, passed, reason=None, data=None)`: `value` is from 0 to 1 for a scorer, and any finite number for a set check. The key of the event is `pass`. `data` must be a JSON value (see [JSON values](#json-values)), as the value of `ctx.attach` must. A result that is not valid ends the trial (or the check) in `error`: a result that is not a `ScoreValue`, a value out of range, a `passed` that is not a `bool`, a `reason` that is not a `str`, or a `data` that JSON cannot write. The message is `scorer "<name>" returned data <value>; it must be JSON: <reason>` (`check "<name>" returned ...` for a set check). A recorded `Score` has the `name` and the `version` of its scorer.
- The trial policy is the fields `trials=1`, `verdict="all"`, `early_stop=True` and `error_retries=0` of `EvalDefinition`, and the options of the same names in the test form. `verdict` is `"all"`, `"majority"` or `AtLeast(n)`: `n` must be an integer from 1 to `trials`. The meaning of each field is the one of `@trialkit/core`. A field that is `None` has its default, and a whole `float` such as `3.0` counts as `3`. `early_stop` must be a `bool`: another value raises a `TypeError`, because the event needs a boolean. `error_retries` retries only trials that ended in `error`, so only infrastructure problems: a trial that failed is a result, and a retry would hide it. The `RunStarted` event records the values as `policy`.
- `rate(name, where=None, over="cases").at_least(threshold)` makes a set check, and `tag(name)` selects the cases that have a tag. `over` is `"cases"` or `"trials"` (`None` is `"cases"`): `rate` raises a `ValueError` for another value when you call it. `where` is any function from an `EvalCase` to a truthy or falsy value. `rate(name)` alone is not a check: without `.at_least(threshold)` the run refuses it (`checks[0].evaluate must be a function, got undefined; rate("<name>") has no threshold: call .at_least(threshold)`). You can write your own check: an object with a `name` and `evaluate(results) -> ScoreValue`, and optionally a `where`. `evaluate` and `where` run in a worker thread.
- `EvalDefinition(name, dataset, task, scorers, *, trials=1, verdict="all", early_stop=True, error_retries=0, checks=())`. The fields after `*` are keyword only, and each may be `None`: that is the default. `policy` is gone: a definition that gives it raises `TypeError: policy was removed: put trials at the top level`. `name` is the eval name, and the default dataset id.

`TrialContext` has `case_id`, `trial` (from 1), `trace_id`, `attach(name, value)`,
`add_usage(input_tokens=0, output_tokens=0, *, cached_input_tokens=None, reasoning_tokens=None, cost=None)`, `metric(name, value)`, `span(span)`, `spans` and
`skip(reason)`.

- Assign a `str` to `trace_id` to link the trial to a trace in your tracing backend, and `None` to clear it. Any other value (for example the integer id of an OpenTelemetry trace) raises a `TypeError` where you assign it, and the trial ends in `error`: the event needs a string.
- `TrialContext` has no `signal`. A trial that times out, and a run that stops, cancel the asyncio task of the trial (`asyncio.CancelledError`). Core gives a task that ignores cancellation one loop turn, then cancels it again and closes its coroutine.
- After a trial ended, later calls of `attach`, `add_usage`, `metric` and `span`, and later assignments to `trace_id`, do nothing.
- `ctx.skip` raises a `BaseException`, so that an `except Exception` in your task does not swallow it. The tokens that the trial added with `add_usage` before it called `ctx.skip` still count toward `summary.usage` and the token budget. No `TrialCompleted` event records them, because the trial has no result. A skip while the verdict is still open ends the case in `skip`. A skip after the counted trials decided the verdict (`early_stop=False`, `trials=2`, a failure and then a skip) keeps the verdict: the later trials could not change it, so the case does not become `skip` only because the early stop is off.
- Token counts are rounded half up, as `Math.round` does in TypeScript.
- `cost` is USD. It and all counts must be finite and non-negative. Optional values default to `None`, meaning unknown, not zero. `input_tokens` and `output_tokens` take `None` as zero. A total omits an optional count or cost when a contributing call did not report it.
- Trial and run `usage` include both task and scorer calls. When a scorer reports usage, `usage_by` separates `task` from `scorers`; events use `usageBy`.

`attach` records a JSON value (see [JSON values](#json-values)). The name `run` is reserved: core records an attachment with that name for each call of the task (`ctx.attach: the name "run" is reserved for the input and output of each task call`). Some values raise a `TypeError` where you call `attach` (`ctx.attach: the value of "reply" must be JSON: ...`): a dataclass, a `datetime`, a `Path`, a `set`, `bytes`, a `NaN`, a dict with a key that is not a string, and a value with more than 500 levels of lists and dicts (also one that holds itself). So the traceback has the line of your code, and the JSON Lines file is never cut short. Convert the value first (`dataclasses.asdict`, `model_dump()`). A lone surrogate is fine: the writer escapes it. The `name` must be a `str`: `ctx.attach: name must be a string, got <value>`. Every method is safe to call from another thread.

Use `with_usage(task, usage)` when a plain task returns usage in its output. The picker returns a `TokenUsage`; the wrapper preserves the task output.

```python
from trialkit.core import TokenUsage, with_usage


def task(text: str) -> str:
    return text


measured_task = with_usage(task, lambda output: TokenUsage(input_tokens=len(output), cost=0.01))
```

## Agent spans

`ctx.span(span)` records one finished agent operation. `ctx.spans` starts empty and is a read-only
tuple of immutable snapshots in record order. A scorer sees the same tuple. `TrialCompleted.spans`
is present only when the task recorded at least one span. Both `span` and `spans` are safe to call
from a worker thread. After the trial ended, `span` does nothing and does not read its argument.

`Span` has `name`, `spanId`, `attributes` and `status`. It may have `parentSpanId`, `start` and
`end`. `name` is a non-empty string. Ids are 1 to 64 Unicode code points and are unique in the
trial. A parent must already be recorded. Times are finite and non-negative milliseconds since
`TrialStarted` (`1.0` is accepted), and `start` must not exceed `end`. A missing or `None` optional
field is omitted. `status` is `"ok"` or `"error"`. `SpanAttributes` maps string keys to JSON values.
Attributes are a plain dict: no cycle, no non-finite number, and no lone surrogate in a key.
The recorded event is at most 500 JSON levels, so a value inside `attributes` can use 496. Core accepts at most 1,000
spans and 1,048,576 compact UTF-8 bytes for the span array. An invalid span raises a misuse
`TypeError` whose message shows the value with `describe_value`, and it does not append.

Use the OpenTelemetry GenAI semantic-convention keys in `attributes` when they apply.
`tool_calls(spans)` selects `gen_ai.operation.name == "execute_tool"` and returns, in record order,
the `ToolCall` fields `name`, `arguments`, `result`, `spanId`, `index` and, only when the span
status is `"error"`, `error: True`. A missing value, or a tool name that is not a string, is
`None`. `model_calls(spans)` selects `chat` and `generate_content` and returns the `ModelCall`
fields `name` (the span name), `model` (`gen_ai.request.model`, or `None`), `spanId` and `index`.
Neither projection sorts. Recording a span does not report token usage or change the token budget.

### OpenTelemetry import

`spans_of(readable_spans, origin_ns=...)` from `trialkit.core.otel` converts finished SDK spans that
your application collected explicitly. It has no OpenTelemetry runtime dependency and never reads a
global tracer, registers a processor, or installs an automatic hook. Keep this capture local to
development and CI; production tracing remains in the application's own provider and exporter
configuration.

CI checks imports from real OpenTelemetry Python SDKs 1.38.0 and 1.45.2, including types, timestamps and JSON Lines recording.

```python
from time import time_ns

from trialkit.core import TrialContext
from trialkit.core.otel import ReadableSpan, spans_of


class TestSpanProcessor:
    def __init__(self) -> None:
        self.ended: list[ReadableSpan] = []

    def on_start(self, span: object, parent_context: object | None = None) -> None:
        pass

    def on_end(self, span: ReadableSpan) -> None:
        self.ended.append(span)

    def shutdown(self) -> None:
        pass

    def force_flush(self, timeout_millis: int | None = None) -> bool:
        return True


processor = TestSpanProcessor()


# Add processor only to the TracerProvider that this test creates; do not register it globally.
async def record_app_call(ctx: TrialContext) -> None:
    origin_ns = time_ns()
    await app_call()
    for span in spans_of(processor.ended, origin_ns=origin_ns):
        ctx.span(span)
```

`origin_ns` is an explicit epoch-nanosecond trial origin. With it, imported `start` and `end` are
trial-relative milliseconds. Call `spans_of(processor.ended)` with no `origin_ns` to omit both
fields rather than guess them. The importer requires one trace and completed spans, validates ids,
times and status, and orders collected parents before children. An external parent that was not
collected is detached. It ignores SDK resources, events and links.

It decodes JSON-encoded strings only for `gen_ai.input.messages`, `gen_ai.output.messages`,
`gen_ai.system_instructions`, `gen_ai.tool.definitions`, `gen_ai.tool.call.arguments`, and
`gen_ai.tool.call.result`. Malformed JSON and every other string attribute stay literal. Mappings
become dicts and tuples become lists before core validation. Imported messages, tool arguments and
results can be sensitive, so opt into capture only when you intend to record them.

## Running

```python
async def run_eval(
    definition, *, reporters=(), concurrency=1, trial_timeout_ms=120_000,
    labels=None, config=None, filter=None, partial_checks="skip", token_budget=None,
    run_timeout_ms=None, max_errors=None,
) -> RunResult

async def start_run(definition, *, <the same options, without concurrency>) -> Run
```

- `reporters`: a list or tuple of reporters. They receive the events. Default: none.
- `concurrency` (`run_eval` only): the number of cases that run at the same time, an integer of at least 1 or `math.inf`. Default: 1. The trials of one case run in sequence.
- `trial_timeout_ms`: an integer from 1 to 2147483647. Default: 120000 (2 minutes). A trial that takes longer ends in `error` (`TimeoutError: trial timed out after <n> ms`), also when the task ignores the cancellation or blocks in a plain function. Core does not wait for a coroutine that ignores cancellation when `asyncio.run` or a runner closes its loop.
- `run_timeout_ms`: a whole-run case-execution deadline in milliseconds, an integer from 1 to 2147483647. Default: off. It aborts running trials and prevents new work; unstarted cases skip with `run timed out after <n> ms`. The timer ends before set checks and reporter closing.
- `max_errors`: a positive integer. Default: off. It counts trials that ended in `error`, including retries. At the limit, in-flight trials stop and unstarted cases skip with `error limit of <n> reached`.

Both guards preserve a decided verdict. A stopped case that needs another trial skips with `<cause> before the verdict`, unless it used its error retries already. Partial set checks follow `partial_checks`. `summary.stopped_by` is `"runTimeout"` or `"maxErrors"` only when the guard stopped work, and `summary.ok` is false. The adapter closing hook and `compare` fail on it.

- `labels`: free-form labels for the run, a dict of strings. Default: none.
- `config`: the settings that the run tests, a dict of JSON values: for example the model, the effort, the system prompt, the first prompt and the response schema. `RunStarted` records a copy as `config` and the hash of its canonical JSON as `configHash` (see [The config of a run](#the-config-of-a-run)). Default: none, and `RunStarted` has neither field.
- `filter`: a function of a case. A case that does not match gets the outcome `skip` (`filtered out`). The result counts as true or false. Default: no filter, all cases run.
- `partial_checks`: `"skip"` or `"fail"`: the outcome of a set check when some of its cases did not run. Default: `"skip"`.
- `token_budget`: a positive integer. Default: no budget. When the trials have used this many tokens (also a trial that ends in `ctx.skip`), no new trial starts, a case without a verdict gets `skip`, `summary.stopped_by` is `"tokenBudget"` and `summary.ok` is `False`.

Every option may be `None`: that is its default, as `undefined` is in TypeScript, so `trial_timeout_ms=args.timeout` works when the flag is not given. A whole `float` counts as the `int` (`trial_timeout_ms=60.0 * 1000`). The signatures show the real defaults, and their types end in `| None`.

`start_run` returns a `Run` with `id`, `run_case(case)` and `finish()`. A runner adapter calls `run_case` once for each test and `finish` once at the end.

- `run_case` raises a `RuntimeError` when the run is finished, and when a call for this case id started before, also when that case still runs (`case "<id>" already started in run <id>`).
- It raises the error of `filter` too. The case then has no event and no result, and the run ends with `stopped_by` set to `"error"`.
- When the asyncio task that awaits `run_case` is cancelled (Ctrl+C, for example), the running trial is cancelled, and the `CancelledError` goes on. The case has no event and no result, and the run ends with `stopped_by` set to `"signal"`, so a run that lost a case is not `ok`.
- `finish()` runs the set checks, emits `RunCompleted` and closes the reporters. A second call gives the same result. Without a case verdict, `summary.ok` is `False` even when `stopped_by` is `None`.
- A case that still runs when `finish()` is called starts no new trial, and its result is not recorded (`run_case` still returns it). When the policy wanted another trial, that result is `error` with the reason `run finished before the verdict`. `; last error: <class>: <message>` follows only when the last trial ended in `error`: an error that a later trial superseded is not in the reason, and a trial that failed adds no `last error`.

`run_eval` always finishes the run. When `filter` raises, the run emits `RunCompleted` (`ok` is `False` and `stopped_by` is `"error"`), closes its reporters, and then `run_eval` raises the error. To stop a run, cancel the asyncio task that awaits `run_eval`: the running trials are cancelled, the run emits `RunCompleted` with `ok` set to `False` and `stopped_by` set to `"signal"`, and the `CancelledError` goes on. The run records nothing for a case that was cancelled.

Both functions check the input before the run starts. A `TypeError` comes for a name that is not a non-empty string, a missing scorer, an empty dataset, a duplicate id or name, `tags` that are not a list or a tuple of strings, labels that are not strings, and an `early_stop` that is not a `bool`. It also comes for a `config` that is not a JSON object (`config must be a JSON object, got "abc"`), or that holds a value that is not JSON (`config must be JSON: NaN is not valid JSON`). A number or a word out of range (`trials`, `error_retries`, `verdict`, `concurrency`, `trial_timeout_ms`, `token_budget`, `partial_checks`) raises a `ValueError`: for example `AtLeast(1.5)` raises `verdict.n must be an integer >= 1, got 1.5`. The messages name the option and the value, as in TypeScript.

The checks cover the whole definition, and each message names the part: `definition must be an EvalDefinition, got <value>`, `task must be a function, got <value>`, `task must take (input) or (input, ctx), but its signature is <signature>`, `scorers must be a list or tuple of scorers, got <value>`, `scorers[0].score must be a function, got <value>`, `checks[0].evaluate must be a function, got <value>`, `checks[0].where must be a function, got <value>`, `dataset must be a Dataset, got <value>`, `dataset.cases must be a list or tuple of EvalCase, got <value>`, `dataset.cases[0] must be an EvalCase, got <value>`, `reporters must be a list or tuple of reporters, got <value>` and `filter must be a function, got <value>`. A missing attribute shows as `undefined`, as in TypeScript. `dataset.cases[2].input must be a JSON value: <reason>` names the case and the field (`id`, `input`, `expected`, `tags`, `metadata`, `skip` or `xfail`) whose value is not JSON. A definition that gives `policy` raises `policy was removed: put trials at the top level`.

### The config of a run

Your LLM settings live where you keep them: in code, in a file, in a database or in a prompt registry. trialkit never stores or edits them. The `config` option records which settings a run tested, so that `trialkit report --by config` groups runs by config, and `trialkit compare` shows what changed.

```python
config = {"model": "gpt-5", "effort": "low", "systemPrompt": SYSTEM_PROMPT}
await run_eval(definition, config=config, reporters=[jsonl_file(dir="eval-results")])
```

`RunStarted` then has `"config": {...}` and `"configHash": "sha256:..."`.

- `config` is a dict of JSON values, with at most 499 levels of lists and dicts. Anything else raises a `TypeError` where you declare the run: `config must be a JSON object, got <value>`, or `config must be JSON: <reason>`, with `NaN is not valid JSON`, `a string has a lone surrogate` or `nested deeper than 500 levels`. `None` means no config, and `{}` is a config.
- `RunStarted.config` is a copy in the order of your keys, made when the run starts: a later change to your dict changes nothing. `configHash` is `sha256:` and the SHA-256 of the canonical JSON of the copy, so the key order does not change it. `@trialkit/core` gives the same hash (`spec/fixtures/config-hash.json`).
- Keep API keys and other secrets out of `config`: the record holds it.

## Plain functions and threads

A task, a scorer and a set check may be coroutine functions or plain functions. A coroutine function runs on the event loop. A plain function runs in a daemon worker thread (`trialkit.core.util.call_in_thread`), and its result is awaited on the loop. So a call that blocks, for example an SDK without async support or `time.sleep`, does not block the loop:

- the time limit of the trial works: `trial_timeout_ms` ends the trial in `error` at the limit, whatever the thread does;
- `concurrency` works: the plain tasks of cases run at the same time;
- `Ctrl+C` and a cancelled run end the run, with `stopped_by` set to `"signal"`.

Python cannot stop a thread. The thread of a trial that timed out goes on in the background, and its result is dropped. It is a daemon thread, so the process does not wait for it when it exits. A later call of `ctx.attach`, `ctx.add_usage`, `ctx.metric` or an assignment to `ctx.trace_id` does nothing, as for a coroutine that ignores its cancellation.

### Coroutine tasks and blocking calls

Do not call a blocking SDK or `time.sleep` directly in an `async def` task. The event loop cannot run the trial timer while the call runs. If the call returns after the deadline, core ends the trial in `error` with `TimeoutError: task blocked the event loop past the trial timeout`. It cannot interrupt a call that never returns. Use a plain `def` task so core runs it in its daemon worker thread, and set the SDK's own time limit.

`asyncio.to_thread` releases the event loop, but it uses the loop's default executor. `asyncio.run` and `asyncio.Runner.close()` wait for that executor, so work that outlives the trial limit can delay the process or session exit. Use `asyncio.to_thread` only for bounded work. Use a plain `def` task for an unbounded synchronous call.

This after-the-fact Python check has no TypeScript twin. A JavaScript timer cannot run until a synchronous call yields, and `@trialkit/core` reports the ordinary timeout then.


Every method of `ctx` and `EventBus.emit` are safe to call from any thread, so `await asyncio.to_thread(ctx.attach, "reply", reply)` works in an `async` task, with a reporter attached, and so does a thread that your plain task starts. A plain function has no running event loop: use `async def` when the function needs `asyncio`. A function that returns an awaitable (a coroutine, for example) has its result awaited on the loop.

The `where` of a set check and its `evaluate` run in a worker thread too. `filter` and the reporters run on the loop: keep them short, or give a reporter an `async def on_event` that calls `call_in_thread` itself, as `trialkit-report-mlflow` does.

## Outcomes and results

The outcomes are the ones of [`@trialkit/core`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#outcomes): `pass`, `fail` and `error` for a trial; `pass`, `fail`, `error`, `skip`, `xfail` and `xpass` for a case; `pass`, `fail`, `error` and `skip` for a set check. An `error` is never a quality result. An exception about infrastructure that the task or a scorer raises ends the trial in `error`, and any other exception fails it (see [Errors](#errors)). The trial records the class name, the message, the traceback and the `__cause__` chain (up to three levels).

A case that ends in `skip` after some of its trials ran (the token budget stopped it before its verdict, or the task called `ctx.skip` in a later trial while the verdict was open) keeps the counts of those trials: `passes`, `failures`, `errors` and `len(trials)` can be more than 0. The trial that ended in `ctx.skip` has no result, so no count has it.

`RunResult` has `run_id`, `eval_name`, `dataset_id`, `dataset_hash`, `cases` (in dataset order), `checks`, `summary` and `reporter_errors`. The other results are `CaseResult`, `TrialResult`, `CheckResult`, `RunSummary`, `TokenUsage`, `ErrorInfo` and `Attachment`.

- A `CaseResult` has `input_hash`: `sha256:` and the SHA-256 of the canonical JSON of the input, when the case ran and its input is known.
- A `TrialResult` has `exception`: the exception that ended it in `error`, or the assertion error of a failed trial of the test form. It is for a runner adapter that shows its traceback, and no event records it.
- `RunSummary` has `cases`, `checks`, `ok`, `duration_ms`, `usage` and `stopped_by`. `stopped_by` is `None`, or the first cause that kept a case or a trial from starting: `"tokenBudget"`, `"signal"` (a cancelled run, or a cancelled `run_case`) or `"error"` (`filter` raised). `usage` also has the tokens of a trial that ended in `ctx.skip`.

## JSON values

A value that core writes into an event or into a hash must be JSON. This holds for the `input`, `expected` and `metadata` of a case (the dataset hash covers them), the `config` of a run, the value of `ctx.attach`, and the `data` of the score of a scorer or of a set check. Core checks the value where you give it, so that the writer of the JSON Lines file never meets a value that it cannot write.

A JSON value is `None`, a `bool`, a finite `int` or `float`, a `str`, a list or a tuple of JSON values, or a `dict` of JSON values whose keys are all strings. A `dict` with the key `1` is not JSON, because `json.dumps` would write the key `"1"` without a word, and a reader would get another value. `canonical_json` (the hash) also writes any other `Mapping` with string keys. TypeScript takes an object with `toJSON`, such as a `Date`. Python has no such hook, so a `datetime` is not JSON: convert it first. The reason of the `TypeError` says why a value is not JSON. The first three reasons are the same in TypeScript, and `canonical_json` has them too:

| Value                                                                          | Reason                                                                               |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| `nan`, `inf`, `-inf`                                                           | `NaN is not valid JSON`, `Infinity is not valid JSON`, `-Infinity is not valid JSON` |
| a value with more than 500 levels of lists and dicts, or one that holds itself | `nested deeper than 500 levels`                                                      |
| a lone surrogate (half of an emoji) in the dataset or in a config              | `a string has a lone surrogate`                                                      |
| a class instance, a `set`, `bytes`, a `datetime`, a `Path`, a `Decimal`        | `a Ticket is not a JSON value`, `a set is not a JSON value`                          |
| a key that is not a string (`ctx.attach` and `data`)                           | `an object key must be a string, not a tuple`                                        |

A lone surrogate in an attachment or in `data` is fine: the writer escapes it as `\ud83d`, as `JSON.stringify` does. The dataset hash and the config hash cannot take one, because it has no UTF-8 bytes.

**The depth.** A JSON text that core reads or writes has at most 500 levels of lists and dicts: `[]` has one level, and `[[]]` has two. TypeScript has the same limit for the same reason. The Python `json` module stops at about 1000 levels in Python 3.11 (a `RecursionError`; later versions go deeper, and your own stack counts), JavaScript reads far more, and two readers of one file must not disagree.

`read_runs` counts the levels of each line before it parses the line (see [Reading JSON Lines files](#reading-json-lines-files)). A reader counts the whole line, so a writer counts the levels of the event around the value, and `read_runs` reads each line that `jsonl_file` writes:

- The value of `ctx.attach` has at most 499 levels (the `Attachment` event takes one).
- The `config` of a run has at most 499 (the `RunStarted` event takes one).
- The `data` of a scorer has at most 497 (the `TrialCompleted` event, its `scores` list and the score take three).
- The `data` of a set check has at most 499.
- A field of a case has at most 498, because the text of the dataset hash is a list of cases.

`canonical_json` has the limit for its own text, so it takes a value with 500 levels. The checks do not call themselves for each level, so the depth of your own stack does not matter.

## Events and reporters

An event is a plain `dict` with the keys of [`spec/schemas/events.schema.json`](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/events.schema.json), `schemaVersion` 1, and a time in ISO 8601 with milliseconds and a `Z`. `Event` is the union of the `TypedDict` classes of the event kinds, for type checkers. `RunStarted` has the optional fields `config` and `configHash`, and `CaseCompleted` has the optional field `inputHash`. Each call of the task records an `Attachment` event named `run` (see [The test form](#the-test-form)).

Event time uses a wall-time origin and a captured `perf_counter_ns` clock, not `datetime.now()`. Patching the calendar clock for application tests does not reorder runs.

A reporter has `on_event(event)` and, optionally, `close()`; both may be coroutine functions. A reporter gets the events in order, but the run does not wait for a slow one. A reporter that raises is recorded once in `reporter_errors`, gets no more events from that run, and is still closed. Its error never changes an outcome.

- `console_reporter(write=print, verbose=False)`: prints one summary when a run completes. `write` is a function that receives the text. `verbose` is a `bool`: when it is true, the summary lists the cases that passed too. `None` for an option is its default. A `write` that is not a function, or a `verbose` that is not a `bool`, raises a `TypeError` when you create the reporter. A terminal that cannot show a mark gets `?`.
- `jsonl_file(dir=...)` or `jsonl_file(path=...)`: writes each event as one line of JSON. It writes `<dir>/<slug>.<run id>.jsonl`, with the same slug rule as TypeScript, or exactly `path`, which must not exist (`jsonl_file: <path> already exists; delete it, or use dir for one file per run`). One reporter can serve several runs: each run has its own file.

The JSON Lines writer cannot fail on the content of an event. A lone surrogate in a text (half of an emoji that a streaming client cut) becomes the escape `\ud83d`, as `JSON.stringify` writes it. A value that JSON cannot write never gets to the writer: `ctx.attach` and the `data` of a score refuse it where the task or the scorer makes it. There is no `default` hook that converts a dataclass or a `datetime` for you, because a silent conversion would hide a bug. Convert the value first, for example with `dataclasses.asdict` or `model_dump()`. A reporter can still fail for another reason, for example when the disk is full. `RunResult.reporter_errors` has each such error, and it never changes an outcome, so check it where you decide the exit status of your script.

A number has the value and the text that ECMAScript gives it, so TypeScript reads a file that Python wrote as the same numbers. The writer prints `1` for `1.0` and `1e+21` for `10**21`, and an int that no double holds exactly is the double that it becomes (`2**63 - 1` is `9223372036854776000`). An int that no double holds at all (`2**1024 - 2**970` and larger, also one of more than 4300 digits, which `str` cannot print) is refused where you give it, with the reason `Infinity is not valid JSON` (`-Infinity ...` when it is negative), as TypeScript reads such a number as `Infinity`. `canonical_json` and `describe_value` follow the same rule, and they never raise a `ValueError` for an int.

## Errors

`InfrastructureError` is an `Exception` for errors about infrastructure (a timeout, an HTTP error, a reply that cannot be read). Core ends a trial in `error` for an error about infrastructure, and for a mistake in the use of trialkit (`misuse`). It fails the trial for any other error that the task, a scorer, a set check or the test body raises, and the message of the error is the reason.

`is_infrastructure_error(value)` is true for an error that has the brand `trialkit = "infrastructure"`, or one of these infrastructure signals:

- a timeout or connection error with a listed class or `name`, such as `APITimeoutError`, `APIConnectionError` or `ReadTimeout`. `RetryError` and `AI_RetryError` also count when `reason` is `maxRetriesExceeded`. The [spec](https://github.com/lzehrung/trialkit/blob/main/spec/README.md#error-classification) gives the full name list;
- the stop of an asyncio task: `asyncio.CancelledError`;
- a network failure: a `ConnectionError`, a `socket.gaierror`, a `socket.herror`, an `ssl.SSLError`, or an `OSError` with the `errno` `ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `EHOSTUNREACH`, `ENETUNREACH`, `EPIPE` and the like;
- an HTTP error: a whole number from 400 to 599 in `status_code` or `status` of the error or of its `response` (`503` and `503.0` count alike, as TypeScript has one kind of number). An answer of the model is never an HTTP error.

The rule follows `__cause__`, or the unsuppressed `__context__` when no cause is set, plus `lastError` and each entry of `errors`. It reads at most three links and 64 values, breadth-first. It checks class and base-class names without importing an SDK. `spec/fixtures/error-classes.json` pins the rule in both languages.

- A trial that fails because the task raised an error keeps that error (`TrialResult.error`).
- A scorer that raises an error that is no infrastructure problem has a failing score with the message as its reason, and the other scorers go on.
- A set check whose `evaluate` raises such an error fails, with the message as its reason. A set check whose `where` raises, or whose `evaluate` raises an infrastructure error, ends in `error`.

## Statistics and hashing

- `wilson(passes, n) -> Interval`, `rate_difference(a, b) -> RateDifference` and `pass_rates(results) -> PassRates`: as in TypeScript. The result types are `Interval(low, high)`, `RateDifference(difference, low, high)` and `PassRates(cases, trials)`, and `Rate(passes, n)` is a count that `pass_rates` gives and `rate_difference` takes: `rate_difference(Rate(222, 240), Rate(208, 240))` is the difference of two pass rates with its 95% interval. A count is a whole number: an `int`, or a `float` such as `3.0`. They raise a `ValueError` for counts that are not valid.
- `dataset_hash(dataset)`: `sha256:<hex>` of the canonical JSON of the cases (see [Utilities](#utilities)). A field that has no value is left out, so an absent field and an empty one hash alike: `expected`, `skip` or `xfail` that is `None`, and `tags` or `metadata` that is empty. `@trialkit/core` leaves out the same fields (`expected: null`, `[]` and `{}` there), so a dataset has one hash in both languages. Any other value stays, for example `expected=0`, `False` or `[]`, and an `input` that is `None`.

## Cases from a file

`read_cases(path)` reads one UTF-8 JSON Lines (`.jsonl`) or CSV (`.csv`) file into ordered `EvalCase` values. Use the result in `Dataset(cases=...)`. Keep the file with the eval so a change to its cases is reviewed.

```python
from trialkit.core import Dataset, read_cases

dataset = Dataset(id="support-tickets-v1", cases=read_cases("tickets.jsonl"))
```

- JSON Lines requires `id` and `input` on each case. It accepts `expected`, `tags`, `metadata`, `skip` and `xfail`; `None` optional fields are absent. It shares the line-ending, blank-line, BOM, depth and number rules of `read_runs`.
- CSV requires `id` and `input` columns, with optional `expected` and `tags`. Other columns become string-valued `metadata`. Quoted commas, quotes and line ends follow RFC 4180. An empty input is `""`, an empty expected cell is absent, and tags split on `;`. There are no options; the extension chooses the format. There is no fixed CSV field-size limit; the returned cases still occupy memory.
- A file with no cases, an invalid line or row, or a duplicate or empty id raises a `TypeError` that includes the file, its physical line and the reason. `dataset_hash(dataset)` is the same for file cases and identical inline cases. See the [shared case contract](https://github.com/lzehrung/trialkit/blob/main/spec/README.md#cases-from-a-file).

## Reading JSON Lines files

`read_runs(paths)` reads the runs from JSON Lines files, for example the files that `jsonl_file` wrote. It is the twin of [`readRuns`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#reading-json-lines-files) in `@trialkit/core/node`: for one file, both give the same runs and the same problems, with the same reasons. `trialkit-report-mlflow` uses it, so that no package needs its own reader.

```python
from trialkit.core import read_runs

for found in read_runs(["eval-results"]):
    for problem in found.problems:
        print(f"{found.file} line {problem.line or '-'}: {problem.reason}")
    for run in found.runs:
        print(run.run_id, len(run.events), run.complete)
```

`read_runs` returns an iterator. It yields one `FileRuns` for each file, in the order of the file paths (sorted by UTF-16 code units, as JavaScript sorts them), and it reads one file at a time. A long history therefore does not sit in memory.

- `paths`: a list or tuple of non-empty strings or paths. Each one is a file, or a directory. For a directory, the reader takes the `.jsonl` files under it, at any depth. A symbolic link to a file is a file, and a link that leads nowhere is a file that cannot be read. The reader does not enter a link to a directory that it finds under a directory, so that a link to a parent cannot loop; a path that you name is followed. It sorts the paths of all the files by UTF-16 code units, as JavaScript does, and then reads each file once: it skips a path whose real path (after the links) it has read already. Any other value makes `read_runs` raise a `TypeError` when you call it. A path that does not exist makes the iteration raise a `FileNotFoundError`. A number is the one that JavaScript reads: an integer of 16 digits or more is rounded to the double that holds it, and one that no double holds (also one of more than 4300 digits) is `math.inf`.
- `attachments`: a list or tuple of strings, the names of the `Attachment` events to keep. Default: `None`, which keeps none, because an `Attachment` can be large. The reader keeps an `Attachment` only when its run started earlier in the same file and has no `RunCompleted` yet. It leaves out any other `Attachment` without a problem. An `Attachment` never starts a run or ends one, and the reader does not check its fields. The problems of a file are the same with and without the option. Any other value makes `read_runs` raise a `TypeError` when you call it.

Each `FileRuns` has these fields:

- `file`: the path of the file, as text.
- `runs`: the runs of this file that no earlier file has. Each `ReadRun` has:
  - `run_id`.
  - `events`: the events of the run in file order. The first one is `RunStarted`. `Attachment` events are not in the list, because they can be large. Each event is a `dict`, typed as `ReadEvent`.
  - `attachments`: the `Attachment` events that you named, as parsed, in file order. The list is empty when you named none. Each event is a `dict`, typed as `AttachmentAdded`.
  - `complete`: `True` when the run has its `RunCompleted` event. A run is not complete when its writer stopped before the end, for example when the process crashed.
- `problems`: what the reader left out. Each `ReadProblem` has a `reason` and, when it is about one line, the number of that line (`line`, from 1). The reader never raises for a file that it cannot use.

The reader accepts a byte order mark, Windows line ends and blank lines. A byte that is not UTF-8 becomes U+FFFD. These are the reasons of the problems:

| Reason                                          | Line | Meaning                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `invalid JSON`                                  | yes  | The line is not JSON, or it has `NaN`, `Infinity` or `-Infinity`, which JSON does not have. For the last line of a file, the reason ends with `(the line is cut off, or the file is not JSON Lines)`.                                                                                                                          |
| `invalid JSON: nested deeper than 500 levels`   | yes  | The line has more than 500 levels of lists and dicts, the event itself being the first. The reader counts the brackets and the braces that are outside of strings before it parses, so a line that is not valid JSON gets this reason too, and an `Attachment` line is a problem. The TypeScript reader gives the same reason. |
| `not a trialkit event`                          | yes  | The line is JSON, but it is not an object with a string `type`.                                                                                                                                                                                                                                                                |
| `schemaVersion <value> is not supported`        | yes  | The event has a `schemaVersion` other than `SCHEMA_VERSION`. A missing one shows as `undefined`, as in TypeScript.                                                                                                                                                                                                             |
| `no run id`                                     | yes  | The event has no `runId`, or an empty one.                                                                                                                                                                                                                                                                                     |
| `<type> has no <field>`                         | yes  | The event lacks a field that the schema requires, or the field is `null`. With several fields, the reason lists them: `RunStarted has no policy, labels`. See below.                                                                                                                                                           |
| `an event after RunCompleted of run <id>`       | yes  | `RunCompleted` is the last event of a run, so a later event comes from a second copy of the run, for example in a file that `cat run.jsonl run.jsonl` made. The reader keeps the first copy.                                                                                                                                   |
| `RunStarted is not the first event of run <id>` | yes  | `RunStarted` is the first event of a run. This one comes later.                                                                                                                                                                                                                                                                |
| `run <id> has no RunStarted event`              | no   | The file has events of the run, but not its start. The reader leaves the whole run out.                                                                                                                                                                                                                                        |
| `run <id> is also in <file>`                    | no   | An earlier file has the run, for example a copy. The reader keeps the run of the first file.                                                                                                                                                                                                                                   |
| `the file is empty`                             | no   | The file has no line with content.                                                                                                                                                                                                                                                                                             |
| `cannot read the file (<message>)`              | no   | The file system refuses the file, for example with `PermissionError`.                                                                                                                                                                                                                                                          |

The reader checks that every event has the fields that the schema requires: `time` in every event, and the fields in the `required` list of its type in `spec/schemas/events.schema.json` (for example, `RunStarted` needs `evalName`, `dataset`, `library`, `policy` and `labels`). It does not check their values or their types, and it leaves an event of a type that it does not know as it is. A consumer therefore needs no check for a missing field, but it must check the type of each value that it reads.

## Utilities

`trialkit.core.util` has functions for trialkit packages and for your own scorers. Core uses them itself. Use them instead of private copies. They use only the standard library. `trialkit.core` does not export them. The module is the twin of the [`@trialkit/core/util`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#utilities) subpath of the TypeScript package.

```python
from trialkit.core.util import (
    canonical_json,
    describe_value,
    error_message,
    is_plain_object,
    js_number,
    sha256_hex,
)
```

- `canonical_json(value) -> str`: JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in RFC 8785. It gives the same bytes as `canonicalJson` in TypeScript, so dataset hashes compare. Equal values give equal text, whatever their key order. A number has the text of ECMAScript: `1` for `1.0`, and an int that a double does not hold exactly is the double that it becomes (`2**63 - 1` is `9223372036854776000`). It accepts JSON values only: a `dict` or another mapping with string keys, a list, a tuple, a string, a finite number, a `bool` and `None`. A `NaN` or an infinity, an int that no double holds at all (the reason is `Infinity`, or `-Infinity`), a `set`, `bytes`, a class instance, a key that is not a string, a lone surrogate and a value with more than 500 levels make it raise a `TypeError`. The message is `canonical_json: <reason>` (see [JSON values](#json-values)), for example `canonical_json: NaN is not valid JSON`, with the reasons of `canonicalJson`. A value with several problems gets the reason of the first one in the order of the text: the items of a list in order, and the members of a dict by the UTF-16 code units of their keys, whatever the order of the dict.
- `sha256_hex(text) -> str`: the SHA-256 of the UTF-8 bytes of the text, as 64 lowercase hex digits with no prefix. The dataset hash is `sha256:` plus this value. TypeScript writes U+FFFD for a lone surrogate, so the hashes would differ: the function raises a `UnicodeEncodeError` instead.
- `describe_value(value) -> str`: describes any value for an error message or a reason. The result is the JSON text, clipped to 200 characters (a clipped text ends with `…`). A number has the text that ECMAScript gives it (`3`, not `3.0`), and `NaN` and `Infinity` show as themselves. A lone surrogate shows as the escape `\ud83d`, as `JSON.stringify` writes it. A value that has no JSON text, such as a class instance, gives its `repr`. The function never raises, whatever the value is: a cycle, an object whose `repr` raises. A shared fixture, `spec/fixtures/describe-value.json`, pins the texts in both languages.
- `error_message(error) -> str`: the message of a raised error, `str(error)`. An error with no message (`TimeoutError()`) gives its class name. A value that is not an exception gives `describe_value(value)`, and so does an error whose `__str__` raises. The function never raises. Write `f"fetch failed: {error_message(error)}"`, not `str(error)`: it never gives an empty text.
- `is_plain_object(value) -> TypeGuard[Mapping[str, Any]]`: `True` for a JSON object: a `dict`, or another mapping, whose keys are all strings. It is what `json.loads` gives for an object, and what `canonical_json` writes as one. It is `False` for a list, a string, a class instance (also a dataclass), every other value, and a mapping that has a key that is not a string.
- `js_number(value) -> str`: the text of a number as ECMAScript prints it: `3` for `3.0`, `NaN`, `Infinity`. Core uses it in every message, so a message is the same text in both languages.
- `whole_number(value) -> int | None`: the value as an `int` when it is a whole number: an `int`, or a `float` that has no fraction, such as `60000.0` (what `60.0 * 1000` gives). It gives `None` for a `bool`, `NaN`, `Infinity`, `1.5` and any other value. Core uses it for every integer option, so `trial_timeout_ms=60.0 * 1000` works and the number in a message is `60000`.
- `check_paths(who, paths) -> None`: raises a `TypeError` unless `paths` is a list or tuple of non-empty strings or paths. `who` is the name of the function that takes them: `read_runs: paths must be a list of non-empty strings or paths, got "results"`. `read_runs` and `upload_jsonl` use it.
- `call_in_thread(function) -> T` (a coroutine function): calls `function` in a daemon worker thread and waits for its result without blocking the event loop. See [Plain functions and threads](#plain-functions-and-threads).

## Runner adapters

[`pytest-trialkit`](https://github.com/lzehrung/trialkit/blob/main/python/pytest/README.md) declares an eval as a suite of tests in pytest. An adapter for another test runner uses `create_suite` from `trialkit.core.adapter`. It does the work that does not depend on the runner, and it is the twin of [`createSuite`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#createsuitedefinition-options) in TypeScript. The module imports no test runner.

It exports `create_suite`, `Suite`, `SuiteTest`, `TestReport`, `CHECKS_TEST` (`"set checks"`) and `DEFAULT_TRIAL_TIMEOUT_MS`. For the test form (see [The test form](#the-test-form)), it exports `eval_settings`, `EvalSettings`, `create_eval_suite`, `EvalSuite`, `EvalTest`, `EvalTestContext`, `CaseMarks`, `Body`, `ASSERT_SCORE`, `ASSERT_VERSION` and `trial_counts`.

The message of a case that failed is `<counts>, needs <k>; <the failing score of the last failing trial>`. One line follows for each failing score and each error of each trial (for a body of the test form: the message of the assertion, then one line for each other trial). The traceback of such an error is the one of the assertion of the body.

The pytest plugin rejects duplicate eval names and value-equal labels per test file, not per process. If a filter leaves out the `set checks` test, `close()` still reports each check that failed or errored, unless its test already reported it.

```python
import asyncio

from trialkit.core.adapter import create_suite


async def main() -> None:
    suite = create_suite(definition, name="capital-cities [model a]", labels={"model": "a"})
    for test in suite.tests:  # a runner declares one test for each of them
        try:
            report = await test.run()
        except Exception as error:  # the test fails
            print(f"FAIL {test.name}: {error}")
        else:
            print(f"{report.status.upper()} {test.name}")
    for line in await suite.close():  # a hook that runs after the tests, with no timeout
        print(f"{suite.name}: {line}")


asyncio.run(main())
```

`create_suite(definition, *, name=None, reporters=(), concurrency=1, trial_timeout_ms=120_000, run_timeout_ms=None, max_errors=None, labels=None, config=None, filter=None, partial_checks="skip", token_budget=None)` returns a `Suite`. Its options are those of `start_run`, plus `name` and `concurrency` (the same limit as `run_eval`). Each may be `None`: that is its default. There is no `signal`: the runner cancels the task awaiting a test. The suite starts selected cases ahead of their tests, within the limit, and each test reports its own result. It records nothing unless given `reporters`.

`create_suite` makes every check of `start_run` when you call it, so that a wrong eval or option fails the test module at once, with the line of your code in the traceback, and not each of its tests. The frames of core set `__tracebackhide__`, so a runner such as pytest does not show them. It raises:

- a `TypeError` for a suite name (the `name` option, or else the name of the eval) that is not a non-empty string;
- a `TypeError` for a part of the eval of the wrong kind: a `task` that is not a function, `scorers` or `checks` that are not a list or tuple, a scorer without a `score` function, a set check without an `evaluate` function (for example `rate(...)` without `.at_least(...)`), a case that is not an `EvalCase`, an `early_stop` that is not a `bool`, a definition that gives `policy`. Each message names the part, for example `scorers[0].score must be a function, got undefined`;
- a `TypeError` for a value of `input`, `expected` or `metadata` that is not JSON: `dataset.cases[2].input must be a JSON value: a Ticket is not a JSON value`;
- the error of `start_run` for an option that is not valid (`trial_timeout_ms`, `token_budget`, `partial_checks`, `labels`, `config`, `filter`, `reporters`) and for a policy field that is out of range (`trials`, `verdict`, `error_retries`);
- a `TypeError` for a dataset with no case, because a suite with no case has no test that could report the problem;
- a `TypeError` for a case id that is not a non-empty string, for two cases with one id, and, when the eval has set checks, for a case with the id `set checks`. A runner needs each case id as the name of a test.

The run itself starts when the first test runs.

A `Suite` has:

- `name`: the suite name.
- `tests`: a tuple with one `SuiteTest` for each case, in dataset order, and `set checks` after them when the eval has set checks.
- `select(names)`: supplies selected test names before the first case starts look-ahead. Cases excluded by the runner never start. Case results and set checks stay in dataset order; events from different cases can interleave, but each case keeps its event order.
- `await close()`: ends the run, closes the reporters, and returns the lines that fail the suite. Call it once, from a hook that runs after the tests and has no timeout: a reporter may upload when it closes. The lines, in this order:
  - `reporter error: <name>: <message>` for each error that a reporter raised;
  - `run stopped early by <cause>: not every case ran to a verdict` when the token budget kept a case from starting, when `filter` raised, or when a test was cancelled (`summary.stopped_by` is set);
  - `no case ran to a verdict` when no case and no set check ended in `fail` or `error`, the run did not stop early, at least one case ran, and no case ended in `pass`, `fail`, `xfail` or `xpass`. Then every case skipped (for example with `ctx.skip`, with a `skip` mark, or with a `filter` that drops each case), and the set checks skip, so nothing was checked;
  - `set checks are partial: <k> of <n> cases skipped while they ran: "<case id>" (<reason>), ...` when a set check skipped and a case skipped while it ran (`ctx.skip`, `filter`, the token budget). `n` counts the cases that have no `skip` mark and ran, and `k` the ones of them that skipped. The line names five cases and counts the others;
  - `token_budget set but the task reported no usage: call ctx.add_usage` when the run has a `token_budget`, no trial reported a token, and a case ran a trial. The budget counts only the tokens that reach `ctx.add_usage`, so it could stop nothing.

  A case that did not run at all, because the runner dropped its test, does not count. A skipped case test does not fail, so these lines report runs that checked nothing even though case tests ran. `spec/fixtures/adapter-reports.json` pins the text in both languages. `close()` returns no line when no test ran, when only the `set checks` test ran (no case ran), and when `start_run` raised: the tests reported that error. A run with only the `set checks` test has `summary.ok` set to `False` in its record, but the adapter leaves the intentional selection as a skipped test, not a suite failure.

A `SuiteTest` has a `name` (the case id, or `set checks`) and `await run()`. `run` returns a `TestReport`: `status` is `"pass"` or `"skip"`. A `"skip"` has the reason in `message`. A `"pass"` can have a `warning`, a note for the person who reads the result: a case that is marked `xfail` and passed, or set checks of which only some skipped.

`run` raises when the test must fail. Let it raise, so that the runner fails the test:

- an `AssertionError` for a case or a set check that failed. This also covers a case whose task raised an error that is no infrastructure problem: the message of that error is the reason, and the error is the `__cause__`;
- an `InfrastructureError` for a case that ended in `error` because the task, a scorer or the body raised an infrastructure error. Its message is one line, `<counts>, needs <k>; <reason>`. The error of the last trial is its `__cause__` when that trial ended in `error`, so a runner shows the traceback of the task once. A case that `finish()` ended in `error` after a trial that passed or failed has no `__cause__`: an error that a later trial superseded is no cause;
- an error of the class that core raised, with the same message, when a call was wrong (`misuse`);
- a `RuntimeError` for a case that runs after `set checks`, because `set checks` ends the run, and the error of `start_run` or of `filter`.

To stop a case, cancel the asyncio task that awaits `run`: the running trial is cancelled, the cancellation goes on, and the run ends with `stopped_by` set to `"signal"`. A test runs once. A second call, for example when the runner retries the test, gets the first result, or raises the first error again.

`create_suite` starts the run when the first test runs. All the tests and `close` of a suite must run on one event loop. The runner needs a few settings that `create_suite` cannot make for it:

- Turn off the timeout of the runner for the tests and for the closing hook. A case runs up to `trials + error_retries` trials, and a reporter may upload when it closes. Core ends each trial after `trial_timeout_ms`.
- Keep the tests in order, and turn off the retries of the runner, where the runner allows it. A second call of a test gets the first result, so a retry never turns a failure into a pass.

`TestReport` has `__test__ = False`, so pytest does not collect it when a test module imports it.

### The test form for a runner adapter

An adapter for the test form uses `eval_settings` and `create_eval_suite` of `trialkit.core.adapter`, the twins of the test form of `@trialkit/core/adapter`. The adapter makes the `EvalTestContext` of each trial in the way that the test form of your runner needs, and the tests of the adapter are the ones of [The test form](#the-test-form). For example:

```python
import asyncio

from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings


# Your app's own function: a plain function or a coroutine function.
def classify(text: str) -> str:
    return "billing" if "charged" in text else "other"


# The body of a test: one call for each trial.
async def double_charge(test: EvalTestContext) -> None:
    assert await test.run("I was charged twice.") == "billing"


async def main() -> None:
    settings = eval_settings("classify", task=classify, trials=3, verdict="majority")
    suite = create_eval_suite(settings, [("double-charge", CaseMarks())])
    report = await suite.cases[0].run(double_charge)  # raises when the case failed
    print(report.status)
    print(await suite.close())


asyncio.run(main())
```

- `eval_settings(name, *, task, trials=1, verdict="all", early_stop=True, error_retries=0, checks=(), reporters=(), trial_timeout_ms=120_000, labels=None, config=None, filter=None, partial_checks="skip", token_budget=None, assertion_errors=(AssertionError,)) -> EvalSettings` checks the options when the runner declares the eval. It holds no run and no case. The options are the trial policy fields, `checks`, and the options of `create_suite` (all but `name`: the eval name is the first argument, and it is also the dataset id). Each may be `None`: that is its default. `task` is `(input)` or `(input, ctx)`, a plain function or a coroutine function. `assertion_errors` are the classes of the errors that mean that a body failed on purpose: `AssertionError` always counts, and a runner adds its own (`pytest.fail.Exception`). They fail the trial also when an infrastructure error is behind them. Any other error that is no infrastructure problem fails the trial too.
- `create_eval_suite(settings, cases, *, reporters=()) -> EvalSuite` makes the tests when the runner knows the cases: `cases` is one `(case id, CaseMarks(tags=(), metadata={}, skip=None, xfail=None))` for each test, in order. The run hashes the ids and the marks of the cases, and not an input: the dataset hash of the test form leaves out `input` and `expected` (`InputlessDataset`). It raises a `TypeError` for a case id that is not a non-empty string or that another case has (and `set checks` with set checks), for marks of the wrong kind, and for no case at all.
- `EvalSuite.cases` has one `EvalTest` for each case. `await test.run(body)` runs the body as the trials of the case, and returns a `TestReport` or raises, as `SuiteTest.run` does (see [Runner adapters](#runner-adapters)). `EvalSuite.checks` is the `SuiteTest` for the set checks, or `None`. `await suite.close()` ends the run, as for a `Suite`.
- The body gets an `EvalTestContext` in each trial: `await run(input)`, `score(scorer, output, expected=None)` (it starts the scorer, and you await the result), `skip(reason)`, and `run_from_thread(input)` and `score_from_thread(...)` for a body that is a plain function (it runs in a worker thread, and these block it).

## Exports

`trialkit.core` exports these names. Import the helpers of [Utilities](#utilities) from
`trialkit.core.util`, the code of [Runner adapters](#runner-adapters) from
`trialkit.core.adapter`, and OpenTelemetry import helpers from `trialkit.core.otel`.

- Run: `run_eval`, `start_run`, `Run`, `PartialChecks` (`"skip"` or `"fail"`), and `VERSION`, the version of the package: every `RunStarted` event records it in `library.version`.
- Definitions: `EvalCase`, `Dataset`, `EvalDefinition`, `Task`, `Scorer`, `scorer`, `ScoreValue`, `AtLeast`, `Verdict` (`"all"`, `"majority"` or `AtLeast(n)`), `SetCheck` (the protocol of a set check: a `name` and `evaluate(results)`), `CasePredicate` (a function from a case to any value, which counts as true or false), `TrialContext`, `rate`, `tag` and `dataset_hash`.
- Results: `RunResult`, `RunSummary`, `CaseResult`, `TrialResult`, `CheckResult`, `Score`, `Attachment`, `TokenUsage`, `ErrorInfo`, and the outcome types `TrialOutcome`, `CaseOutcome` and `CheckOutcome`.
- Agent spans: `Span`, `SpanAttributes`, `ToolCall`, `ModelCall`, `tool_calls` and `model_calls`.
  `trialkit.core.otel` exports the structural `ReadableSpan` protocol and `spans_of`.

- Events and reporters: `Event` and the `TypedDict` of each kind (`RunStarted`, `CaseStarted`, `TrialStarted`, `TrialCompleted`, `AttachmentAdded`, `CaseCompleted`, `CheckCompleted`, `RunCompleted`, with `ScoreEvent` and `ErrorEvent`), `SCHEMA_VERSION`, `Reporter` (the protocol of a reporter: `on_event`, and optionally `close`), `console_reporter` and `jsonl_file`.
- Reading: `read_runs`, `FileRuns`, `ReadRun`, `ReadProblem` and `ReadEvent`.
- Statistics: `wilson`, `rate_difference`, `pass_rates`, `Interval`, `Rate`, `RateDifference` and `PassRates`.
- Errors: `InfrastructureError` and `is_infrastructure_error`.

## Parity with TypeScript

The two languages must give the same results. The files in [`spec/`](https://github.com/lzehrung/trialkit/tree/main/spec) hold the contract, and the tests of both languages read them:

| File                                                                                                                                          | What it checks                                                                                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemas/events.schema.json`                                                                                                                  | Every event of every Python test, with a small validator for the part of JSON Schema that the schema uses (`tests/support.py`).                                                                                               |
| `fixtures/scenarios/*.json`                                                                                                                   | Scripted runs: outcomes, reasons, counts, set checks, the summary, the dataset hash and the order of the events.                                                                                                              |
| `fixtures/spans/valid.json`, `invalid.json` and `projections.json`                                                                            | Agent-span validation, limits and projections in both languages (`tests/test_spans.py`).                                                                                                                                      |
| `fixtures/otel-spans.json`                                                                                                                    | Explicit OpenTelemetry SDK-span import, ordering, timestamps, JSON-encoded GenAI attributes and malformed input in both languages (`tests/test_otel.py`).                                                                     |
| `fixtures/config-hash.json`, `fixtures/scenarios/config.json` and the `config` groups of `validation.json`                                    | The canonical JSON and the hash of a config, `RunStarted.config` and `configHash` in both forms, and the messages for a wrong config (`tests/test_spec_config.py`, `tests/test_scenarios.py`, `tests/test_spec_fixtures.py`). |
| `fixtures/python-run.jsonl`                                                                                                                   | A run that `jsonl_file` wrote. The TypeScript tests read it with `readRuns` and a Python test reads it with `read_runs`; a Python test writes it again and compares.                                                          |
| `fixtures/validation.json`                                                                                                                    | What `start_run`, `create_suite` and `run_eval` refuse and accept, with the kind of the error and its message (`tests/test_spec_fixtures.py`).                                                                                |
| `fixtures/adapter-reports.json`                                                                                                               | What a runner adapter does with the results of a run, and the lines that `Suite.close()` returns (`tests/test_spec_fixtures.py`).                                                                                             |
| `fixtures/input-hash.json`, `trial-counts.json`, `run-attachment.json`, `trial-outcomes.json` and the `testForm` block of `dataset-hash.json` | The test form: the hash of an input, the text of the trial counts, the attachment `run`, the outcome of a trial from what its body did, and the hash of a dataset of ids and marks (`tests/test_spec_test_form.py`).          |
| `fixtures/describe-value.json`                                                                                                                | The text of a value in a message (`tests/test_spec_describe_value.py`).                                                                                                                                                       |
| `fixtures/event-values.json`                                                                                                                  | The value of `ctx.attach` and the `data` of a score: the error for a value that is not JSON (`tests/test_spec_event_values.py`).                                                                                              |
| `fixtures/read-runs/`                                                                                                                         | Odd JSON Lines files, and the runs and problems that `read_runs` finds in each, also for a line nested deeper than 500 levels (`tests/test_spec_fixtures.py`).                                                                |
| `fixtures/numbers.json` and the others                                                                                                        | Canonical JSON with the reason for each value that is not JSON, the dataset hash, Wilson intervals and the difference of two rates.                                                                                           |

What differs, because Python is not JavaScript:

- No `signal` options: cancel the asyncio task instead (see Running). `SuiteTest.run` has no `signal` either.
- The class name of an exception is its name in the `reason` of a case: `ValueError: bad input`. A trial records `stack` as a Python traceback.
- A percentage in the reason of a rate check is rounded half up, as `toFixed(1)` rounds it, and a number in a message prints as ECMAScript prints it (`3`, not `3.0`).
- `TypeError` is the `TypeError` of TypeScript, and `ValueError` is its `RangeError`.
- `Suite.close()` returns the lines that fail the suite, and `close()` of TypeScript rejects with them. `create_suite` takes keyword options, not an options object, and it also checks the case ids, because a Python runner needs them as test names.
- `read_runs` has no `check` option, because no Python package needs one yet. It is a plain iterator, and not an async one.
- `sha256_hex` is a plain function, as `hashlib` is, and not a promise. `error_message` gives the class name of an error with no message. `is_plain_object` accepts any mapping with string keys.
- Deterministic scorers are in `trialkit.scorers`; judges, calibration and an OpenAI-compatible model client are in `trialkit.judge`. The pytest adapter and the MLflow reporter are in `trialkit.pytest` and `trialkit.report_mlflow`.
- The test form decides `fail` by the class of the error: `AssertionError`, and the classes that a runner adds with `assertion_errors` (`pytest.fail.Exception`). TypeScript reads the structure of the error, because an error may come from another realm. A test body that is a plain function runs in a worker thread and calls `run_from_thread` and `score_from_thread`, and `EvalTestContext.score` returns an asyncio future that starts the scorer at once, so that a score that nobody awaits is found when the body returns.
- Python has threads and JavaScript has not, so a plain function runs in a worker thread here (see [Plain functions and threads](#plain-functions-and-threads)), and `trialkit.core.util` has `call_in_thread`. A whole `float` such as `60.0 * 1000` is a whole number in JavaScript, so `whole_number` gives Python the same rule for an integer option. `None` is the twin of `undefined`: it is the default of every option.
- `ctx.attach` and the `data` of a score follow the same rules as in TypeScript (see [JSON values](#json-values)). Python also refuses a `dict` with a key that is not a string, and it has no `toJSON` hook, so a `datetime` is not JSON where a `Date` is. The reason for a value of another kind names its class (`a set`, `a Ticket`), so it is not the same text in the two languages.

The tests are in `python/core/tests`. Run them with `uv run pytest`, and the type check with `uv run mypy`.
