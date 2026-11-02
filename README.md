# trialkit

**LLM evals that run in the test runner you already use.**

trialkit makes each eval case a test in Vitest, Jest, `node:test` or pytest. The body of the test runs as up to n trials, a verdict rule decides the case from them, and an error (a timeout, a 5xx) stays apart from a wrong answer. A reporter writes each run to a JSON Lines file, and the `trialkit` CLI turns those files into a trend report or a pull request gate. There is no hosted service, and no `@trialkit` package has runtime dependencies.

> Pre-release: nothing is on npm or PyPI yet, so the install commands work after the first release.

```sh
npm install --save-dev @trialkit/core @trialkit/vitest @trialkit/judge @trialkit/model-openai
```

```ts
// classify.eval.test.ts
import { jsonlFile } from '@trialkit/core/node';
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/model-openai';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { client } from './openrouter.ts'; // an OpenAI client for OpenRouter
import { type Classification, classify } from './src/classify.ts'; // the app's code

const TASK_MODEL = 'deepseek/deepseek-v4.1-flash';
const JUDGE_MODEL = 'anthropic/claude-haiku-5.5';

// A free-text summary needs a reader, so a second model grades it.
const summary = rubricJudge({
  name: 'summary',
  model: openaiModel({ client, model: JUDGE_MODEL, id: `openrouter:${JUDGE_MODEL}` }),
  rubric:
    'One sentence. States the problem of the customer. Invents no fact: it adds nothing that the ticket does not say.',
  output: (classification: Classification) => classification.summary,
});

describeEval(
  'classify',
  {
    task: (ticket: string, { signal }) => classify(client, TASK_MODEL, ticket, signal),
    attempts: 3,
    verdict: 'majority',
    reporters: [jsonlFile({ dir: 'eval-results' })],
  },
  (it) => {
    it('double-charge', async ({ run }) => {
      expect(await run('I was charged twice.')).toMatchObject({ category: 'billing' });
    });
    it('crash', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I see an error on upload.')).toMatchObject({ category: 'bug' });
    });
    it('thanks', async ({ run }) => {
      expect(await run('Thanks, great product!')).toMatchObject({ category: 'other' });
    });
    it('summary-refund', async ({ run, score }) => {
      await score(summary, await run('I was charged $49 twice on March 3. Please refund one.'));
    });
    it('summary-upload', async ({ run, score }) => {
      await score(summary, await run('A PDF over 10 MB fails to upload. Smaller files work.'));
    });
  },
);
```

Each `it` is one case, and its body runs as up to three trials (`attempts: 3`). `run` calls the app, `expect` checks the category, and `score` gives the summary to the judge. This is the eval of [`examples/minimal`](examples/minimal), which also labels each run with its model. There, `pnpm test` replays a recording of the model calls, and Vitest prints the trial counts under each test:

```text
 ✓ classify.eval.test.ts > classify > double-charge 11ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > crash 2ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > thanks 2ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > summary-refund 3ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > summary-upload 2ms

   ❯ trials
     ↳ 2/2 trials passed


 Test Files  1 passed (1)
      Tests  5 passed (5)
```

A case stops when its verdict is certain, so a steady case shows `2/2`: two passes decide a majority of three. A flaky case that passed 2 of 3 trials shows `2/3`. A failed case lists the failed assertion of each trial. A trial that ended because the infrastructure failed (a timeout, a 503, a 401) counts as an error, not as a failure.

## Why trialkit

- **No second runner.** Evals are tests in Vitest 4 and 5, Jest 29 and 30, `node:test` and pytest 8 and 9, so they import your code with your config. The name filter of the runner runs one case (`vitest run -t crash`), and `vitest run --changed` runs an eval again when the code that it imports changes.
- **Verdicts from trials.** `attempts` and `verdict` run a case up to n times and decide it from the results. Early stop skips the trials that cannot change the verdict, and every case test shows its trial counts.
- **A 503 is not a wrong answer.** A failed assertion or score, and an error that your code throws (a `JSON.parse` error on the output of the model), fail a trial. A timeout, an HTTP error status (a 401, a 404, a 503), a network failure or a judge reply that does not parse ends it in `error`, never in `fail`, and pass rates leave it out.
- **No runtime dependencies.** No `@trialkit` package has a runtime dependency. The test runner, the model SDK and OpenTelemetry are peers, so your app keeps one copy of each.
- **Results are files.** A run is one JSON Lines file, in one format for TypeScript and Python. `trialkit report` draws pass rates over time with 95% intervals, and `trialkit compare --fail-on-regression` gates a pull request: a case tagged `regression` that flips fails it, and the flip of an untagged case does not fail it by itself.

## Start here

- [`examples/minimal`](examples/minimal): the eval above. `pnpm test` replays its recording with no key and no network; `TRIALKIT_LIVE=1` with `OPENROUTER_API_KEY` calls the real models.
- [Guide](docs/guide.md): unit tests, component evals, black-box evals, judges, trial policies, record and replay, and CI.
- [`examples/support-triage`](examples/support-triage): everything together: three models, a black-box eval of an HTTP service, a calibrated judge and a history of runs.
- [Python and pytest](python/pytest/README.md) · [Migrating](docs/migrating.md) from vitest-evals, promptfoo or a hand-written judge · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)

## Python

[`trialkit-pytest`](python/pytest/README.md) brings the test form to pytest 8 and 9, on Python 3.11 or later. `describe_eval` marks a module, each test function in it is one case, and the fixture `run` calls your app:

```sh
pip install trialkit-pytest   # also installs trialkit-core
```

```python
# test_classify.py
from trialkit.core import jsonl_file
from trialkit.pytest import describe_eval, eval_case

from app.classify import classify  # your app's own function: (ticket) -> category

pytestmark = describe_eval(
    "classify",
    task=classify,
    attempts=3,
    verdict="majority",
    reporters=[jsonl_file(dir="eval-results")],
)


def test_double_charge(run):
    assert run("I was charged twice.") == "billing"


@eval_case(tags=["regression"])
def test_crash(run):
    assert run("I see an error on upload.") == "bug"
```

`pytest -v` shows one test per case, with its trial counts:

```text
test_classify.py::test_double_charge PASSED (2/2 trials passed)          [ 50%]
test_classify.py::test_crash PASSED (2/2 trials passed)                  [100%]
```

- A Python run writes the same JSON Lines events as a TypeScript run, and a dataset has one hash in both languages, so `trialkit report` and `trialkit compare` read both. The CLI needs Node.js 22.12 or later.
- The fixture `score` runs a scorer, `pytest -k crash` runs one case, and the options are those of TypeScript in `snake_case` (`error_retries`, `trial_timeout_ms`).
- Python has no built-in scorers, judges or model adapters yet: write a scorer as a function with `@scorer` (see [`trialkit-core`](python/core/README.md)). A judge from TypeScript cannot run in a Python eval.
- [`trialkit-report-mlflow`](python/report-mlflow/README.md) sends runs to MLflow over the HTTP client of the standard library.

## Packages

| Package                                                       | Contents                                                                                                                                                                                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@trialkit/core`](packages/core/README.md)                   | Types, `runEval`, trial policies, outcomes, set checks, statistics, events, reporters and the model port; `/node` writes and reads result files, and `/adapter` is the shared part of runner adapters. No dependencies. |
| [`@trialkit/vitest`](packages/vitest/README.md)               | The Vitest 4 and 5 adapter: `describeEval` and `evalSuite`.                                                                                                                                                             |
| [`@trialkit/jest`](packages/jest/README.md)                   | The Jest 29 and 30 adapter: `describeEval` and `evalSuite`.                                                                                                                                                             |
| [`@trialkit/node-test`](packages/node-test/README.md)         | The `node:test` adapter: `describeEval` and `evalSuite`.                                                                                                                                                                |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Deterministic scorers: exact, regex, substring, numeric tolerance, set match, edit distance and schema validation.                                                                                                      |
| [`@trialkit/judge`](packages/judge/README.md)                 | Rubric and classifier judges, versioned prompt templates and `calibrate`.                                                                                                                                               |
| [`@trialkit/model-openai`](packages/model-openai/README.md)   | The model port for an `openai` client: OpenAI, Databricks Unity Gateway, OpenRouter, vLLM and other OpenAI-compatible servers.                                                                                          |
| [`@trialkit/model-ai-sdk`](packages/model-ai-sdk/README.md)   | The model port for the Vercel AI SDK.                                                                                                                                                                                   |
| [`@trialkit/replay`](packages/replay/README.md)               | Record and replay the HTTP calls of an eval: `recordingFetch` and `replayFetch` for the `fetch` option of your SDK client, and cassette files in `@trialkit/replay/node`.                                               |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | A reporter that writes JUnit XML, one file per run, for the test reports of CI.                                                                                                                                         |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | A reporter that writes OpenTelemetry spans for runs, cases and trials, through your tracer provider.                                                                                                                    |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | A reporter and an uploader for MLflow (open-source and Databricks): an MLflow run with pass rates, and assessments on traces.                                                                                           |
| [`@trialkit/cli`](packages/cli/README.md)                     | `trialkit report` (trends and histograms) and `trialkit compare` (what changed between two runs, and the pull request gate), over JSON Lines results.                                                                   |
| [`trialkit-core`](python/core/README.md)                      | Python: the types, `run_eval`, trial policies, outcomes, set checks, statistics, events, the console and JSON Lines reporters, `read_runs` and the code that runner adapters share. No dependencies.                    |
| [`trialkit-pytest`](python/pytest/README.md)                  | The pytest 8 and 9 adapter: `describe_eval` with the fixtures `run` and `score`, and `eval_suite`. Its plugin is `pytest_trialkit`.                                                                                     |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md)    | The Python twin of `@trialkit/report-mlflow`: a reporter and an uploader for MLflow, over the standard library's HTTP client.                                                                                           |

## History and the pull request gate

### Results over time

Each run writes one JSON Lines file. Keep the files (a Git branch, a bucket, CI artifacts), label the runs with `model` and `prompt`, and build a trend report with [`@trialkit/cli`](packages/cli/README.md):

```sh
pnpm exec trialkit report eval-history --by model,prompt                      # trialkit-report.html
pnpm exec trialkit report eval-history --by model                             # one line per model; prompt changes marked on it
pnpm exec trialkit report eval-history --by model --format markdown --last 10 # job summary
```

The report shows the trial pass rate of each run over time with 95% intervals, histograms of per-case pass rates and of score values, the latest run per series, and the cases that flipped. [`.github/workflows/evals.yml`](.github/workflows/evals.yml) keeps such a history on an `eval-history` branch: a person starts it, and it runs the example eval on real models.

### Compare two runs

`trialkit compare <base> <head>` compares two sets of results, for example those of your main branch and of a pull request. It pairs the runs of an eval by their `model` label (`--by` changes the labels), so a run of one model is never compared with a run of another. For each pair, it shows the cases and the set checks that changed outcome, and the change of the pass rates (over all cases and per tag) with 95% intervals. It leaves out a case whose input changed (each case records an `inputHash`), and the rates count the cases that passed or failed in both runs, so a new case, an edited input or a case that errored does not move them. It warns when the runs may not compare: the dataset, the trial policy, a scorer version, or the template, prompt or model of a judge is not the same.

```sh
pnpm exec trialkit compare eval-history eval-results                                         # text, for the terminal
pnpm exec trialkit compare eval-history eval-results --format markdown --out comparison.md  # a pull request comment
```

This step of a CI job fails on a regression, and it still posts the comparison to the pull request:

```yaml
- run: pnpm exec trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
- if: always() && hashFiles('comparison.md') != ''
  run: gh pr comment "$PR_NUMBER" --body-file comparison.md
  env:
    GH_TOKEN: ${{ github.token }}
    PR_NUMBER: ${{ github.event.pull_request.number }}
```

With `--fail-on-regression`, an eval regressed when a case tagged `regression` or a set check went from `pass` to `fail` or `error`, when a case that passed or failed ended in `error` (an error takes the case out of the pass rates, so no rate shows it), when the trial pass rate fell and the whole 95% interval of the change is below 0, or when the head run stopped early. Any other case that went from `pass` to `fail` is listed as `flipped`, and it does not fail the gate by itself: with 20 cases that each pass a trial 90% of the time and a majority of 3, a gate on every flip fails about 42% of the comparisons of an unchanged prompt (a model, not a measurement). `--gate-flips <tags>` names the tags whose flips fail the gate (`all` for every case), and `--no-gate-rate` turns the rate rule off. The command writes its output before it exits with code 1. It also exits with code 1 when nothing was compared (no eval has a completed run on both sides with a case that both runs ran with the same input and that passed or failed in both), so a renamed eval or a changed model does not pass unseen. When a side has several completed runs of an eval and no run has a `model` label, it stops with a message that names the runs, because the latest run would stand for all of them. The first pull request has no history to compare with: `--allow-missing-base` makes a base that does not exist or has no run pass with a notice.

## Reference

### The test form in each runner

`describeEval(name, options, (it) => { ... })` has the same shape in the three TypeScript adapters, and `describe_eval` is its pytest twin:

| Runner        | Package               | Assert with                                   | Run one case                            |
| ------------- | --------------------- | --------------------------------------------- | --------------------------------------- |
| Vitest 4 or 5 | `@trialkit/vitest`    | `expect` from `vitest`                        | `vitest run -t crash`                   |
| Jest 29 or 30 | `@trialkit/jest`      | `expect` from `@jest/globals`, or the globals | `jest -t crash`                         |
| `node:test`   | `@trialkit/node-test` | `node:assert`                                 | `node --test --test-name-pattern=crash` |
| pytest 8 or 9 | `trialkit-pytest`     | `assert`                                      | `pytest -k crash`                       |

- One test per case, named by the case id, and a last test, `set checks`, when the eval has set checks (the `checks` option).
- `it(name, marks, body)` gives a case its `tags`, `metadata`, `skip` or `xfail` mark, and `it.for(rows)(name, body)` declares one case for each row of a table.
- A body that returns passes its trial. A body that throws fails it: a failed `expect` or `score`, a `SyntaxError` of a parser, a `TypeError` in your code. Infrastructure is the exception: a timeout, an abort, an HTTP error status from 400 to 599 on the error or on its cause, a network failure, or an error that you made with `infrastructureError`. That ends the trial in `error`. The same rule holds for what the task throws, unless the body catches it. See [Errors and failures](#errors-and-failures).
- A `fail` case fails its test with the trial counts and the failed assertion of each trial. An `error` case fails it with a one-line infrastructure error. `skip` and `xfail` skip the test with the reason, and `xpass` passes with a warning. Jest cannot skip a test that is running: there, the test passes, and the adapter prints one line.
- The tests of an eval have no runner timeout. `trialTimeoutMs` bounds each trial (default: 2 minutes).
- Runner features that run once for all the trials of a case do not combine with trials: `expect.soft`, `expect.assertions`, snapshot assertions and fake timers end the case in `error`, where the runner has them, and the trials of a case share the state of `beforeEach` hooks and fixtures.
- In Jest and `node:test`, do not randomize the order of the tests: `set checks` ends the run, so it must run last.
- The hook after the tests closes the run. It fails the suite (in pytest, the session) when a reporter threw, when the run stopped early (`tokenBudget` stopped it, or `filter` threw), when no case ran to a verdict, when a set check is partial because a case skipped while it ran (`ctx.skip`), or when `tokenBudget` is set and no trial reported a token: a run that did not run everything must not pass.

The README of each adapter has every option with its default: [Vitest](packages/vitest/README.md), [Jest](packages/jest/README.md), [`node:test`](packages/node-test/README.md) and [pytest](python/pytest/README.md).

### Errors and failures

A thrown value is a `fail` unless it is about infrastructure. A value is about infrastructure when it, or one of the three causes behind it, has one of these:

- the brand of `infrastructureError(message, { cause })`, which you throw for an error of your own;
- the name `AbortError` or `TimeoutError`;
- an integer `status` or `statusCode` from 400 to 599, which the error of an SDK has for an HTTP error reply: a 401 and a 404 count, as a 503 does;
- a network `code` (`ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`, and the like), or the `TypeError` `fetch failed`.

A `JSON.parse` error on the output of the model is a `fail`. A 401, a 404 or a 503 from the model host is an `error`. The same rule holds for the task, the scorers, the set checks and the test body. `errorRetries` retries only `error` trials. A scorer that throws a value that is not about infrastructure gives a score that does not pass. A judge wraps the errors of its model call as infrastructure errors. The [guide](docs/guide.md#errors-and-failures) has the details.

### The definition form

An eval can also be data: an `EvalDefinition` with a dataset, a task, scorers and the trial fields (`attempts`, `verdict`, `earlyStop`, `errorRetries`) at its top level. Use it when a script and a test run one eval, for example `runEval` with `concurrency` over a model matrix, or `calibrate`. `evalSuite(definition, options)` declares it in a runner, and both forms write the same record.

```ts
// tickets.eval.ts: the eval definition; importing it runs nothing
import { defineEval, rate, tag } from '@trialkit/core';
import { exact } from '@trialkit/scorers';
import { classifyTicket } from '../src/classify'; // the app's code: (text, { signal }) => Promise<string>

export const ticketsEval = defineEval({
  name: 'classify-ticket',
  dataset: {
    cases: [
      { id: 'refund-1', input: 'I want my money back', expected: 'billing', tags: ['regression'] },
      { id: 'login-1', input: 'cannot sign in', expected: 'auth' },
    ],
  },
  task: classifyTicket,
  scorers: [exact()],
  attempts: 3,
  verdict: 'majority',
  checks: [rate({ name: 'no regressions', where: tag('regression') }).atLeast(1)],
});
```

```ts
// tickets.eval.test.ts: the definition in Vitest
import { jsonlFile } from '@trialkit/core/node';
import { evalSuite } from '@trialkit/vitest'; // '@trialkit/jest' or '@trialkit/node-test' for the other runners
import { ticketsEval } from './tickets.eval';

evalSuite(ticketsEval, { reporters: [jsonlFile({ dir: 'eval-results' })] });
```

```ts
// run-evals.ts: the same definition without a test runner
import { consoleReporter, runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { ticketsEval } from './tickets.eval';

const result = await runEval(ticketsEval, {
  reporters: [consoleReporter(), jsonlFile({ dir: 'eval-results' })],
  concurrency: 4,
});
process.exitCode = result.summary.ok ? 0 : 1;
```

- A scorer is an object with a `name`, a `version` that you change when its logic changes, and a `score` function. A trial passes when every scorer passes.
- `attempts: 3, verdict: 'majority'` stops after two passes or two failures.
- A set check that covers cases which did not run is `skip` (unless `partialChecks: 'fail'`), never a pass or a fail over a subset.
- In pytest, `test_classify = eval_suite(definition, ...)` declares a definition of `trialkit-core`.

### Scorers and judges

`@trialkit/scorers` has deterministic scorers: exact match, regex, substring, numeric tolerance, set match, edit distance and schema validation. `@trialkit/judge` has model-graded scorers, which call a model through the model port: `@trialkit/model-openai` (OpenAI, Databricks Unity Gateway, OpenRouter and other OpenAI-compatible servers) or `@trialkit/model-ai-sdk`. In a test, `await score(scorer, output, expected?)` runs a scorer of either kind. In a definition, both kinds go in `scorers`.

- Use a judge for free text. For a class, a field or a number, use `expect` or a deterministic scorer.
- A judge reads the reply of the model strictly. An unreadable reply ends the trial in `error`, never in `pass` or `fail`, and so does a model call that fails.
- Each judge score records the template, a hash of the prompt and the judge model, so you can tell when verdicts stop being comparable.
- Before you trust a judge, run `calibrate(judge, labeled)` on outputs that people labeled (`{ evalCase, output, label }`). It reports the agreement and Cohen's kappa.
- The default temperature of a judge is 0, and the OpenAI gpt-5 models reject it: give such a judge `temperature: null`.

### Record and replay model calls

[`@trialkit/replay`](packages/replay/README.md) runs a whole eval with no model call. `recordingFetch` records the HTTP replies of one real run into a cassette, which is a plain JSON array, and `replayFetch` answers from the cassette and never calls the network. Give either one to the `fetch` option of your SDK client, so the request builder, the SDK and the parser still run:

```ts
// openrouter.ts
import { replayFetch } from '@trialkit/replay';
import { loadCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';

export const client = new OpenAI({
  apiKey: 'replay', // a replay sends no request, so any key works
  baseURL: 'https://openrouter.ai/api/v1',
  fetch: replayFetch(loadCassette('cassette.json'), { hint: 'Run `pnpm record` to record again.' }),
});
```

- A replay answers the exact request that was recorded: the method, the URL and the JSON body. A changed prompt, model or rubric is another request, which gets HTTP 404. That is an HTTP error status, so the trial ends in `error`. It never passes by accident.
- Label a replayed run (`labels: { model: 'replay:<model>' }`), so a report never mixes it with a real run.
- [`examples/minimal/openrouter.ts`](examples/minimal/openrouter.ts) switches between replay (the default), live calls and a new recording.

### Other reporters

The JSON Lines file is the canonical record. These packages send a run to other tools, from the same events. Give them to the `reporters` option of `describeEval`, `evalSuite` or `runEval`:

```ts
// reporters.ts
import { jsonlFile } from '@trialkit/core/node';
import { junitFile } from '@trialkit/report-junit';
import { mlflowReporter } from '@trialkit/report-mlflow';
import { otelReporter } from '@trialkit/report-otel';

export const reporters = [
  jsonlFile({ dir: 'eval-results' }),
  junitFile({ dir: 'eval-reports' }), // JUnit XML, for the test reports of your CI
  otelReporter(), // spans for the run, the cases and the trials, through your tracer provider
  mlflowReporter({ host: 'http://localhost:5000', experimentName: 'classify-evals' }),
];
```

- `@trialkit/report-mlflow` makes one MLflow run for each run, with tags, params and pass rates. When your task makes MLflow traces, it adds each score as an assessment to its trace. It works with open-source MLflow and Databricks. Each request has a time limit (`requestTimeoutMs`, default 30 seconds). `uploadJsonl` in `@trialkit/report-mlflow/node` sends finished JSON Lines files.
- `@trialkit/report-otel` never registers a tracer provider: it uses the one that your app registered.
