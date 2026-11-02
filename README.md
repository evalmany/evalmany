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

| Package                                                       | Contents                                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [`@trialkit/core`](packages/core/README.md)                   | `runEval`, trial policies, statistics and reporters                     |
| [`@trialkit/vitest`](packages/vitest/README.md)               | The Vitest 4 and 5 adapter                                              |
| [`@trialkit/jest`](packages/jest/README.md)                   | The Jest 29 and 30 adapter                                              |
| [`@trialkit/node-test`](packages/node-test/README.md)         | The `node:test` adapter                                                 |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Deterministic scorers, such as exact match, regex and schema validation |
| [`@trialkit/judge`](packages/judge/README.md)                 | Rubric and classifier judges, and `calibrate`                           |
| [`@trialkit/model-openai`](packages/model-openai/README.md)   | The model port for an `openai` client                                   |
| [`@trialkit/model-ai-sdk`](packages/model-ai-sdk/README.md)   | The model port for the Vercel AI SDK                                    |
| [`@trialkit/replay`](packages/replay/README.md)               | Record and replay the HTTP calls of an eval                             |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | A JUnit XML reporter                                                    |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | An OpenTelemetry reporter                                               |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | An MLflow reporter and uploader                                         |
| [`@trialkit/cli`](packages/cli/README.md)                     | The `trialkit report` and `trialkit compare` commands                   |
| [`trialkit-core`](python/core/README.md)                      | The Python twin of `@trialkit/core`                                     |
| [`trialkit-pytest`](python/pytest/README.md)                  | The pytest 8 and 9 adapter                                              |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md)    | The Python twin of `@trialkit/report-mlflow`                            |

## History and the pull request gate

### Results over time

Each run writes one JSON Lines file. [Keep the files](packages/cli/README.md#keep-the-history) (a Git branch, a bucket, CI artifacts), label the runs with `model` and `prompt`, and build a trend report with [`@trialkit/cli`](packages/cli/README.md):

```sh
pnpm exec trialkit report eval-history --by model,prompt                      # trialkit-report.html
pnpm exec trialkit report eval-history --by model                             # one line per model; prompt changes marked on it
pnpm exec trialkit report eval-history --by model --format markdown --last 10 # job summary
```

- The report shows the trial pass rate of each run with 95% intervals, histograms of case pass rates and of scores, and the cases that flipped.
- [`.github/workflows/evals.yml`](.github/workflows/evals.yml) keeps such a history on an `eval-history` branch. A person starts it, and it runs the example eval on real models.

### Compare two runs

To see what a pull request changed, `trialkit compare <base> <head>` compares its results with those of your main branch. It shows the cases and the set checks that changed outcome, and the change of the pass rates with 95% intervals.

```sh
pnpm exec trialkit compare eval-history eval-results # text, for the terminal
```

This CI step fails on a regression and still posts the comparison to the pull request:

```yaml
- run: pnpm exec trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
- if: always() && hashFiles('comparison.md') != ''
  run: gh pr comment "$PR_NUMBER" --body-file comparison.md
  env:
    GH_TOKEN: ${{ github.token }}
    PR_NUMBER: ${{ github.event.pull_request.number }}
```

- With `--fail-on-regression`, the command fails when a case tagged `regression` or a set check gets worse. It also fails for a case that had a verdict and now ends in `error`, for a fall of the trial pass rate whose whole 95% interval is below 0, and for a head run that stopped early.
- Any other case that goes from `pass` to `fail` is listed as `flipped` and does not fail the gate. In a model of 20 cases that each pass a trial 90% of the time, with a majority of 3, a gate on every flip fails about 42% of the comparisons of an unchanged prompt.
- The command pairs the runs by their `model` label. The [`@trialkit/cli` README](packages/cli/README.md#compare) has the options, the warnings and the exit codes.

## Reference

### The test form in each runner

`describeEval(name, options, (it) => { ... })` has the same shape in the three TypeScript adapters, and `describe_eval` is its pytest twin, so you keep the assertions and the name filter of your runner:

| Runner        | Package               | Assert with                                   | Run one case                            |
| ------------- | --------------------- | --------------------------------------------- | --------------------------------------- |
| Vitest 4 or 5 | `@trialkit/vitest`    | `expect` from `vitest`                        | `vitest run -t crash`                   |
| Jest 29 or 30 | `@trialkit/jest`      | `expect` from `@jest/globals`, or the globals | `jest -t crash`                         |
| `node:test`   | `@trialkit/node-test` | `node:assert`                                 | `node --test --test-name-pattern=crash` |
| pytest 8 or 9 | `trialkit-pytest`     | `assert`                                      | `pytest -k crash`                       |

- `it(name, marks, body)` gives a case `tags`, `metadata`, `skip` or `xfail`, and `it.for(rows)(name, body)` declares one case for each row.
- The eval tests have no runner timeout: `trialTimeoutMs` bounds each trial (default: 2 minutes).
- The README of each adapter has every option with its default, and the runner features that do not combine with trials: [Vitest](packages/vitest/README.md), [Jest](packages/jest/README.md), [`node:test`](packages/node-test/README.md) and [pytest](python/pytest/README.md).

### Errors and failures

A thrown value fails the trial, unless it is about infrastructure: a timeout, an abort, an HTTP error status from 400 to 599 or a network failure. Then the trial ends in `error`, which pass rates leave out, so an outage never lowers a pass rate.

- Your own client may throw a plain `Error('HTTP 502')`, which is a `fail`. Throw `infrastructureError(message, { cause })` instead.
- `errorRetries` retries only `error` trials.
- The rule holds for the task, the scorers, the set checks and the test body. The [guide](docs/guide.md#errors-and-failures) has the details.

### The definition form

An eval can also be data: an `EvalDefinition`, for a script and a test that run one eval (`runEval` with `concurrency` over a model matrix, or `calibrate`). The [guide](docs/guide.md#the-definition-form-when-a-script-shares-the-eval) shows one definition in Vitest (`evalSuite`) and in a script (`runEval`), with the same record.

### Scorers and judges

Use `expect` or a deterministic scorer of [`@trialkit/scorers`](packages/scorers/README.md) for a class, a field or a number, and a judge of [`@trialkit/judge`](packages/judge/README.md) for free text. In a test, `await score(scorer, output, expected?)` runs either kind; in a definition, both go in `scorers`.

- A scorer has a `name`, a `version` that you change when its logic changes, and a `score` function. A trial passes when every scorer passes.
- A judge calls its model through [`@trialkit/model-openai`](packages/model-openai/README.md) or [`@trialkit/model-ai-sdk`](packages/model-ai-sdk/README.md). It records the template, a hash of the prompt and the model with each score, and an unreadable reply ends the trial in `error`.
- Before you trust a judge, run `calibrate(judge, labeled)` on outputs that people labeled. It reports the agreement and Cohen's kappa.

### Record and replay model calls

[`@trialkit/replay`](packages/replay/README.md) runs a whole eval with no model call: `recordingFetch` records the HTTP replies of one real run into a cassette, and `replayFetch` answers from the cassette. Give either one to the `fetch` option of your SDK client, so the request builder, the SDK and the parser still run:

```ts
import { replayFetch } from '@trialkit/replay';
import { loadCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';
const client = new OpenAI({ apiKey: 'replay', fetch: replayFetch(loadCassette('cassette.json')) });
```

- A changed prompt, model or rubric gets HTTP 404, so the trial ends in `error` and never passes by accident.
- Label a replayed run (`labels: { model: 'replay:<model>' }`), so a report never mixes it with a real run.
- [`examples/minimal/openrouter.ts`](examples/minimal/openrouter.ts) switches between replay (the default), live calls and a new recording.

### Other reporters

The JSON Lines file is the canonical record. Other reporters send the same events to other tools: `junitFile` ([JUnit XML](packages/report-junit/README.md)), `otelReporter` ([OpenTelemetry](packages/report-otel/README.md)) and `mlflowReporter` ([MLflow](packages/report-mlflow/README.md)). Give them to the `reporters` option of `describeEval`, `evalSuite` or `runEval`.

- `mlflowReporter` works with open-source MLflow and Databricks. When your task makes MLflow traces, it adds each score to its trace as an assessment.
- `otelReporter` uses the tracer provider that your app registered. It never registers one.
