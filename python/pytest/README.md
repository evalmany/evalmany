# trialkit-pytest

The pytest adapter for trialkit. `eval_suite(definition, ...)` returns the test function of an eval: one test for each case, named by the case id, and a last test, `set checks`, when the eval has set checks. A person reads the result in the pytest output. Reporters from [`trialkit-core`](../core/README.md) write the record of the run.

Pre-release: nothing is published yet.

- Python 3.11 or later, and pytest 8 or 9 (`pytest>=8,<10`). The only other dependency is `trialkit-core`.
- Typed: the package has `py.typed`, and `mypy --strict` passes. You write no generic arguments.
- Design: [docs/design.md](../../docs/design.md), section 10.

## Install

```sh
pip install trialkit-pytest
```

The distribution is `trialkit-pytest`. You import it as `trialkit.pytest`. `trialkit` is a PEP 420 namespace package, so it works next to `trialkit.core`. The distribution also has the plugin, `pytest_trialkit`. You do not import it.

pytest loads the plugin of the package, `pytest_trialkit`, by itself: it is the entry point `trialkit` of the group `pytest11`. The plugin finishes the runs at the end of the session and keeps `set checks` last (see [The closing step](#the-closing-step) and [Order](#select-tests-order-and-retries)). Do not block it with `-p no:trialkit`. When the environment variable `PYTEST_DISABLE_PLUGIN_AUTOLOAD` is set, load the plugin with `-p pytest_trialkit`. Without the plugin, each test of an eval fails, and its message says why. The plugin is a package at the top level on purpose (see [Package layout](#package-layout)).

## Example

Define the eval, and assign the test function to a name that starts with `test`, at the top level of a test module that pytest finds:

```python
# test_capital_cities.py
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    jsonl_file,
    rate,
    scorer,
)
from trialkit.pytest import eval_suite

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

test_capital_cities = eval_suite(definition, reporters=[jsonl_file(dir="eval-results")])
```

Run it with `pytest`. Each case is one test, and the last test is `set checks`:

```text
test_capital_cities.py::test_capital_cities[france] PASSED
test_capital_cities.py::test_capital_cities[japan] PASSED
test_capital_cities.py::test_capital_cities[set checks] PASSED
```

The reporter writes one JSON Lines file for each run to `eval-results/`.

## `eval_suite`

```python
def eval_suite(
    definition, *, name=None, reporters=(), trial_timeout_ms=120_000,
    labels=None, filter=None, partial_checks="skip", token_budget=None,
) -> Callable[[str, pytest.Config], None]
```

`eval_suite` returns a test function. Assign it at the top level of a test module, to a name that starts with `test` (not inside a class). pytest collects it as one test for each case, in dataset order, and a last test, `set checks`, when the eval has set checks. A test id is the case id: `test_capital_cities[france]`. The function is for pytest only: do not call it, and do not add fixtures or your own `parametrize` to it. A mark does work, on the function (`pytest.mark.llm(eval_suite(definition))`) or on the module (`pytestmark = pytest.mark.llm`).

Each call has its own run. The first test that runs calls `start_run`, so a name filter that drops every test of a suite starts no run. A run needs its own event loop, so each suite has one (see [The event loop](#the-event-loop)).

`eval_suite` raises when you call it, so that a wrong option fails the test module when pytest collects it, not the first test. `create_suite` of `trialkit.core.adapter` makes these checks (see the [core README](../core/README.md#runner-adapters)):

- a `TypeError`, `name must be a non-empty string, got <value>`, when the suite name (the `name` option, or else the name of the eval) is not a non-empty string;
- the error of `start_run` for a `trial_timeout_ms`, `token_budget`, `partial_checks` or `labels` that is not valid (see the [core README](../core/README.md#running));
- a `TypeError`, `dataset "<id>" has no cases`, for a dataset with no case, because a suite with no case has no test that could report the problem;
- a `TypeError` for a case id that is not a non-empty string, for two cases with one id, and, when the eval has set checks, for a case with the id `set checks`. pytest needs each case id as a test id, and it renames two tests that have one id.

It does not check the rest of the definition. When the definition is not valid (for example, an eval has no scorer), `start_run` raises at the first test, and every test of the suite fails with that error. The closing step then has nothing to add.

pytest stops the session when it cannot collect a module (`Interrupted: 1 error during collection`), unless you pass `--continue-on-collection-errors`.

### Options

All options are optional. They are keyword-only.

| Option             | Meaning                                                                                                                                               | Default               |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `name`             | The suite name, in the messages of the adapter: `<name>: reporter error: ...` and `<name> > <case id> ran after "set checks"`.                        | The eval name.        |
| `reporters`        | A sequence of reporters. They receive the events of the run.                                                                                          | None.                 |
| `trial_timeout_ms` | Cancels a trial that takes longer. The trial ends in `error`. An integer from 1 to 2147483647.                                                        | `120000` (2 minutes). |
| `labels`           | Free-form labels for the run, for example the git commit or the model. A dict of strings.                                                             | None.                 |
| `filter`           | `(case) -> bool`. A case that does not match skips, with the reason `filtered out`.                                                                   | All cases.            |
| `partial_checks`   | `"skip"` or `"fail"`: the outcome of a set check when some of its cases did not run.                                                                  | `"skip"`.             |
| `token_budget`     | Stops the run when its trials have used this many tokens. A positive integer. When it keeps a case from starting, the closing step fails the session. | No budget.            |

These are the options of the same name of `start_run` in `trialkit.core`, and `name`. The adapter takes them from `create_suite` of `trialkit.core.adapter`, the code that the Python runner adapters share, and a test checks that both have the same options. There is no `concurrency` option: the cases of a suite run one after another, and so do the suites of one session. For a wide comparison of many models, call `run_eval` with `concurrency`, and let pytest gate only the model that you ship.

### What a test does

A case test calls `run_case` and maps the outcome of the case:

| Case outcome | The test                                                                                                                                                                                                                    |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pass`       | passes.                                                                                                                                                                                                                     |
| `fail`       | fails with an `AssertionError`. The message is the case reason, then one line for each failing score of each trial (`trial <n>: <scorer>: <reason>`) and each trial error.                                                  |
| `error`      | fails with an `InfrastructureError` (`is_infrastructure_error` is `True`). The message is the case reason, then a blank line and the Python traceback of the last trial error. The traceback has the chain of its causes.   |
| `skip`       | skips with `pytest.skip`. The reason is the case reason: `pytest -rs` shows it.                                                                                                                                             |
| `xfail`      | skips, with the reason `xfail: <reason>`. It is not a pytest `xfail`: the mark of the case is in the dataset, not on the test.                                                                                              |
| `xpass`      | passes, with a `pytest.PytestWarning`: the case is marked `xfail` but passed (`marked xfail (<text>) but passed; remove the mark`). The warning is in the warnings summary. `-W error` turns it into a failure of the test. |

An `error` case always fails its test: an infrastructure problem must not look like a pass or a skip. A trial that timed out has no traceback: the message is the reason (`TimeoutError: trial timed out after <n> ms`). pytest shows the message of a failed test without the frames of the adapter. The traceback in the message points at the code of the subject.

### The `set checks` test

The last test calls `finish()`, which evaluates the set checks, and maps their outcomes:

- It fails with an `AssertionError` when a check ended in `fail` or `error`. The message is `<k> of <n> set checks failed`, then one line for each check: its mark (`✓`, `✗`, `!` or `-`), name, outcome and reason.
- It skips when every check skipped.
- It passes when no check failed. When some checks skipped (some of their cases did not run), it passes with a `pytest.PytestWarning` that lists them.

### Select tests, order and retries

- **Select tests.** `pytest -k france` runs one case. The other cases do not run, so a check that covers one of them ends in `skip` with the reason `partial: <k> of <n> cases ran`. With `partial_checks="fail"`, a partial check fails instead. pytest reports the tests that the filter drops as deselected. To run only `set checks`, use its node id, `pytest "test_capital_cities.py::test_capital_cities[set checks]"`, or `-k checks`. `-k "set checks"` is a usage error: pytest reads the two words as two names. No case runs then, so every check that covers cases is partial.
- **Order.** `set checks` ends the run, so it must run after the cases. The plugin keeps it there. Other plugins change the order of the tests: `--ff` and `--lf` of pytest, and the plugins for a random order (for example `pytest-random-order` and `pytest-randomly`). After they did, the plugin moves each `set checks` test to just after the last case of its suite. It moves no other test, so the cases and the other tests keep the order that those plugins gave them. When cases are deselected, `set checks` still runs after the cases that remain. pytest is the one runner of trialkit where the adapter can do this. As a guard, a case that still runs after `set checks` (a plugin that changes the order after the adapter did) fails with `<suite name> > <case id> ran after "set checks"`, and the message says not to randomize or reorder the tests.
- **Retries.** A case runs once. When a plugin runs a test again (`pytest-rerunfailures`, or any plugin that repeats a failed test), the test reports the first result and runs nothing. A retry therefore never turns a failed case into a pass. The trial policy of the eval owns the repeats: set `attempts` and `error_retries` on the eval.

### One suite per model

`name` and `labels` tell the suites apart. One module can run the same eval for each model:

```python
from trialkit.core import jsonl_file
from trialkit.pytest import eval_suite

from triage_eval import triage  # a function that makes the eval for a model

results = jsonl_file(dir="eval-results")

test_triage_mini = eval_suite(
    triage("openai:gpt-5-mini"),
    name="triage [gpt-5-mini]",
    labels={"model": "openai:gpt-5-mini"},
    reporters=[results],
)
test_triage_full = eval_suite(
    triage("openai:gpt-5"),
    name="triage [gpt-5]",
    labels={"model": "openai:gpt-5"},
    reporters=[results],
)
```

pytest names the tests by the names of the variables, `test_triage_mini[...]` and `test_triage_full[...]`. One `jsonl_file` reporter can serve both suites: it writes one file for each run.

### The closing step

The adapter sends the events to your `reporters`. A hook of the plugin ends each run at the end of the session. It runs when every test is done, also after `-x` and after Ctrl+C. It finishes every run that started, also a run whose `set checks` test did not run (a name filter dropped it), runs the set checks that no test ran, emits `RunCompleted` and closes the reporters. A reporter may upload when it closes, so nothing limits the time of this step. The hook fails the session in the three cases below. No test fails; the tests keep their outcomes.

- **A reporter raised.** One line for each error: `<suite name>: reporter error: <name>: <message>`. A missing record must not go unnoticed in CI.
- **The run stopped early.** The token budget kept a case or a trial from starting, the `filter` function raised, or Ctrl+C cancelled a case (`summary.stopped_by` is set). The cases without a verdict skipped, and a skipped test does not fail. So the line is `<suite name>: run stopped early by tokenBudget: not every case ran to a verdict`: a run that did not run everything is not a pass.
- **The run could not close.** One line: `<suite name>: the run did not close: <name>: <message>`.

The hook prints the lines in a section `trialkit` of the terminal summary, and sets the exit status of pytest to 1 when it was 0. Another exit status stays: a failed test gives 1, and Ctrl+C gives 2.

The hook does nothing for a suite whose tests did not run (a name filter dropped them all), or whose `start_run` raised: the tests reported that error.

### The event loop

An eval is asynchronous (the subject and the scorers may be coroutine functions), and a pytest test is not. The test function that `eval_suite` returns is a normal function. Each suite has its own `asyncio` event loop, and each test runs its coroutine on it with `asyncio.Runner`. The loop is the same for all the tests of the suite, and the closing step closes it. It is not the current event loop of the thread. The test function needs no pytest plugin for `asyncio`, and an `asyncio` mark has no use on it. An error that a test raises leaves the loop as a value, and the test function raises it again. So pytest shows the message of a failed test, and no frame of `asyncio`.

Ctrl+C cancels the case that runs: its subject gets an `asyncio.CancelledError`, and pytest stops the session. The closing step still finishes the run, so the reporters get a complete record. The run records nothing for the case that was cancelled, and the run is not `ok`: `summary.stopped_by` is `signal`, so the record does not look like a clean run. The closing step prints `<suite name>: run stopped early by signal: not every case ran to a verdict`.

### Output and reporters

pytest captures what a test prints. `console_reporter` prints when the run finishes. That is in the `set checks` test when the eval has set checks, so pytest shows it only with `-s` or `-rP`. An eval without set checks finishes in the closing step, which is not a test, so its output is always visible. The files of `jsonl_file` do not depend on this.

### pytest-xdist

Each worker of `pytest-xdist` is a pytest session, and it runs the tests that it gets. Each worker therefore starts its own run of a suite, and each run has its own file when you use `jsonl_file(dir=...)`. The `set checks` test of a worker sees only the cases that its worker ran, so its checks are partial (they skip, or fail with `partial_checks="fail"`). Use `--dist loadfile` to keep the tests of one module in one worker: the module then has one run, and `set checks` sees every case. A worker cannot fail the session of the controller by itself, so each worker gives the lines of its closing step to the controller. The controller prints them with the id of the worker (`[gw0] <suite name>: reporter error: ...`), and fails the session.

## Differences from the TypeScript adapters

The adapters map the outcomes in the same way. The [Runner adapters](../../packages/core/README.md#runner-adapters) section of the `@trialkit/core` README describes what they share. The pytest adapter differs in these points:

| Topic                              | `@trialkit/vitest`, `@trialkit/jest`, `@trialkit/node-test`                     | `trialkit-pytest`                                                                                                                                                |
| ---------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Declare a suite                    | `evalSuite(definition, options)`. It returns nothing.                           | `test_x = eval_suite(definition, ...)`. It returns the test function: assign it to a name that starts with `test`.                                               |
| Options                            | `trialTimeoutMs`, `partialChecks`, `tokenBudget` in an options object.          | `trial_timeout_ms`, `partial_checks`, `token_budget` as keyword arguments. The meaning and the defaults are the same.                                            |
| Test name                          | `<suite name> > <case id>`.                                                     | `<module>::<name of the variable>[<case id>]`. The suite name is not in it. pytest escapes characters that are not ASCII in an id, unless you set an ini option. |
| Select a test                      | `-t <case id>` (Vitest, Jest), `--test-name-pattern` (node:test).               | `-k <case id>`, or the node id. `-k` reads an expression: `-k "set checks"` is a usage error.                                                                    |
| Tests that a name filter drops     | Reported as skipped (node:test: not in the output).                             | Reported as deselected.                                                                                                                                          |
| Skip a test that runs              | Vitest: `ctx.skip(note)`. Jest cannot. node:test: `t.skip(note)`.               | `pytest.skip(note)`. `-rs` shows the note.                                                                                                                       |
| Warning on a passing test          | Vitest: an annotation. Jest: `console.warn`. node:test: a diagnostic.           | A `pytest.PytestWarning` in the warnings summary. `-W error` turns it into a failure.                                                                            |
| Abort signal for the case          | Vitest and node:test pass the signal of the test. Jest has none.                | None. Ctrl+C cancels the task of the running case, and the run ends with `stoppedBy` set to `signal`.                                                            |
| Timeouts of the runner             | The adapter turns them off.                                                     | pytest has no timeout of its own, so there is nothing to turn off. Core ends each trial after `trial_timeout_ms`.                                                |
| Order of the tests                 | Vitest pins it. Jest and node:test cannot keep it under a random order.         | The plugin pins it: it keeps `set checks` after the cases, also under `--ff`, `--lf` and random order plugins. The guard fails a case that still runs after it.  |
| Runner retries                     | Vitest: `retry: 0`. Jest: a retry reports the first result. node:test has none. | A plugin that repeats a test (`pytest-rerunfailures`): the repeat reports the first result and runs nothing.                                                     |
| Error in the closing step          | A hook after the tests fails the suite (Jest: the test file).                   | A hook at the end of the session prints a section and fails the session (exit status 1). No test fails. With `pytest-xdist`, the controller reports each worker. |
| Closing step when tests are absent | The hook does nothing when no test ran.                                         | The same: a suite whose tests the filter dropped starts no run.                                                                                                  |
| Event loop                         | The JavaScript event loop.                                                      | One `asyncio` event loop for each suite. The tests are normal functions.                                                                                         |
| Output of the console reporter     | Shown.                                                                          | pytest captures what a test prints. Use `-s` or `-rP` to see the output that `set checks` makes.                                                                 |
| Parallel runs                      | Workers or processes for test files.                                            | `pytest-xdist` workers. Each worker has its own run. Use `--dist loadfile` for one run for each module.                                                          |
| Checks when you declare            | The name, the options and a dataset with no case.                               | The same, and the case ids (a non-empty string, unique, not `set checks` with set checks), because pytest needs them as test ids. An error stops the collection. |

## Package layout

The distribution has two top-level packages. `trialkit.pytest` is the API: it has `eval_suite`. `pytest_trialkit` is the plugin: the hooks, the runs of a session and the event loop of each suite. The part that does not depend on pytest is `trialkit.core.adapter` (see the [core README](../core/README.md#runner-adapters)).

The plugin is not a module of `trialkit.pytest`, for one reason. pytest finds the modules of an installed plugin for assertion rewriting from the file list of its distribution. A namespace package such as `trialkit.pytest` has no `__init__.py` at the top of the distribution, so pytest strips the first path component and reads the name `pytest`. That module is already imported, so pytest warns on every run of a non-editable install: `PytestAssertRewriteWarning: Module already imported so cannot be rewritten; pytest`. The marker `PYTEST_DONT_REWRITE` in the docstring of our module cannot help, because pytest reads the docstring of the module that it names. A package at the top level gives pytest the right name. An editable install lists no Python file, so only a wheel shows the problem. `tests/test_packaging.py` checks the files of the wheel.

## Tests

The tests of this package are in `python/pytest/tests`. They run small test modules with the `pytester` fixture of pytest. Run them with `uv run pytest python/pytest`, and the type check with `uv run mypy`. The tests of the part that does not depend on pytest are in `python/core/tests/test_adapter.py`. The tests do not call a model or the network. A few tests use a plugin that this package does not depend on (`pytest-xdist`, `pytest-rerunfailures`, `pytest-random-order`) and skip when it is not installed. The workspace dev group installs all three, so CI runs them. Without these plugins, other tests change the order, and repeat a test, by hand.
