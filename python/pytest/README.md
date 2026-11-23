# pytest-trialkit

Write LLM evals as ordinary pytest tests. Each case runs repeated trials and passes by its verdict rule; infrastructure problems are `error`, not quality failures.

## Install

```sh
pip install pytest-trialkit
```

Requires Python 3.11 or later, `trialkit-core` and `pytest>=9.0.3,<10`; your installed pytest is used. pytest loads the `pytest_trialkit` plugin itself. If `PYTEST_DISABLE_PLUGIN_AUTOLOAD` is set, pass `-p pytest_trialkit`. Scorers and judges are separate installs: `trialkit-scorers` and `trialkit-judge`.

## Example

```python
# test_capital_cities.py
from trialkit.core import rate
from trialkit.pytest import AsyncRunFixture, RunFixture, describe_eval, eval_case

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

Run it with `pytest -v`:

```text
test_capital_cities.py::test_france PASSED (3/3 trials passed)
test_capital_cities.py::test_japan PASSED (3/3 trials passed)
test_capital_cities.py::set checks PASSED
```

- `eval_run` and `eval_score` are fixtures; no asyncio plugin is needed. [Annotate them](#the-fixtures-eval_run-and-eval_score) with `RunFixture` and `AsyncRunFixture`.
- Each run writes a JSON Lines file to `eval-results/`, the default of `reporters`. The file holds every input and output: add the folder to `.gitignore`.
- `early_stop=False` runs every trial, so that runs compare like with like. `labels` name the series that the `trialkit` CLI reports and compares by. Run `uvx trialkit report eval-results --format markdown` without Node.js ([Python CLI](https://github.com/lzehrung/trialkit/blob/main/python/cli/README.md)). HTML reports need the [npm CLI](https://github.com/lzehrung/trialkit/blob/main/packages/cli/README.md#install).
- pytest counts the cases before the plugin adds `set checks`, so its header says `collected 2 items` while its summary says `3 passed`.
- Coming from TypeScript? See [Differences from TypeScript](#differences-from-typescript).

## The test form: `describe_eval`

`describe_eval(name, *, task, ...)` makes a mark. Put it in `pytestmark` of a module, or on a class as a decorator. A marked module or class is one eval with one run; each test function in it is a case. The closest mark wins, so a nested class with its own mark is a separate eval. A mark on a function, two marks on one scope, or a marked scope with no test fails collection. Two evals in one file need different names or labels, in both forms (`config` and the `name` option of `eval_suite` do not count).

- `name` is the eval name and the dataset id. `task` is a plain or async function of `(input)` or `(input, ctx)`.
- Policy, as in [`EvalDefinition`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#definitions): `trials=1`, `verdict="all"` (`"majority"`, or `AtLeast(n)` from `trialkit.core`), `early_stop=True`, `error_retries=0`, `checks=()`. Check names must be unique, and checks add a `set checks` test.
- `reporters=None` writes the JSON Lines file. A sequence of reporters replaces it, and `[]` records nothing.
- Run options, as in [`run_eval`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#running): `trial_timeout_ms=120_000`, `run_timeout_ms=None`, `max_errors=None`, `labels=None`, `config=None`, `filter=None`, `partial_checks="skip"`, `token_budget=None`. In this form `filter` gets a case with its id and marks, and no input.

`name` is the only positional parameter, and each option after `task` accepts `None` for its default. The mark checks its options when you make it, so a wrong option fails the module at import. For a different policy, mark another class or module. `concurrency` exists only in the definition form.

### Cases

Each test function is a case. Its id is its node id relative to the marked module or class. The dataset hash covers ids and marks, not test bodies or parameter values.

A parameter that is an `EvalCase` supplies the `id`, `tags`, `metadata`, `skip` and `xfail` of its case; read its `input` and `expected` in the body. An explicit `ids=` or `pytest.param(..., id=...)` wins, and pytest escapes ids by its own rules.

`eval_case(*, tags=None, metadata=None, skip=None, xfail=None)` marks a test, class or module. `tags` is a list or tuple of strings, `metadata` maps strings to strings, finite numbers or booleans, and `skip` and `xfail` are non-empty reasons. The closest mark replaces a more distant one; marks do not merge. A test cannot take `eval_case` together with an `EvalCase` parameter, or take two `EvalCase` parameters. The mark checks tags and reasons when you make it, and metadata when pytest collects the test, so the error names the test.

Mark a known failure with `eval_case(xfail="reason")`; `pytest.mark.xfail` is rejected. An expected failure skips, and an unexpected pass passes with a `pytest.PytestWarning` (`-W error` makes it fail). pytest `skip` and `skipif` marks work as usual. Function-scoped fixtures and mocks are set up once per case, not per trial: create per-trial state in the body.

### The fixtures `eval_run` and `eval_score`

- `eval_run(input)` calls the task and returns its output. The input must be JSON. Each call records a `run` attachment. The first input of a case is its input and must be the same in every trial; later calls can be other steps.
- `eval_score(scorer, output, expected=None)` runs the scorer, records its named, versioned score and returns the `trialkit.core.Score`. A failing score raises `AssertionError`; a body that catches it passes, and the failing score stays recorded.

The fixtures work only in a marked eval. Annotate them with the types of `trialkit.pytest`: `RunFixture` and `ScoreFixture` in a `def` test, `AsyncRunFixture` and `AsyncScoreFixture` in an `async def` test. The async forms return coroutines, so `mypy --strict` reports a call that the test does not await. `eval_run` returns `Any`, because no type checker knows the task: write the type where you use the output (`output: str = eval_run("France")`). The names start with `eval_`, so a fixture of your own named `run` or `score` does not replace them.

A body that returns passes. An assertion, `pytest.fail()` or any other exception that is not about infrastructure fails the trial; an infrastructure exception ends it in `error`. A body can catch a task exception to test a rejection, but an infrastructure error from a scorer, or a misuse of trialkit, stays `error` even if caught. Await every `run` and `score` in an async test: a call that is not awaited or not finished is `error`, as is a `def` test that returns an awaitable. `pytest.skip()` skips the case unless the verdict is already decided. Each pass or fail records the implicit score `assert@1` (`assert` is reserved). After a timeout, calls start no new work.

A `def` body runs in a worker thread, and an `async def` body runs on the eval's loop. A thread that your test starts must carry the context: use `contextvars.copy_context().run(...)` or `asyncio.to_thread`.

## The definition form: `eval_suite`

Use `eval_suite` when a script shares an `EvalDefinition`. Assign its result to a top-level test name. This example takes `exact` from [`trialkit-scorers`](https://github.com/lzehrung/trialkit/blob/main/python/scorers/README.md), so install it too (`pip install trialkit-scorers`):

```python
# test_capital_cities.py
from trialkit.core import Dataset, EvalCase, EvalDefinition, rate
from trialkit.pytest import eval_suite
from trialkit.scorers import exact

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

`eval_suite(definition, *, name=None, reporters=None, trial_timeout_ms=120_000, run_timeout_ms=None, max_errors=None, concurrency=1, labels=None, config=None, filter=None, partial_checks="skip", token_budget=None)` returns a pytest test function. Each keyword accepts `None` for its default and means what it means above. `name` is the suite name in adapter messages (default: the eval name). `concurrency` is the number of concurrent cases, an integer ≥ 1 or `math.inf`.

pytest collects one test per case id and, with checks, a last `set checks` test. Do not call the returned function or add fixtures or parametrization to it; pytest marks work. The adapter validates the definition, the options and the case ids at declaration. Each session starts a fresh run when its first selected test runs. With `concurrency` above 1, cases start ahead of their tests, so they cannot use the setup of their own test. Results stay in dataset order, and concurrent token use can overshoot the budget.

## Record and replay

Python has no `@trialkit/replay`. [VCR.py](https://vcrpy.readthedocs.io) records the HTTP replies of your model client once and replays them in CI with no key. Install `vcrpy>=8.2.1`: earlier releases load a cassette with an unsafe YAML loader ([GHSA-rpj2-4hq8-938g](https://github.com/advisories/GHSA-rpj2-4hq8-938g)).

A request that is not in the cassette raises `vcr.errors.CannotOverwriteExistingCassetteException`. Core counts that exception as infrastructure, so the trial ends in `error`, not `fail`: record again.

Put this fixture in the `conftest.py` of the folder that holds the evals. It gives each test its own cassette:

<!-- not type-checked: VCR.py has no type information, so mypy cannot check `import vcr` -->
```python
# conftest.py
import os
from collections.abc import Iterator

import pytest
import vcr


@pytest.fixture(autouse=True)
def cassette(request: pytest.FixtureRequest) -> Iterator[None]:
    recorder = vcr.VCR(
        cassette_library_dir=str(request.path.parent / "cassettes"),
        # TRIALKIT_RECORD=1 records the requests that a cassette lacks. CI replays.
        record_mode="once" if os.environ.get("TRIALKIT_RECORD") == "1" else "none",
        filter_headers=["authorization"],
        match_on=["method", "scheme", "host", "port", "path", "query", "body"],
    )
    with recorder.use_cassette(f"{request.node.name}.yaml"):
        yield
```

The eval calls the model with any client that VCR.py supports. This task uses the standard library:

```python
# test_triage.py
import json
import os
import urllib.request

from trialkit.pytest import RunFixture, describe_eval

BASE_URL = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1")


def triage(ticket: str) -> str:
    body = {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": ticket}]}
    request = urllib.request.Request(
        f"{BASE_URL}/chat/completions",
        data=json.dumps(body).encode(),
        headers={
            "content-type": "application/json",
            "authorization": f"Bearer {os.environ.get('OPENAI_API_KEY', 'replay')}",
        },
    )
    with urllib.request.urlopen(request) as reply:
        return str(json.load(reply)["choices"][0]["message"]["content"])


pytestmark = describe_eval("triage", task=triage, trials=2)


def test_double_charge(eval_run: RunFixture) -> None:
    assert eval_run("I was charged twice.") == "billing"
```

- Set `TRIALKIT_RECORD=1`, run `pytest` and commit `cassettes/` next to the test file. CI runs `pytest` with no key and no network. A cassette that exists records nothing new, so a changed request is a miss: delete the cassette file to record its case again.
- VCR.py ignores the body by default, so a changed prompt would replay the old reply: `match_on` adds it. Without `filter_headers`, the cassette holds `Authorization: Bearer <key>`.
- A cassette plays each reply once per recording, so a replay with more `trials` than were recorded raises the exception too.

CI runs these two blocks against a local HTTP server (`python/pytest/tests/test_replay.py`) with vcrpy 8.2.1, the lowest release that the recipe supports, and with the release that `uv.lock` names: a recording, a replay with the server gone, a changed prompt and a third trial.

## Results and selection

| Outcome | pytest result                                                        |
| ------- | -------------------------------------------------------------------- |
| `pass`  | Pass.                                                                |
| `fail`  | Fail with `AssertionError`, trial counts and the failing reason.     |
| `error` | Fail with `InfrastructureError`, or the original misuse error class. |
| `skip`  | Skip with the case reason.                                           |
| `xfail` | Skip with `xfail: <reason>`.                                         |
| `xpass` | Pass with a warning.                                                 |

Verbose output and the JUnit `trials` property show the counted passes and trials, and any errors. The last failing assertion of the test form keeps its traceback. A failed or errored case adds bounded trial logs to a `trialkit logs` section; passing cases keep theirs in the reporters. `set checks` fails if a check fails or errors, skips if every check skips, and passes otherwise; a mix of passed and skipped checks warns.

Select tests with `-k`, node ids, `--deselect` or `--lf`. A deselected case can leave a check partial; that does not fail the session, and `partial_checks="fail"` fails the check. A case that pytest skips with a mark or a fixture is also a user choice. A case that skips while it runs, or that `filter` drops, is no pytest selection: its partial check fails the session when the run closes. A `skip` in `eval_case` or in an `EvalCase` leaves the case out of the checks on purpose. To run only the set checks, use `-k checks` or the node id; `-k "set checks"` is a usage error of pytest.

The plugin moves `set checks` after the last case of its eval, also with random-order plugins, `--ff` and `--lf`; a case that still runs after it fails. A runner retry reports the first result and does not rerun trials. `unittest.TestCase` tests in a marked module stay ordinary tests.

## The closing step

A session hook finishes every started run, also after `-x`, Ctrl+C or a deselected `set checks` test. It runs the checks that did not run, emits `RunCompleted`, closes the reporters and reports check failures that no test reported. It fails an otherwise passing session for a reporter or close error, a run stopped by a guard, cases that ran with no verdict, unexpected partial checks, or a token budget with no reported usage. It does not fail a selection of only `set checks` or a suite with no selected test, and it keeps other nonzero exit statuses. The exact lines are in the [test-form contract](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md#adapter-reports).

To keep console and file output, pass `reporters=[console_reporter(), jsonl_file(dir="eval-results")]`. pytest captures the console output of `set checks`: use `-s` or `-rP`.

## The event loop

Each eval has its own asyncio loop, closed at the end of the session. For `eval_suite` with `concurrency` above 1, the loop runs in a background thread between tests, so look-ahead trials continue while pytest runs fixtures and hooks. With pytest-asyncio, an async fixture can belong to another loop than the eval body: create loop-bound objects in the test or task. Ctrl+C cancels the running case, and the run closes as stopped by `signal`.

## pytest-xdist

Each worker has its own run and file. Use `--dist loadfile` so that a module's eval and its set checks stay together and `concurrency` can look ahead. With another distribution, each worker runs its cases one at a time, because it cannot know which cases xdist gave to others. `--dist loadscope` keeps a module or class eval together; only `loadfile` also lets `concurrency` look ahead. A split eval with partial set checks fails the session. The controller reports the closing errors of its workers.

## pytest-timeout

The plugin adds `timeout(0)` to eval tests, so `pytest-timeout` cannot end a case in the middle of a trial; `trial_timeout_ms` still applies. A `timeout` mark that you set stays in force, and it can end the process before the run closes, especially with the thread method on Windows.

Keep real monotonic clocks enabled: Python-level replacements, including `freezegun`'s default, are refused as misuse before a run starts. The guard cannot detect a native-level fake or a frozen underlying system clock.

## Differences from TypeScript

The twin is [`@trialkit/vitest`](https://github.com/lzehrung/trialkit/blob/main/packages/vitest/README.md) (Jest and `node:test` share its test form). The [test-form contract](https://github.com/lzehrung/trialkit/blob/main/spec/test-form.md) pins what a trial and a case report in both. In Python:

- `describe_eval` marks a module or class, and each plain test function is a case. TypeScript passes a callback with `it`. `eval_case` and `EvalCase` parameters replace the marks of `it` and `it.for(rows)`.
- A `def` test works: `eval_run` and `eval_score` block its worker thread.
- In an `async def` test, `eval_run(input)` returns a coroutine, and the task starts when the test awaits it. TypeScript starts the task at the call. `eval_score` starts at the call in both.
- There is no `toPass` matcher, and no `@trialkit/replay`: [use VCR.py](#record-and-replay).
