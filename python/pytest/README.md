# pytest-trialkit

The pytest adapter for trialkit: write an eval as ordinary pytest tests. `describe_eval(...)` marks a module or a class, each test function in it is one case, and the body of the test runs as the trials of its case. The test calls your app through the fixture `run`, and scores the output with the fixture `score`. Reporters from [`trialkit-core`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md) write the record of the run.

Pre-release: nothing is published yet.

- Python 3.11 or later, and pytest 8 or 9 (`pytest>=8,<10`). The only other dependency is `trialkit-core`. CI runs the tests on pytest 8.0.0, the lowest version, and on the newest pytest 9.
- Typed: the package has `py.typed`, and `mypy --strict` passes. You write no generic arguments.
- Design: [docs/design.md](https://github.com/lzehrung/trialkit/blob/main/docs/design.md), section 10.
- The test form (`describe_eval`, below) is the one to start with. The definition form (`eval_suite`, [further down](#the-definition-form-eval_suite)) runs an `EvalDefinition` that a script shares: one test for each case, and a last test for its set checks. Both forms make the same run and the same record.

## Install

```sh
pip install pytest-trialkit
```

The distribution is `pytest-trialkit`. You import it as `trialkit.pytest`. `trialkit` is a PEP 420 namespace package, so it works next to `trialkit.core`. The distribution also has the plugin, `pytest_trialkit`. You do not import it.

pytest loads the plugin of the package, `pytest_trialkit`, by itself: it is the entry point `trialkit` of the group `pytest11`. The plugin does the work of the test form:

- It reads the marks, gives the tests the fixtures `run` and `score`, runs the bodies as trials, and shows the trial counts.
- It finishes the runs at the end of the session (see [The closing step](#the-closing-step)), and keeps `set checks` last (see [Select tests, order and retries](#select-tests-order-and-retries)).
- It turns `pytest-timeout` off for the tests of an eval (see [pytest-timeout](#pytest-timeout)).

Do not block it with `-p no:trialkit`. When the environment variable `PYTEST_DISABLE_PLUGIN_AUTOLOAD` is set, load the plugin with `-p pytest_trialkit`. Without the plugin, the test form has no `run` fixture, and each test of the definition form fails with a message that says why. The plugin is a package at the top level on purpose (see [Package layout](#package-layout)).

## Example

```python
# test_capital_cities.py
from trialkit.core import rate
from trialkit.pytest import describe_eval, eval_case

CAPITALS = {"France": "Paris", "Japan": "Tokyo"}


def capital(country: str) -> str:  # your app's own function
    return CAPITALS.get(country, "")


pytestmark = describe_eval(
    "capital-cities",
    task=capital,
    trials=3,
    checks=[rate("pass rate").at_least(0.9)],
)


def test_france(run):
    assert run("France") == "Paris"


@eval_case(tags=["regression"])
async def test_japan(run):
    assert await run("Japan") == "Tokyo"
```

Run it with `pytest -v`. Each test is one case, with the trial counts of the case in its verbose word, and the last test is `set checks`:

```text
test_capital_cities.py::test_france PASSED (3/3 trials passed)
test_capital_cities.py::test_japan PASSED (3/3 trials passed)
test_capital_cities.py::set checks PASSED
```

With no `reporters` option, the run writes one JSON Lines file to `eval-results/` (`capital-cities.<run id>.jsonl`), and `reporters=[]` records nothing. `run` is a fixture of the plugin: it calls `capital` with the input, and gives back its output. A `def` test calls it as a normal function, and an `async def` test awaits it. The task needs no wrapper, and no `asyncio` plugin is needed: a plain function and a coroutine function both work, as task and as test.

## The test form: `describe_eval`

```python
def describe_eval(
    name, *, task, trials=1, verdict="all", early_stop=True, error_retries=0, checks=(),
    reporters=None, trial_timeout_ms=120_000, labels=None, config=None, filter=None,
    partial_checks="skip", token_budget=None,
    run_timeout_ms=None, max_errors=None,
) -> pytest.MarkDecorator
```

`describe_eval` returns a pytest mark. Put it in `pytestmark` of a test module, or on a test class as a decorator. The module or the class is one eval, and it makes one run: `RunStarted` when its first test runs, and `RunCompleted` when the session ends. `describe_eval` checks its options when you call it. So a wrong option fails the test module when pytest imports it, with the line of your code in the traceback.

All options except `name` and `task` are optional and keyword-only. Each of them may be `None`: that is its default.

| Option             | Meaning                                                                                                                                                                                                                                                                                                                      | Default                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `name`             | The eval name, which is also the id of its dataset. The first argument.                                                                                                                                                                                                                                                      | Required.                                          |
| `task`             | The function that `run(input)` calls: `(input)` or `(input, ctx)`. A plain function or a coroutine function. It is your app's own entry, so it needs no wrapper. The trial context `ctx` has `attach`, `add_usage`, `metric`, `trace_id` and `skip`.                                                                         | Required.                                          |
| `trials`           | The most trials that count toward the verdict of a case. An integer of at least 1.                                                                                                                                                                                                                                           | `1`                                                |
| `verdict`          | `"all"`, `"majority"` or `AtLeast(n)`: how many of the trials must pass.                                                                                                                                                                                                                                                     | `"all"`                                            |
| `early_stop`       | Stop a case when the remaining trials cannot change its verdict.                                                                                                                                                                                                                                                             | `True`                                             |
| `error_retries`    | Extra trials for trials that end in `error`. They do not count toward `trials`.                                                                                                                                                                                                                                              | `0`                                                |
| `checks`           | Set checks over the cases, for example `rate("pass rate").at_least(0.9)`. The names are unique. They give the eval a last test, `set checks`.                                                                                                                                                                                | None.                                              |
| `reporters`        | A sequence of reporters. They receive the events of the run. `[]` records nothing. Reporters that you give replace the default file: add `jsonl_file(dir="eval-results")` to keep it.                                                                                                                                        | A JSON Lines file for each run in `eval-results/`. |
| `trial_timeout_ms` | Ends a trial that takes longer, in `error`. An integer from 1 to 2147483647.                                                                                                                                                                                                                                                 | `120000` (2 minutes).                              |
| `run_timeout_ms`   | Whole-run case-execution deadline, in milliseconds. An integer from 1 to 2147483647.                                                                                                                                                                                                                                         | Off.                                               |
| `max_errors`       | Stops work after this many error trials, including retries. A positive integer.                                                                                                                                                                                                                                              | Off.                                               |
| `labels`           | Free-form labels for the run, for example the git commit or the model. A dict of strings.                                                                                                                                                                                                                                    | None.                                              |
| `config`           | The settings that the run tests, for example the model, the effort, the system prompt and the response schema. A dict of JSON values. `RunStarted` records a copy and its `sha256:` hash (`config`, `configHash`), so that `trialkit report --by config` groups runs by config. Keep secrets out of it: the record holds it. | None.                                              |
| `filter`           | `(case) -> bool`. A case that does not match skips, with the reason `filtered out`. The case has its id and marks, and no input.                                                                                                                                                                                             | All cases run.                                     |
| `partial_checks`   | `"skip"` or `"fail"`: the outcome of a set check when some of its cases did not run.                                                                                                                                                                                                                                         | `"skip"`                                           |
| `token_budget`     | Stops the run when its trials have used this many tokens. A positive integer.                                                                                                                                                                                                                                                | No budget.                                         |

The options are the trial policy fields (`trials`, `verdict`, `early_stop`, `error_retries`) and the options of `eval_suite` and `start_run` of `trialkit.core`. They have the same meaning and defaults, and a test checks that. Only the default of `reporters` differs: `start_run` records nothing, and a suite of the adapter records to `eval-results/`. There is no suite name option: the eval name is the name in the messages (`<name>: reporter error: ...`), and pytest names the tests by module and class. There is no `concurrency`: the cases of an eval run one after another.

Test bodies stay in runner order: body order is trial order, and set checks must run last. For parallel test-form evals, split independent evals into modules with distinct names and keep all cases of each set check together. With pytest-xdist, use `--dist loadfile` so one worker owns each module's run.

### One trial policy for each module or class

Each module or class that `describe_eval` marks is its own eval, with its own trial policy, its own run and its own series in a report. There is no policy for one case: put a case that needs another bar in a class of its own, with a distinct eval name.

The plugin rejects two suites with the same eval name and value-equal labels in one test file, across both forms and before name filters run. Label key order does not matter. A suite display name or config does not make it another eval. This check is per test file, not per process, and each pytest session checks its own collection.

```python
from trialkit.core import AtLeast
from trialkit.pytest import describe_eval

from app.classify import classify  # your app's own function: (ticket) -> category


@describe_eval("classify", task=classify, trials=3, verdict="majority")
class TestClassify:
    def test_double_charge(self, run):
        assert run("I was charged twice.") == "billing"


@describe_eval("classify-strict", task=classify, trials=20, verdict=AtLeast(16))
class TestClassifyStrict:
    def test_crash(self, run):
        assert run("I see an error on upload.") == "bug"
```

- With early stop (the default), `test_crash` stops after 16 passes, or after 5 failures, when 16 passes are no longer possible. With `early_stop=False`, it runs all 20 trials.
- A trial that ends in `error` does not count toward `trials`. Only `error_retries` runs an extra trial for it.
- A verdict that needs more passes than there are `trials` raises when you call `describe_eval`.

### Cases

- **One test function, one case.** Each test function of the module or the class is a case, in the order of collection. The case id is the node id of the test, counted from the module or the class that has the mark: `test_double_charge`, `test_ticket[refund-1]`, or `TestTickets::test_crash` for a method of a class inside a marked module. So `-k crash` selects a case, and a node id works too. The dataset hash covers the ids and the marks of all the cases of the module or class, not the bodies and not the values of the parameters.
- **The closest mark wins.** A class with its own `describe_eval` inside a marked module is its own eval, with its own run. The tests of the class are not cases of the module. A class that sets its own `describe_eval` beats the one that it inherits from a base class, so a base class with the shared tests can have one subclass for each model, and each subclass has its own mark.
- **Wrong places fail the collection.** `describe_eval` on a function, two `describe_eval` marks on one module or class, and a marked module or class that has no test fail the collection of the module. A module or a class is one eval, so it takes one mark: put each other eval in a class of its own. An eval that ran nothing must not pass. The message says what to do.
- **`@pytest.mark.parametrize` is the table form.** A parameter that is an `EvalCase` gives its `tags`, `metadata`, `skip` and `xfail` to its case, and its `id` to the test id: `test_ticket[refund-1]`. Its `input` and `expected` are yours to use in the body.
  - The id does not depend on the position of the case, so a new case renames no other. `trialkit compare` pairs the cases of two runs by id.
  - `ids=` and `pytest.param(..., id=...)` win when you give them. The `id` is escaped as pytest escapes the ids that you give it (see `disable_test_id_escaping_and_forfeit_all_rights_to_community_support`).
  - A value that is not an `EvalCase` gets the id that pytest makes.

  ```python
  @pytest.mark.parametrize("ticket", TICKETS)
  def test_ticket(run, ticket):
      assert run(ticket.input) == ticket.expected
  ```

- **`eval_case(*, tags=None, metadata=None, skip=None, xfail=None)`** is the mark for one test. It checks its arguments when you call it. `tags` is a list or tuple of strings, and `metadata` is a dict of JSON values.
  - `skip` is a reason, a non-empty string: the case does not run, and its outcome is `skip`.
  - `xfail` is a reason, a non-empty string: the case is known to fail. A fail becomes `xfail` (the test skips with `xfail: <reason>`), and a pass becomes `xpass` (the test passes with a `pytest.PytestWarning` that tells you to remove the mark).
  - On a class or a module, the mark applies to each test in it. The closest mark wins, as for `describe_eval`: the mark of a test beats the mark of its class, the mark of a class beats the mark of its module and the mark of a base class. It replaces the farther marks, and does not merge with them.
  - A test gets its marks from one source: an `EvalCase` parameter or `eval_case`, not both. A test with both, and a test with two `EvalCase` parameters, fail the collection.
- **pytest's own marks.** `pytest.mark.skip` and `skipif` work: pytest skips the test before its body, so the case does not run, as with `-k`. `pytest.mark.xfail` is refused when pytest collects the test (see [Features that do not combine with trials](#features-that-do-not-combine-with-trials)).

### The fixtures `run` and `score`

Both are fixtures of the plugin, and they work in a test of a marked module or class. In another test they fail the setup, with a message that says so.

- **`run(input)`** calls the task with the input and the trial context, waits for it, and returns its output as it is. In a `def` test it returns the output, and in an `async def` test an awaitable of the output.
  - The input must be JSON, as the input of an `EvalCase` must. Otherwise `run` raises a `TypeError` that names it, and the trial ends in `error`.
  - Each call records an attachment named `run` with `{"input": ..., "output": ...}`: the output as it is when it is JSON, else its `describe_value` text, and no `output` when the task raised. The definition form records the same attachment, and `ctx.attach("run", ...)` is refused in both.
  - The input of the first `run` call of a case is the input of the case. `CaseCompleted.inputHash` records its hash (`sha256:` and the SHA-256 of the canonical JSON), so `trialkit compare` compares a case only when both runs have the same input. A later trial whose first `run` call gets another input ends in `error` (`a case has one input: trial 2 called run with another input than trial 1`).
  - Later `run` calls of a trial are steps of the case, for example the turns of a conversation.
- **`score(scorer, output, expected=None)`** runs one scorer or judge in this trial, records its score under the name and the version of the scorer, and returns the `Score`. The scorer gets the case id, tags and metadata, the input of the latest `run` call, and `expected`. In an `async def` test it returns an awaitable.
  - When the score does not pass, `score` raises an `AssertionError` (`<scorer name>: <reason>`), so the trial fails, as with a failed `assert`. It raises the same error when the scorer raised an error that is no infrastructure problem: that score fails, and the message of the error is its reason. A test that catches the error passes, with the failing score recorded.
  - A scorer that raises an infrastructure error, a bad result, a second score with one name, and the name `assert` end the trial in `error`.
  - An `async def` test must await the call. A score that has not settled when the body returns ends the trial in `error` (`score() was not awaited`), and so does a score that nobody awaited, also when it settled.
- **Await the calls in an `async def` test.** `run(...)` and `score(...)` return awaitables there. `run` takes its input when you call it (a bad input is raised when you await the call), and the task starts when you await the call. A call that the test did not await, or that has not settled when the test returns, ends the trial in `error` with `TypeError: run() was not awaited` (or `score()`). This also holds when the test then fails an assertion: `assert run(x) == y` without `await` compares a coroutine. pytest points at the line of the call. A `def` test that returns an awaitable ends the trial in `error` too: it called an `async def` function and did not await it, or a decorator hides that the function is `async def`. Declare the test with `async def`.
- **The implicit score.** Each trial that passes or fails records one score, `assert@1`: value 1 when the body passed, and value 0 when the body failed, with the message of the error as its reason (the name of the class when the message is empty). The name `assert` is reserved. A trial in `error` has no scores.
- **Threads.** A `def` test runs in a worker thread, and `run` and `score` block it until the call is done. An `async def` test runs on the event loop of the eval. A thread that you start yourself does not get the trial: call `run` from it through `contextvars.copy_context().run(...)`, or use `asyncio.to_thread`. A call made after its trial ended (a timeout) raises `run: the trial has ended` and calls nothing, so no model call starts after its trial.

You can annotate the fixtures with `Callable`: `run: Callable[[str], str]` in a `def` test, and `run: Callable[[str], Awaitable[str]]` in an `async def` test.

### What a body does

The plugin runs the body as the trials of its case (`pytest_pyfunc_call`): up to `trials` counted trials plus `error_retries`, one at a time, with early stop and the verdict rule of `verdict`. `error_retries` retries only trials that ended in `error`, so only infrastructure problems. Each trial calls the test function again, with the same fixture values.

| The body                                                                                                                      | The trial                                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| returns                                                                                                                       | `pass`                                                                                                                                                            |
| raises an `AssertionError` (also from a rewritten `assert`) or calls `pytest.fail()`                                          | `fail`                                                                                                                                                            |
| calls `pytest.skip(reason)`                                                                                                   | the case ends in `skip` with the reason, unless the trials that counted already decided the verdict: then the case keeps its verdict and the skip changes nothing |
| raises another error that is no infrastructure problem (`KeyError`, `TypeError`, `ValueError`), also one that the task raised | `fail`: the message of the error is the reason, as for a failed `assert`                                                                                          |
| raises an infrastructure error (a timeout, an HTTP error response, a lost connection), or lets one that the task raised leave | `error`: an infrastructure problem is never a quality failure                                                                                                     |
| catches an error that the task raised                                                                                         | no effect: the body can check that the app rejects an input                                                                                                       |
| calls `run` or `score` in a wrong way, also when it catches the error                                                         | `error`: a wrong call is never a pass (see the list of messages above)                                                                                            |

The case outcome follows from the trials, as in the definition form: `pass`, `fail`, `error`, `skip`, `xfail` and `xpass`. A case that failed gives its test an `AssertionError`, and a case that ended in `error` gives its test an `InfrastructureError` (`is_infrastructure_error` is `True`). An `error` case always fails its test: an infrastructure problem must not look like a pass or a skip. What is an infrastructure error: see `is_infrastructure_error` in the README of `trialkit-core`.

### Trial counts in the output

Every case test shows its trial counts, so a case that passed 2 of 3 trials does not look like one that passed 3 of 3. The text is `<passes>/<trials> trials passed`, where the trials are the counted ones (pass and fail), and `, <n> errors` follows when some trials ended in `error` (`, 1 error` for one).

- The verbose word of a test that passed: `test_classify.py::test_crash PASSED (2/3 trials passed)`.
- A `trials` property of the test in the JUnit XML (`user_properties`, written with `junit_family=xunit2`, the default of pytest 6 and later), for each case test.
- The message of a failed test starts with the same counts and the verdict, for example `1/3 trials passed, needs 2`.

### Where a failure points

- **A case that failed.** The `AssertionError` of the last failing trial is the error of the test, with its traceback. pytest shows the line of the test function that failed (the `assert`, or the `score` call), with its own explanation of the assertion. For an error that is no infrastructure problem (a `KeyError` in the code of the app), it is the traceback of that error, and its message is the reason. The message is `<counts>, needs <k>; <the message of that assertion>`. One line follows for each other trial that failed (`trial 1: <first line of its message>`) or ended in `error` (`trial 2: ConnectionError: refused`). Run pytest with `-vv` to see the whole explanation of a long diff.
- **A case that ended in `error`.** The test error says each thing once. It is an `InfrastructureError` raised from the error of the task, so pytest prints the traceback of the task, with the lines of your code, as the cause. Its message is one line: `<counts>, needs <k>; <reason>`, for example `0/0 trials passed, 1 error, needs 1; ConnectionError: connection refused`. The frames of trialkit are hidden (`__tracebackhide__`), and the short test summary (`-r`) shows one line.
- **A case that ended in `error` because a call was wrong.** A `run` or `score` that nobody awaited, an input that is not JSON, a scorer that is not valid, or a `def` test that returns an awaitable is a mistake in the test. So the test error is not an `InfrastructureError`. It has the class of the error that trialkit raised (a `TypeError`) and the same one-line message, for example `TypeError: 0/0 trials passed, 1 error, needs 1; TypeError: run() was not awaited`. pytest shows the line of the call.
- **The set checks and the definition form** have no line of the body, so the frames of trialkit are hidden, and the report of the test names the line of the declaration (`describe_eval(...)`, or `eval_suite(...)`).

### Features that do not combine with trials

| Feature                                      | What goes wrong                                                                              | What the plugin does                                                                                                                             |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pytest.mark.xfail` on a test of an eval     | pytest inverts the result after the verdict: pytest shows XFAIL, and the record shows `fail` | Refused when pytest collects the test. The message names `eval_case(xfail="reason")`, the way to mark a known failure                            |
| Function-scoped fixtures, `tmp_path`, mocks  | pytest sets them up once for a test, so the trials of a case share their state               | Documented. Make per-trial state in the body, or call a factory there. `run`, `score` and the trial context are new in each trial                |
| A plugin that runs a failed test again       | It would run a case again, or cut its trials                                                 | The test reports its first result and runs nothing, so a retry never turns a failed case into a pass (`pytest-rerunfailures`)                    |
| A time limit of a plugin (`pytest-timeout`)  | It ends a case in the middle, or the whole process                                           | Turned off for the tests of an eval, unless you mark them (see [pytest-timeout](#pytest-timeout)). Core ends each trial after `trial_timeout_ms` |
| `unittest.TestCase` tests in a marked module | They cannot take fixtures                                                                    | They are not cases, and they run as they do without the mark                                                                                     |

## The definition form: `eval_suite`

`eval_suite(definition, ...)` returns the test function of an eval that you define as data: an `EvalDefinition` with a dataset, a task, scorers and a policy. Use it when a script shares the definition (`run_eval` with `concurrency` over a model matrix, or `calibrate`). pytest collects one test for each case, named by the case id, and a last test, `set checks`, when the eval has set checks.

```python
# test_capital_cities.py
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    rate,
    scorer,
)
from trialkit.pytest import eval_suite


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")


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
    scorers=[exact],
    checks=[rate("pass rate").at_least(0.9)],
)

test_capital_cities = eval_suite(definition)
```

```python
def eval_suite(
    definition, *, name=None, reporters=None, trial_timeout_ms=120_000,
    labels=None, config=None, filter=None, partial_checks="skip", token_budget=None,
) -> Callable[[str, pytest.Config], None]
```

`eval_suite` returns a test function. Assign it at the top level of a test module, to a name that starts with `test` (not inside a class). pytest collects it as one test for each case, in dataset order, and a last test, `set checks`, when the eval has set checks. A test id is the case id: `test_capital_cities[france]`.

- The function is for pytest only: do not call it, and do not add fixtures or your own `parametrize` to it.
- A mark does work, on the function (`pytest.mark.llm(eval_suite(definition))`) or on the module (`pytestmark = pytest.mark.llm`).
- pytest reports the file and the line of the `eval_suite(...)` call as the location of each test. So `-rs`, a JUnit report and an IDE point at your code, not at the adapter.

`eval_suite` records the names of the tests and the way to make the suite. It starts nothing, and it keeps no run. Each pytest session makes its own suite and its own run from that record. So a process that runs several sessions on a test module that stays imported (`pytest.main()` twice in a script or a notebook) runs the eval in each of them. The first test that runs calls `start_run`, so a name filter that drops every test of a suite starts no run. A run needs its own event loop, so each suite has one (see [The event loop](#the-event-loop)).

`eval_suite` checks the whole eval when you call it, so that a wrong eval or option fails the test module when pytest collects it, and not each of its tests. The traceback ends in the line of your module and shows no frame of the library. `create_suite` of `trialkit.core.adapter` makes the checks (see the [core README](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#runner-adapters)):

- a `TypeError` for a suite name (the `name` option, or else the name of the eval) that is not a non-empty string;
- a `TypeError` for a part of the eval of the wrong kind: a `task` that is not a function, `scorers` that are not a list, a scorer without `score`, a set check without `evaluate` (for example `rate(...)` without `.at_least(...)`), a case that is not an `EvalCase`, and an `input`, `expected` or `metadata` that is not JSON;
- a `TypeError` for `labels` that are not a dict of strings, and for a `config` that is not a JSON object or that holds a value that is not JSON (`config must be JSON: NaN is not valid JSON`);
- a `ValueError` for a number or a word that is out of range (see the [core README](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#running)): a `trial_timeout_ms`, `token_budget` or `partial_checks` that is not valid;
- a `TypeError`, `dataset "<id>" has no cases`, for a dataset with no case, because a suite with no case has no test that could report the problem;
- a `TypeError` for a case id that is not a non-empty string, for two cases with one id, and, when the eval has set checks, for a case with the id `set checks`. pytest needs each case id as a test id, and it renames two tests that have one id.

pytest stops the session when it cannot collect a module (`Interrupted: 1 error during collection`), unless you pass `--continue-on-collection-errors`.

### Options

All options are optional. They are keyword-only. Each of them may be `None`: that is its default.

| Option             | Meaning                                                                                                                                                                                                                                                                                                                      | Default                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `name`             | The suite name, in the messages of the adapter: `<name>: reporter error: ...` and `<name> > <case id> ran after "set checks"`.                                                                                                                                                                                               | The eval name.                                     |
| `reporters`        | A sequence of reporters. They receive the events of the run. `[]` records nothing. Reporters that you give replace the default file: add `jsonl_file(dir="eval-results")` to keep it.                                                                                                                                        | A JSON Lines file for each run in `eval-results/`. |
| `trial_timeout_ms` | Cancels a trial that takes longer. The trial ends in `error`. An integer from 1 to 2147483647.                                                                                                                                                                                                                               | `120000` (2 minutes).                              |
| `run_timeout_ms`   | Whole-run case-execution deadline, in milliseconds. An integer from 1 to 2147483647.                                                                                                                                                                                                                                         | Off.                                               |
| `max_errors`       | Stops work after this many error trials, including retries. A positive integer.                                                                                                                                                                                                                                              | Off.                                               |
| `concurrency`      | Cases at the same time, as in `run_eval`: an integer of at least 1 or `math.inf`. Definition form only.                                                                                                                                                                                                                      | `1`.                                               |
| `labels`           | Free-form labels for the run, for example the git commit or the model. A dict of strings.                                                                                                                                                                                                                                    | None.                                              |
| `config`           | The settings that the run tests, for example the model, the effort, the system prompt and the response schema. A dict of JSON values. `RunStarted` records a copy and its `sha256:` hash (`config`, `configHash`), so that `trialkit report --by config` groups runs by config. Keep secrets out of it: the record holds it. | None.                                              |
| `filter`           | `(case) -> bool`. A case that does not match skips, with the reason `filtered out`. A set check over that case is then partial, and the closing step fails the session (see [The closing step](#the-closing-step)). To run some of the cases, select them with `-k` or a node id.                                            | All cases.                                         |
| `partial_checks`   | `"skip"` or `"fail"`: the outcome of a set check when some of its cases did not run. With `"skip"`, a check that is partial because of your selection with pytest only skips. A check that is partial for another reason skips, and the closing step fails the session.                                                      | `"skip"`.                                          |
| `token_budget`     | Stops the run when its trials have used this many tokens. A positive integer. When it keeps a case from starting, the closing step fails the session.                                                                                                                                                                        | No budget.                                         |

These are the options of `start_run`, plus `name` and `concurrency`. The adapter reuses `create_suite` in `trialkit.core.adapter`; only the default reporter differs. Definition suites start look-ahead when the first selected case test runs. pytest supplies its selected items after `-k` and node-id filtering, so excluded cases never start. Up to `concurrency` cases run on the eval's loop while pytest awaits the current test; each test reports its own case.

Results and set checks stay in dataset order. Events of different cases can interleave, but each case keeps its event order and sequential trials. Tasks started ahead cannot use setup from a future test. A thrown filter or a cancelled test cancels in-flight cases. The token budget can overshoot by about one trial per concurrent case. Run guards stop all in-flight work and record `stoppedBy: "runTimeout"` or `"maxErrors"` only when they changed what ran; the closing step then fails the session.

### What a test does

A case test calls `run_case` and maps the outcome of the case. This table holds for both forms:

| Case outcome | The test                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pass`       | passes.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `fail`       | fails with an `AssertionError`. The message is `<counts>, needs <k>; <the failing score of the last failing trial>`, then one line for each failing score of each trial (`trial <n>: <scorer>: <reason>`) and each trial error. A task that raised an error that is no infrastructure problem fails its case: the error is the `__cause__` and its message is the reason. In the test form it is the assertion of the body (see above). |
| `error`      | fails with an `InfrastructureError` (`is_infrastructure_error` is `True`). The message is one line, `<counts>, needs <k>; <reason>`. The error of the last trial that ended in `error` is its `__cause__`, so pytest prints the traceback of the task as the cause.                                                                                                                                                                     |
| `skip`       | skips with `pytest.skip`. The reason is the case reason: `pytest -rs` shows it.                                                                                                                                                                                                                                                                                                                                                         |
| `xfail`      | skips, with the reason `xfail: <reason>`. It is not a pytest `xfail`: the mark of the case is in the dataset, or in `eval_case`, and not a mark of pytest.                                                                                                                                                                                                                                                                              |
| `xpass`      | passes, with a `pytest.PytestWarning`: the case is marked `xfail` but passed (`marked xfail (<text>) but passed; remove the mark`). The warning is in the warnings summary. `-W error` turns it into a failure of the test.                                                                                                                                                                                                             |

A trial that timed out has no traceback: the message is the reason (`TimeoutError: trial timed out after <n> ms`). pytest shows the message of a failed test without the frames of the adapter.

### The `set checks` test

The last test of an eval that has `checks` calls `finish()`, which evaluates the set checks, and maps their outcomes. In the test form it is named `set checks` too (`test_capital_cities.py::set checks`), and it reports the line of the `describe_eval(...)` call:

- It fails with an `AssertionError` when a check ended in `fail` or `error`. The message is `<k> of <n> set checks failed`, then one line for each check: its mark (`✓`, `✗`, `!` or `-`), name, outcome and reason.
- It skips when every check skipped.
- It passes when no check failed. When some checks skipped (some of their cases did not run), it passes with a `pytest.PytestWarning` that lists them.

### Select tests, order and retries

- **Select tests.** `pytest -k france` runs one case. The other cases do not run, so a check that covers one of them ends in `skip` with the reason `partial: <k> of <n> cases ran`. With `partial_checks="fail"`, a partial check fails instead.
  - pytest reports the tests that the filter drops as deselected. You chose this, so the session passes. That holds for each way to select with pytest: `-k`, a node id, `--deselect`, `--lf` and a `skip` mark.
  - A case that skips while it runs (`pytest.skip` in a body, `ctx.skip` in a task), or that `filter` drops, is no selection (see [The closing step](#the-closing-step)).
  - To run only `set checks`, use its node id, or `-k checks`. `-k "set checks"` is a usage error: pytest reads the two words as two names. No case runs then, so every check that covers cases is partial.
- **Order.** `set checks` ends the run, so it must run after the cases, and the plugin keeps it there. Other plugins change the order of the tests: `--ff` and `--lf` of pytest, and the plugins for a random order (for example `pytest-random-order` and `pytest-randomly`).
  - After they did, the plugin moves each `set checks` test to just after the last case of its eval. It moves no other test, so the cases and the other tests keep the order that those plugins gave them. When cases are deselected, `set checks` still runs after the cases that remain. pytest is the one runner of trialkit where the adapter can do this.
  - As a guard, a case that still runs after `set checks` (a plugin that changes the order after the adapter did) fails with `<name> > <case id> ran after "set checks"`. The message says not to randomize or reorder the tests.
- **Retries.** A case runs once. When a plugin runs a test again (`pytest-rerunfailures`, or any plugin that repeats a failed test), the test reports the first result and runs nothing. A retry therefore never turns a failed case into a pass. The trial policy of the eval owns the repeats: set `trials` and `error_retries`.

### One suite per model

`name` and `labels` tell the suites apart. One module can run the same definition for each model:

```python
from trialkit.pytest import eval_suite

from triage_eval import triage  # a function that makes the eval for a model

test_triage_mini = eval_suite(
    triage("openai:gpt-5-mini"),
    name="triage [gpt-5-mini]",
    labels={"model": "openai:gpt-5-mini"},
)
test_triage_full = eval_suite(
    triage("openai:gpt-5"),
    name="triage [gpt-5]",
    labels={"model": "openai:gpt-5"},
)
```

pytest names the tests by the names of the variables, `test_triage_mini[...]` and `test_triage_full[...]`. Each suite writes its own file for each run to `eval-results/`, and the label `model` of the run tells the files apart. In the test form, use one class for each model, each with its own `describe_eval(..., labels={"model": ...})`.

When the settings are more than a model name, give them as `config` too:

```python
test_triage = eval_suite(
    triage("openai:gpt-5-mini"),
    config={"model": "openai:gpt-5-mini", "effort": "low"},
)
```

In the test form, give `config` to the `describe_eval` of each class. Two suites with different configs write runs with different `configHash` values.

## The closing step

The adapter sends the events to your `reporters`, or to a JSON Lines file when you give none. A hook of the plugin ends each run at the end of the session. It runs when every test is done, also after `-x` and after Ctrl+C. It finishes every run that started, also a run whose `set checks` test did not run (a name filter dropped it). It runs the set checks that no test ran, emits `RunCompleted` and closes the reporters. A reporter may upload when it closes, so nothing limits the time of this step. The hook fails the session in the cases below. No test fails: the tests keep their outcomes.

When a name filter leaves out `set checks`, this step reports each check that ended in `fail` or `error`, with its name and reason. It does not repeat a failure that the check's own test already reported.

- **A reporter raised.** One line for each error: `<name>: reporter error: <name>: <message>`. A missing record must not go unnoticed in CI.
- **The run stopped early.** The token budget kept a case or a trial from starting, the `filter` function raised, or Ctrl+C cancelled a case (`summary.stopped_by` is set). The cases without a verdict skipped, and a skipped test does not fail. So the line is `<name>: run stopped early by tokenBudget: not every case ran to a verdict`: a run that did not run everything is not a pass.
- **The run could not close.** One line: `<name>: the run did not close: <name>: <message>`.
- **No case ran to a verdict.** Every case that ran skipped, for example with `pytest.skip` or `ctx.skip`, or because `filter` dropped it. A skipped test does not fail, so without this line a session that checked nothing would pass. The line is `<name>: no case ran to a verdict`. There is no line when no case ran at all because you selected only `set checks`.
- **A case skipped while it ran, and a set check is partial.** A set check that covers a case that did not run skips, or fails with `partial_checks="fail"`. When pytest dropped the case (`-k`, a node id, `--deselect`, `--lf`), you chose that, and the session passes. A case that skipped while it ran is no choice: the body called `pytest.skip`, the task called `ctx.skip` (for example, no API key in CI), or `filter` dropped the case. A gate that checked only some of the cases must not pass in CI, so the line is `<name>: set checks are partial: <k> of <n> cases skipped while they ran: "<case id>" (<reason>), ...`. Make the case run, or mark it `skip` in the dataset (`eval_case(skip=...)`): a case that the dataset marks `skip` never counts. The plugin makes the line only when a set check skipped, and it names at most five cases. With `partial_checks="fail"`, the failed `set checks` test says it already.
- **Another pytest-xdist worker has a case, and a set check is partial.** See [pytest-xdist](#pytest-xdist).

The hook prints the lines in a section `trialkit` of the terminal summary, and sets the exit status of pytest to 1 when it was 0. Another exit status stays: a failed test gives 1, and Ctrl+C gives 2.

The hook does nothing for an eval whose tests did not run (a name filter dropped them all), or whose `start_run` raised: the tests reported that error.

## The event loop

An eval is asynchronous (the task and the scorers may be coroutine functions), and a pytest test is not. Each eval has its own `asyncio` event loop, and each test runs on it with `asyncio.Runner`. The loop is the same for all the tests of the eval, and the closing step closes it. It is not the current event loop of the thread. A test function needs no pytest plugin for `asyncio`. In the test form, a body that is an `async def` function runs on that loop, and a body that is a `def` function runs in a worker thread. An error that a test raises leaves the loop as a value, and the test raises it again. So pytest shows the message of a failed test, and no frame of `asyncio`.

**pytest-asyncio.** The plugin works with [pytest-asyncio](https://pypi.org/project/pytest-asyncio/) in `asyncio_mode = auto`, and with `@pytest.mark.asyncio` in `strict` mode: an `async def` test of an eval is a case in each of them. The plugin of trialkit runs the test function itself, on the loop of the eval, so the mark and the loop of pytest-asyncio have no effect on the body. An `async` fixture of pytest-asyncio runs on the loop of pytest-asyncio, and the body runs on the loop of the eval. A value that belongs to the loop of its fixture, for example a pending `Future`, fails in the body with `attached to a different loop`. Create such a value in the test or in the task.

Ctrl+C cancels the case that runs: its task gets an `asyncio.CancelledError`, and pytest stops the session. The closing step still finishes the run, so the reporters get a complete record. The run records nothing for the case that was cancelled, and the run is not `ok`: `summary.stopped_by` is `signal`, so the record does not look like a clean run. The closing step prints `<name>: run stopped early by signal: not every case ran to a verdict`.

## Output and reporters

pytest captures what a test prints. `console_reporter` prints when the run finishes. That is in the `set checks` test when the eval has set checks, so pytest shows it only with `-s` or `-rP`. An eval without set checks finishes in the closing step, which is not a test, so its output is always visible. The files of `jsonl_file` do not depend on this. A `console_reporter` that you give replaces the default file: write `reporters=[console_reporter(), jsonl_file(dir="eval-results")]` to get both.

## pytest-xdist

Each worker of `pytest-xdist` is a pytest session, and it runs the tests that it gets. So each worker starts its own run of an eval, and each run has its own file in `eval-results/`, or in the `dir` of your `jsonl_file`.

With the default `--dist load`, a worker gets only some of the tests of a module, so the `set checks` test of a worker sees only the cases that its worker ran. Its checks are partial: they skip, or fail with `partial_checks="fail"`. A gate that checked some of the cases must not pass in CI, so the session fails. The closing step of the worker names the cases that another worker has, and the fix, `--dist loadfile`: `[gw0] <name>: set checks are partial: <k> of <n> cases did not run in this pytest-xdist worker: ...`.

Use `--dist loadfile` whenever pytest-xdist runs an eval (`--dist loadscope` is also safe for a class eval). This is required so one eval is not split across workers. If a split run reaches the results directory, the partial-run rule of `trialkit compare` catches it. A selection with `-k` or a node id works with either mode, as it does without xdist. A worker cannot fail the session of the controller by itself, so each worker gives the lines of its closing step to the controller. The controller prints them with the id of the worker (`[gw0] <name>: reporter error: ...`), and fails the session.

## pytest-timeout

`pytest-timeout` limits the time of a whole test. A case can take several trials (`trials`, `error_retries`), so that limit can end a case in the middle. Its default method is `signal` where the system has `SIGALRM`, and `thread` where it has not (Windows). The `thread` method ends the whole process with exit status 1, after it prints the stacks of the threads. No closing step runs then, and the record of the run has no `RunCompleted`.

So the plugin of trialkit marks each test of an eval `timeout(0)`, which turns the limit off for that test. Core already ends each trial after `trial_timeout_ms`. A `timeout` mark that you set stays. It can be on the test, on the module (`pytestmark = pytest.mark.timeout(600)`), or added by a hook in your `conftest.py`. The limit of `pytest-timeout` applies to that test then, with the effects above. When `pytest-timeout` is not installed, or you block it with `-p no:timeout`, nothing changes.

## Differences from the TypeScript adapters

The adapters map the outcomes in the same way, and both forms exist in each. The [Runner adapters](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#runner-adapters) section of the `@trialkit/core` README describes what they share. The pytest adapter differs in these points:

| Topic                               | `@trialkit/vitest`, `@trialkit/jest`, `@trialkit/node-test`                     | `pytest-trialkit`                                                                                                                                                                                                                                     |
| ----------------------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Declare an eval (test form)         | `describeEval(name, options, (it) => { ... })`. The tests are `it(...)` calls.  | `pytestmark = describe_eval(name, task=..., ...)` on a module or a class. The tests are test functions, and `run` and `score` are fixtures. The case id is the node id, counted from the module or the class.                                         |
| Marks of a case                     | `it(name, { tags, metadata, skip, xfail }, body)` and the fields of a row.      | `@eval_case(...)` and an `EvalCase` parameter of `@pytest.mark.parametrize`.                                                                                                                                                                          |
| Declare a suite (definition form)   | `evalSuite(definition, options)`. It returns nothing.                           | `test_x = eval_suite(definition, ...)`. It returns the test function: assign it to a name that starts with `test`.                                                                                                                                    |
| Options                             | `trialTimeoutMs`, `partialChecks`, `tokenBudget` in an options object.          | `trial_timeout_ms`, `partial_checks`, `token_budget` as keyword arguments. The meaning and the defaults are the same. `describe_eval` has no suite name option.                                                                                       |
| Assertion errors                    | By structure: `name` is `AssertionError`, `matcherResult`, `code`.              | An `AssertionError`, and `pytest.fail()`.                                                                                                                                                                                                             |
| Skip a test that runs               | Vitest: `ctx.skip(note)`. Jest cannot. node:test: `t.skip(note)`.               | `pytest.skip(note)`. `-rs` shows the note.                                                                                                                                                                                                            |
| Runner features that do not combine | `expect.soft` and `expect.assertions` are refused.                              | `pytest.mark.xfail` is refused when pytest collects the test.                                                                                                                                                                                         |
| Test name                           | `<suite name> > <case id>`.                                                     | `<module>::<case id>` for the test form, and `<module>::<name of the variable>[<case id>]` for `eval_suite`. pytest escapes characters that are not ASCII in an id, unless you set an ini option.                                                     |
| Select a test                       | `-t <case id>` (Vitest, Jest), `--test-name-pattern` (node:test).               | `-k <case id>`, or the node id. `-k` reads an expression: `-k "set checks"` is a usage error.                                                                                                                                                         |
| Tests that a name filter drops      | Reported as skipped (node:test: not in the output).                             | Reported as deselected.                                                                                                                                                                                                                               |
| Warning on a passing test           | Vitest: an annotation. Jest: `console.warn`. node:test: a diagnostic.           | A `pytest.PytestWarning` in the warnings summary. `-W error` turns it into a failure.                                                                                                                                                                 |
| Trial counts                        | Vitest: an annotation. Jest: `console.info`. node:test: a diagnostic.           | The verbose word of a test that passed, and the property `trials` in the JUnit XML.                                                                                                                                                                   |
| Abort signal for the case           | Vitest and node:test pass the signal of the test. Jest has none.                | None. Ctrl+C cancels the asyncio task of the running case, and the run ends with `stoppedBy` set to `signal`.                                                                                                                                         |
| Timeouts of the runner              | The adapter turns them off.                                                     | pytest has no timeout of its own. The plugin `pytest-timeout` has one, and the plugin of trialkit turns it off for the tests of an eval, unless you mark them (see [pytest-timeout](#pytest-timeout)). Core ends each trial after `trial_timeout_ms`. |
| Order of the tests                  | Vitest pins it. Jest and node:test cannot keep it under a random order.         | The plugin pins it: it keeps `set checks` after the cases, also under `--ff`, `--lf` and random order plugins. The guard fails a case that still runs after it.                                                                                       |
| Runner retries                      | Vitest: `retry: 0`. Jest: a retry reports the first result. node:test has none. | A plugin that repeats a test (`pytest-rerunfailures`): the repeat reports the first result and runs nothing.                                                                                                                                          |
| Error in the closing step           | A hook after the tests fails the suite (Jest: the test file).                   | A hook at the end of the session prints a section and fails the session (exit status 1). No test fails. With `pytest-xdist`, the controller reports each worker.                                                                                      |
| Event loop                          | The JavaScript event loop.                                                      | One `asyncio` event loop for each eval. A `def` test runs in a worker thread, and an `async def` test on the loop.                                                                                                                                    |
| Output of the console reporter      | Shown.                                                                          | pytest captures what a test prints. Use `-s` or `-rP` to see the output that `set checks` makes.                                                                                                                                                      |
| Parallel runs                       | Workers or processes for test files.                                            | `pytest-xdist` workers. Each worker has its own run. Use `--dist loadfile` for one run for each module: without it, a worker sees only some of the cases, and the session fails.                                                                      |
| Checks when you declare             | The name, the options and a dataset with no case.                               | The options when you call `describe_eval`. The marks of each case, and the places of the mark, when pytest collects the module. For `eval_suite`: the whole eval, and the case ids (they are test ids). An error stops the collection.                |

## Package layout

`trialkit.pytest` is the API: it has `describe_eval`, `eval_case` and `eval_suite`. `pytest_trialkit` is the plugin: the hooks, the fixtures, the collection of the test form (`form.py`), the runs of a session and the event loop of each eval (`runs.py`). The part that does not depend on pytest is `trialkit.core.adapter` (see the [core README](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#runner-adapters)).

The plugin is a package at the top level, not a module of `trialkit.pytest`. In a namespace package, pytest reads the wrong module name for assertion rewriting, so a non-editable install warned on every run: `PytestAssertRewriteWarning: Module already imported so cannot be rewritten; pytest`. An editable install lists no Python file, so only a wheel shows the problem. `tests/test_packaging.py` checks the files of the wheel.

## Tests

The tests of this package are in `python/pytest/tests`. They run small test modules with the `pytester` fixture of pytest: `test_form.py`, `test_marks.py` and `test_options.py` for the test form, and the other files for the definition form and the plugin. Run them with `uv run pytest python/pytest`, and the type check with `uv run mypy`.

- The tests of the part that does not depend on pytest are in `python/core/tests`: `test_adapter.py`, `test_testform.py`, and `test_spec_test_form.py`, which runs the shared fixtures of the test form.
- The tests do not call a model or the network. `test_packaging.py` builds the wheel with `uv build` and opens it.
- A few tests use a plugin that this package does not depend on (`pytest-xdist`, `pytest-rerunfailures`, `pytest-random-order`, `pytest-timeout` and `pytest-asyncio`), and skip when it is not installed. The workspace dev group installs them, so CI runs these tests, and `test_environment.py` fails when the variable `CI` is set and one is missing: a run in CI must not skip the tests that need a plugin. Without these plugins, other tests change the order, and repeat a test, by hand.
- CI also runs the tests on the lowest pytest: `uv run --with 'pytest==8.0.0' pytest python/pytest`.
