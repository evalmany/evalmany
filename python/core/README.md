# trialkit-core

The Python side of [`@trialkit/core`](../../packages/core/README.md). It runs each case of an eval as one or more trials, decides the outcome of each case, evaluates set checks over the cases, and sends events to reporters. It also has the pass-rate statistics, canonical JSON and the dataset hash. A Python run writes the same JSON events as a TypeScript run, so `trialkit report` and `trialkit compare` read both.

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
- `TrialPolicy(attempts=1, verdict="all", early_stop=True, error_retries=0)`. `verdict` is `"all"`, `"majority"` or `AtLeast(n)`. The meaning of each field is the one of `@trialkit/core`.
- `rate(name, where=None, over="cases").at_least(threshold)` makes a set check, and `tag(name)` selects the cases that have a tag. `where` is any function from an `EvalCase` to a truthy or falsy value. You can write your own check: an object with a `name` and `evaluate(results) -> ScoreValue`, and optionally a `where`.
- `EvalDefinition(name, dataset, subject, scorers, policy=None, checks=())`.

`TrialContext` has `case_id`, `attempt` (from 1), `trace_id` (settable), `attach(name, value)`, `add_usage(input_tokens=0, output_tokens=0)`, `metric(name, value)` and `skip(reason)`. It has no `signal`: a trial that times out, and a run that stops, cancel the task of the subject (`asyncio.CancelledError`). After a trial ended, later calls of `attach`, `add_usage` and `metric` do nothing. `ctx.skip` raises a `BaseException`, so that an `except Exception` in your subject does not swallow it. Token counts are rounded half up, as `Math.round` does in TypeScript.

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
- `token_budget`: a positive integer. When the trials have used this many tokens, no new trial starts, a case without a verdict gets `skip`, `summary.stopped_by` is `"tokenBudget"` and `summary.ok` is `False`.

`start_run` returns a `Run` with `id`, `run_case(case)` and `finish()`. A runner adapter calls `run_case` once for each test and `finish` once at the end. `finish()` runs the set checks, emits `RunCompleted` and closes the reporters; call it twice and you get the same result.

`run_eval` always finishes the run. When `filter` raises, the run emits `RunCompleted`, closes its reporters, and then `run_eval` raises the error. To stop a run, cancel the task that awaits `run_eval`: the subjects are cancelled, the run emits `RunCompleted` with `ok` set to `False` and `stopped_by` set to `"signal"`, and the `CancelledError` goes on. The run records nothing for a case that was cancelled.

Both functions check the input before the run starts. A name that is not a non-empty string, a missing scorer, an empty dataset, a duplicate id or name, `tags` that are not a list or a tuple of strings, and labels that are not strings raise a `TypeError`. A number or a word out of range (`policy`, `concurrency`, `trial_timeout_ms`, `token_budget`, `partial_checks`) raises a `ValueError`. The messages name the option and the value, as in TypeScript.

## Outcomes and results

The outcomes are the ones of [`@trialkit/core`](../../packages/core/README.md#outcomes): `pass`, `fail` and `error` for a trial; `pass`, `fail`, `error`, `skip`, `xfail` and `xpass` for a case; `pass`, `fail`, `error` and `skip` for a set check. An `error` is never a quality result. Any exception that the subject or a scorer raises ends the trial in `error`, and the trial records the class name, the message, the traceback and the `__cause__` chain (up to three levels).

`RunResult` has `run_id`, `eval_name`, `dataset_id`, `dataset_hash`, `cases` (in dataset order), `checks`, `summary` and `reporter_errors`. The other results are `CaseResult`, `TrialResult`, `CheckResult`, `RunSummary`, `TokenUsage`, `ErrorInfo` and `Attachment`.

## Events and reporters

An event is a plain `dict` with the keys of [`spec/schemas/events.schema.json`](../../spec/schemas/events.schema.json), `schemaVersion` 1, and a time in ISO 8601 with milliseconds and a `Z`. `Event` is the union of the `TypedDict` classes of the eight kinds, for type checkers. A reporter has `on_event(event)` and, optionally, `close()`; both may be coroutine functions. A reporter gets the events in order, but the run does not wait for a slow one. A reporter that raises is recorded once in `reporter_errors`, gets no more events from that run, and is still closed. Its error never changes an outcome.

- `console_reporter(write=print, verbose=False)`: prints one summary when a run completes. A terminal that cannot show a mark gets `?`.
- `jsonl_file(dir=...)` or `jsonl_file(path=...)`: writes each event as one line of JSON. It writes `<dir>/<slug>.<run id>.jsonl`, with the same slug rule as TypeScript, or exactly `path`, which must not exist (`jsonl_file: <path> already exists; delete it, or use dir for one file per run`). One reporter can serve several runs: each run has its own file.

## Errors

`InfrastructureError` is an `Exception` for errors about infrastructure (a timeout, a 5xx reply, a reply that cannot be read). `is_infrastructure_error(value)` checks the brand `trialkit = "infrastructure"`, not the class.

## Statistics and hashing

- `wilson(passes, n)`, `rate_difference(a, b)` and `pass_rates(results)`: as in TypeScript. They raise a `ValueError` for counts that are not valid.
- `canonical_json(value)`: JSON with sorted keys and ECMAScript number formatting, as in RFC 8785. It accepts JSON values only and raises a `TypeError` for any other value.
- `dataset_hash(dataset)`: `sha256:<hex>` of the canonical JSON of the cases. A field that has no value (`expected`, `skip` or `xfail` that is `None`, `tags` or `metadata` that is empty) is left out, as an absent field is in TypeScript. A JSON `null` as `expected` has no Python form.

## Parity with TypeScript

The two languages must give the same results. The files in [`spec/`](../../spec) hold the contract, and the tests of both languages read them:

| File                                   | What it checks                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `schemas/events.schema.json`           | Every event of every Python test, with a small validator for the part of JSON Schema that the schema uses (`tests/support.py`). |
| `fixtures/scenarios/*.json`            | Scripted runs: outcomes, reasons, counts, set checks, the summary, the dataset hash and the order of the events.                |
| `fixtures/python-run.jsonl`            | A run that `jsonl_file` wrote. The TypeScript tests read it with `readRuns`; a Python test writes it again and compares.        |
| `fixtures/numbers.json` and the others | Canonical JSON, the dataset hash, Wilson intervals and the difference of two rates.                                             |

What differs, because Python is not JavaScript:

- No `signal` options: cancel the task instead (see Running).
- The class name of an exception is its name in the `reason` of a case: `ValueError: bad input`. A trial records `stack` as a Python traceback.
- A percentage in the reason of a rate check is rounded half up, as `toFixed(1)` rounds it, and a number in a message prints as ECMAScript prints it (`3`, not `3.0`).
- `TypeError` is the `TypeError` of TypeScript, and `ValueError` is its `RangeError`.
- Not built yet: the pytest adapter, scorers, judges, model adapters and the MLflow reporter (planned, see [docs/design.md](../../docs/design.md), section 14).

The tests are in `python/core/tests`. Run them with `uv run pytest`, and the type check with `uv run mypy`.
