# Guide: unit tests, component evals and black-box evals

How to write, run and gate evals with trialkit. Install and versions: [Requirements](../README.md#requirements-and-install).

Start with one production call and one fact:

```ts
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

// Your app's own function. This stub keeps the example runnable: call your model here.
const classify = (ticket: string): string => (/charge|refund/i.test(ticket) ? 'billing' : 'other');

describeEval(
  'classify',
  {
    task: classify,
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
    labels: { model: 'stub' },
  },
  (it) => {
    it('refund', async ({ run }) => {
      expect(await run('How do I get a refund?')).toBe('billing');
    });
  },
);
```

The same eval in pytest:

```python
import re

from trialkit.pytest import RunFixture, describe_eval


def classify(ticket: str) -> str:  # your app's own function: this stub keeps the example runnable
    return "billing" if re.search(r"charge|refund", ticket, re.IGNORECASE) else "other"


pytestmark = describe_eval(
    "classify",
    task=classify,
    trials=3,
    verdict="majority",
    early_stop=False,
    labels={"model": "stub"},
)


def test_refund(eval_run: RunFixture) -> None:
    assert eval_run("How do I get a refund?") == "billing"
```

- Use deterministic scorers first. Add a calibrated judge only for a rule that code cannot decide.
- Record real replies once; replay them in required CI.

[`examples/minimal`](../examples/minimal) is a complete small eval and [`examples/support-triage`](../examples/support-triage) has all three levels. [migrating.md](migrating.md) covers a move from another tool; [design.md](design.md) says why trialkit works this way.

A first pull-request gate, in order:

1. [Level 2: a component eval](#level-2-a-component-eval): your function as the `task`, one test for each case.
2. [Errors and failures](#errors-and-failures), [trial policies](#trial-policies) and [time limits](#time-limits): what ends a trial, and what decides a case.
3. [Scorers](#scorers-deterministic-first), then [judges](#judges-for-free-text-with-a-calibration) for free text only.
4. [Set checks](#set-checks-and-thresholds): requirements on the whole run.
5. [History and reports](#history-and-reports), then [Gate a pull request](#gate-a-pull-request): compare each pull request with its base.

[Advanced](#advanced) has cases from files, a database or a model, agent sessions and black-box evals.

## The levels

Use this table to pick the smallest test that can answer the question.

|          | Unit test                    | Component eval                        | Black-box eval                    |
| -------- | ---------------------------- | ------------------------------------- | --------------------------------- |
| Calls    | Code around a model call     | One production step                   | Product's public interface        |
| Model    | Fake                         | Real                                  | Real                              |
| Other IO | Fake                         | Fake or absent                        | Test environment                  |
| Answers  | Does code handle this reply? | Does this step work for these inputs? | Does the product work end to end? |
| Runs     | Every PR                     | Changed import graph and on demand    | Schedule and on demand            |
| Cost     | None                         | One step's calls                      | Full pipeline                     |

## Level 1: a unit test

Use a unit test when code around a model call (parsing, retries, fallbacks, caching, error handling) must handle known replies without a network call.

- Give the app's real SDK client a fake `fetch`. Test the request, the returned value and the thrown error; do not assert on live model text.
- Block the network, so that an accidental call fails at once. Keep a strict parser in production and test its bad replies.

[`examples/support-triage/test`](../examples/support-triage/test) has the fake client and the network guard.

## Level 2: a component eval

Use a component eval when a prompt or model change affects one production step.

```ts
import { exact } from '@trialkit/scorers';
import { describeEval } from '@trialkit/vitest';
import { triageTicket } from '../src/triage.ts';

const MODEL = 'z-ai/glm-5.3-flash';

const category = exact({
  name: 'category',
  output: (value: { category: string }) => value.category,
});

describeEval(
  'support-triage',
  {
    task: async (ticket: string, ctx) => {
      const { triage, usage } = await triageTicket(ticket, {
        client, // the app's OpenAI client, which points at OpenRouter
        model: MODEL,
        signal: ctx.signal,
      });
      ctx.addUsage(usage);
      return triage;
    },
    trials: 3,
    verdict: 'majority',
    earlyStop: false,
    labels: { model: MODEL },
  },
  (it) => {
    it.for([{ id: 'double-charge', input: 'I was charged twice.', expected: 'billing' }])(
      '$id',
      async ({ input, expected }, { run, score }) => {
        await score(category, await run(input), expected);
      },
    );
  },
);
```

- Call the production function. Pass `ctx.signal` to its model call and send its usage to `ctx.addUsage`, so that cancellation, token budgets and reports work.
- `run(input)` calls `task` for one trial; `score(scorer, output, expected?)` records a score. TypeScript infers both from `task` and the scorer: write no generic argument.
- `it(name, marks, body)` declares one case, with the marks `tags`, `metadata`, `skip` and `xfail`; `it.for(rows)` declares a table. Mark held-out cases and cases that the prompt quotes in `metadata`.
- A failed `expect` or score fails the trial. A body can catch a task error to assert a refusal, but it owns the verdict and can pass if it swallows an infrastructure error: rethrow it with `if (isInfrastructureError(error)) throw error`. A scorer's infrastructure error and misuse still end the trial in `error` when caught.
- A task that calls an HTTP API by hand must throw `infrastructureError(message)` for a reply that is not 2xx: a plain `Error` is a `fail`, and it lowers the pass rate on every outage. See [Errors and failures](#errors-and-failures).
- `trials`, `verdict` and `earlyStop` decide each case ([Trial policies](#trial-policies)). `labels: { model }` names the series that [reports and `compare`](#history-and-reports) group by.

This is the test form: the cases live in the runner's test file. The [Vitest adapter](../packages/vitest/README.md) and the [core reference](../packages/core/README.md) list the options and defaults. The Jest and `node:test` adapters have the same test form.

### The definition form: when a script shares the eval

Use a definition when a test, a script or calibration must share the same dataset and scoring rules.

```ts
// evaluation.ts
import { defineEval } from '@trialkit/core';
import { exact } from '@trialkit/scorers';

// Your app's own function. This stub keeps the example runnable: call your model here.
const classify = (ticket: string): string => (/charge|refund/i.test(ticket) ? 'billing' : 'other');

export const evaluation = defineEval({
  name: 'classify',
  dataset: { cases: [{ id: 'refund', input: 'How do I get a refund?', expected: 'billing' }] },
  task: classify,
  scorers: [exact()],
  trials: 3,
  verdict: 'majority',
  earlyStop: false,
});
```

A test file declares it with `evalSuite`. The `model` label names the series that `compare` pairs runs by:

```ts
import { evalSuite } from '@trialkit/vitest';
import { evaluation } from './evaluation.ts';

evalSuite(evaluation, { concurrency: 4, trialTimeoutMs: 60_000, labels: { model: 'stub' } });
```

- `defineEval` is data and functions; importing it runs nothing. `evalSuite` makes one test per case and, when the definition has `checks`, a final `set checks` test; it runs `concurrency` cases at once. The test form runs cases in order.
- `runEval` runs the same definition outside a test runner. It has no default file reporter: give a script one, such as `jsonlFile({ dir: 'eval-results' })`.

## Errors and failures

Use this rule whenever a task, scorer, set check or test body throws. A `fail` lowers the pass rate. An `error` stays out of the pass rate, may use `errorRetries`, and fails `trialkit compare` separately from quality regressions.

### The rule

Infrastructure is `error`; every other throw is `fail` with its message as the reason.

| Throw                                                    | Outcome |
| -------------------------------------------------------- | ------- |
| Reply parser `SyntaxError`, assertion or app `TypeError` | `fail`  |
| SDK HTTP 400–599, timeout or network error               | `error` |
| `TypeError: fetch failed` or missing replay (404)        | `error` |
| `infrastructureError('POST /triage: HTTP 502')`          | `error` |

- Core also looks inside wrapped errors. [The spec](../spec/errors.md#error-classification) has the complete rule for both languages.
- A plain `Error('HTTP 502')` is a `fail`. Mark your own infrastructure failure with `infrastructureError(message, { cause })`, as the [black-box eval](#level-3-a-black-box-eval) does.
- In a component eval, a parser rejects the model's bad answer, so it fails. In a black-box eval, a malformed response from the service is infrastructure: mark it as an error. Misuse of trialkit is always an `error`.

## Trial policies

Use a trial policy when output can vary between otherwise identical calls.

- Four fields set the policy, at the top level of `defineEval` or `describeEval` (there is no `policy` key): `trials`, `verdict`, `earlyStop` and `errorRetries`. The [core reference](../packages/core/README.md#trialpolicy) has the defaults and the validation rules.
- `verdict` is `'all'`, `'majority'` or `{ atLeast: n }`, counted over `trials`. `earlyStop` stops when the remaining trials cannot change the verdict. `errorRetries` adds trials for infrastructure errors only; errors never count toward `trials`.
- `ctx.skip(reason)` is not a trial. Before a verdict it skips the case; after a verdict it keeps the verdict. Its tokens still count toward a token budget.
- A case that needs another bar gets its own eval with a distinct name, not a per-case policy: `describeEval('support-triage-strict', { task, trials: 20, verdict: { atLeast: 16 } }, declare)`. Each eval is its own run and report series. To compare runs, use the same `trials` and `earlyStop: false`: early stop biases multi-trial rates.
- pass@k (at least one of k trials passes) and pass^k (all k pass) come from the trials that a run recorded: `npx trialkit report <dir> --k 1,3` and `npx trialkit compare <base> <head> --k 1,3` show them for each case and in total. They need fixed trials: with `earlyStop` on and `trials` above 1 the CLI prints "not computed" instead of a number, because where a case stops depends on its outcomes. They are not a gate. To gate at k = `trials`, use the verdict: `verdict: 'all'` is pass^k and `verdict: { atLeast: 1 }` is pass@k. The [CLI reference](../packages/cli/README.md) has the output, and the estimators are `passAtK` and `passHatK` of `@trialkit/core` (`pass_at_k`, `pass_hat_k` in Python).

### What a majority verdict tells you

Use majority for a smoke signal, not as a rate measurement.

| True pass rate | Majority of 3 | Majority of 5 |
| -------------- | ------------- | ------------- |
| 50%            | 50%           | 50%           |
| 60%            | 65%           | 68%           |
| 70%            | 78%           | 84%           |
| 80%            | 90%           | 94%           |
| 90%            | 97%           | 99%           |

At a true 70% pass rate, majority-of-three passes 78% of runs. Compare fixed trial pass rates with intervals; one trial is not a gate for a nondeterministic task.

## Time limits

Use these options when a model call is slow or can hang. You do not need to change the runner's config.

```ts
import { describeEval } from '@trialkit/vitest';

describeEval('triage', { task, trials: 5, trialTimeoutMs: 30_000, runTimeoutMs: 600_000 }, (it) => {
  it('refund', async ({ run }) => {
    await run('How do I get a refund?');
  });
});
```

- The adapter turns off the runner's own timeout for the eval's tests and closing hook only; other tests keep theirs. A `timeout` mark that you put on a pytest eval stays in force. Each adapter README gives its mechanism.
- `trialTimeoutMs` limits each trial; a trial that runs over ends in `error`, not `fail`. `runTimeoutMs` limits the whole eval. `errorRetries` and `maxErrors` limit retries and outage loops. Python uses `trial_timeout_ms` and `run_timeout_ms`. The defaults are in the [run options](../packages/core/README.md#running-and-options).
- On Node.js 22, `--test-timeout` also applies to each test file, and the adapter cannot change that. Leave the flag out or use a large value ([node:test adapter](../packages/node-test/README.md)).

## Scorers: deterministic first

Use a deterministic scorer when code can decide the rule.

| Output                      | Scorer                                            |
| --------------------------- | ------------------------------------------------- |
| Class, id or field          | `exact`                                           |
| Number with tolerance       | `numeric`                                         |
| Date, id or code            | `regex` or `exact`                                |
| Required phrase or citation | `includes`                                        |
| List                        | `setMatch`                                        |
| Near match of short text    | `editDistance`                                    |
| Agent calls                 | `toolCalls`, `toolPolicy` or `loopCheck`          |
| JSON shape                  | `schema` with the app's Standard Schema validator |

```ts
import type { Scorer } from '@trialkit/core';

const maxWords: Scorer<string, { summary: string }> = {
  name: 'summary-words',
  version: '1',
  score: ({ output }) => {
    const count = output.summary.trim().split(/\s+/).length;
    return { value: count <= 12 ? 1 : 0, pass: count <= 12, reason: `${count} words` };
  },
};
```

- A scorer has a unique `name`, `version` and `score`. Change the version when its logic changes, so comparison does not mix measurements.
- In a test form, use `await score(scorer, output, expected?)`. The optional `toPass` matcher needs `await` too: never discard its promise.

The [scorers reference](../packages/scorers/README.md) lists every scorer, option and default. For a whole-string pattern, an exact match without surrounding whitespace, or a JSON check, see the recipes for [TypeScript](../packages/scorers/README.md#whole-string-and-json-checks) and [Python](../python/scorers/README.md#whole-string-and-json-checks).

## Judges for free text, with a calibration

Use a judge only when deterministic checks cannot decide whether output meets a free-text rule.

```ts
import { fromFunction } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';

// A fake model for a test with no network. It reads the prompt that the judge sends, so it can fail.
const model = fromFunction('fake:judge', (request) => {
  const prompt = request.messages.find((message) => message.role === 'user')?.content ?? '';
  const pass = /<output>[^<]*charged/i.test(prompt);
  const reason = pass ? 'Names the charge.' : 'Does not name the charge.';
  return { text: JSON.stringify({ reason, pass }), model: 'fake-1' };
});

export const summary = rubricJudge({
  name: 'summary',
  model,
  rubric: 'The summary names the charge that the customer disputes.',
  output: (triage: { summary: string }) => triage.summary,
});
```

- A real model replaces the fake: `openaiModel({ client, model })` from `@trialkit/judge/openai` wraps the app's OpenAI-compatible client.
- Use it like any scorer: `await score(summary, triage)` in a test, or in the `scorers` of a definition. The judge sees the case input and the picked output. It sees `expected` only when it is a string or the `expected` picker returns a string.
- Strict reply parsing, a failed model call and an unreadable reply are `error`; `errorRetries` retries them. Core caches no task or judge response, and sends no `temperature` unless you set it.
- Each score records the template, the hash of the system prompt and the judge model. Do not edit a released template. Where you can, use another model family than the model under test.

The [judge reference](../packages/judge/README.md) documents rubric, classifier and trajectory judges, model clients, templates and defaults.

### Compare two responses

Use `pairwiseJudge` to ask which of two responses to one request is better: a new prompt against the current one, or a candidate against a reference answer.

```ts
import { pairwiseJudge } from '@trialkit/judge';

export const preference = pairwiseJudge({
  model,
  rubric: 'Prefer the response that answers the question correctly and briefly.',
});
```

- Score it with `await score(preference, { request, baseline, candidate })`. The judge asks twice, with each response first once; when the two answers disagree, the result is a `tie`, and `data.orderConsistent` is `false`.
- The score is 1 when the candidate wins, 0.5 for a tie and 0 when the baseline wins. By default a tie passes, including an order-flip tie; `passLabel` (`pass_label` in Python) changes the rule. A judge that always prefers one position gives only passing ties, inflating trial pass rates. Calibrate it on labeled pairs and read `orderConsistent`. The CLI's separate not-worse rate excludes recorded order flips.

### Calibrate before you trust a judge

Use calibration before a judge affects an engineering decision.

```ts
import { calibrate } from '@trialkit/judge';
import { expect } from 'vitest';
import { summary } from './judges.ts';

const labeledOutputs = [
  {
    evalCase: { id: 'double-charge', input: 'I was charged twice.' },
    output: { summary: 'Charged twice.' },
    label: true,
  },
];

const report = await calibrate(summary, labeledOutputs);
expect(report.errors).toEqual([]);
expect(report.agreementInterval.low).toBeGreaterThanOrEqual(0.7);
expect(report.kappaInterval.low).toBeGreaterThanOrEqual(0.4);
```

- Labels are human decisions: a boolean for a rubric judge, a string for a classifier. They are not case `expected` values.
- Read agreement with Cohen's kappa: a judge that always passes can agree often and still have kappa 0. Read `agreementInterval`, the 95% interval of `agreement`, next to it: 6 of 6 agree gives 0.61 to 1, so a small set cannot show 100%. A gate on its `low` bound fails when few cases ran, and when every case errored: a judge that agrees on every case needs 9 of them for 0.7 and 35 for 0.9. Gate on `kappaInterval.low` too: an always-pass judge on labels that are 19 of 20 passes has an agreement interval from 0.76, but kappa 0 and a kappa interval that starts below 0.
- `report.judge` records the `template`, `model`, `promptHash`, `settingsHash` and `promptSource` of the judge. Compare it with `data.judge` of the scores of your eval to check that they came from the calibrated configuration. `calibrate` rejects verdicts that come from more than one judge.
- Label real outputs with the judge hidden, include boundary cases, reserve a holdout set and calibrate again after a rubric, template or judge-model change.
- `calibrate(judge, labeled, { repeats: 3 })` scores each output three times and adds `report.stability`: the share of outputs whose verdicts were all the same, with a 95% interval, and the cases that flipped. Agreement still uses the first call. A judge that flips on the same output makes a trial verdict noisy before the task is.

Use recorded judge replies in CI. The [judge reference](../packages/judge/README.md#calibrate) explains calibration reports and classifier labels.

### Optional metric recipes

Use a built-in metric when code cannot decide entailment, relevance, observed completion or a conversational obligation. The metric fixes the prompt and you supply typed evidence. These are trialkit definitions, not DeepEval-compatible numbers.

```ts
import { metricJudge } from '@trialkit/judge';
import { faithfulnessV1 } from '@trialkit/judge/metrics';

export const faithful = metricJudge(faithfulnessV1, { model });
```

- Give the evidence as the second argument of `score` (`await score(faithful, { request, answer, sources })`), or build it from the case and the output with `evidence` in a definition. Python: `metric_judge(faithfulness_v1, model=model)`, with `faithfulness_v1` from `trialkit.judge.metrics`.
- Refusal and escalation labels describe behavior, so their judges require `passLabel` or a per-case `expectedLabels` picker (`pass_label` or `expected_labels` in Python). Clarification also identifies needless questions; request resolution grades the whole conversation. For scope adherence, use `topicAdherenceV1` with a scope rubric and the reply's target.
- The [judge reference](../packages/judge/README.md#metric-judges) lists every metric with its evidence fields and rules; the [template contract](../spec/judge-templates/README.md) defines the prompts.
- Calibrate a metric on your own labeled data before it gates anything. The [person-run example](../examples/metric-recipes/README.md) has the paid calibration commands for both languages; CI runs none.

## Set checks and thresholds

Use a set check when a requirement applies to a slice or to the whole eval.

```ts
import { rate, tag } from '@trialkit/core';

export const checks = [
  rate({ name: 'deterministic regressions', where: tag('regression') }).atLeast(1),
  rate({ name: 'overall', over: 'trials' }).notWorseThan({ passes: 222, n: 240 }),
];
```

- Use `atLeast` for an absolute requirement on deterministic cases. For a sampled baseline, `notWorseThan` fails only when the 95% interval of the change is wholly below zero. A threshold from the baseline's lower bound alone does not account for noise in the new run.
- `over: 'cases'` is the default and suits must-pass slices. A majority verdict can hide trial-rate drift; `over: 'trials'` is more sensitive to that drift. It needs fixed trials: with `trials` above 1 and `earlyStop` on, the run throws a `RangeError` before any trial runs, so set `earlyStop: false`.
- A check over cases that did not run is `skip`, not a pass: a name filter such as `-t` leaves it `skip` with `partial: <k> of <n> cases ran`, and `partialChecks: 'fail'` makes it fail. A check that covers no case is `error`, and a covered case in `error` makes the check `error`.
- A passing check prints no numbers in the runner output; a failing one prints its reason (the counts, the interval and the bar). Read the numbers of a passing check in its `CheckCompleted` event in the run file.

Give `checks` to `describeEval` or the definition. The [core reference](../packages/core/README.md#set-checks) has predicates and result rules.

## CI layout

Use separate jobs when cost or environment changes.

| Job                                | When                             | Model call | Gate           |
| ---------------------------------- | -------------------------------- | ---------- | -------------- |
| Unit tests                         | Every PR                         | No         | Yes            |
| Replayed component evals           | Every PR or changed import graph | No         | Yes            |
| Live component evals               | On demand                        | Yes        | Start optional |
| Shared-environment black-box evals | Schedule and on demand           | Yes        | No             |

- A required job replays recordings with no secret. A person starts paid jobs; give the key only to their eval step, and pin every action by commit SHA.
- Limit the suite with `tokenBudget`, `runTimeoutMs` and `maxErrors` (for example `evalSuite(evaluation, { tokenBudget: 400_000, maxErrors: 5 })`). They stop new work: incomplete cases skip, partial checks follow `partialChecks`, and the closing hook and the compare gate fail the incomplete run.
- Report task and judge usage with `ctx.addUsage`. Label replays `model: 'replay:<model>'`. Import code and datasets so that `vitest run --changed` selects the eval ([`examples/support-triage`](../examples/support-triage/README.md) tests its selection).

The [core run options](../packages/core/README.md#running-and-options) and [CONTRIBUTING.md](../CONTRIBUTING.md) cover limits, usage, CI and secrets. [Gate a pull request](#gate-a-pull-request) shows the compare job.

## Record and replay model replies

Use replay when required CI must exercise the real request builder, SDK and parser without a model call. `recordingFetch` wraps `fetch` and saves each reply to a cassette; `replayFetch` answers from it. `readCassette` and `writeCassette` read and write the file (`@trialkit/replay/node`). The [replay reference](../packages/replay/README.md#example) has the code.

- Give either wrapper to the app client's `fetch` option. A replay matches the recorded request exactly: headers count only when `matchHeaders` names them, and credentials must be redacted.
- A changed prompt, model, rubric or case gets a replay 404. An SDK throws on it, so the trial ends in `error`; with plain `fetch`, check `response.ok` and throw `infrastructureError`. A person records the change. `mode: 'auto'` replays hits and records misses.
- Cassettes hold valid 2xx JSON replies and streams, in call order. Replay tests wiring and scoring, not a new model sample: fix a bad recording and record again; do not edit it or hide it with `xfail`.

Use the same wrapper for task and judge calls. The [replay reference](../packages/replay/README.md) covers cassette matching, redaction, streams and files, and [`examples/replay`](../examples/replay) runs a whole eval offline.

See [what a reviewer sees on a pull request](#what-a-reviewer-sees-on-a-pull-request) for a prompt edit that misses its recording, beside a quality regression and a provider outage.

Python's [`trialkit-replay`](../python/replay/README.md) shares these cassettes. Use `trialkit.replay.httpx2` for the current OpenAI and Anthropic SDKs, or `trialkit.replay.httpx` for older SDKs: give `recording_transport` or `replay_transport` to that technology's client. For `trialkit.judge`, give the stdlib `recording_http` or `replay_http` as `transport`. See the [pytest recipe](../python/pytest/README.md#record-and-replay). A miss or used-up recording is a trial `error`; plain HTTPX callers must call `raise_for_status()`.

## History and reports

Use JSON Lines history when you need trends, a pull-request gate or a comparison between runs.

```sh
npx trialkit report eval-history --by model,prompt --out eval-results/report.html
npx trialkit report eval-history --by model --format markdown
npx trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
```

- Keep one file per run in a branch, bucket or CI artifact. Label runs with `model`: `trialkit compare` pairs runs by eval name and `--by` series (default `model`), and leaves out a case whose input changed. [`examples/compare-models`](../examples/compare-models) compares models this way.
- Tag the cases that must not get worse: `it(name, { tags: ['regression'] }, body)` (Python: `@eval_case(tags=["regression"])`). The gate fails when a tagged case stops passing.
- Reports show run trends with 95% intervals, case consistency, score histograms and flips, and warn when a dataset, policy, scorer version or judge changes. The HTML report holds case inputs and outputs: without `--out`, it lands in the project folder as `trialkit-report.html`, so write it under the ignored `eval-results/`.
- `--fail-on-regression` gates tagged pass-to-fail flips, failed set-check changes and a negative paired case-mean interval for quality. It fails separately for any errored head case or check, coverage below 80% of baseline verdict cases, incomplete head runs and removed gated cases. Untagged flips are shown but do not gate; fixed-trial flips get a per-case Fisher p-value. If either side stops cases early, the paired interval is unavailable; the other rules still gate.

A missing base fails the command unless you pass `--allow-missing-base`, which suits the first run of a history. A head series without a base is `notCompared`, and `compare` exits 1 when nothing compared. See the [CLI reference](../packages/cli/README.md) and [`examples/history`](../examples/history), which gates a pull request. The [comment action](../action/README.md) posts `comparison.md` to the pull request as one comment that each push updates; pin it by commit SHA.

The comparison starts with coverage per eval and in total: compared baseline verdict cases,
changed inputs, removed cases, added cases and uncounted head verdicts. `--min-coverage` sets
the floor (default `0.8`, finite and in `(0, 1]`). Use `--allow-dataset-change` only for deliberate
input changes or removals; the retained cases must meet the floor. It never accepts no compared
cases, lost verdicts, errors, tagged removals or partial runs.

The comment counts failed series and names the causes: quality regression, errors
(infrastructure, misuse or unclassified), coverage and cost. Each error shows its recorded class
and a short first-line message, without stacks or local paths. An outage or replay miss is an
error, not a quality regression. Old histories without `errorClass` stay unclassified.

The rate gate gives each unique case one observation: its head-minus-base trial pass rate.
Its deterministic, approximate 95% paired interval concerns new independent cases from this
dataset, not trial noise on the fixed cases. Repeating six deterministic cases three times still
gives six observations, not 18. Rates show cases and trials together. The
[CLI statistics reference](../packages/cli/README.md#the-regression-rule) gives the Agresti–Min
method, the fractional-rate extension and the correlated-trial simulation's coverage and power.
Pooled pass rates are descriptive; they do not control the rate gate. Text and JSON keep them;
Markdown comments show only the paired rate table.

### Gate a pull request

`npx trialkit init` writes a GitHub workflow with these choices ([what it writes](../packages/cli/README.md#init)). Make the same ones in another CI system:

- **Base.** `compare` needs runs of the base commit. Replay its evals in the same job, from its own recordings: no key and no stored history. Or keep past runs in a branch or an artifact, and name that folder as the base. The first run has no base: `--allow-missing-base`, above.
- **Head.** Run the evals with `continue-on-error` (`|| true` in a shell), then run `compare` even when they failed (`if: ${{ !cancelled() }}` on GitHub). A failed case fails the eval step, and the job would stop before `compare`.
- **Gate.** The `compare` step decides, not the eval step. Any failed case fails the eval step, an untagged flip included; `compare` lists that flip and passes. Mark a known failure with `xfail` to keep the eval step green.

### Gate a config change

Use `config` when the setting under test lives outside the code.

```sh
npx trialkit compare history history --by config --base-config sha256:<12-hex> --head-config sha256:<12-hex> --fail-on-regression
```

`config` is a JSON record in `RunStarted`, not an applied setting. Group reports with `--by config` or a field such as `--by config.effort`; a comparison lists changed config fields without treating them as a regression. Keep secrets out of it. [`examples/config-from-db`](../examples/config-from-db) shows the pattern, and its [studio](../packages/studio/README.md) (alpha, parked) edits the candidate before the gate sees it.

### An example report

The report below is generated from the committed history of [`examples/compare-models`](../examples/compare-models). The example READMEs show the other reports: [`support-triage`](../examples/support-triage/README.md), [`config-from-db`](../examples/config-from-db/README.md) and the [routing report](../examples/compare-models/README.md#routing) of `compare-models`.

The `replay:` rows track judge tokens and cost only. Their 100% judge share excludes task calls. Including task calls, the recorded costs were $0.006398272 for Ling and $0.008614139 for GLM. Replaying these replies makes no paid calls.

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/compare-classify --by model --format markdown`, without its `Source JSONL` lines:

#### trialkit report

1 eval, 6 runs, from 2026-11-02 03:28 to 2026-11-23 10:48 UTC. Series by model.

##### compare-classify

| Series                            | prompt | Runs | Cases           |                    Case pass rate (95% CI) |                   Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :-------------------------------- | :----- | ---: | :-------------- | -----------------------------------------: | -----------------------------------------: | :---- | -----------: | ---------: | :--------------- |
| inclusionai/ling-3.0-flash        | -      |    2 | 12 pass         | 100.0% (75.8–100.0%) (12 cases, 36 trials) |   97.2% (85.8–99.5%) (12 cases, 36 trials) | `██`  |            0 |      5.1 s | 2026-11-02 03:29 |
| replay:inclusionai/ling-3.0-flash | -      |    1 | 12 pass         | 100.0% (75.8–100.0%) (12 cases, 36 trials) | 100.0% (90.4–100.0%) (12 cases, 36 trials) | `█`   |            0 |       2 ms | 2026-11-23 10:48 |
| replay:z-ai/glm-5.3-flash         | -      |    1 | 12 pass         | 100.0% (75.8–100.0%) (12 cases, 36 trials) | 100.0% (90.4–100.0%) (12 cases, 36 trials) | `█`   |            0 |       3 ms | 2026-11-23 10:48 |
| z-ai/glm-5.3-flash                | -      |    2 | 11 pass, 1 fail |   91.7% (64.6–98.5%) (12 cases, 36 trials) |   94.4% (81.9–98.5%) (12 cases, 36 trials) | `▇█`  |            0 |      2.7 s | 2026-11-02 03:29 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

| Series                            | Tokens in | Tokens out |  Cached | Reasoning | Cost (USD) |            Judge share |
| :-------------------------------- | --------: | ---------: | ------: | --------: | ---------: | ---------------------: |
| inclusionai/ling-3.0-flash        |     54563 |       8185 | unknown |   unknown |    unknown |                unknown |
| replay:inclusionai/ling-3.0-flash |     29143 |       3828 |       0 |       301 |  0.0048283 | 100% tokens, 100% cost |
| replay:z-ai/glm-5.3-flash         |     29193 |       3376 |       0 |       242 |  0.0046073 | 100% tokens, 100% cost |
| z-ai/glm-5.3-flash                |     54673 |       8415 | unknown |   unknown |    unknown |                unknown |

No flips since the previous completed run of each series.

<!-- report:end -->

## What a reviewer sees on a pull request

The pull-request comment uses the Markdown from `trialkit compare --format markdown`. These examples use the same baseline and three different heads, generated [offline from a fake provider and a cassette](../examples/history/outcomes/README.md); none makes a paid call.

| Outcome                         | `Gate failed:` categories           | Key evidence                                       | What to do next                                                            |
| ------------------------------- | ----------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------- |
| Regression                      | `quality regression`                | Tagged `refund`: pass to fail.                     | Fix or justify; do not re-run hoping for green.                            |
| Provider outage                 | `errors (infrastructure), coverage` | HTTP 503 from the provider.                        | Re-run when the provider is back.                                          |
| Replay miss after a prompt edit | `errors (infrastructure), coverage` | HTTP 404: no matching recording; inputs unchanged. | A person records the new request, commits the cassette and compares again. |

For a coverage failure caused by deliberate input changes or removals, a reviewer reads the coverage line and adds the PR label `dataset-change` in workflows generated by `trialkit init`; this enables `--allow-dataset-change` without hiding coverage or waiving lost verdicts.

### Regression

<!-- report:start pr-regression -->

<!-- Written by pnpm docs:reports from examples/history/outcomes/base and examples/history/outcomes/regression. Do not edit it: change the history. -->

The output of `trialkit compare examples/history/outcomes/base examples/history/outcomes/regression --by model --format markdown --fail-on-regression`:

#### trialkit compare

Total coverage: 3 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

- pr-outcomes · local:fake-model: 3 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

1 eval compared; 1 series failed the gate: quality regression. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

##### pr-outcomes · local:fake-model

Coverage: 3 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

Gate failed: quality regression. 1 case tagged regression changed from pass to fail (refund).

- Base: run pr-outcomes-base, started 2026-11-27 00:00 UTC
- Head: run pr-outcomes-regression, started 2026-11-27 00:01 UTC

1 case changed outcome (outcome, passed / counted trials), gate failures first:

| Case   | Base       | Head       | Kind                   |
| :----- | :--------- | :--------- | :--------------------- |
| refund | pass (3/3) | fail (0/3) | regression (p = 0.050) |

p: the one-sided Fisher exact test of the passed and counted trials of the case, base against head, which needs fixed trials in both runs. It is the chance of a fall at least this large if the case did not change.

Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):

| Scope          |                       Base |                      Head |              Change (95% CI) |
| :------------- | -------------------------: | ------------------------: | ---------------------------: |
| All cases      | 100.0% (3 cases, 9 trials) | 66.7% (3 cases, 9 trials) |    -33.3 pp (-72.6 to +32.6) |
| Tag regression |  100.0% (1 case, 3 trials) |   0.0% (1 case, 3 trials) | -100.0 pp (-100.0 to +100.0) |

<!-- report:end -->

`quality regression` means the tagged `refund` case now fails, even though the paired interval alone does not fail the gate. Fix the change or justify the regression in review; do not re-run hoping for green.

### Provider outage

<!-- report:start pr-provider-outage -->

<!-- Written by pnpm docs:reports from examples/history/outcomes/base and examples/history/outcomes/provider-outage. Do not edit it: change the history. -->

The output of `trialkit compare examples/history/outcomes/base examples/history/outcomes/provider-outage --by model --format markdown --fail-on-regression`:

#### trialkit compare

Total coverage: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

- pr-outcomes · local:fake-model: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

1 eval compared; 1 series failed the gate: errors (infrastructure), coverage. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

##### pr-outcomes · local:fake-model

Coverage: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

Gate failed: errors (infrastructure), coverage. 1 case ended in error in head (login); baseline coverage 66.7% is below 80.0%.

- Base: run pr-outcomes-base, started 2026-11-27 00:00 UTC
- Head: run pr-outcomes-provider-outage, started 2026-11-27 00:01 UTC

Cases that did not pass or fail in both runs, so the rates leave them out: login.

1 case changed outcome (outcome, passed / counted trials), gate failures first:

| Case  | Base       | Head                 | Kind    |
| :---- | :--------- | :------------------- | :------ |
| login | pass (3/3) | error (0/0, 1 error) | errored |

Errors recorded in head:

| Case or check | Error                                                 |
| :------------ | :---------------------------------------------------- |
| case login    | infrastructure: Error: HTTP 503: Provider unavailable |

Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):

| Scope          |                       Base |                       Head |           Change (95% CI) |
| :------------- | -------------------------: | -------------------------: | ------------------------: |
| All cases      | 100.0% (2 cases, 6 trials) | 100.0% (2 cases, 6 trials) |   0.0 pp (-49.0 to +49.0) |
| Tag regression |  100.0% (1 case, 3 trials) |  100.0% (1 case, 3 trials) | 0.0 pp (-100.0 to +100.0) |

<!-- report:end -->

`errors (infrastructure)` names the HTTP 503 recorded for `login`: the former verdict became `error`, not `fail`, and the lost verdict also lowers coverage. Re-run when the provider is back; this is not a quality regression.

### Replay miss after a prompt edit

<!-- report:start pr-replay-miss -->

<!-- Written by pnpm docs:reports from examples/history/outcomes/base and examples/history/outcomes/replay-miss. Do not edit it: change the history. -->

The output of `trialkit compare examples/history/outcomes/base examples/history/outcomes/replay-miss --by model --format markdown --fail-on-regression`:

#### trialkit compare

Total coverage: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

- pr-outcomes · local:fake-model: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

1 eval compared; 1 series failed the gate: errors (infrastructure), coverage. Runs are paired by eval name and by the label model. A change is head minus base, in percentage points (pp), with its 95% interval.

##### pr-outcomes · local:fake-model

Coverage: 2 of 3 baseline cases compared (0 input changed, 0 removed, 0 added, 1 uncounted).

Gate failed: errors (infrastructure), coverage. 1 case ended in error in head (login); baseline coverage 66.7% is below 80.0%.

- Base: run pr-outcomes-base, started 2026-11-27 00:00 UTC
- Head: run pr-outcomes-replay-miss, started 2026-11-27 00:01 UTC
- Config that differs: loginPrompt: Return the support category. → sha256:90af85a144c0…

Cases that did not pass or fail in both runs, so the rates leave them out: login.

1 case changed outcome (outcome, passed / counted trials), gate failures first:

| Case  | Base       | Head                 | Kind    |
| :---- | :--------- | :------------------- | :------ |
| login | pass (3/3) | error (0/0, 1 error) | errored |

Errors recorded in head:

| Case or check | Error                                                                                                            |
| :------------ | :--------------------------------------------------------------------------------------------------------------- |
| case login    | infrastructure: Error: HTTP 404: {"error":{"message":"No recording matches POST https://outcomes.invalid\[path\] |

Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):

| Scope          |                       Base |                       Head |           Change (95% CI) |
| :------------- | -------------------------: | -------------------------: | ------------------------: |
| All cases      | 100.0% (2 cases, 6 trials) | 100.0% (2 cases, 6 trials) |   0.0 pp (-49.0 to +49.0) |
| Tag regression |  100.0% (1 case, 3 trials) |  100.0% (1 case, 3 trials) | 0.0 pp (-100.0 to +100.0) |

<!-- report:end -->

`errors (infrastructure)` names the replay 404: the app's login prompt changed, but the case input and its hash did not, so the new model request has no recorded reply. Have a person run the app's documented `pnpm record` command with its provider key ([the paid command in `examples/minimal`](../examples/minimal/README.md)), commit the cassette and let the comparison run again.


## Python

Use pytest when your app is Python and you want the same trial policies, JSON Lines records and CLI reports. The example at the top of this guide is the whole setup, after `pip install pytest-trialkit`.

- Scorers and judges are separate installs: `pip install trialkit-scorers trialkit-judge` gives `from trialkit.scorers import exact` and `from trialkit.judge import from_function, rubric_judge`.
- Run `uvx trialkit report eval-results --format markdown` for a report without Node.js. The [Python CLI](../python/cli/README.md) also compares runs and writes JSON reports. HTML reports need the [npm CLI](../packages/cli/README.md#install).
- `eval_suite(definition)` is the shared-definition form. Python and TypeScript write the same JSON Lines events, hashes and run order; the default file is under `eval-results/`.
- Use `--dist loadfile` for a module eval (`--dist loadscope` for a class), so that xdist does not split one run.
- Do not call a blocking SDK or `time.sleep` in an `async def` task. Use a plain `def` for blocking work: core runs it in a daemon thread. When core cancels async trial work, it waits up to 0.25 seconds for cleanup.

See [`pytest-trialkit`](../python/pytest/README.md), [`trialkit-core`](../python/core/README.md), [`trialkit-scorers`](../python/scorers/README.md) and [`trialkit-judge`](../python/judge/README.md) for options, defaults and fake-model tests.

## Advanced

A first gate does not need these topics.

### Cases from a file

Use a reviewed file when a test and a script share cases.

```ts
import { readCases } from '@trialkit/core/node';

const dataset = { id: 'support-tickets-v1', cases: readCases('tickets.jsonl') };
```

JSON Lines rows have `id` and `input`, with optional `expected`, `tags`, `metadata`, `skip` and `xfail`; `input` and `expected` are `unknown`, so narrow them in `task`. CSV requires `id` and `input`; `expected` and `tags` are optional, and other columns become metadata. A bad row is named by path and physical line. See the [core reader](../packages/core/README.md#cases-from-a-file).

For long or multi-line inputs, keep cases in YAML or TOML with [`@trialkit/cases`](../packages/cases/README.md) (Python: [`trialkit-cases`](../python/cases/README.md)): one `cases` list with the same fields. The readers are synchronous, so a test file can declare cases without top-level `await`:

```ts
import { readYamlCases } from '@trialkit/cases/yaml';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';

describeEval('triage', { task, trials: 3, verdict: 'majority' }, (it) => {
  it.for(readYamlCases('evals/tickets.yaml'))('$id', async ({ input, expected }, { run }) => {
    expect((await run(input)).category).toBe(expected);
  });
});
```

### Cases from a database or API

Use `casesFromRows` when the cases are in a database or behind an API. It checks each row with the rules of the file readers and returns cases for `it.for`, as above. It reads no file.

```ts
import { casesFromRows } from '@trialkit/core';

const cases = casesFromRows(await db.query('select id, input, expected from eval_cases'), {
  source: 'tickets table',
});
```

- `source` names the origin in error messages (`tickets table: row 3: <reason>`); `lines` (one for each row) gives `source:line` instead.
- Query before `describeEval`: Vitest, `node:test` and Jest in ESM mode (`node --experimental-vm-modules`) accept top-level `await`. Jest in CommonJS mode has none, and pytest builds its test list before any fixture runs. For these two, snapshot the rows to a file before the tests start (a Jest `globalSetup` module, or a script that runs before pytest) and read it with a synchronous reader: `readCases`, `readYamlCases` or `readTomlCases` in TypeScript, `read_cases` in Python.
- Select only case fields in the query: any other column is an error.

See the [core reference](../packages/core/README.md#cases-from-rows) and the [Python reference](../python/core/README.md#cases-from-rows). The alpha [studio](../packages/studio/README.md) can edit these cases on a page and run them.

### Draft cases with a model

Use `generateCases` (from `@trialkit/judge/generate`) when you have a few real cases and want more to review. It asks a model once for `count` new candidates, from seed cases, source documents or a description, and returns rows. `writeCases` (from `@trialkit/cases/write`) saves them as a YAML or JSON Lines draft. A person edits the draft and copies the approved cases into the dataset: the references that a model writes are not ground truth.

- Pass the dataset that the draft will join as `existing`, so that the model does not repeat it. Keep the generation metadata of each row after the review: it records the origin.
- There is no command: run this in a script of your app, with your own credentials. [`examples/generate-cases`](../examples/generate-cases) runs offline with a fake model.

The [TypeScript](../packages/judge/README.md#generate-cases) and [Python](../python/judge/README.md#generate-cases) references have the code, options, limits and errors.

### Draft cases from production traces

Use `trialkit cases from-traces --error` to select traces that have an error span from an OTLP/JSON, Phoenix or Langfuse export. Without a filter, every trace matches, up to the default limit of 50. For exports with GenAI evaluation events, `--score-below` also selects low scores. Langfuse scores are a separate export and are not read by this option. Supply a redaction module, or explicitly opt out with `--no-redact`. The command writes a draft and a separate evidence file with the observed output and spans; it does not turn a potentially wrong answer into `expected`. Review both before committing.

The [CLI reference](../packages/cli/README.md#cases-from-trace-exports) lists the flags. The [TypeScript](../packages/cases/README.md#cases-from-traces) and [Python](../python/cases/README.md#cases-from-traces) APIs also accept custom pickers and redactors.

### Agent sessions

Use spans when an agent's calls, tools or intermediate messages are part of the behavior to assess.

```ts
import type { TrialContext } from '@trialkit/core';

async function answer(question: string, ctx: TrialContext) {
  ctx.log('Looking up an order', { source: 'orders' });
  const result = await executeTool('lookup_order', { question }, { signal: ctx.signal });
  ctx.span({
    name: 'execute_tool lookup_order',
    spanId: 'tool-0',
    attributes: { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': 'lookup_order' },
    status: 'ok',
  });
  return result;
}
```

- Record each parent before its children. `ctx.spans` starts empty for a trial and is read-only. Call `ctx.addUsage` too: span attributes do not count tokens.
- Capture tool arguments, results and messages only when they are safe to send or store, and redact them before a trajectory judge sees them.
- `ctx.log` writes opt-in trial logs, with a sequence and a time offset (Python: `ctx.log("Looking up an order", data={"source": "orders"})`). Redact before you log: a collapsed report value is not redaction.
- `npx trialkit report eval-results` shows the trace tree and the log list (HTML, or `--format markdown` for bounded text). A failed or errored case also shows bounded logs in the runner output.

The [core reference](../packages/core/README.md#agent-spans) defines the span fields, `toolCallsOf`, `modelCallsOf`, AI SDK capture (`spansOfAiSdk`) and OpenTelemetry import.

#### Score the session

Use `toolCalls` for required calls and order, `toolPolicy` for forbidden tools, a limit or repeated tool calls, `loopCheck` for stagnant model outputs or a span name that repeats along its ancestor chain, and `trajectoryJudge` for a semantic process rule. The [agent example](../examples/agent) uses the tool scorers and an agent-process metric offline, and checks MCP tool schemas for drift.

```ts
import { toolPolicy } from '@trialkit/scorers';

export const policy = toolPolicy({
  forbidden: ['delete_order'],
  maxCalls: 5,
  maxConsecutive: 2, // fails when a call, or a block of calls, repeats 3 times in a row
});
```

Use it like any scorer: `await score(policy, await run('Where is order 42?'))`. A missing span list is missing evidence, not a passing policy; a recorded model-only session has zero tool calls. Compare `toolCallsOf(ctx.spans)` and `modelCallsOf(ctx.spans)` by their `index` values only after confirming that both calls exist: order proves recording order, not semantic use. See the [scorers](../packages/scorers/README.md) and [judge](../packages/judge/README.md) references.

#### Import existing OpenTelemetry spans

Use the converter when your app already collects finished SDK spans locally.

```ts
import type { TrialContext } from '@trialkit/core';
import { type ReadableSpan, spansOf } from '@trialkit/core/otel';

export function record(finishedSpans: readonly ReadableSpan[], ctx: TrialContext) {
  for (const span of spansOf(finishedSpans)) ctx.span(span);
}
```

Give the app's tracer provider a local span collector: trialkit registers no global provider. `spansOf` takes the spans of one trace, orders parents before children, and ignores resources, events and links. It omits times unless you pass `origin`, the start of the trial in epoch milliseconds. See the [core reference](../packages/core/README.md#agent-spans).

To send eval spans through your app's tracer, use the OpenTelemetry reporter. The [TypeScript](../packages/report-otel/README.md#send-to-langfuse) and [Python](../python/report-otel/README.md#send-to-langfuse) references show Langfuse and Arize Phoenix exporter setup. Outcomes and scores remain custom span attributes, not backend evaluation records; keep JSONL for trialkit reports and comparisons.

### Level 3: a black-box eval

Use a black-box eval when a change crosses steps, or when you need what users see: measure the product through the same interface as a user.

```ts
import { infrastructureError, type TrialContext } from '@trialkit/core';

async function callTriage(url: string, ticket: string, ctx: TrialContext) {
  ctx.attach('request', { method: 'POST', url, body: { ticket } });
  const response = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({ ticket }),
    signal: ctx.signal,
  });
  const text = await response.text();
  ctx.attach('response', { status: response.status, body: text });
  if (!response.ok) throw infrastructureError(`POST ${url}: HTTP ${response.status}`);
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw infrastructureError(`POST ${url}: response is not JSON`, { cause });
  }
}
```

- Select the environment by configuration. Check it once with a time limit; if setup skips cases, use `partialChecks: 'fail'` and expose the setup reason as a test failure.
- Keep shared state unchanged or restore it in cancellation-safe teardown. Score response facts deterministically. Attach requests and responses, and put a request or trace id in `ctx.traceId`.
- Treat a bad status, unreadable body or invalid response shape as infrastructure; a valid response with a wrong field is a failed score. Run a shared-environment eval on demand or on a schedule, not as a PR gate.

[`examples/blackbox`](../examples/blackbox) and the [support-triage black-box eval](../examples/support-triage/evals/triage.blackbox.ts) show health checks, shape validation and replay.

### Choose the level

Use this path when a black-box failure needs a durable fix.

| Failure                     | Next test                                   |
| --------------------------- | ------------------------------------------- |
| A public request fails      | Find the failing step in its trace.         |
| One step is wrong           | Add the case to that step's component eval. |
| Code around a call is wrong | Add a unit test with a fake reply.          |

Keep the component case after the fix. It protects the regression in PR CI.
