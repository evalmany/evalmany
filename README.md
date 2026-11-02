# trialkit

**LLM evals that tell noise from a regression, and an outage from a wrong answer.**

trialkit turns each eval case into a test in Vitest, Jest, `node:test` or pytest. It runs each case as repeated trials, decides a verdict by a rule, and keeps outages out of the pass rates. Each run is a JSON Lines file, so the history and the pull request gate need no hosted service.

> Pre-release: nothing is on npm or PyPI yet. The install commands work after the first release.

```sh
npm install --save-dev @trialkit/core @trialkit/vitest @trialkit/judge
```

```ts
// classify.eval.test.ts
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { client } from './openrouter.ts'; // an OpenAI client for OpenRouter
import { type Classification, classify } from './src/classify.ts'; // the app's code

const TASK_MODEL = 'z-ai/glm-5.3-flash';
const JUDGE_MODEL = 'anthropic/claude-haiku-5.5';

// A free-text summary needs a reader, so a second model grades it.
const summary = rubricJudge({
  name: 'summary',
  model: openaiModel({ client, model: JUDGE_MODEL }),
  rubric:
    'One sentence. States the problem of the customer. Invents no fact: it adds nothing that the ticket does not say.',
  output: (classification: Classification) => classification.summary,
  temperature: 0,
});

describeEval(
  'classify',
  {
    task: (ticket: string, { signal }) => classify(client, TASK_MODEL, ticket, signal),
    trials: 3,
    verdict: 'majority',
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

Each `it` is one case, and its body runs as up to three trials. `run` calls your app, `expect` checks the category, and `score` asks the judge about the summary. This is the eval of [`examples/minimal`](examples/minimal). There, `pnpm test` replays recorded model calls, and the verbose reporter of Vitest prints the trial counts:

```text
 ✓ classify.eval.test.ts > classify > double-charge 12ms

   ❯ trials
     ↳ 2/2 trials passed

 ✓ classify.eval.test.ts > classify > crash 3ms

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

A case stops as soon as its verdict is certain. Two passes decide a majority of three, so a steady case shows `2/2`. A flaky case that passed 2 of 3 trials shows `2/3`. A failed case lists the failed assertion of each trial.

## Why trialkit

- **Verdicts from trials.** A model can answer one input in different ways. `trials` and `verdict` run a case up to n times and decide it by a rule: `'all'`, `'majority'` or `{ atLeast: k }`. Trials that cannot change the verdict do not run. A task that calls `ctx.skip` ends its case in `skip` only while the verdict is open: a decided verdict stays.
- **A 503 is not a wrong answer.** A timeout, an HTTP error status, a network failure, a failed judge call or an unreadable judge reply ends the trial in `error`. Pass rates leave `error` trials out. A failed assertion fails the trial, and so does any other throw, such as a `JSON.parse` error on the model's reply.
- **A gate that knows noise.** `trialkit compare --fail-on-regression` fails a pull request when a case tagged `regression` flips or a set check gets worse. It also fails when a case that had a verdict now ends in `error`. A fall of the trial pass rate fails it when the whole 95% interval of the change is below 0. On its own, the flip of an untagged case does not fail it.

## Compare with other tools

|                                                   | trialkit                                              | vitest-evals    | promptfoo                           | evalite                 | LangSmith tests      | Braintrust                        | DeepEval                    |
| ------------------------------------------------- | ----------------------------------------------------- | --------------- | ----------------------------------- | ----------------------- | -------------------- | --------------------------------- | --------------------------- |
| Runs in your test runner                          | ✓                                                     | ✓               | own CLI; assertions in Jest, Vitest | ✗ own CLI               | ✓                    | ✓                                 | ✓, own CLI advised          |
| Runners and major versions                        | Vitest 4, 5 · Jest 29, 30 · `node:test` · pytest 8, 9 | Vitest 4 only   | own CLI                             | own CLI on Vitest 4     | Vitest, Jest, pytest | Vitest, pytest                    | pytest · Vitest ≥ 1         |
| Repeated trials with a verdict rule               | ✓                                                     | ✗               | `--repeat`, no rule                 | `trialCount`, no rule   | ✗                    | `trialCount` in `Eval()`, no rule | `-r` (Python only), no rule |
| Outages kept apart from wrong answers, judges too | ✓                                                     | ✗               | provider errors only                | ✗                       | ✗                    | `Eval()`: every throw is an error | judge errors, opt-in        |
| Noise-aware pull request gate                     | ✓                                                     | pass-rate floor | pass-rate floor                     | score floor             | ✗                    | PR comment, custom reporter       | manual `flaky` marks        |
| Local history and report, no service              | ✓ JSON Lines, static HTML                             | ✓ local viewer  | ✓ local viewer                      | ✓ local UI, HTML export | ✗                    | ✗                                 | run files only              |
| Runtime dependencies (npm)                        | 0                                                     | 2               | 76                                  | 13                      | 1                    | 28                                | 20                          |
| TypeScript and Python in one record               | ✓                                                     | ✗               | ✓ YAML evals                        | ✗                       | ✓ on LangSmith       | ✓ on Braintrust                   | ✓ on Confident AI           |
| Hosted UI                                         | ✗                                                     | ✗               | ✓                                   | ✗                       | ✓                    | ✓                                 | ✓                           |

Sources, checked on 2026-11-01: the npm registry (vitest-evals 0.17.0, promptfoo 0.125.1, evalite 0.19.0, langsmith 0.11.7, braintrust 3.42.0, deepeval 0.9.24), and the docs of [vitest-evals](https://github.com/getsentry/vitest-evals), promptfoo ([CLI](https://www.promptfoo.dev/docs/usage/command-line/), [graders](https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/llm-rubric/)), [evalite](https://www.evalite.dev/guides/cli/), [LangSmith](https://docs.langchain.com/langsmith/vitest-jest), Braintrust ([trials](https://docs.braintrust.dev/evaluate/advanced-evaluations), [errors](https://docs.braintrust.dev/sdks/typescript/versions/3.42.0#defaulterrorscorehandler), [CI](https://docs.braintrust.dev/evaluate/run-in-ci)) and DeepEval ([flags](https://deepeval.com/docs/evaluation-flags-and-configs), [CI](https://deepeval.com/docs/evaluation-unit-testing-in-ci-cd)). Runtime dependencies are the `dependencies` of each npm package. ✗ means no, or not in the docs. LangSmith and Braintrust name no runner major versions.

Pick another tool when you want a hosted UI (LangSmith, Braintrust), YAML configs or red teaming (promptfoo), or many prebuilt RAG metrics (DeepEval).

## Start here

- [`examples/minimal`](examples/minimal): the eval above. `pnpm test` replays its recording with no key and no network. `TRIALKIT_LIVE=1` with `OPENROUTER_API_KEY` calls the real models.
- [`examples/compare-models`](examples/compare-models): one eval on two similarly priced models, and a test of a model router (`typesafe/jev-router`) against a fixed model. Each has a history of runs and a report.
- [`examples/config-from-db`](examples/config-from-db): gate a config that lives in a database. `pnpm promote candidate` runs the eval on production and on a candidate, and `trialkit compare` decides.
- [Guide](docs/guide.md): unit tests, component evals, black-box evals, judges, trial policies, record and replay, and CI.
- [`examples/support-triage`](examples/support-triage): the whole guide in one app, with three models, a black-box eval of an HTTP service, a calibrated judge and a history of runs.
- [Migrating](docs/migrating.md) from OpenAI Evals (it shuts down on 2026-11-30), vitest-evals, promptfoo or a hand-written judge.
- [Python and pytest](python/pytest/README.md) · [Design](docs/design.md) · [Contributing](CONTRIBUTING.md)

## Write evals in your test runner

`describeEval(name, options, (it) => { ... })` has the same shape in the three TypeScript adapters, and `describe_eval` is its pytest twin. You keep the assertions and the name filter of your runner:

| Runner        | Package               | Assert with                                   | Run one case                            |
| ------------- | --------------------- | --------------------------------------------- | --------------------------------------- |
| Vitest 4 or 5 | `@trialkit/vitest`    | `expect` from `vitest`                        | `vitest run -t crash`                   |
| Jest 29 or 30 | `@trialkit/jest`      | `expect` from `@jest/globals`, or the globals | `jest -t crash`                         |
| `node:test`   | `@trialkit/node-test` | `node:assert`                                 | `node --test --test-name-pattern=crash` |
| pytest 8 or 9 | `pytest-trialkit`     | `assert`                                      | `pytest -k crash`                       |

- `it(name, marks, body)` gives a case `tags`, `metadata`, `skip` or `xfail`. `skip` and `xfail` are reasons, so each is a non-empty string: `false` or `''` would hide a failure, and the declaration throws. `it.for(rows)(name, body)` declares one case for each row.
- Eval tests have no runner timeout. `trialTimeoutMs` limits each trial (default: 2 minutes).
- Each adapter README lists every option with its default, and the runner features that do not combine with trials: [Vitest](packages/vitest/README.md), [Jest](packages/jest/README.md), [`node:test`](packages/node-test/README.md) and [pytest](python/pytest/README.md).

## Write evals in pytest

[`pytest-trialkit`](python/pytest/README.md) brings the same test form to pytest 8 and 9, on Python 3.11 or later. `describe_eval` marks a module, each test function in it is one case, and the fixture `run` calls your app:

```sh
pip install pytest-trialkit   # also installs trialkit-core
```

```python
# test_classify.py
from trialkit.pytest import describe_eval, eval_case

from app.classify import classify  # your app's own function: (ticket) -> category

pytestmark = describe_eval(
    "classify",
    task=classify,
    trials=3,
    verdict="majority",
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

- A Python run writes the same JSON Lines events as a TypeScript run, so `trialkit report` and `trialkit compare` read both. Both languages write numbers and hash a dataset the same way. The CLI needs Node.js 22.12 or later.
- The fixture `score` runs a scorer. The options are those of TypeScript in `snake_case` (`error_retries`, `trial_timeout_ms`).
- Python has no built-in scorers, judges or model adapters yet. Write a scorer as a function with `@scorer` (see [`trialkit-core`](python/core/README.md)).
- [`trialkit-report-mlflow`](python/report-mlflow/README.md) sends runs to MLflow.

## Score with code or with a judge

Use `expect` or a deterministic scorer of [`@trialkit/scorers`](packages/scorers/README.md) for a class, a field or a number. Use a judge of [`@trialkit/judge`](packages/judge/README.md) for free text. In a test, `await score(scorer, output, expected?)` runs either kind. In a definition, both go in `scorers`.

- A scorer has a `name`, a `version` that you change when its logic changes, and a `score` function. A trial passes when every scorer passes.
- A judge calls its model through `openaiModel` (the OpenAI SDK 6 or 7) or `aiSdkModel` (the AI SDK 6 or 7). It records the template, a hash of the prompt and the model with each score.
- Before you trust a judge, run `calibrate(judge, labeled)` on outputs that people labeled. It reports the agreement and Cohen's kappa.

## Keep outages out of pass rates

A thrown value ends the trial in `error` only when it is about infrastructure. That means a timeout, an abort, an HTTP error status from 400 to 599, or a network failure. Any other throw fails the trial.

- Your own client may throw a plain `Error('HTTP 502')`, which counts as a `fail`. Throw `infrastructureError(message, { cause })` instead.
- `errorRetries` retries `error` trials only.
- The rule holds for the task, the scorers, the set checks and the test body. The [guide](docs/guide.md#errors-and-failures) has the details.

## Run evals in CI without model calls

[`@trialkit/replay`](packages/replay/README.md) records the HTTP replies of one real run into a cassette (`recordingFetch`), and answers from the cassette later (`replayFetch`). Give either one to the `fetch` option of your SDK client, so the request builder, the SDK and the parser still run:

```ts
import { replayFetch } from '@trialkit/replay';
import { loadCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';
const client = new OpenAI({ apiKey: 'replay', fetch: replayFetch(loadCassette('cassette.json')) });
```

- A changed prompt, model or rubric gets HTTP 404. The trial ends in `error`, so it never passes by accident.
- Label a replayed run (`labels: { model: 'replay:<model>' }`), so that a report never mixes it with a real run.
- [`examples/minimal/openrouter.ts`](examples/minimal/openrouter.ts) switches between replay (the default), live calls and a new recording.

## Track results over time

Each run writes one JSON Lines file to `eval-results/`. [Keep the files](packages/cli/README.md#keep-the-history) in a Git branch, a bucket or CI artifacts. Label the runs with `model` and `prompt`, and build a trend report with [`trialkit`](packages/cli/README.md):

```sh
pnpm exec trialkit report eval-history --by model,prompt                      # trialkit-report.html
pnpm exec trialkit report eval-history --by model                             # one line per model; prompt changes marked on it
pnpm exec trialkit report eval-history --by model --format markdown --last 10 # job summary
```

- The report shows the trial pass rate of each run with 95% intervals. It also has histograms of case pass rates and of scores, and the cases that flipped.
- The start time of a run opens a page with its cases and trials: the inputs, the outputs, the scores with their reasons, and the errors.
- Give each run its `config`, the settings that it tested, and `--by config` groups the runs by config. [Gate a config change](docs/guide.md#gate-a-config-change) compares a candidate config with production.
- [History and reports](docs/guide.md#history-and-reports) shows reports of this repository's own history, as Markdown and as live HTML. The docs site builds them with `trialkit report`, so they are not screenshots.
- [`.github/workflows/evals.yml`](.github/workflows/evals.yml) keeps such a history on an `eval-history` branch. A person starts it, and it runs the example eval on real models.

## Gate pull requests on regressions

`trialkit compare <base> <head>` compares the results of a pull request with those of your main branch. It shows the cases and the set checks that changed outcome, and the change of the pass rates with 95% intervals.

```sh
pnpm exec trialkit compare eval-history eval-results # text, for the terminal
```

This CI step fails on a regression, and it still posts the comparison to the pull request:

```yaml
- run: pnpm exec trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
- if: always() && hashFiles('comparison.md') != ''
  run: gh pr comment "$PR_NUMBER" --body-file comparison.md
  env:
    GH_TOKEN: ${{ github.token }}
    PR_NUMBER: ${{ github.event.pull_request.number }}
```

- `--fail-on-regression` fails for the regressions that [Why trialkit](#why-trialkit) lists, and for a head run that stopped early. [The regression rule](packages/cli/README.md#the-regression-rule) has the details.
- Any other case that goes from `pass` to `fail` shows as `flipped`, and it does not fail the gate. Take 20 cases that each pass a trial 90% of the time, with a majority of 3: a gate on every flip fails about 42% of the comparisons of an unchanged prompt.
- The command pairs the runs by their `model` label. The [`trialkit` README](packages/cli/README.md#compare) has the options, the warnings and the exit codes.

## Share one eval between a test and a script

An eval can also be data: an `EvalDefinition`. Use it when a script and a test run one eval, for example `runEval` with `concurrency` over a model matrix, or `calibrate`. The [guide](docs/guide.md#the-definition-form-when-a-script-shares-the-eval) runs one definition in Vitest (`evalSuite`) and in a script (`runEval`), with the same record.

## Send results to JUnit, OpenTelemetry or MLflow

The JSON Lines file is the canonical record. Other reporters send the same events to other tools: `junitFile` ([JUnit XML](packages/report-junit/README.md)), `otelReporter` ([OpenTelemetry](packages/report-otel/README.md)) and `mlflowReporter` ([MLflow](packages/report-mlflow/README.md)). Give them to the `reporters` option of `describeEval`, `evalSuite` or `runEval`. In a suite, that option replaces the default file, so keep `jsonlFile({ dir: 'eval-results' })` in the list.

- `mlflowReporter` works with open-source MLflow and Databricks. When your task makes MLflow traces, it adds each score to its trace as an assessment.
- `loadPrompt` of `@trialkit/report-mlflow` reads a version of a prompt from the MLflow Prompt Registry, for the `config` of a run.
- `otelReporter` uses the tracer provider that your app registered. It never registers one.

## Packages

| Package                                                       | Contents                                                                |
| ------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [`@trialkit/core`](packages/core/README.md)                   | `runEval`, trial policies, statistics and reporters                     |
| [`@trialkit/vitest`](packages/vitest/README.md)               | The Vitest 4 and 5 adapter                                              |
| [`@trialkit/jest`](packages/jest/README.md)                   | The Jest 29 and 30 adapter                                              |
| [`@trialkit/node-test`](packages/node-test/README.md)         | The `node:test` adapter                                                 |
| [`@trialkit/scorers`](packages/scorers/README.md)             | Deterministic scorers, such as exact match, regex and schema validation |
| [`@trialkit/judge`](packages/judge/README.md)                 | Judges, `calibrate`, and model clients for `openai` and the AI SDK      |
| [`@trialkit/replay`](packages/replay/README.md)               | Record and replay the HTTP calls of an eval                             |
| [`@trialkit/report-junit`](packages/report-junit/README.md)   | A JUnit XML reporter                                                    |
| [`@trialkit/report-otel`](packages/report-otel/README.md)     | An OpenTelemetry reporter                                               |
| [`@trialkit/report-mlflow`](packages/report-mlflow/README.md) | An MLflow reporter and uploader                                         |
| [`trialkit`](packages/cli/README.md)                          | The `trialkit report` and `trialkit compare` commands                   |
| [`trialkit-core`](python/core/README.md)                      | The Python twin of `@trialkit/core`                                     |
| [`pytest-trialkit`](python/pytest/README.md)                  | The pytest 8 and 9 adapter                                              |
| [`trialkit-report-mlflow`](python/report-mlflow/README.md)    | The Python twin of `@trialkit/report-mlflow`                            |
