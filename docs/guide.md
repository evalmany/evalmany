# Guide: unit tests, component evals and black-box evals

How to write, run and gate evals with trialkit. Install and versions: [Requirements](../README.md#requirements-and-install).

In your app, add a first eval under `evals/`, the folder that `trialkit init` selects. Use a task that needs no API key:

```ts
// evals/classify.eval.test.ts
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
    it('double-charge', { tags: ['regression'] }, async ({ run }) => {
      expect(await run('I was charged twice.')).toBe('billing');
    });
  },
);
```

Run this from your app:

```sh
npx vitest run evals --reporter=verbose
```

`evals` is Vitest's file filter: it runs the test files whose path contains `evals`, such as the `evals/` folder that `trialkit init` creates. Use the path of your own eval files if they live elsewhere.

Look for `classify > double-charge` and `3/3 trials passed`.

The same eval in pytest:

```python
# evals/test_classify.py
import re

from trialkit.pytest import RunFixture, describe_eval, eval_case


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


@eval_case(tags=["regression"])
def test_refund(eval_run: RunFixture) -> None:
    assert eval_run("How do I get a refund?") == "billing"
```

Run `python -m pytest evals -v` (or `uv run pytest evals -v` in a synced uv project). Look for `test_refund` and `PASSED (3/3 trials passed)`.

If you keep evals in another folder, change the generated CI selection to include it. Both examples write `eval-results/`. [Read your first report](../README.md#reports-and-ci) before you set up a baseline.

- Use deterministic scorers first. [Calibrate a judge](#calibrate-before-you-trust-a-judge) for a rule that code cannot decide.
- Record model replies, then [use replay in required CI](#gate-a-pull-request).
- The [Vitest SDK example](../examples/minimal) and the [pytest quickstart](../examples/quickstart-pytest) run from a clone without a key.

Advanced procedures cover [case files](#cases-from-a-file), [database rows](#cases-from-a-database-or-api), [agent sessions](#agent-sessions) and [black-box evals](#level-3-a-black-box-eval).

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

- Call the production function. Pass `ctx.signal` to its model call and report task usage with `ctx.addUsage`, so time limits and token budgets work.
- Await `run(input)` and `score(scorer, output, expected?)`. Use `it.for(rows)` for a table and put held-out labels in the cases' `metadata`.
- If you catch a task error to test a refusal, rethrow infrastructure errors. See [Errors and failures](#errors-and-failures) for when to mark your own transport errors.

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

- Use `evalSuite` for a runner test per case and a final `set checks` test if you define checks. Use the same definition with `runEval` in a script; add `jsonlFile({ dir: 'eval-results' })` to write history.
- Select tests with the runner, but do not treat a filtered run as a full measurement. In pytest, set `empty_parameter_set_mark=fail_at_collect` if an empty parameter list should fail collection.
- In pytest test-form evals, use `eval_case(xfail="reason")`. Native `xfail` can hide an eval failure and is rejected for cases and set checks.

See the [test-form contract](../spec/test-form.md) for runner selection and closing and the [scenario contract](../spec/scenarios.md) for what a suite captures at declaration.

## Errors and failures

Read a trial error as missing quality evidence, not a wrong answer. Read the case and set-check outcomes when you decide whether to promote a change.

### The rule

Infrastructure and trialkit misuse record `error` trials. Neither counts toward `trials`; either may consume `errorRetries` (`error_retries` in Python). Other ordinary uncaught exceptions count as `fail`.

| Throw                                                    | Outcome |
| -------------------------------------------------------- | ------- |
| Reply parser `SyntaxError`, assertion or app `TypeError` | `fail`  |
| SDK HTTP 400–599, timeout or network error               | `error` |
| `TypeError: fetch failed` or missing replay (404)        | `error` |
| `infrastructureError('POST /triage: HTTP 502')`          | `error` |

- Wrap a plain transport error such as `Error('HTTP 502')` with `infrastructureError(message, { cause })`; see the [black-box example](#level-3-a-black-box-eval).
- A component parser rejects the model answer you measure: count it as a failure. A black-box client that cannot read the service's response has no answer to score: report an error.
- A recovered trial error stays in history. A head case or set check that **ends** in `error` fails the [comparison gate](../spec/cli.md#failure-categories-and-error-evidence). See the [error contract](../spec/errors.md) for classification.

## Trial policies

Use a trial policy when output can vary between otherwise identical calls.

- Set the [trial policy](../packages/core/README.md#trialpolicy) on `defineEval` or `describeEval`. Use a separate eval name if a set of cases needs a different bar.
- Use early stop for a smoke test. For rate comparisons, use the same `trials` and set `earlyStop: false` (`early_stop=False` in Python). Early stop favors the outcomes that ended the case. If work stops for another reason, check the [case outcome table](../packages/core/README.md#when-a-case-stops).
- Use `report --k 1,3` or `compare --k 1,3` with fixed trials to read pass@k (any of k passes) and pass^k (all k pass). These [estimates](../spec/usage-and-rates.md#passk-and-passk) do not gate a comparison. To require any or all requested trials, use `{ atLeast: 1 }` or `'all'` as the case verdict.

### Share a policy across evals

One `describeEval` block already uses the same policy for every test inside it. To share a policy across several blocks or definition suites, bind it once. For a project-wide policy, export the bound functions from a module such as `evals/trialkit.ts`:

```ts
import { withDefaults } from '@trialkit/vitest';

export const { describeEval, evalSuite } = withDefaults({
  trials: 10,
  verdict: 'majority',
  earlyStop: true,
});
```

Import those functions in your eval files instead of importing them from the adapter. Use `@trialkit/jest` or `@trialkit/node-test` in the shared module if you use one of those runners.

In Python, create an ordinary module such as `evals/trialkit_settings.py`. You do not need a `conftest.py`:

```python
from trialkit.pytest import with_defaults

_bound = with_defaults(trials=10, verdict="majority", early_stop=True)
describe_eval = _bound.describe_eval
eval_suite = _bound.eval_suite
```

A field set on a `describeEval` call or on the definition passed to `evalSuite` wins over that shared field. A missing or nullish field (`None` in Python) keeps the shared value. Only the trial policy fields, including error retries, can be shared. A bad shared policy throws when you bind it. If an override makes the combined policy invalid, the suite throws at declaration.

### What a majority verdict tells you

Use majority for a smoke signal, not as a rate measurement. The table gives the chance that the majority passes **for independent trials with the same pass probability**.

| Per-trial pass probability | Majority of 3 | Majority of 5 |
| -------------------------- | ------------- | ------------- |
| 50%                        | 50%           | 50%           |
| 60%                        | 65%           | 68%           |
| 70%                        | 78%           | 84%           |
| 80%                        | 90%           | 94%           |
| 90%                        | 97%           | 99%           |

Replaying one outcome three times does not give three independent observations. Compare fixed trial pass rates with intervals across representative cases.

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

- Use `trialTimeoutMs` for a trial and `runTimeoutMs` for the eval (Python: `trial_timeout_ms`, `run_timeout_ms`). A trial timeout is an error, not a quality failure. Pass `controller.signal`, not the controller itself.
- Keep real timers in eval tests. Before Node.js 24, leave `--test-timeout` off or set it high enough for the whole file. The [node:test adapter](../packages/node-test/README.md) cannot turn off that file limit.
- Use `errorRetries` and `maxErrors` to limit outage loops. See the [run options](../packages/core/README.md#running-and-options) for defaults and the [guard contract](../spec/scenarios.md#guards-late-work-and-late-reporters) for deadline and stop behavior.

## Scorers: deterministic first

Use a deterministic scorer when code can decide the rule.

| Output                                     | Scorer                                            |
| ------------------------------------------ | ------------------------------------------------- |
| Class, id or field                         | `exact`                                           |
| Number with absolute or relative tolerance | `numeric`                                         |
| Date, id or code                           | `regex` or `exact`                                |
| Required phrase or citation                | `includes`                                        |
| List with exact item membership            | `setMatch`                                        |
| List with partial item matches             | `listMatch` (`list_match` in Python)              |
| Near match of short text                   | `editDistance`                                    |
| Agent calls                                | `toolCalls`, `toolPolicy` or `loopCheck`          |
| JSON shape                                 | `schema` with the app's Standard Schema validator |
| Partial match of JSON content              | `jsonSimilarity` (`json_similarity` in Python)    |

With `exact`, use plain JSON references with valid Unicode. In Python, use built-in types rather than subclasses for those references.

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

- Give each scorer a `name` and `version`. Change the version when its scoring logic changes, so comparison does not mix measurements.
- Await `score` or the optional `toPass` matcher. In Python, return `ScoreValue(value, passed)`, not a dictionary.
- If a scorer reports dataset misuse, check its reference or picker before you change the task. See the [scorer contract](../spec/scorers.md) and [recorded value rules](../spec/values.md#values-in-events).

The [scorers reference](../packages/scorers/README.md) lists every scorer, option and default. For a whole-string pattern, an exact match without surrounding whitespace, or a JSON check, see the recipes for [TypeScript](../packages/scorers/README.md#whole-string-and-json-checks) and [Python](../python/scorers/README.md#whole-string-and-json-checks).

### Check recorded voice locally

Use [local audio scorers](../packages/scorers/README.md#local-audio-checks) ([Python](../python/scorers/README.md#local-audio-checks)) for delivery defects, not naturalness or intelligibility. Audio Glitch and Audio Integrity count replies. Agent Responsiveness and Voice Reliability count caller exchanges. The rules are uncalibrated: review the flags against human-labeled calls before using them as gates.

1. Keep caller and assistant channels separate. Store PCM16 or WAV and transcripts outside the run. The task returns a non-sensitive call ID; the synchronous `output` picker resolves that ID to `VoiceEvidence`. The runner records task input and output in a `run` attachment, so do not put samples or transcripts in either value or attach them yourself.
2. Order turns on one call-relative millisecond clock. Mark interruptions and the call-end reason when known. Set `callEndMs` (`call_end_ms` in Python) when you know the call's end time. Give each `system` hold its actual start and end on that clock. A hold can start before the caller, and you do not need to split it at caller turns. Only time on hold is subtracted from the wait. Omit unavailable recordings; use `audio: null` (`audio=None` in Python) only when the app observed no delivery. For exchange scoring, supply caller turns that expect an answer. Give each caller an end timestamp, and place assistant clips to measure wait to audible activity. Supply caller transcripts to check for exact repeats. Standalone latency instead takes paired exchanges and measures the first nonzero signal.
3. Read `componentEligible` and event ranges before interpreting a score. Each eligible reply or exchange fails once, even with multiple flags. Voice Reliability counts the union of Responsiveness and Audio Integrity defects per exchange; it does not average their scores. No eligible observations means a failed score. Malformed evidence ends the trial in `error`. Use the same recording and placement rules in compared runs, and group by run `config` when they differ.

For a placed clip, only samples inside the exchange count as audible delivery. An unrecorded reply that starts after the measured onset does not change the observed wait.

See the [audio contract](../spec/audio.md) for detector thresholds, eligibility and event fields.

## Judges for free text, with a calibration

Use a judge only when deterministic checks cannot decide whether output meets a free-text rule.

Rubric judges send the whole case input and task output by default. Strings are text; supported structured values become canonical JSON. Use **both** pickers to send only what the model needs. A string case reference still goes by default: omit sensitive case data that grading does not need, or set a safe `expected` reference. For a structured reference, use an `expected` picker. Send `context` only with a template that accepts it. See the [template evidence rules](../spec/judge-templates/README.md#placeholders) for other judge types.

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
  input: (value: { ticket: string; internalNote: string }) => value.ticket,
  output: (triage: { summary: string }) => triage.summary,
});
```

- To use an external model, wrap your app's client with `openaiModel({ client, model })` from `@trialkit/judge/openai`. Review selected evidence before you make a paid call. Leave temperature unset unless your model accepts it; keep it the same for calibration and comparison.
- Use the judge as a scorer. In a runner test, `run` must use the case input before `await score(summary, triage)` can use that input. In a definition, add `summary` to `scorers`.
- If the provider fails or returns an unreadable reply, check service health and the reply. Do not score the error as a wrong answer.


The [judge reference](../packages/judge/README.md) documents rubric, classifier and trajectory judges, model clients, templates and defaults.

### Pilot hybrid metric judges

For faithfulness or answer relevance, pass `hybrid: { extractor, decisions }` in
[TypeScript](../packages/judge/README.md#hybrid-metric-judges) or `hybrid=HybridOptions(...)` in
[Python](../python/judge/README.md#hybrid-metric-judges). Do not also set `model` or `decisions` on
the outer options. The extractor gets only the selected answer. The decision client gets the
selected request, full answer, numbered excerpts and, for faithfulness, numbered sources. Review
what both clients receive before enabling live calls.

Use a trial timeout that covers both calls. Check the item breakdown and request coverage when
you investigate a failed score. A malformed or incomplete extraction or a failed provider call
ends the trial in `error`; it does not produce a partial score or switch providers.

Real-model calibration is pending. Before using the pilot as a gate, freeze both model snapshots
and compare on the same human-labeled outputs against the one-call judges. Check whether the
extractor missed claims or tangents. Hold out by original request or source, not by answer variant.
Hybrid reports blank outputs as evidence errors without calling either client. If blank output
is a quality failure for your app, use a deterministic check in a trial that does not run
the hybrid judge on that output. A hybrid evidence error leaves the trial without scores.
Evaluate wider metric coverage only if the quality gain is worth the second call.

### Judge images with your model

Use the [TypeScript](../packages/judge/README.md#image-metrics) or [Python](../python/judge/README.md#image-metrics) vision port with your app's model. Select ordered image and text parts for Image Coherence, Helpfulness or Reference. Use the original request and result for Text-to-Image; add the original image for Image Editing. Set a timeout that covers every assessment. Let the client report refusals, provider limits and failed or incomplete replies as errors; do not score them as wrong answers.

Keep raw image bytes outside case inputs, task outputs and attachments. Use an asset key and load bytes in the app, then select them with the evidence picker. Model reasons can quote text from an image, and HTTP recordings can hold image bytes. Review both before sharing. These recipes are **uncalibrated**; review grades against human labels before using them as a gate.

### Compare text by embedding similarity

Use [TypeScript](../packages/judge/README.md#embedding-similarity) or [Python](../python/judge/README.md#embedding-similarity) to compare a task output with a reference. Pass an app-owned embedding client or configure the OpenAI-compatible client. It sends both selected strings to the provider together, so review what the pickers disclose.

There is no default threshold. Choose one from labeled examples for the same embedding model before using this uncalibrated scorer as a gate. Use a new scorer name if you change the model or threshold in a comparison.

### Compare two responses

Use `pairwiseJudge` to ask which of two responses to one request is better: a new prompt against the current one, or a candidate against a reference answer.

```ts
import { pairwiseJudge } from '@trialkit/judge';

export const preference = pairwiseJudge({
  model,
  rubric: 'Prefer the response that answers the question correctly and briefly.',
});
```

Use `await score(preference, { request, baseline, candidate })`. Read `data.orderConsistent` before trusting ties: the default `passLabel` accepts ties even when the judge changed its answer after the order reversed. Calibrate on human-labeled pairs and read the separate not-worse rate in the report. See the [pairwise contract](../spec/judge-templates/README.md#pairwise-judge) for the score and order rules.

## Calibrate before you trust a judge

Use calibration before a judge affects an engineering decision.

```ts
import { calibrate } from '@trialkit/judge';
import { expect } from 'vitest';
import { summary } from './judges.ts';

const labeledOutputs = (
  [
    ['double-charge', 'I was charged twice.', 'Charged twice.', true],
    ['annual-fee', 'I dispute the annual fee.', 'Charged an annual fee.', true],
    ['cancelled-plan', 'My cancelled plan was billed.', 'Charged after cancellation.', true],
    ['wrong-amount', 'The invoice has the wrong amount.', 'Charged the wrong amount.', true],
    [
      'unknown-purchase',
      'I do not recognize this purchase.',
      'Charged for an unknown purchase.',
      true,
    ],
    ['missing-charge', 'I was billed twice.', 'Customer needs help.', false],
    ['missing-fee', 'Please remove the service fee.', 'Customer has a concern.', false],
    ['missing-plan', 'My old plan was billed.', 'Account question.', false],
    ['missing-amount', 'This invoice amount is wrong.', 'Customer asks for support.', false],
    ['missing-purchase', 'This purchase is not mine.', 'Please investigate.', false],
  ] as const
).map(([id, ticket, summary, label]) => ({
  evalCase: { id, input: { ticket, internalNote: 'private calibration note' } },
  output: { summary, internalTrace: 'private calibration trace' },
  label,
}));

const report = await calibrate(summary, labeledOutputs);
expect(report.errors).toEqual([]);
expect(report.agreementInterval.low).toBeGreaterThanOrEqual(0.7);
expect(report.kappaInterval.low).toBeGreaterThanOrEqual(0.4);
```

The ten scripted examples agree in both classes: the Wilson agreement lower bound is about `0.72247`, and the mapped kappa lower bound is about `0.44493`. Both gates pass. These examples test the wiring, not real judge accuracy; replace them with human-labeled application outputs.

- Label real outputs with the judge hidden, include boundary cases and reserve a holdout set. Use booleans for a rubric judge and strings for a classifier. Case `expected` is not a human verdict.
- Read agreement and Cohen's kappa together: an always-pass judge can agree often but cannot distinguish outcomes. Gate on `agreementInterval.low` and `kappaInterval.low`; use the [report contract](../spec/calibration.md#calibration-report) to choose a sample size.
- Check that `report.judge` matches the scores. Calibrate again after changing the rubric, template or judge model. Use `calibrate(judge, labeled, { repeats: 3 })` to check [stability](../spec/calibration.md#stability) on fixed outputs. Replay recorded judge replies in CI.

## Optional metric recipes

Use a built-in metric when code cannot decide entailment, relevance, observed completion or a conversational obligation. The metric fixes the prompt and you supply typed evidence. These are trialkit definitions, not DeepEval-compatible numbers.

```ts
import { metricJudge } from '@trialkit/judge';
import { faithfulnessV1 } from '@trialkit/judge/metrics';

export const faithful = metricJudge(faithfulnessV1, { model });
```

- Pass evidence as the second argument of `score` (`await score(faithful, { request, answer, sources })`) or set an `evidence` picker in a definition. Python: `metric_judge(faithfulness_v1, model=model)`.
- Choose acceptable labels for each case when correctness depends on the behavior (for example, when a refusal should pass). Pass plain JSON evidence and select a conversation turn by ID. The [judge reference](../packages/judge/README.md#metric-judges) lists the options; the [evidence contract](../spec/metric-evidence.md) sets the limits.
- Calibrate on your own labels before you gate on a metric. The [person-run example](../examples/metric-recipes/README.md) shows paid calibration for both languages. CI runs none.

## Set checks and thresholds

Use a set check when a requirement applies to a slice or to the whole eval.

```ts
import { rate, tag } from '@trialkit/core';

export const checks = [
  rate({ name: 'deterministic regressions', where: tag('regression') }).atLeast(1),
  rate({ name: 'overall', over: 'trials' }).notWorseThan({ passes: 222, n: 240 }),
];
```

- Use `atLeast` for an absolute bar on deterministic cases. Use `notWorseThan` when you have baseline counts and want an interval for the change.
- Use the default `over: 'cases'` for must-pass slices. To measure trial-rate drift, use `over: 'trials'` with `earlyStop: false`. Run every covered case and every requested trial for a rate gate.
- Use synchronous `where` and `filter` predicates. If a check is partial, read its coverage reason before changing the bar. A passing check's numbers are in the `CheckCompleted` event.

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
- Set `tokenBudget`, `runTimeoutMs` and `maxErrors` to bound the run. Report task usage with `ctx.addUsage`; a token budget cannot count usage that the task does not report.
- Label replays `model: 'replay:<model>'`. Import code and datasets so that `vitest run --changed` selects the eval; [support-triage](../examples/support-triage/README.md) tests this setup.

The [core run options](../packages/core/README.md#running-and-options) and [CONTRIBUTING.md](../CONTRIBUTING.md) cover limits, usage, CI and secrets. [Gate a pull request](#gate-a-pull-request) shows the compare job.

## Record and replay model replies

Use replay to exercise the real request builder, SDK and parser without a model call in CI. Pass the recorder and replayer to the same app client with the same matching options.

- Read the last reply before you close the recorder. Await `record.close()` in TypeScript; in Python, wait for all requests before closing the HTTPX client. The [TypeScript](../packages/replay/README.md#example) and [Python](../python/replay/README.md) references show the wrappers and file helpers.
- Run replay first after an edit. Re-record if an intended request has no match or needs more saved replies. Otherwise rescore. Keep an old cassette when you start a separate live sample; review the new cassette for private data before committing.
- A miss or exhausted reply list is an error. With plain Fetch, check `response.ok` and throw `infrastructureError`. With plain HTTPX, call `raise_for_status()`. See the [matching and error rules](../spec/replay.md#calls-modes-and-errors).

This offline example changes only the expected answer in a fresh run. The saved response still matches; the verdict changes from `pass` to `fail`. Changing the request body is the replay-miss control. The same distinction applies to Python and to app-owned SDK clients.

```ts
// Expected-only case edits keep the same HTTP request.
import { defineEval, infrastructureError, runEval } from '@trialkit/core';
import { type Cassette, replayFetch } from '@trialkit/replay';
import { exact } from '@trialkit/scorers';
import { expect } from 'vitest';

const cassette: Cassette = [
  {
    request: { method: 'POST', url: 'https://model.test/reply', body: { prompt: 'route me' } },
    responses: [{ status: 200, body: { answer: 'billing' } }],
  },
];

async function replayRun(expected: string, prompt = 'route me') {
  const replay = replayFetch(cassette); // Fresh counters, not another recording.
  return runEval(
    defineEval({
      name: 'expected-only edit',
      dataset: { cases: [{ id: 'ticket', input: prompt, expected }] },
      task: async (input) => {
        const response = await replay('https://model.test/reply', {
          method: 'POST',
          body: JSON.stringify({ prompt: input }),
        });
        if (!response.ok) throw infrastructureError(`HTTP ${response.status}`);
        const body: unknown = await response.json();
        if (
          body === null ||
          typeof body !== 'object' ||
          !('answer' in body) ||
          typeof body.answer !== 'string'
        )
          throw infrastructureError('Expected a JSON reply with a string answer.');
        return body.answer;
      },
      scorers: [exact()],
    }),
  );
}

expect((await replayRun('billing')).cases[0]?.outcome).toBe('pass');
expect((await replayRun('technical')).cases[0]?.outcome).toBe('fail');
expect((await replayRun('billing', 'different request')).cases[0]?.outcome).toBe('error');
```

Use `trialkit.replay.httpx2` for current OpenAI and Anthropic SDKs, `trialkit.replay.httpx` for older SDKs, or `recording_http` / `replay_http` for a `trialkit.judge` byte transport. For file saves, share one Python `cassette_saver(path)` per path. See the [pytest recipe](../python/pytest/README.md#record-and-replay).

Use ASCII or WHATWG punycode hostnames in Python. Re-record older Python cassettes made from literal HTTP(S) path backslashes or containing either form of a caret (`^` or `%5E`) in a request path. The older keys may miss or select the wrong reply. If an old HTTPX cassette used non-ASCII values in selected headers, [replace it with a fresh recording](../spec/replay.md#matching-options-and-credentials). The [cassette contract](../spec/replay.md) owns the byte, stream and shutdown rules.

If a Fetch cassette has a legacy text key for a JSON request with a literal lone surrogate, [set it aside and re-record from an empty cassette](../spec/replay.md#request-keys). The old queues do not preserve the combined reply order.

If a cassette is refused for a merged query key, set it aside and re-record from `[]`. The old key cannot distinguish invalid query octets from the genuine replacement character. Send UTF-8 query names and values and use unscoped IPv6 hosts for portable recordings.

See [what a reviewer sees](#what-a-reviewer-sees-on-a-pull-request) for a replay miss beside a quality regression and a provider outage.

## History and reports

First [read the report from `eval-results/`](../README.md#reports-and-ci). For trends or comparison, save the baseline JSONL files in `eval-history/` before you run the eval again.

```sh
npx trialkit report eval-history --by model,prompt --out eval-results/report.html
npx trialkit report eval-history --by model --format markdown
npx trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
```

Keep one JSONL file per run in a branch, bucket or CI artifact. Label runs with `model` so reports and comparisons can group them. [`examples/compare-models`](../examples/compare-models) shows a model comparison.

Reports show trends, case consistency, score histograms and flips. Reports mark dataset, policy and selected label changes. Use [`compare`](../packages/cli/README.md#compare) to see whether scorer versions or judge settings changed. Keep HTML private: it contains case inputs and outputs. Write it under the ignored `eval-results/` folder.

Write reports and comparisons to a path that is separate from the input history. If an input link loops back to itself, fix the link or write to stdout with `--out -`. See the [output path rules](../spec/cli.md#output-paths).

Read [An example report](#an-example-report) for a complete generated report and its interpretation.

Read the comparison's coverage line before its rates. The summary separates quality regression, errors, coverage and cost. An outage or replay miss is an error, not a quality regression. The [regression rule](../packages/cli/README.md#the-regression-rule) owns the exact conditions, exceptions and statistical limits.

To require a case to keep passing, tag it with `it(name, { tags: ['regression'] }, body)` or Python's `@eval_case(tags=["regression"])`. See the [offline history example](../examples/history).

## Gate a pull request

Run `npx trialkit init` in a TypeScript project or `trialkit init` in the Python environment with the CLI installed. Inspect `--dry-run` before you replace a workflow. Use a published release before running the generated CI unchanged. If your tests are not under `evals/`, include them in its test command.

When you use another CI system, follow the tested [Vitest workflow](../packages/cli/test/init/workflows/vitest-fake-pnpm.yml) or [pytest workflow](../python/cli/tests/init/workflows/uv-fake-locked.yml). See the [workflow contract](../spec/init.md#content) for the checks:

- **Replay.** Run the head and base evals with fresh `eval-results/` directories. Keep old JSONL outside them and leave both directories absent or empty before replay. With pytest, use `--maxfail=0` so a quality failure does not stop the remaining evals. Keep each replay's exit status, JSONL history and native runner report: pytest writes its own JUnit report. Keep ordinary tests outside the eval selection.
- **Compare.** Compare available histories even after a recorded test failure. When replay preparation fails, show the comparison only as diagnostics. `compare` reads files; it cannot tell whether the runner reached every test.
- **Require one job.** Check both replays and `compare --fail-on-regression`. Fail on detected incomplete replay evidence, any case or set check that ends in error, or a failed comparison. When the base has no workflow yet, follow init's first-run exception. The [CLI input rules](../spec/cli.md#baseline-coverage) explain which file problems block the verdict.

Native reports and history checks cannot see evals the runner did not load. Pytest checks suite totals, not a match between every test and its history. An ordinary failure alongside a recorded eval failure can go undetected.

The GitHub comment shows a verdict only after the comparison artifact downloads successfully. Reruns of a superseded commit leave the current PR comment alone.

### Dataset changes

Read the coverage line before accepting an intentional input edit or case removal. In the generated workflow, add the PR label `dataset-change`; this supplies `--allow-dataset-change` and reruns the comparison. The [regression rule](../packages/cli/README.md#the-regression-rule) defines what this option accepts.

## Gate a config change

Use `config` when the setting under test lives outside the code.

```sh
npx trialkit compare history history --by config --base-config sha256:<12-hex> --head-config sha256:<12-hex> --fail-on-regression
```

`config` is a JSON record in `RunStarted`, not an applied setting. Group reports with `--by config` or a field such as `--by config.effort`; a comparison lists changed config fields without treating them as a regression. Keep secrets out of it. [`examples/config-from-db`](../examples/config-from-db) shows the pattern, and its [studio](../packages/studio/README.md) (alpha, parked) edits the candidate before the gate sees it.

## An example report

Run the report command from the repository root.
The report below is generated from the committed history of [`examples/compare-models`](../examples/compare-models). The example READMEs show the other reports: [`support-triage`](../examples/support-triage/README.md), [`config-from-db`](../examples/config-from-db/README.md) and the [routing report](../examples/compare-models/README.md#routing) of `compare-models`.

The `replay:` rows track judge tokens and cost only. Their 100% judge share excludes task calls. Including task calls, the recorded costs were $0.006398272 for Ling and $0.008614139 for GLM. Replaying these replies makes no paid calls.

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/compare-classify --by model --format markdown`, without its `Source JSONL` lines:

### trialkit report

1 eval, 6 runs, from 2026-11-02 03:28 to 2026-11-23 10:48 UTC. Series by model.

#### compare-classify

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

The pull-request comment uses the Markdown from `trialkit compare --format markdown`. The [complete comments and reproduction commands](../examples/history/outcomes/README.md) use one baseline and three heads from a fake provider and a cassette. No command makes a paid call.

In a workflow written by `trialkit init`, a replay failure comes first in the artifact and comment. Any comparison below it is diagnostic; the workflow did not pass. If there is no new artifact, the comment says `Not compared` instead of reusing an earlier verdict.

Use `--no-gate-rate` to turn off the paired rate condition, not coverage. If a fixed-trial comparison is missing requested trials, the gate still fails for coverage.

| Outcome                         | `Gate failed:` categories           | Key evidence                                       | What to do next                                                            |
| ------------------------------- | ----------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------- |
| Regression                      | `quality regression`                | Tagged `refund`: pass to fail.                     | Fix or justify; do not re-run hoping for green.                            |
| Provider outage                 | `errors (infrastructure), coverage` | HTTP 503 from the provider.                        | Re-run when the provider is back.                                          |
| Replay miss after a prompt edit | `errors (infrastructure), coverage` | HTTP 404: no matching recording; inputs unchanged. | A person records the new request, commits the cassette and compares again. |

For intentional dataset edits, follow [Dataset changes](#dataset-changes). Read the [full comments](../examples/history/outcomes/README.md#regression) for the evidence behind each outcome.



## Python

Use the [pytest example above](#guide-unit-tests-component-evals-and-black-box-evals) after you install `pytest-trialkit`. Use the [installed Python CLI](../README.md#reports-and-ci) for Markdown and JSON; HTML needs the npm CLI.

- Install `trialkit-scorers` and `trialkit-judge` separately when you need them.
- Use `eval_suite(definition)` to share a definition between tests and scripts. Use `--dist loadfile` for a module eval or `--dist loadscope` for a class, so xdist does not split the run.
- Use a plain `def` for a blocking SDK call. Blocking in `async def` prevents the event loop from enforcing the deadline.

See [`pytest-trialkit`](../python/pytest/README.md), [`trialkit-core`](../python/core/README.md), [`trialkit-scorers`](../python/scorers/README.md) and [`trialkit-judge`](../python/judge/README.md) for options, defaults and fake-model tests.

## Cases from a file

Use a reviewed file when a test and a script share cases.

```ts
import { readCases } from '@trialkit/core/node';

const dataset = { id: 'support-tickets-v1', cases: readCases('tickets.jsonl') };
```

Use `id` and `input` for every JSON Lines row or CSV row. Add `expected` and `tags` as needed. In TypeScript, narrow data read from a file before passing it to your application. The [case-file contract](../spec/cases.md) lists fields, rules and diagnostics.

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

## Cases from a database or API

Use `casesFromRows` when cases come from a database or API. Select the case fields you need. The function reads no file and preserves the TypeScript types of known rows.

```ts
import { casesFromRows } from '@trialkit/core';

const cases = casesFromRows(await db.query('select id, input, expected from eval_cases'), {
  source: 'tickets table',
});
```

- `source` names the origin in error messages (`tickets table: row 3: <reason>`); `lines` (one for each row) gives `source:line` instead.
- Load rows before declaring the eval. Vitest, `node:test` and ESM Jest can use top-level `await`; ESM Jest needs `node --experimental-vm-modules`. CommonJS Jest and pytest need a file snapshot before collection. Create it in Jest `globalSetup` or a script before pytest. Read it with a synchronous case reader.
- Select only case fields in the query: any other column is an error.

See the [core reference](../packages/core/README.md#cases-from-rows) and the [Python reference](../python/core/README.md#cases-from-rows). The alpha [studio](../packages/studio/README.md) can edit these cases on a page and run them.

## Draft cases with a model

Use `generateCases` (from `@trialkit/judge/generate`) when you have a few real cases and want more to review. It asks a model once for `count` new candidates, from seed cases, source documents or a description, and returns rows. `writeCases` (from `@trialkit/cases/write`) saves them as a YAML or JSON Lines draft. A person edits the draft and copies the approved cases into the dataset: the references that a model writes are not ground truth.

The writer checks the draft rows before it creates the new file. In Python, use built-in JSON value types for case data. Use YAML for drafts within its 64-level limit or JSON Lines for deeper data.

- Pass the destination dataset as `existing` to avoid repeat inputs. Keep generation metadata so a reviewer can find the source.
- Run the generator in your app with its own credentials. [`examples/generate-cases`](../examples/generate-cases) uses a fake model and makes no paid calls.

The [TypeScript](../packages/judge/README.md#generate-cases) and [Python](../python/judge/README.md#generate-cases) references have the code, options, limits and errors.

## Draft cases from production traces

Use `trialkit cases from-traces --error` to select traces with an error span. Pass an OTLP/JSON, Phoenix or Langfuse export file, or a directory of JSON Lines exports. Without a filter, the command selects all traces up to its limit. `--score-below` uses scores in GenAI evaluation events; it does not read Langfuse's separate scores export.

Pass a redaction module, or use `--no-redact` only if you mean to keep the original data. Review both the draft cases and the separate evidence file before committing. The observed output is evidence, not `expected`.

Return plain data from your redactor. A diagnostic for an invalid return leaves out the rejected data and any exception raised while reading it.

Inspect the reported problems before using the surviving cases. Pass the destination cases as `existing` to skip duplicate inputs and IDs. The [trace contract](../spec/traces.md) lists supported formats, redaction rules and diagnostics.

The [CLI reference](../packages/cli/README.md#cases-from-trace-exports) lists the flags. The [TypeScript](../packages/cases/README.md#cases-from-traces) and [Python](../python/cases/README.md#cases-from-traces) APIs also accept custom pickers and redactors.

## Agent sessions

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

- Record parents before children. Add usage with `ctx.addUsage`; spans do not count tokens.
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

### Import existing OpenTelemetry spans

Use the converter when your app already collects finished SDK spans locally.

```ts
import type { TrialContext } from '@trialkit/core';
import { type ReadableSpan, spansOf } from '@trialkit/core/otel';

export function record(finishedSpans: readonly ReadableSpan[], ctx: TrialContext) {
  for (const span of spansOf(finishedSpans)) ctx.span(span);
}
```

Give the app's provider a local span collector. Pass an `origin` if the report needs trial-relative times. The [span contract](../spec/agent-spans.md#opentelemetry-imports) defines what the converter keeps.

To send eval spans through your app's tracer, use the OpenTelemetry reporter. The [TypeScript](../packages/report-otel/README.md#send-to-langfuse) and [Python](../python/report-otel/README.md#send-to-langfuse) references show Langfuse and Arize Phoenix exporter setup. Outcomes and scores remain custom span attributes, not backend evaluation records; keep JSONL for trialkit reports and comparisons.


## Level 3: a black-box eval

Use a black-box eval when a change crosses steps, or when you need what users see: measure the product through the same interface as a user.

```ts
import { infrastructureError, type TrialContext } from '@trialkit/core';

async function callTriage(url: string, ticket: string, ctx: TrialContext) {
  ctx.attach('request', { method: 'POST', path: '/triage' });
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
      signal: ctx.signal,
    });
    text = await response.text();
  } catch {
    // The transport error can include the full URL. Do not put it in eval history.
    throw infrastructureError('POST /triage: request or body read failed');
  }
  ctx.attach('response', { status: response.status });
  if (!response.ok) throw infrastructureError(`POST /triage: HTTP ${response.status}`);

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    // A parser error can quote the response body.
    throw infrastructureError('POST /triage: response is not JSON');
  }
  if (
    body === null ||
    typeof body !== 'object' ||
    !('category' in body) ||
    typeof body.category !== 'string' ||
    !('priority' in body) ||
    typeof body.priority !== 'number' ||
    !('summary' in body) ||
    typeof body.summary !== 'string'
  ) {
    throw infrastructureError('POST /triage: response needs a category, priority and summary');
  }
  return { category: body.category, priority: body.priority, summary: body.summary };
}
```

- Check the configured environment once with a deadline. If that check fails, skip the cases and report a setup failure. If a later POST hangs, the trial deadline applies.
- Score a valid response with deterministic scorers. A wrong category or priority is a failure; an unreadable or malformed service response is infrastructure. Keep scoring outside the request and parse guards.
- Attach only safe diagnostics, such as the route and status above. The eval can still record its inputs and outputs: use synthetic data and a test service, or redact inputs and outputs before the eval records them. Use a request or trace ID only if it is safe to record. Run shared-environment evals on demand or on a schedule, not as a PR gate.

[`examples/blackbox`](../examples/blackbox) and the [support-triage black-box eval](../examples/support-triage/evals/triage.blackbox.ts) show health checks, shape validation and replay.

## Choose the level

Use this path when a black-box failure needs a durable fix.

| Failure                     | Next test                                   |
| --------------------------- | ------------------------------------------- |
| A public request fails      | Find the failing step in its trace.         |
| One step is wrong           | Add the case to that step's component eval. |
| Code around a call is wrong | Add a unit test with a fake reply.          |

Keep the component case after the fix. It protects the regression in PR CI.
