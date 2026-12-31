# pytest-evalmany

Write LLM evals as ordinary pytest tests. Each case runs repeated trials and passes by its verdict rule; infrastructure problems are `error`, not quality failures.

## Install

```sh
pip install pytest-evalmany
```

- **Requirements:** Python 3.11+, `evalmany-core`, and `pytest>=9.0.3,<10`. Uses your installed pytest.
- **Plugin loading:** pytest autoloads `pytest_evalmany`. If `PYTEST_DISABLE_PLUGIN_AUTOLOAD` is set, pass `-p pytest_evalmany`.
- **Optional packages:** Install `evalmany-scorers`, `evalmany-judge`, and `evalmany` (CLI) separately as needed.

## Example

```python
# test_capital_cities.py
from evalmany.core import rate
from evalmany.pytest import AsyncRunFixture, RunFixture, describe_eval, eval_case

CAPITALS = {"France": "Paris", "Japan": "Tokyo"}


def capital(country: str) -> str:  # your app's own function
    return CAPITALS.get(country, "")


pytestmark = describe_eval(
    "capital-cities",
    task=capital,
    trials=3,
    early_stop=False,
    labels={"model": "stub"},
    checks=[rate("pass rate").at_least(0.9)],
)


def test_france(eval_run: RunFixture) -> None:
    assert eval_run("France") == "Paris"


@eval_case(tags=["regression"])
async def test_japan(eval_run: AsyncRunFixture) -> None:
    assert await eval_run("Japan") == "Tokyo"
```

Run your evals and generate a report:

```sh
python -m pytest -v
evalmany report eval-results --format markdown
```

```text
test_capital_cities.py::test_france PASSED (3/3 trials passed)
test_capital_cities.py::test_japan PASSED (3/3 trials passed)
test_capital_cities.py::set checks PASSED
```

- **Fixtures:** `eval_run` and `eval_score` need no asyncio plugin. See [fixture types](#the-fixtures-eval_run-and-eval_score) and [scoring with a judge](#score-with-a-judge).
- **Files and `.gitignore`:** The default reporter writes a JSON Lines file to `eval-results/` with every input and output. Add `eval-results/` to `.gitignore`.
- **Policy and series:** `early_stop=False` runs every trial. `labels` name the series that reports and comparisons group together.

With flat-layout setuptools discovery, set `include` under `[tool.setuptools.packages.find]` to your package name followed by `*`. If your app is a module such as `app.py`, set `py-modules = ["app"]` under `[tool.setuptools]` instead. This keeps `evals/` out of the wheel.

## The test form: `describe_eval`

`describe_eval(name, *, task, ...)` creates a pytest mark:

- Place it in `pytestmark` on a module, or decorate a test class.
- Each marked module or class owns one eval; a separately marked nested class has its own cases.
- Do not mark a function or put two `describe_eval` marks on one scope.
- Give each eval in a file a unique `name` or `labels` map ([collection and identity contract](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md)).
- pytest counts `set checks` as a test (in the example: `collected 3 items`, `3 passed`). See [Differences from TypeScript](#differences-from-typescript).
- Install the [Python CLI](https://github.com/evalmany/evalmany/blob/main/python/cli/README.md), run `evalmany report eval-results`, and open `evalmany-report.html`. Only the `--open` flag needs the [npm CLI](https://github.com/evalmany/evalmany/blob/main/packages/cli/README.md#install).

| Option             | Default   | Meaning                                                                                                                                                                                                                                                         |
| ------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`             | Required  | Plain or async function `(input)` or `(input, ctx)`.                                                                                                                                                                                                            |
| `trials`           | `1`       | Maximum counted trials; integer >= 1.                                                                                                                                                                                                                           |
| `verdict`          | `"all"`   | `"all"`, `"majority"`, or `AtLeast(n)` from `evalmany.core`.                                                                                                                                                                                                    |
| `early_stop`       | `True`    | Stop when remaining trials cannot change the verdict.                                                                                                                                                                                                           |
| `error_retries`    | `0`       | Extra attempts for errors; non-negative integer.                                                                                                                                                                                                                |
| `checks`           | `()`      | Uniquely named set checks; adds a `set checks` test ([`EvalDefinition`](https://github.com/evalmany/evalmany/blob/main/python/core/README.md#definitions)).                                                                                                     |
| `reporters`        | `None`    | Default writes JSON Lines to `eval-results/`. A sequence replaces it; `[]` records nothing.                                                                                                                                                                     |
| `redact`           | `None`    | Synchronous `redact(record) -> record` that replaces private data before any reporter or test report sees it; `omit_passing_outputs()` is ready to use ([core](https://github.com/evalmany/evalmany/blob/main/python/core/README.md#redact-recorded-evidence)). |
| `trial_timeout_ms` | `120_000` | Per-trial limit in ms ([`run_eval`](https://github.com/evalmany/evalmany/blob/main/python/core/README.md#running)).                                                                                                                                             |
| `run_timeout_ms`   | `None`    | Case-execution deadline in ms. Set checks and reporter closing can continue after it.                                                                                                                                                                           |
| `max_errors`       | `None`    | Positive error-trial limit, including retries.                                                                                                                                                                                                                  |
| `labels`           | `None`    | String-valued run labels.                                                                                                                                                                                                                                       |
| `config`           | `None`    | JSON configuration snapshot and hash.                                                                                                                                                                                                                           |
| `filter`           | `None`    | Predicate receiving a case with `id` and marks, and no input.                                                                                                                                                                                                   |
| `sample`           | `None`    | `{"cases": n, "seed": s}` keeps at most `n` cases. See [sampling](#cases) for how each form handles the dropped cases.                                                                                                                                          |
| `partial_checks`   | `"skip"`  | Outcome for partial checks: `"skip"` or `"fail"`.                                                                                                                                                                                                               |
| `token_budget`     | `None`    | Positive input-plus-output token limit.                                                                                                                                                                                                                         |

- `name` is the eval name, dataset id, and only positional parameter.
- Every keyword option after `task` accepts `None` for its default.
- Invalid options fail at module import. Mark another class or module for a different policy.
- `describe_eval` has no `concurrent` option. pytest runs tests serially unless you distribute them with [pytest-xdist](#pytest-xdist). The `concurrency` option belongs to `eval_suite`.
- With `redact`, a native `assert run(text) == label` still prints its own values, outside core. Score through `eval_score` or a set check to send them through the hook.
- Core's reported failures omit task frames and exception chains when `redact` is on. Duplicate-suite diagnostics display redacted label values, but the original labels still determine suite identity.

### Cases

- **Case IDs and hash:** Each test function is a case; its id is its node id relative to the marked module or class. The dataset hash covers ids and marks, not test bodies or parameter values.
- **Collection errors:** Fix collection errors even when the failing test is unselected. Use `--continue-on-collection-errors` to run unrelated tests (`pytest.exit()` still stops the session; see [inventory rules](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md)).
- **`EvalCase` parameters:** An `EvalCase` parameter supplies `id`, `tags`, `metadata`, `skip`, and `xfail`; read `input` and `expected` in the body. Explicit `ids=` or `pytest.param(..., id=...)` wins, and pytest escapes ids by its own rules.
- **`eval_case` marks:** `eval_case(*, tags=None, metadata=None, skip=None, xfail=None)` marks a test, class, or module (`tags`: list/tuple of strings; `metadata`: string keys to strings, finite numbers, or booleans; `skip`/`xfail`: non-empty strings). The closest mark replaces outer marks without merging.
- **Body outcomes:** `pytest.exit()` stops the session with its requested code. Use the case's `xfail` mark, not `pytest.xfail()` in the body. `pytest.fail()` fails the trial; `pytest.skip()` skips the case.
- **Sampling:** With `sample`, the plugin deselects the cases that the sample drops, so pytest counts them as deselected, as it does for `-k`. Set checks cover only the kept cases, and `RunStarted.sample` records the kept ids. `eval_suite` declares a test for each kept case only. See the [`sample` option](https://github.com/evalmany/evalmany/blob/main/python/core/README.md#running).
- **Mark validation:** Do not combine `eval_case` with an `EvalCase` parameter or use two `EvalCase` parameters. `eval_case` checks `tags` and reasons on creation, and checks `metadata` at collection (naming the test).
- **`xfail` and `skip`:** Mark known failures with `eval_case(xfail="reason")` (an expected failure skips; an unexpected pass passes with `pytest.PytestWarning`, failing under `-W error`). Native `pytest.mark.xfail` fails selected cases and `set checks` tests, even if added in a fixture or teardown (native errors keep their tracebacks). Native `skip` and `skipif` work normally.
- **Fixture scope:** Function-scoped fixtures and mocks run once per case, not per trial. Create per-trial state in the test body.

### The fixtures `eval_run` and `eval_score`

- `eval_run(input)` calls `task` and returns its output. Input must be JSON. Each call records a `run` attachment; the first input sets the case input and must stay identical across trials (later calls can be other steps).
- `eval_score(scorer, output, expected=None)` runs the scorer, records its named, versioned score, and returns `evalmany.core.Score`. Failing scores raise `AssertionError`; catching it passes the body while keeping the failing score recorded.
- **Ordering:** Recorded scores follow call order even when async scorers finish out of order. A caught scorer skip leaves no score. The implicit `assert@1` score comes last (`assert` is reserved).
- **Types and scope:** Fixtures work only inside a marked eval. Annotate with `RunFixture`/`ScoreFixture` in `def` tests and `AsyncRunFixture`/`AsyncScoreFixture` in `async def` tests (`mypy --strict` catches unawaited async calls). `eval_run` returns `Any`; [`eval_run.typed(task)`](#typed-results) gives it the types of your task. The `eval_` prefix prevents clashes with your own `run` or `score` fixtures.
- **Pass, fail, error, and skip:** A returning body passes, including an assertion-only body that calls neither `eval_run` nor `eval_score`. Assertions, `pytest.fail()`, and non-infrastructure exceptions fail the trial; infrastructure exceptions end it in `error`. Catching a task error to test rejection works, but scorer infrastructure errors and evalmany misuse stay `error` even when caught. `pytest.skip()` skips the case unless the verdict is already decided. After a timeout, calls start no new work.
- A task's `asyncio.CancelledError` reaches both `def` and `async def` bodies. `except Exception` does not catch it. If it leaves the body, the trial records an infrastructure error.
- **Async and threads:** Await every `eval_run` and `eval_score` in `async def` tests (unawaited/unfinished calls and `def` tests returning awaitables end in `error`). `def` bodies run in a worker thread; `async def` bodies run on the eval's loop. Propagate context to spawned threads via `contextvars.copy_context().run(...)` or `asyncio.to_thread`.
- **No `asyncio.run` with blocking fixtures:** Never call blocking fixtures inside `asyncio.run`; use an `async def` test with async fixtures instead (catching the refusal still ends the trial in `error`).

### Score with a judge

With `evalmany-judge` installed, save as `test_refunds.py` and run `python -m pytest test_refunds.py`. The fake judge checks the task output without a network call.

```python
import json

from evalmany.judge import ModelReply, ModelRequest, from_function, rubric_judge
from evalmany.pytest import RunFixture, ScoreFixture, describe_eval


def grade(request: ModelRequest) -> ModelReply:
    passed = "<output>\nRefunds are available within 30 days." in request.messages[1].content
    return ModelReply(json.dumps({"pass": passed, "reason": "Checks the refund window."}), "fake-1")


judge = rubric_judge(model=from_function("fake:judge", grade), rubric="State the 30-day window.")
pytestmark = describe_eval("refunds", task=lambda _: "Refunds are available within 30 days.")


def test_refund_window(eval_run: RunFixture, eval_score: ScoreFixture) -> None:
    output = eval_run("Can I get a refund?")
    eval_score(judge, output)
```

See [using a judge in sync and async tests](https://github.com/evalmany/evalmany/blob/main/python/judge/README.md#example).

### Typed results

`eval_run(...)` returns `Any`, because pytest passes the fixture by name and no type checker knows the task of the eval. Pass your task to `eval_run.typed` to get its input and output types, with no type arguments:

```python
from evalmany.pytest import AsyncRunFixture, RunFixture, describe_eval


def capital(country: str) -> str:
    return {"France": "Paris", "Japan": "Tokyo"}.get(country, "")


pytestmark = describe_eval("typed-capitals", task=capital)


def test_france(eval_run: RunFixture) -> None:
    run = eval_run.typed(capital)
    output = run("France")  # a `str`; run(1) is a type error
    assert output == "Paris"


async def test_japan(eval_run: AsyncRunFixture) -> None:
    output = await eval_run.typed(capital)("Japan")  # a `str`
    assert output == "Tokyo"
```

- `typed(task)` returns the fixture itself, typed. The task can be plain or `async`, and take `(input)` or `(input, ctx)`. The output type is what the runner gives: an `async` task's awaited result.
- It raises a `TypeError`, marked as misuse, when `task` is not the same object (`is`) as the task that `describe_eval` got, so the types cannot differ from what `eval_run` calls. A bound method makes a new object at each lookup: keep it in a variable. Call `typed` inside the test body.
- `typed` does not type a lambda, or a task that returns a plain value in some calls and an awaitable in others. Call `eval_run` itself there: its result is `Any`, so annotate it where you use it (`output: str = eval_run("France")`).

## The definition form: `eval_suite`

Use `eval_suite` when a script shares an `EvalDefinition`. Assign its result to a top-level test name. This example takes `exact` from [`evalmany-scorers`](https://github.com/evalmany/evalmany/blob/main/python/scorers/README.md), so install it too (`pip install evalmany-scorers`):

```python
# test_capital_cities.py
from evalmany.core import Dataset, EvalCase, EvalDefinition, rate
from evalmany.pytest import eval_suite
from evalmany.scorers import exact

definition = EvalDefinition(
    name="capital-cities",
    dataset=Dataset(
        id="capitals-v1",
        cases=[
            EvalCase(id="france", input="France", expected="Paris"),
            EvalCase(id="japan", input="Japan", expected="Tokyo"),
        ],
    ),
    task=lambda country: {"France": "Paris", "Japan": "Tokyo"}.get(country, ""),
    scorers=[exact()],
    checks=[rate("pass rate").at_least(0.9)],
)

test_capital_cities = eval_suite(definition)
```

`eval_suite(definition, *, name=None, reporters=None, redact=None, trial_timeout_ms=120_000, run_timeout_ms=None, max_errors=None, concurrency=1, labels=None, config=None, filter=None, sample=None, partial_checks="skip", token_budget=None)` returns a pytest test function.

- **Options:** Each keyword accepts `None` for its default and matches `describe_eval` above, plus `name` (suite name in adapter messages; default: eval name) and `concurrency` (concurrent cases; integer `>= 1` or `math.inf`).
- **Collection and invocation:** pytest collects one test per kept case and, when checks exist, a final `set checks` test. Do not call the returned function or add fixtures or parametrization (pytest marks work).
- **Declaration and isolation:** The adapter validates definition, options, and case ids at declaration. Collection, session runs, and worker runs keep the declared case IDs, marks, scorers, and set checks even if the caller mutates those lists later. Each run hashes its registered payloads when it starts.
- **Look-ahead concurrency:** Each session starts a fresh run on the first selected test, checking marks after all collection hooks finish. When `concurrency > 1`, eligible cases start ahead of their tests (excluding `skip` marks).
- **Serial fallback:** A native `skipif` or `xfail` mark, an application fixture, or a registered application/third-party `pytest_runtest_setup` hook makes the suite serial so pytest admits each case before its task starts. pytest still applies `--runxfail`.
- **Order and budget:** Results stay in dataset order, and concurrent token use can overshoot `token_budget`.

## Shared trial policy

One `describe_eval` mark already shares its options with every test in that module or class. For several evals, create an ordinary module such as `evals/evalmany_settings.py` and import its bound functions in your tests. You do not need a `conftest.py`:

```python
from evalmany.pytest import with_defaults

_bound = with_defaults(trials=10, verdict="majority", early_stop=True)
describe_eval = _bound.describe_eval
eval_suite = _bound.eval_suite
```

`with_defaults` validates only `trials`, `verdict`, `early_stop` and `error_retries`. A non-`None` value on `describe_eval` or on the definition passed to `eval_suite` wins for that field. Omitted fields and `None` keep the shared value, or the usual default (`1`, `"all"`, `True`, `0`) if none was shared.

## Compare configs with pytest

Use pytest's `parametrize` with `run_eval` to run the same definition for several configs. Give each config a distinct label:

```python
import asyncio

import pytest
from evalmany.core import Dataset, EvalCase, EvalDefinition, jsonl_file, run_eval
from evalmany.scorers import includes


@pytest.mark.parametrize(("style", "suffix"), [("plain", "."), ("excited", "!")])
def test_greeting(style: str, suffix: str) -> None:
    definition = EvalDefinition(
        name="greeting",
        dataset=Dataset(cases=[EvalCase(id="greeting", input="Hello", expected="Hello")]),
        task=lambda text: text + suffix,
        scorers=[includes()],
    )
    result = asyncio.run(
        run_eval(definition, labels={"style": style}, reporters=[jsonl_file(dir="eval-results")])
    )
    assert result.summary.ok and not result.reporter_errors
```

Run `evalmany report eval-results --by style` to group the runs. This example checks each run as one pytest test. To keep one pytest test per case, declare one `eval_suite` per config with its own labels instead.

[Suite declarations](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md#config-comparisons) refuse a duplicate eval name and label map in one file. Plain `parametrize` does not check labels, so choose distinct values.

## Record and replay

Install [`evalmany-replay[judge]`](https://github.com/evalmany/evalmany/blob/main/python/replay/README.md). It records the replies of the real model client and replays them with no key or network. The same cassette format works in TypeScript.

Save this as `test_triage.py`. Set `OPENAI_MODEL` to a Chat Completions model your provider supports. The model name and base URL must match when you replay. `OPENAI_BASE_URL` defaults to `https://api.openai.com/v1`.

```python
# test_triage.py
import os
from pathlib import Path

from evalmany.judge import ModelMessage, ModelRequest, openai_model
from evalmany.judge.http import urllib_transport
from evalmany.pytest import RunFixture, describe_eval
from evalmany.replay import Cassette, cassette_saver, read_cassette, recording_http, replay_http

path = Path(__file__).with_name("cassette.json")
setting = os.environ.get("EVALMANY_RECORD")
mode = "record" if setting == "1" else "auto" if setting == "auto" else "replay"
cassette: Cassette = read_cassette(path) if path.exists() else []
transport = (
    replay_http(
        cassette, hint="Use EVALMANY_RECORD=auto for gaps or EVALMANY_RECORD=1 for a refresh."
    )
    if mode == "replay"
    else recording_http(urllib_transport, cassette, mode=mode, save=cassette_saver(path))
)
client = openai_model(
    base_url=os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1"),
    api_key="replay" if mode == "replay" else os.environ["OPENAI_API_KEY"],
    model=os.environ["OPENAI_MODEL"],
    transport=transport,
)


async def triage(ticket: str) -> str:
    request = ModelRequest(
        messages=[
            ModelMessage(
                role="system",
                content=(
                    "Reply with billing for a charge or refund. "
                    "Reply with other for any other support ticket. Return only the label."
                ),
            ),
            ModelMessage(role="user", content=ticket),
        ]
    )
    return (await client.generate(request)).text.strip()


label = client.id if mode == "record" else f"{mode}:{client.id}"
pytestmark = describe_eval("triage", task=triage, trials=2, labels={"model": label})


def test_double_charge(eval_run: RunFixture) -> None:
    assert eval_run("I was charged twice.") == "billing"
```

- Set `OPENAI_API_KEY` and run `EVALMANY_RECORD=auto python -m pytest test_triage.py` to add missing replies. Only misses can cost money. Use `EVALMANY_RECORD=1` to refresh the requests in this run. Every call can cost money on every rerun. Other requests keep their replies. Review `cassette.json` before committing it.
- Run `python -m pytest test_triage.py` without the switch or key to replay. The example reads `EVALMANY_RECORD`, not the library. To generate a replay gate for CI, see [Python `evalmany init`](https://github.com/evalmany/evalmany/blob/main/python/cli/README.md#init).
- Headers are ignored by default, so credentials are not saved. Bodies always count. The replay reference covers header matching and query redaction.
- A changed request or more identical calls than were recorded returns 404. The model client makes it infrastructure `error`, not quality `fail`. The recipe is tested against a local server.

## Results and selection

| Outcome | pytest result                                                        |
| ------- | -------------------------------------------------------------------- |
| `pass`  | Pass.                                                                |
| `fail`  | Fail with `AssertionError`, trial counts and the failing reason.     |
| `error` | Fail with `InfrastructureError`, or the original misuse error class. |
| `skip`  | Skip with the case reason.                                           |
| `xfail` | Skip with `xfail: <reason>`.                                         |
| `xpass` | Pass with a warning.                                                 |

**Output and `set checks`:**

- Verbose output and the JUnit `trials` property show counted passes, trials, and errors. The last failing assertion in test form keeps its traceback.
- Failed or errored cases add bounded trial logs to an `evalmany logs` section; passing cases keep theirs in reporters.
- `set checks` fails if any check fails or errors, skips if every check skips, and passes otherwise (a mix of passed and skipped checks warns).
- The plugin orders `set checks` after the last case of its eval, even under random-order plugins, `--ff`, and `--lf` (any case running after it fails).

**Test selection and collection:**

- Select tests with `-k`, node IDs, `--deselect`, or `--lf`. Selection does not alter the declared dataset size, hash, or case marks.
- Deselected cases or cases skipped by a pytest mark/fixture can leave a check partial (`partial_checks="skip"` skips it; `partial_checks="fail"` fails it).
- Runtime skips (`pytest.skip()`) and cases dropped by `filter` are not pytest selections: partial checks from them fail the session at close.
- A `skip` in `eval_case` or `EvalCase` leaves the case out of checks intentionally. A check whose covered cases are all `xfail` or `xpass` is not partial; an unrelated runtime skip outside `where` does not fail closing.
- In the example, `-k checks` selects the check without its cases. It uses no previous results. It skips (exit `0`) by default and fails (exit `1`) with `partial_checks="fail"`. Select the cases and checks together for a verdict.
- You can select a check by node ID, such as `'test_tickets.py::TestTickets::set checks'`; `-k "set checks"` is a pytest usage error. A filter that selects no tests exits `5`.
- An eval with a collection failure in its cases does not run, even with `--continue-on-collection-errors`. Custom collectors yielding a test function directly (instead of returning from `pytest_pycollect_makeitem`) fail collection and name the function.
- Runner retries report the first result without rerunning trials. Python module/class collector subclasses work the same way; unmarked custom collectors, doctests, and `unittest.TestCase` tests stay ordinary tests.

## The closing step

A session hook finishes every started run, even after `-x`, Ctrl+C, or a deselected `set checks` test:

- Runs unexecuted checks, emits `RunCompleted`, closes reporters, and reports any unreported check failures (including if `set checks` was interrupted mid-failure).
- **Fails an otherwise passing session when:** a reporter or close errors, a guard stops the run, cases ran without a verdict, unexpected partial checks occur, or `token_budget` is set with no reported usage ([exact lines](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md#adapter-reports)).
- **Selection:** The closing hook does not fail a session just because only `set checks` was selected or no test in the suite was selected. It preserves pytest's existing nonzero exit status.
- **Console + file reporters:** Pass `reporters=[console_reporter(), jsonl_file(dir="eval-results")]` to keep both. Use `-s` or `-rP` so pytest shows `set checks` console output.

## The event loop

- Each eval gets its own asyncio loop, closed when the session ends.
- For `eval_suite` with `concurrency > 1`, the loop runs in a background thread between tests so look-ahead trials continue during pytest fixtures and hooks.
- With `pytest-asyncio`, an async fixture can belong to a different loop than the eval body: create loop-bound objects inside the test or task.
- Ctrl+C cancels the running case. If the session ends with pytest's interrupted status, an unfinished selected case stops the run by `signal` unless another cause stopped it first. Each xdist worker counts only the cases it started or pytest assigned to it, excluding pytest skips.

## pytest-xdist

- Each worker writes its own run and file.
- Use `--dist loadfile` to keep a file's cases and set checks on one worker, including cases in nested classes. This also allows `eval_suite` look-ahead with `concurrency > 1`.
- `--dist loadscope` can split cases in nested classes from the rest of an eval. Use it only when the cases and checks of each eval share one xdist scope. With any distribution other than `loadfile`, the plugin disables look-ahead. A split eval with partial set checks fails the session, and the controller reports worker closing errors.
- Worker-split diagnostics inspect only cases covered by genuinely partial checks, minus pytest skips reported by any worker (a deliberate `xfail`/`xpass`-only check does not blame unrelated missing cases).

## pytest-timeout

- The plugin adds `timeout(0)` to eval tests so `pytest-timeout` does not abort a trial mid-run (`trial_timeout_ms` still applies).
- An explicit `@pytest.mark.timeout` that you add stays in force and can kill the process before closing, especially with the thread method on Windows.
- Keep real monotonic clocks enabled: Python-level clock replacements (including `freezegun`'s default) are refused as misuse at suite preparation and run start (native-level fakes or a frozen system clock cannot be detected).

## Differences from TypeScript

The twin is [`@evalmany/vitest`](https://github.com/evalmany/evalmany/blob/main/packages/vitest/README.md) (Jest and `node:test` share its test form). The [test-form contract](https://github.com/evalmany/evalmany/blob/main/spec/test-form.md) pins what a trial and a case report in both. In Python:

- `describe_eval` marks a module or class, and each plain test function is a case. TypeScript passes a callback with `it`. `eval_case` and `EvalCase` parameters replace the marks of `it` and `it.for(rows)`.
- A `def` test works: `eval_run` and `eval_score` block its worker thread.
- In an `async def` test, `eval_run(input)` returns a coroutine, and the task starts when the test awaits it. TypeScript starts the task at the call. `eval_score` starts at the call in both.
- There is no `toPass` matcher. [Record and replay](#record-and-replay) uses `evalmany-replay`.
- Empty native parameter tables follow pytest's default skip policy, unlike empty TypeScript `it.for` tables; set `empty_parameter_set_mark=fail_at_collect` in pytest config to fail collection for missing data without changing explicit skip marks.
