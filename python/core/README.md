# trialkit-core

The Python side of [`@trialkit/core`](../../packages/core/README.md). It runs each case of an eval as one or more trials, decides the outcome of each case, evaluates set checks over the cases, and sends events to reporters. It also has the pass-rate statistics, the dataset hash, a reader of JSON Lines files, helpers for other packages and for your scorers, and the code that every runner adapter shares. A Python run writes the same JSON events as a TypeScript run, so `trialkit report` and `trialkit compare` read both.

Pre-release: nothing is published yet.

- No runtime dependencies. Python 3.11 or later.
- Async: `run_eval` and `start_run` are coroutine functions. The subject and the scorers may be plain functions or coroutine functions.
- Typed: the package has `py.typed`, and `mypy --strict` passes. A user writes no generic arguments in the common case.
- Design: [docs/design.md](../../docs/design.md), sections 6, 7 and 11.

## Install

```sh
pip install trialkit-core
```

The distribution is `trialkit-core`. You import it as `trialkit.core`: `trialkit` is a PEP 420 namespace package, so other trialkit distributions can add `trialkit.scorers` and so on.

## Example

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
    return ScoreValue(1.0 if passed else 0.0, passed)


async def subject(country: str, ctx: TrialContext) -> str:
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
    subject=subject,
    scorers=[exact],
    checks=[rate("pass rate").at_least(0.9)],
)

result = asyncio.run(
    run_eval(definition, reporters=[console_reporter(), jsonl_file(dir="eval-results")])
)
raise SystemExit(0 if result.summary.ok else 1)
```

`run_eval` returns a `RunResult`. `summary.ok` is `False` when a case or a check ended in `fail` or `error`, or when the token budget or a stop from outside stopped the run.

## Definitions

All of these are frozen dataclasses, except `TrialContext` and the protocols. Names are in `snake_case`. The events keep the `camelCase` keys of the schema.

- `EvalCase(id, input, expected=None, tags=(), metadata={}, skip=None, xfail=None)`. `id` is a non-empty string, unique in the dataset. `tags` is a list or a tuple of strings. `skip` is a reason: the case does not run, and its outcome is `skip`. `xfail` is a reason: the case is known to fail (a fail becomes `xfail`, a pass becomes `xpass`).
- `Dataset(id, cases)`: at least one case. The id is not part of the dataset hash.
- `Subject`: `Callable[[I, TrialContext], O | Awaitable[O]]`.
- `Scorer`: a protocol with `name`, `version` and `score(case, output, ctx) -> ScoreValue | Awaitable[ScoreValue]`. `@scorer(name=..., version=...)` makes one from a function with that signature. Change `version` when the logic changes. The names of the scorers of one eval must differ.
- `ScoreValue(value, passed, reason=None, data=None)`: `value` is from 0 to 1 for a scorer, and any finite number for a set check. The key of the event is `pass`. A result that is not a `ScoreValue`, or that has a value out of range, a `passed` that is not a `bool`, or a `reason` that is not a `str`, ends the trial (or the check) in `error`. A recorded `Score` has the `name` and the `version` of its scorer.
- `TrialPolicy(attempts=1, verdict="all", early_stop=True, error_retries=0)`. `verdict` is `"all"`, `"majority"` or `AtLeast(n)`: `n` must be an integer from 1 to `attempts`. The meaning of each field is the one of `@trialkit/core`. `early_stop` must be a `bool`: another value raises a `TypeError`, because the event needs a boolean.
- `rate(name, where=None, over="cases").at_least(threshold)` makes a set check, and `tag(name)` selects the cases that have a tag. `over` is `"cases"` or `"trials"`: `rate` raises a `ValueError` for another value when you call it. `where` is any function from an `EvalCase` to a truthy or falsy value. You can write your own check: an object with a `name` and `evaluate(results) -> ScoreValue`, and optionally a `where`.
- `EvalDefinition(name, dataset, subject, scorers, policy=None, checks=())`.

`TrialContext` has `case_id`, `attempt` (from 1), `trace_id`, `attach(name, value)`, `add_usage(input_tokens=0, output_tokens=0)`, `metric(name, value)` and `skip(reason)`. Assign a `str` to `trace_id` to link the trial to a trace in your tracing backend. `None` clears it. Any other value (for example the integer id of an OpenTelemetry trace) raises a `TypeError` where you assign it, and the trial ends in `error`: the event needs a string. `TrialContext` has no `signal`: a trial that times out, and a run that stops, cancel the task of the subject (`asyncio.CancelledError`). After a trial ended, later calls of `attach`, `add_usage` and `metric`, and later assignments to `trace_id`, do nothing. `ctx.skip` raises a `BaseException`, so that an `except Exception` in your subject does not swallow it. The tokens that the trial added with `add_usage` before it called `ctx.skip` still count toward `summary.usage` and the token budget. No `TrialCompleted` event records them, because the trial has no result. Token counts are rounded half up, as `Math.round` does in TypeScript.

## Running

```python
async def run_eval(
    definition, *, reporters=(), concurrency=1, trial_timeout_ms=120_000,
    labels=None, filter=None, partial_checks="skip", token_budget=None,
) -> RunResult

async def start_run(definition, *, <the same options, without concurrency>) -> Run
```

- `concurrency`: the number of cases that run at the same time, an integer of at least 1 or `math.inf`. The trials of one case run in sequence.
- `trial_timeout_ms`: an integer from 1 to 2147483647. A trial that takes longer ends in `error` (`TimeoutError: trial timed out after <n> ms`), also when the subject ignores the cancellation.
- `labels`: free-form labels for the run, a dict of strings.
- `filter`: a case that does not match gets the outcome `skip` (`filtered out`).
- `partial_checks`: `"skip"` or `"fail"`: the outcome of a set check when some of its cases did not run.
- `token_budget`: a positive integer. When the trials have used this many tokens (also a trial that ends in `ctx.skip`), no new trial starts, a case without a verdict gets `skip`, `summary.stopped_by` is `"tokenBudget"` and `summary.ok` is `False`.

`start_run` returns a `Run` with `id`, `run_case(case)` and `finish()`. A runner adapter calls `run_case` once for each test and `finish` once at the end. `run_case` raises a `RuntimeError` when the run is finished, and when a call for this case id started before, also when that case still runs (`case "<id>" already started in run <id>`). It raises the error of `filter` too: the case then has no event and no result, and the run ends with `stopped_by` set to `"error"`. When the task that awaits `run_case` is cancelled (Ctrl+C, for example), the subject is cancelled and the `CancelledError` goes on. The case has no event and no result, and the run ends with `stopped_by` set to `"signal"`, so a run that lost a case is not `ok`. `finish()` runs the set checks, emits `RunCompleted` and closes the reporters; call it twice and you get the same result.

`run_eval` always finishes the run. When `filter` raises, the run emits `RunCompleted` (`ok` is `False` and `stopped_by` is `"error"`), closes its reporters, and then `run_eval` raises the error. To stop a run, cancel the task that awaits `run_eval`: the subjects are cancelled, the run emits `RunCompleted` with `ok` set to `False` and `stopped_by` set to `"signal"`, and the `CancelledError` goes on. The run records nothing for a case that was cancelled.

Both functions check the input before the run starts. A name that is not a non-empty string, a missing scorer, an empty dataset, a duplicate id or name, `tags` that are not a list or a tuple of strings, labels that are not strings, and an `early_stop` that is not a `bool` raise a `TypeError`. A number or a word out of range (`policy`, `concurrency`, `trial_timeout_ms`, `token_budget`, `partial_checks`) raises a `ValueError`: for example `AtLeast(1.5)` raises `policy.verdict.n must be an integer >= 1, got 1.5`. The messages name the option and the value, as in TypeScript.

## Outcomes and results

The outcomes are the ones of [`@trialkit/core`](../../packages/core/README.md#outcomes): `pass`, `fail` and `error` for a trial; `pass`, `fail`, `error`, `skip`, `xfail` and `xpass` for a case; `pass`, `fail`, `error` and `skip` for a set check. An `error` is never a quality result. Any exception that the subject or a scorer raises ends the trial in `error`, and the trial records the class name, the message, the traceback and the `__cause__` chain (up to three levels).

A case that ends in `skip` after some of its trials ran (the token budget stopped it before its verdict, or the subject called `ctx.skip` in a later trial) keeps the counts of those trials: `passes`, `failures`, `errors` and `len(trials)` can be more than 0. The trial that ended in `ctx.skip` has no result, so no count has it.

`RunResult` has `run_id`, `eval_name`, `dataset_id`, `dataset_hash`, `cases` (in dataset order), `checks`, `summary` and `reporter_errors`. The other results are `CaseResult`, `TrialResult`, `CheckResult`, `RunSummary`, `TokenUsage`, `ErrorInfo` and `Attachment`. `RunSummary` has `cases`, `checks`, `ok`, `duration_ms`, `usage` and `stopped_by`. `stopped_by` is `None`, or the first cause that kept a case or a trial from starting: `"tokenBudget"`, `"signal"` (a cancelled run, or a cancelled `run_case`) or `"error"` (`filter` raised). `usage` also has the tokens of a trial that ended in `ctx.skip`.

## Events and reporters

An event is a plain `dict` with the keys of [`spec/schemas/events.schema.json`](../../spec/schemas/events.schema.json), `schemaVersion` 1, and a time in ISO 8601 with milliseconds and a `Z`. `Event` is the union of the `TypedDict` classes of the eight kinds, for type checkers. A reporter has `on_event(event)` and, optionally, `close()`; both may be coroutine functions. A reporter gets the events in order, but the run does not wait for a slow one. A reporter that raises is recorded once in `reporter_errors`, gets no more events from that run, and is still closed. Its error never changes an outcome.

- `console_reporter(write=print, verbose=False)`: prints one summary when a run completes. A terminal that cannot show a mark gets `?`.
- `jsonl_file(dir=...)` or `jsonl_file(path=...)`: writes each event as one line of JSON. It writes `<dir>/<slug>.<run id>.jsonl`, with the same slug rule as TypeScript, or exactly `path`, which must not exist (`jsonl_file: <path> already exists; delete it, or use dir for one file per run`). One reporter can serve several runs: each run has its own file.

## Errors

`InfrastructureError` is an `Exception` for errors about infrastructure (a timeout, a 5xx reply, a reply that cannot be read). `is_infrastructure_error(value)` checks the brand `trialkit = "infrastructure"`, not the class.

## Statistics and hashing

- `wilson(passes, n)`, `rate_difference(a, b)` and `pass_rates(results)`: as in TypeScript. They raise a `ValueError` for counts that are not valid.
- `dataset_hash(dataset)`: `sha256:<hex>` of the canonical JSON of the cases (see [Utilities](#utilities)). A field that has no value is left out, so an absent field and an empty one hash alike: `expected`, `skip` or `xfail` that is `None`, and `tags` or `metadata` that is empty. `@trialkit/core` leaves out the same fields (`expected: null`, `[]` and `{}` there), so a dataset has one hash in both languages. Any other value stays, for example `expected=0`, `False` or `[]`, and an `input` that is `None`.

## Reading JSON Lines files

`read_runs(paths)` reads the runs from JSON Lines files, for example the files that `jsonl_file` wrote. It is the twin of [`readRuns`](../../packages/core/README.md#reading-json-lines-files) in `@trialkit/core/node`: for one file, both give the same runs and the same problems, with the same reasons. `trialkit-report-mlflow` uses it, so that no package needs its own reader.

```python
from trialkit.core import read_runs

for found in read_runs(["eval-results"]):
    for problem in found.problems:
        print(f"{found.file} line {problem.line or '-'}: {problem.reason}")
    for run in found.runs:
        print(run.run_id, len(run.events), run.complete)
```

`read_runs` returns an iterator. It yields one `FileRuns` for each file, in the order of the file paths, and it reads one file at a time. A long history therefore does not sit in memory.

- `paths`: a list or tuple of non-empty strings or paths. Each one is a file, or a directory. For a directory, the reader takes the `.jsonl` files under it, at any depth. A file that you name twice is read once. Any other value makes `read_runs` raise a `TypeError` when you call it. A path that does not exist makes the iteration raise a `FileNotFoundError`.

Each `FileRuns` has these fields:

- `file`: the path of the file, as text.
- `runs`: the runs of this file that no earlier file has. Each `ReadRun` has:
  - `run_id`.
  - `events`: the events of the run in file order. The first one is `RunStarted`. `Attachment` events are not in the list, because they can be large. Each event is a `dict`, typed as `ReadEvent`.
  - `complete`: `True` when the run has its `RunCompleted` event. A run is not complete when its writer stopped before the end, for example when the process crashed.
- `problems`: what the reader left out. Each `ReadProblem` has a `reason` and, when it is about one line, the number of that line (`line`, from 1). The reader never raises for a file that it cannot use.

The reader accepts a byte order mark, Windows line ends and blank lines. A byte that is not UTF-8 becomes U+FFFD. These are the reasons of the problems:

| Reason                                          | Line | Meaning                                                                                                                                                                                               |
| ----------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid JSON`                                  | yes  | The line is not JSON, or it has `NaN`, `Infinity` or `-Infinity`, which JSON does not have. For the last line of a file, the reason ends with `(the line is cut off, or the file is not JSON Lines)`. |
| `not a trialkit event`                          | yes  | The line is JSON, but it is not an object with a string `type`.                                                                                                                                       |
| `schemaVersion <value> is not supported`        | yes  | The event has a `schemaVersion` other than `SCHEMA_VERSION`. A missing one shows as `undefined`, as in TypeScript.                                                                                    |
| `no run id`                                     | yes  | The event has no `runId`, or an empty one.                                                                                                                                                            |
| `<type> has no <field>`                         | yes  | The event lacks a field that the schema requires, or the field is `null`. With several fields, the reason lists them: `RunStarted has no policy, labels`. See below.                                  |
| `an event after RunCompleted of run <id>`       | yes  | `RunCompleted` is the last event of a run, so a later event comes from a second copy of the run, for example in a file that `cat run.jsonl run.jsonl` made. The reader keeps the first copy.          |
| `RunStarted is not the first event of run <id>` | yes  | `RunStarted` is the first event of a run. This one comes later.                                                                                                                                       |
| `run <id> has no RunStarted event`              | no   | The file has events of the run, but not its start. The reader leaves the whole run out.                                                                                                               |
| `run <id> is also in <file>`                    | no   | An earlier file has the run, for example a copy. The reader keeps the run of the first file.                                                                                                          |
| `the file is empty`                             | no   | The file has no line with content.                                                                                                                                                                    |
| `cannot read the file (<message>)`              | no   | The file system refuses the file, for example with `PermissionError`.                                                                                                                                 |

The reader checks that every event has the fields that the schema requires: `time` in every event, and the fields in the `required` list of its type in `spec/schemas/events.schema.json` (for example, `RunStarted` needs `evalName`, `dataset`, `library`, `policy` and `labels`). It does not check their values or their types, and it leaves an event of a type that it does not know as it is. A consumer therefore needs no check for a missing field, but it must check the type of each value that it reads.

## Utilities

`trialkit.core.util` has functions for trialkit packages and for your own scorers. Core uses them itself. Use them instead of private copies. They use only the standard library. `trialkit.core` does not export them. The module is the twin of the [`@trialkit/core/util`](../../packages/core/README.md#utilities) subpath of the TypeScript package.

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

- `canonical_json(value) -> str`: JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in RFC 8785. It gives the same bytes as `canonicalJson` in TypeScript, so dataset hashes compare. Equal values give equal text, whatever their key order. It accepts JSON values only: a `dict` or another mapping with string keys, a list, a tuple, a string, a finite number, a `bool` and `None`. A `NaN`, a `set`, `bytes`, a class instance, a key that is not a string and a lone surrogate make it raise a `TypeError`.
- `sha256_hex(text) -> str`: the SHA-256 of the UTF-8 bytes of the text, as 64 lowercase hex digits with no prefix. The dataset hash is `sha256:` plus this value. TypeScript writes U+FFFD for a lone surrogate, so the hashes would differ: the function raises a `UnicodeEncodeError` instead.
- `describe_value(value) -> str`: describes any value for an error message or a reason. The result is the JSON text, clipped to 200 characters (a clipped text ends with `…`). A number has the text that ECMAScript gives it (`3`, not `3.0`), and `NaN` and `Infinity` show as themselves. A value that has no JSON text, such as a class instance, gives its `repr`. The function never raises, whatever the value is: a cycle, an object whose `repr` raises.
- `error_message(error) -> str`: the message of a raised error, `str(error)`. An error with no message (`TimeoutError()`) gives its class name. A value that is not an exception gives `describe_value(value)`, and so does an error whose `__str__` raises. The function never raises. Write `f"fetch failed: {error_message(error)}"`, not `str(error)`: it never gives an empty text.
- `is_plain_object(value) -> TypeGuard[Mapping[str, Any]]`: `True` for a JSON object: a `dict`, or another mapping, whose keys are all strings. It is what `json.loads` gives for an object, and what `canonical_json` writes as one. It is `False` for a list, a string, a class instance (also a dataclass), every other value, and a mapping that has a key that is not a string.
- `js_number(value) -> str`: the text of a number as ECMAScript prints it: `3` for `3.0`, `NaN`, `Infinity`. Core uses it in every message, so a message is the same text in both languages.

## Runner adapters

[`trialkit-pytest`](../pytest/README.md) declares an eval as a suite of tests in pytest. An adapter for another test runner uses `create_suite` from `trialkit.core.adapter`. It does the work that does not depend on the runner, and it is the twin of [`createSuite`](../../packages/core/README.md#createsuitedefinition-options) in TypeScript. The module imports no test runner. It exports `create_suite`, `Suite`, `SuiteTest`, `TestReport`, `CHECKS_TEST` (`"set checks"`) and `DEFAULT_TRIAL_TIMEOUT_MS`.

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

`create_suite(definition, *, name=None, reporters=(), trial_timeout_ms=120_000, labels=None, filter=None, partial_checks="skip", token_budget=None)` returns a `Suite`. The options are the options of `start_run`, and `name`. There is no `concurrency`, because the cases of a suite run one after another, and there is no `signal`, because the runner cancels the task that awaits a test. `name` is the suite name. Default: the eval name. Set it when one module runs the same eval for each model.

`create_suite` raises when you call it, so that a wrong option fails the test module at once, not its first test:

- a `TypeError` for a suite name (the `name` option, or else the name of the eval) that is not a non-empty string;
- the error of `start_run` for a `trial_timeout_ms`, `token_budget`, `partial_checks` or `labels` that is not valid;
- a `TypeError` for a dataset with no case, because a suite with no case has no test that could report the problem;
- a `TypeError` for a case id that is not a non-empty string, for two cases with one id, and, when the eval has set checks, for a case with the id `set checks`. A runner needs each case id as the name of a test.

It does not check the rest of the definition. `start_run` does that when the first test runs, and each test then fails with its error.

A `Suite` has:

- `name`: the suite name.
- `tests`: a tuple with one `SuiteTest` for each case, in dataset order, and `set checks` after them when the eval has set checks.
- `await close()`: ends the run, closes the reporters, and returns the lines that fail the suite. Call it once, from a hook that runs after the tests and has no timeout: a reporter may upload when it closes. A line is `reporter error: <name>: <message>` for each error that a reporter raised, and `run stopped early by <cause>: not every case ran to a verdict` when the token budget kept a case from starting, when `filter` raised, or when a test was cancelled (`summary.stopped_by` is set). The cases that did not run skipped, and a skipped test does not fail, so these lines are how a run that did not run everything gets noticed. It returns no line when no test ran, and when `start_run` raised: the tests reported that error.

A `SuiteTest` has a `name` (the case id, or `set checks`) and `await run()`. `run` returns a `TestReport`: `status` is `"pass"` or `"skip"`. A `"skip"` has the reason in `message`. A `"pass"` can have a `warning`, a note for the person who reads the result: a case that is marked `xfail` and passed, and set checks of which only some skipped. `run` raises when the test must fail: an `AssertionError` for a case or a set check that failed, and an `InfrastructureError` for a case that ended in `error` (its message has the traceback of the trial error). Let it raise, so that the runner fails the test. It raises a `RuntimeError` for a case that runs after `set checks`, because `set checks` ends the run, and it raises the error of `start_run` or of `filter`. To stop a case, cancel the task that awaits `run`: the subject is cancelled, the cancellation goes on, and the run ends with `stopped_by` set to `"signal"`. A test runs once. A second call, for example when the runner retries the test, gets the first result, or raises the first error again.

`create_suite` starts the run when the first test runs. All the tests and `close` of a suite must run on one event loop. The runner needs a few settings that `create_suite` cannot make for it:

- Turn off the timeout of the runner for the tests and for the closing hook. A case runs up to `attempts + error_retries` trials, and a reporter may upload when it closes. Core ends each trial after `trial_timeout_ms`.
- Keep the tests in order, and turn off the retries of the runner, where the runner allows it. A second call of a test gets the first result, so a retry never turns a failure into a pass.

`TestReport` has `__test__ = False`, so pytest does not collect it when a test module imports it.

## Parity with TypeScript

The two languages must give the same results. The files in [`spec/`](../../spec) hold the contract, and the tests of both languages read them:

| File                                   | What it checks                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemas/events.schema.json`           | Every event of every Python test, with a small validator for the part of JSON Schema that the schema uses (`tests/support.py`).                                      |
| `fixtures/scenarios/*.json`            | Scripted runs: outcomes, reasons, counts, set checks, the summary, the dataset hash and the order of the events.                                                     |
| `fixtures/python-run.jsonl`            | A run that `jsonl_file` wrote. The TypeScript tests read it with `readRuns` and a Python test reads it with `read_runs`; a Python test writes it again and compares. |
| `fixtures/numbers.json` and the others | Canonical JSON, the dataset hash, Wilson intervals and the difference of two rates.                                                                                  |

What differs, because Python is not JavaScript:

- No `signal` options: cancel the task instead (see Running). `SuiteTest.run` has no `signal` either.
- The class name of an exception is its name in the `reason` of a case: `ValueError: bad input`. A trial records `stack` as a Python traceback.
- A percentage in the reason of a rate check is rounded half up, as `toFixed(1)` rounds it, and a number in a message prints as ECMAScript prints it (`3`, not `3.0`).
- `TypeError` is the `TypeError` of TypeScript, and `ValueError` is its `RangeError`.
- `Suite.close()` returns the lines that fail the suite, and `close()` of TypeScript rejects with them. `create_suite` takes keyword options, not an options object, and it also checks the case ids, because a Python runner needs them as test names.
- `read_runs` has no `check` option, because no Python package needs one yet. It is a plain iterator, and not an async one.
- `sha256_hex` is a plain function, as `hashlib` is, and not a promise. `error_message` gives the class name of an error with no message. `is_plain_object` accepts any mapping with string keys.
- Not built yet: scorers, judges and model adapters (planned, see [docs/design.md](../../docs/design.md), section 14). The pytest adapter and the MLflow reporter are in `python/pytest` and `python/report-mlflow`.

The tests are in `python/core/tests`. Run them with `uv run pytest`, and the type check with `uv run mypy`.
