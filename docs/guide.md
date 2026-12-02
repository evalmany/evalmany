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

- Call the production function. Pass `ctx.signal` to its model call and send its usage to `ctx.addUsage`, so that cancellation, token budgets and reports work.
- `run(input)` calls `task` for one trial; `score(scorer, output, expected?)` records a score. TypeScript infers both from `task` and the scorer: write no generic argument.
- `it(name, marks, body)` declares one case, with the marks `tags`, `metadata`, `skip` and `xfail`; `it.for(rows)` declares a table. Mark held-out cases and cases that the prompt quotes in `metadata`.
- A failed `expect` or score fails the trial. A body can catch a task error to assert a refusal, but it owns the verdict and can pass if it swallows an infrastructure error: rethrow it with `if (isInfrastructureError(error)) throw error`. A scorer's infrastructure error and misuse still end the trial in `error` when caught.
- A task that calls an HTTP API by hand must throw `infrastructureError(message)` for a reply that is not 2xx: a plain `Error` is a `fail`, and it lowers the pass rate on every outage. See [Errors and failures](#errors-and-failures).
- `trials`, `verdict` and `earlyStop` decide each case ([Trial policies](#trial-policies)). `labels: { model }` names the series that [reports and `compare`](#history-and-reports) group by. Runner adapters copy labels at declaration.

Recorded spans validate IDs incrementally, without rescanning the earlier spans on every append. An invalid append reserves neither its ID nor a parent.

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
  Suite declarations capture ordered case IDs and marks before hashing. Later edits to the case list or marks do not change dispatch, results or coverage. With pytest, collection hashes the declaration. Each session or worker suite uses the declared scorers and checks, and hashes its registered payloads again when the run starts.
  Python dataset and case IDs and mark values use built-in types, not subclasses. Metadata may be a mapping with built-in keys and values.
  TypeScript core reads run options before validating their values. Both forms of suite capture config at declaration, not when the first test runs. A config hook cannot change the captured token budget.
  A definition suite also captures its trial policy at declaration. The checks and reports use the same policy as the trials.

pytest definition suites exclude `skip` marks from look-ahead and run serially when a native `skipif` or `xfail` mark or an application fixture can decide admission during setup.
In both languages, the closing hook reports a look-ahead failure if the case's runner test did not report it. In TypeScript, a serial case whose filter closes the suite fails its runner test without starting work.
Each marked pytest scope must own a case; a separately marked descendant cannot supply it. Selecting a pytest case by name or node ID does not reduce the dataset that set checks cover.
Vitest and Jest `.not.toPass()` refusals stay misuse errors even when caught, without calling a scorer.
pytest-xdist partial-check diagnostics name only missing covered cases, after excluding pytest skips from every worker.
Empty native pytest tables skip by default; set `empty_parameter_set_mark=fail_at_collect` to gate on missing data while preserving explicit skips.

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
- In both Python eval forms, a cancelled scorer records no score, even if it returns a value with cancellation still pending. In the test form, a timeout before the score coroutine starts does not count as awaiting it. An earlier sticky error keeps its original reason.

## Trial policies

Use a trial policy when output can vary between otherwise identical calls.

- Set `trials`, `verdict`, `earlyStop` and `errorRetries` at the top level of `defineEval` or `describeEval`; there is no `policy` key. The [core reference](../packages/core/README.md#trialpolicy) has defaults and validation rules.
- `verdict` is `'all'`, `'majority'` or `{ atLeast: n }`, counted over `trials`. `earlyStop` stops when the remaining trials cannot change the verdict. `errorRetries` adds trials for infrastructure errors only; errors never count toward `trials`.
- An early failing verdict says `earlyStop ended the case` when fewer counted trials ran. Set `earlyStop: false` (`early_stop=False` in Python) to run the full counted-trial policy.
- `ctx.skip(reason)` is not a trial. Before a verdict it skips the case; after a verdict it keeps the verdict. Its tokens still count toward a token budget.
- A case that needs another bar gets its own eval with a distinct name, not a per-case policy: `describeEval('support-triage-strict', { task, trials: 20, verdict: { atLeast: 16 } }, declare)`. Each eval is its own run and report series. To compare runs, use the same `trials` and `earlyStop: false`: early stop biases multi-trial rates.
- Use `--k 1,3` with `report` or `compare` to show pass@k and pass^k. pass@k estimates whether any of k trials pass. pass^k estimates whether all k pass. These estimates require fixed trials; for multiple trials, set `earlyStop: false`. The CLI does not gate on them. Use the case verdict to gate at k = `trials`: `'all'` for pass^k or `{ atLeast: 1 }` for pass@k. The [statistics reference](../packages/core/README.md#statistics) lists estimator functions.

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
A short fixed-trial sample suppresses the paired interval and fails an enabled rate gate for incomplete coverage, not a quality regression.

Python gives each custom check, reporter and caller its own evidence. Editing score data or a result cannot change another consumer's view. In a custom check, a retained trial exception carries only its name and message.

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
- An abort takes effect when core observes it. It does not replace a deadline that already stopped the trial.
- On Node.js 22, `--test-timeout` also applies to each test file, and the adapter cannot change that. Leave the flag out or use a large value ([node:test adapter](../packages/node-test/README.md)).

Core checks the captured clock at callback entry and settlement. Equality with the deadline is on time; an early timer wake does not stop work, and a later run guard does not replace an earlier trial timeout. A cut trial or caller cancellation makes the run not `ok`, even after a decided case verdict. In TypeScript, pass `controller.signal`, not the controller itself. Python options use snake_case; unknown camelCase keywords suggest the Python spelling.

Closing an abandoned eval suite stops active cases before closing reporters. Python waits for bounded async cleanup and for any initializing run to finish its reporters. Later task and body calls do not start. Concurrent calls of one suite test share its in-flight result; later calls replay it. Usage sums fail closed: an overflowing contribution leaves counters unchanged and keeps a complete non-OK history with finite totals.
Suite closing is the designed run end, not caller cancellation. It adds no `stoppedBy: 'signal'` for the work it cancels.
Caller cancellation that cuts a running trial records `stoppedBy: 'signal'`, even on trial one with no retries. This is distinct from suite closing, including when cases run concurrently.
Python scorer-initiated cancellation ends the trial as infrastructure even when caught, and cancels unfinished scorer siblings.
A run-level usage refusal also stops running and later work. Its case ends in `error`; the summary records `stoppedBy: 'error'` only if work was cut or prevented.
Core reads each usage field once. Unreadable usage passed directly to core is misuse; malformed usage from a judge's model or decision client is infrastructure. Neither can partially charge total or source counters.
The run adds only the usage details that are known for the entire trial, separately for the total, the task and the scorers.
Calling `ctx.skip()` does not bypass usage validation. If the skipped trial's usage overflows the run aggregate, core records a misuse error trial, completes the case in `error`, and stops later work.
The error trial keeps all recorded diagnostics: attachments and logs, metrics, trace id and spans.
Its recorded duration stays nonnegative even if the clock moves backwards.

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

`exact` treats an invalid reached reference as a dataset error. It checks the reference before reading the corresponding output and reports the first difference without showing the rest of the container.

`schema` checks the whole issue list but reports only the first five reasons. A malformed validator result is an error, not a bad model answer.

`toolCalls` requires each selected slot to hold a call. When comparing arguments, it requires a JSON object, not a JSON-encoded string.

Case-insensitive `exact`, `includes`, `editDistance` / `edit_distance`, and stagnation in `loopCheck` / `loop_check` use the same Unicode lowercase rules. Case-insensitive `regex` uses each runtime's rules.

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
- Core snapshots diagnostic `data` when it accepts a scorer or set-check result, keeping object key order. Reusing a diagnostic object cannot rewrite earlier evidence. Unreadable returned metadata is misuse, not a quality failure.
- TypeScript freezes recorded diagnostics. Python gives a custom check its own copies of the diagnostics, so it cannot change the evidence a later check or reporter reads.
- Python scorers return `ScoreValue(value, passed)`, not a TypeScript-style dictionary.
- `numeric`, `setMatch`, `includes`, `editDistance` and `membership` check the expected value before selecting or validating output in both languages. When they use the case expectation, a missing or invalid reference is a dataset `error`, even with invalid output; a valid fixed `expected` option does not require a case expectation. Invalid output with a valid reference is a `fail`.

Passing set-match, edit-distance, ROUGE and BLEU reasons retain three decimals. Failing reasons print the raw compared score, so they do not appear to meet a missed threshold.

Numeric comparisons use doubles in both languages, including Python integers and numeric tolerance options. Values that round to the same double compare as equal.

BLEU and membership use a snapshot of at most 100 reference strings. Membership checks every alternative after normalization before it reads output. An invalid alternative is a dataset error even when an earlier reference matches.

ROUGE and BLEU also validate the reference before the output picker. Edit-distance validates its reference limit after case folding at that stage.

`includes` owns its fixed expected list, so later configuration-list changes cannot alter the check.

In Python, a schema scorer's plain output picker and validator run off the event loop, so blocking selection does not block other trials. Async validators remain on the event loop. Read mappings by key and other objects by attribute. For attribute reads, `AttributeError` means absent; other read exceptions are errors. In either language, a malformed validator result records misuse, not a failing score.

Loop checks treat a missing or non-string message-part type as invalid evidence, not as a model call without text. A valid tool-call part can still end a text run.

`exact` treats a nonfinite expected number as misuse when it reaches that value. In TypeScript the same rule applies to expected `bigint`, `undefined`, symbols, functions and arrays with invalid lengths. A non-JSON value in the task output cannot match a valid reference.

An ordinary exception selecting the expected reference is dataset misuse, with scorer and case context. An ordinary exception while validating that reference during a trial is also misuse and records no score. Selecting or validating output can still cause a quality failure. Infrastructure and cancellation keep their original classification.

Name-only tool matching skips argument access entirely when arguments are ignored. In TypeScript a tool call can expose its result through a class getter. In Python the scorer reads the mapping entry, including a custom item lookup. Ignoring results leaves them unread. The scorer checks a fixed reference at creation, before any trial. An infrastructure error while reading a result during a trial ends that trial in `error`.

Ancestor-name loop checks traverse the span forest once and materialize only the selected chain. The first violating span is still selected in record order.

BLEU uses reproducible double arithmetic in both languages, including exact threshold boundaries. Its recorded score, verdict and reason use the same value; no verdict-only tolerance is applied.

An `expected` picker that returns no value reports `expected picker returned no value for case <id>`, not a missing case reference.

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

- A real model replaces the fake: `openaiModel({ client, model })` from `@trialkit/judge/openai` wraps the app's OpenAI-compatible client. Core caches no task or judge response, and sends no `temperature` unless you set it.
- Use it like any scorer: `await score(summary, triage)` in a test, or in the `scorers` of a definition. The judge sees only selected evidence. Conversation judges validate hidden fields without disclosing them, and a returned DAG score cannot change its configured window. DAG free text uses JSON escaping; structured defaults remain strict JSON.
- A failed call, broken HTTP stream or missing or unreadable reply is infrastructure `error`, not a bad answer. Known refusal tokens and cost still count. A picker that returns invalid evidence is misuse; an ordinary picker exception remains a quality failure.
  The judge does not inspect invalid envelope values when naming a required field.
  An exception from a top-level reply field or a usage count or cost keeps its cause. The same guarantee does not apply to custom accessors inside the structured payload.

Each score records the template, system-prompt hash and judge model. Custom schemas are snapshotted at creation; later edits cannot change requests. Do not edit a released template. Where possible, use another model family than the model under test.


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

- Score it with `await score(preference, { request, baseline, candidate })`. The judge asks twice, with each response first once; when the two answers disagree, the result is a `tie`, and `data.orderConsistent` is `false`. Cancellation before the second order starts no second model call.
- The score is 1 when the candidate wins, 0.5 for a tie and 0 when the baseline wins. By default a tie passes, including an order-flip tie; `passLabel` (`pass_label` in Python) changes the rule. A judge that always prefers one position gives only passing ties, inflating trial pass rates. Calibrate it on labeled pairs and read `orderConsistent`. The CLI's separate not-worse rate excludes recorded order flips.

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
).map(([id, input, text, label]) => ({
  evalCase: { id, input },
  output: { summary: text },
  label,
}));

const report = await calibrate(summary, labeledOutputs);
expect(report.errors).toEqual([]);
expect(report.agreementInterval.low).toBeGreaterThanOrEqual(0.7);
expect(report.kappaInterval.low).toBeGreaterThanOrEqual(0.4);
```

The ten scripted examples agree in both classes: the Wilson agreement lower bound is about `0.72247`, and the mapped kappa lower bound is about `0.44493`. Both gates pass. These examples test the wiring, not real judge accuracy; replace them with human-labeled application outputs.

- Labels are human decisions: a boolean for a rubric judge, a string for a classifier. They are not case `expected` values. Other kinds are rejected before any calls; mixed-kind confusion matrices use `boolean:` and `string:` keys.
- Read agreement and Cohen's kappa together. If human labels vary, an always-pass judge can have high agreement, but kappa is 0 and its interval includes 0. Gate on `agreementInterval.low` and `kappaInterval.low`. See the [calibration contract](../spec/calibration.md#calibration-report) for sample-size examples and interval assumptions.
- Compare `report.judge` with the eval scores before reusing calibration. The [judge reference](../packages/judge/README.md#calibrate) lists text and decision identity fields. Editing a step judge's returned score cannot change the policy that later scores record.
- Label real outputs with the judge hidden, include boundary cases, reserve a holdout set and calibrate again after a rubric, template or judge-model change.
- Use `calibrate(judge, labeled, { repeats: 3 })` to check variance on fixed outputs. Inspect `report.stability`; its [contract](../spec/calibration.md#stability) defines the counts and error rules.
- In TypeScript, aborting calibration prevents the next text or decision invocation, even if the client ignores the signal.

Use recorded judge replies in CI. The [judge reference](../packages/judge/README.md#calibrate) explains calibration reports and classifier labels.

## Optional metric recipes

Use a built-in metric when code cannot decide entailment, relevance, observed completion or a conversational obligation. The metric fixes the prompt and you supply typed evidence. These are trialkit definitions, not DeepEval-compatible numbers.

```ts
import { metricJudge } from '@trialkit/judge';
import { faithfulnessV1 } from '@trialkit/judge/metrics';

export const faithful = metricJudge(faithfulnessV1, { model });
```

- Give the evidence as the second argument of `score` (`await score(faithful, { request, answer, sources })`), or build it from the case and the output with `evidence` in a definition. Python: `metric_judge(faithfulness_v1, model=model)`, with `faithfulness_v1` from `trialkit.judge.metrics`.
- Refusal and escalation labels describe behavior, so their judges require `passLabel` or a per-case `expectedLabels` picker (`pass_label` or `expected_labels` in Python). Clarification also identifies needless questions; request resolution grades the whole conversation. For scope adherence, use `topicAdherenceV1` with a scope rubric and the reply's target.
- Use [plain JSON data](../spec/metric-evidence.md#plain-data) for conversation, MCP and span evidence. Pass an assistant turn ID as the target, not the turn object. Invalid data is misuse before a model call.
  A conversation has at most 500 container levels. MCP checks depth and canonical UTF-8 size during the copy, including calls after a target. Span limits count only recorded fields. Projection stops before reading the next span if the projected calls exceed the byte limit.
- A decision metric checks its client, name and built-in question set before it calls your pass rule. It uses the same checked probabilities for the grade, confidence and recorded evidence.
- The [judge reference](../packages/judge/README.md#metric-judges) lists every metric with its evidence fields and rules; the [template contract](../spec/judge-templates/README.md) defines the prompts.
- Calibrate a metric on your own labeled data before it gates anything. The [person-run example](../examples/metric-recipes/README.md) has the paid calibration commands for both languages; CI runs none.

## Set checks and thresholds

Use a set check when a requirement applies to a slice or to the whole eval.

Case filters and set-check selectors must be synchronous. An async predicate is misuse; core does not treat its promise or coroutine as a match. Effective-count Wilson intervals remain finite and inside `[0, 1]`, even for subnormal sample sizes.
Python closes a refused, unstarted coroutine. It cancels unfinished Tasks and Futures on their owner loop and observes their errors.

```ts
import { rate, tag } from '@trialkit/core';

export const checks = [
  rate({ name: 'deterministic regressions', where: tag('regression') }).atLeast(1),
  rate({ name: 'overall', over: 'trials' }).notWorseThan({ passes: 222, n: 240 }),
];
```

- Use `atLeast` for an absolute requirement on deterministic cases. For a sampled baseline, `notWorseThan` fails only when the 95% interval of the change is wholly below zero. A threshold from the baseline's lower bound alone does not account for noise in the new run.
- `over: 'cases'` is the default and suits must-pass slices. A majority verdict can hide trial-rate drift; `over: 'trials'` is more sensitive to that drift. It needs fixed trials: with `trials` above 1 and `earlyStop` on, the run throws a `RangeError` before any trial runs, so set `earlyStop: false`.
- The first matching rule decides the check: no covered case is misuse; missing or skipped covered cases make it partial (`skip`, or `fail` with `partialChecks: 'fail'`); otherwise any covered case in `error` makes it `error`.
- A check over only `xfail` or `xpass` cases skips without being partial. A runtime skip outside that check's `where` does not fail the closing hook.
- An incomplete fixed-trial sample fails the suite once: in the checks test if it reports failure, otherwise at close. Leaving out a separate case does not hide missing observations; a skipped check gives its name and observed/requested counts at close.
- If the runner skips or interrupts the checks test, suite close reports any failed checks that the test did not report.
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

Use replay when required CI must exercise the real request builder, SDK and parser without a model call. `recordingFetch` returns the upstream reply and captures a clone. Always await `close()` before using the cassette to replay. It refuses new requests, cancels request-body preflight and unfinished recordings, and waits for pending saves, not the network. `readCassette` and `writeCassette` read and write the file (`@trialkit/replay/node`). The [replay reference](../packages/replay/README.md#example) has the code.

To stop an SDK stream, abort its request signal. Cancelling only a Fetch body may wait until capture finishes or the recorder closes. Start a recording run with a fresh cassette path to keep the previous recording.

- Give either wrapper to the app client's `fetch` option. Both languages normalize ASCII host escapes, path backslashes, and numeric IPv4 spellings to shared URL keys. Python refuses request and cassette hosts that are non-ASCII after percent-decoding, raw or escaped, including `café.fr`. Errors name only the host, never the URL, path, or query. Pass plain ASCII or WHATWG punycode instead: stdlib IDNA 2003 cannot match WHATWG Unicode rules, so Python performs no IDNA conversion in the key path. Non-default ports such as `0` remain distinct. Headers count only when `matchHeaders` names them, and credentials must be redacted.
- A missing HTTP request or an exhausted saved-response list gets a replay 404. An SDK throws on it, so the trial ends in `error`; with plain `fetch`, check `response.ok` and throw `infrastructureError`. Changing only a case ID, tag or expected value does not require a new cassette unless that change enters the HTTP request. Record changed requests intentionally. `auto` serves only replies present when the wrapper starts and records each further eligible reply for future wrappers.
- Cassettes hold valid 2xx JSON replies and streams. Calls reserve saved replies in invocation order within each method and normalized target; a stalled body does not block other targets. New replies append in completion order. Replay tests wiring and scoring, not a new model sample: fix a bad recording and record again; do not edit it or hide it with `xfail`.

Use the same wrapper for task and judge calls. The [replay reference](../packages/replay/README.md) covers cassette matching, redaction, streams and files, and [`examples/replay`](../examples/replay) runs a whole eval offline.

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

TypeScript preflights a native `Request` on a clone, with fixed 16 MiB and 30 s caps and the effective abort signal. Without Fetch overrides, the recorder also forwards an unread clone that preserves referrer, policy, and the Node.js request-scoped dispatcher, so upstream does not consume the original. With explicit overrides it forwards the original input and captured overrides. Explicit text or UTF-8 byte `init.body` avoids preflight clone buffering. Multipart bodies are refused before upstream access.

TypeScript reads Fetch fields before enumerable own init extensions, once per property, including inherited fields and a null signal override.

Selecting `content-type` also matches Fetch's inferred text and form media types. A URL/init call and an equivalent native `Request` select the same recording.

Replay configuration, cassette-file validation, and request-body refusals are misuse `error`s, not quality failures. Errors thrown by the app's upstream keep the normal core classification.

Invalid UTF-8 is not recorded with replacement characters. Live bytes stay intact; corrupt cassette files raise a read error with their path.

Replay rejects an invalid Fetch signal before selecting a saved reply or calling upstream. It checks for abort after each preflight body read and before dispatch. An earlier abort does not consume a saved reply.

Malformed replay URLs identify the field and failed rule: absolute URL, valid host, or valid port. Raw URLs, user information, and query values do not enter those errors.

Deep response bodies accepted by the cassette reader remain replayable and writable without using the language call stack.

Pass plain JSON data to a recorder or replayer. Both languages reject custom containers, getters, serialization hooks, and non-finite numbers before upstream or save. The wrapper uses its own deep copy.

Expanded and compressed IPv6 addresses share a portable key in both languages, including IPv4-mapped forms and non-default ports.

Native Python recorders clean up the responses they buffer and preserve a read error if that cleanup also fails. Transport shutdown runs in the caller's task. A control-flow exception already unwinding an HTTPX context stays primary. Ordinary transport shutdown preserves a retained failure and adds at most one shutdown note. For responses handed back unread or after incomplete capture, a live close error reaches the caller separately.

Selected header octets use portable Latin-1 code points. Native HTTPX combines repeated selected values in wire order. In a stdlib `HttpRequest.headers` mapping, precombine each selected header and `content-type` into one value; do not supply multiple case spellings. If an old HTTPX recording used non-ASCII values in selected headers, [replace the affected cassette before replay or `auto`](../spec/replay.md#matching-options-and-credentials).

Hand-written stream replies need portable HTTP headers and decoded chunks; omit `content-encoding` or use `identity`. A nonportable or conflicting `Content-Type` leaves the response unrecorded.

Fetch and native HTTPX cap capture at 16 MiB after content decoding for both JSON and streams without cutting the live body short. Native HTTPX also checks a raw-read cap when it can see wire bytes. The Python stdlib recorder has no JSON capture cap and raises during the request if a stream exceeds the cap.

Live Fetch replies keep their upstream URL, type, and redirected metadata, including through clones. They do not wait for cassette saves. Replay has no original URL or redirect history.

See [what a reviewer sees on a pull request](#what-a-reviewer-sees-on-a-pull-request) for a prompt edit that misses its recording, beside a quality regression and a provider outage.

Python's [`trialkit-replay`](../python/replay/README.md) shares these cassettes. Use `trialkit.replay.httpx2` for the current OpenAI and Anthropic SDKs, or `trialkit.replay.httpx` for older SDKs: give `recording_transport` or `replay_transport` to that technology's client. For `trialkit.judge`, give the stdlib `recording_http` or `replay_http` as `transport`. See the [pytest recipe](../python/pytest/README.md#record-and-replay). A miss or used-up recording is a trial `error`; plain HTTPX callers must call `raise_for_status()`.

Native Python buffers eligible responses before delivery, but on a capture failure before EOF it returns the wire prefix and the remaining native stream without buffering more. Raw iteration on a successfully buffered reply raises `StreamConsumed`; replay still streams the saved chunks.

Unknown replay options, including Python keyword arguments, are misuse errors. Their messages name the option, never its value.

Python publishes new cassette entries with their first response already present, so an overlapping file save never sees a transient empty entry.

An invalid Python `cassette_saver` path is setup misuse. Use a non-empty string or text path object; byte-returning path objects are refused.

The first append to a seeded request replaces that entry and its response list. Read updated entries from the same cassette, not from a previously held entry reference.

Local capture and save failures do not change a completed upstream reply. Fetch and native Python report the first infrastructure failure on the next request and on recorder shutdown, without repeating the completed call. After the last response, call `await record.close()` in TypeScript. In Python, the request runs its save before returning. Wait for all requests before closing the HTTPX client; close does not wait for saves elsewhere.

For Python file saves, pass `save=cassette_saver(path)` from `trialkit.replay`. Share one callback per destination. Its lock covers snapshot creation and replacement; a plain lambda around `write_cassette` does not order overlapping saves.

Re-record old Python cassettes made from literal HTTP(S) path backslashes: their former `%5C` key does not match the new WHATWG slash key.

Cassette writers validate response JSON and replace files atomically. The TypeScript writer applies reader validation to its exact output and compares it with a pre-hook snapshot, so hooks cannot silently omit or replace data. Invalid response values or a failed write leave the previous recording intact. A request body permits exactly 500 canonical JSON levels; key and file envelopes do not count. Response JSON does not use that limit.

## History and reports

Use JSON Lines history when you need trends, a pull-request gate or a comparison between runs.

```sh
npx trialkit report eval-history --by model,prompt --out eval-results/report.html
npx trialkit report eval-history --by model --format markdown
npx trialkit compare eval-history eval-results --format markdown --out comparison.md --fail-on-regression
```

Keep one JSONL file per run in a branch, bucket or CI artifact. Label runs with `model` so reports and comparisons can group them. [`examples/compare-models`](../examples/compare-models) shows a model comparison.

Reports show trends, case consistency, score histograms and flips. They warn when a dataset, policy, scorer version or judge changes. Keep HTML private: it contains case inputs and outputs. Write it under the ignored `eval-results/` folder.

Use a separate output path. An output file or a new output folder must not alias an input. For missing inputs, including dangling link targets and an explicitly allowed missing base, the CLI checks exact resolved absolute paths after platform normalization, without folding case. See the [output path rules](../spec/cli.md#output-paths).
On Windows, a trailing separator after normalization does not distinguish a missing name.
On Windows, use ordinary paths for file output and missing inputs when writing a file, not verbatim `\\?\` paths.

Read [An example report](#an-example-report) for a complete generated report and its interpretation.

Read the comparison's coverage line before its rates. The summary separates quality regression, errors, coverage and cost. An outage or replay miss is an error, not a quality regression. The [regression rule](../packages/cli/README.md#the-regression-rule) owns the exact conditions, exceptions and statistical limits.

A short fixed-trial case keeps its verdict and counts but prevents a paired interval for the
whole comparison series and for tags shared by that pair. If a policy stops trials based on
their outcomes, the interval is unavailable without a fixed-trial coverage failure.

To require a case to keep passing, tag it with `it(name, { tags: ['regression'] }, body)` or Python's `@eval_case(tags=["regression"])`. See the [offline history example](../examples/history).

## Gate a pull request

`npx trialkit init` writes a GitHub workflow ([what it writes](../packages/cli/README.md#init)). Init preserves a saved manifest edit and refuses to replace a file that appears after planning. New files require hard-link support; if a write fails, review the reported paths before rerunning.

Make the same workflow choices in another CI system:

- **Base.** Replay the base commit's evals from its own recordings in the same job. No API key or stored history is needed. Or name saved base runs from a branch or artifact. Baseline preparation must succeed. A recorded baseline stop fails coverage even when every observed verdict compares. A dangling baseline link is unreadable input, not a missing base.
- **Head.** Save each runner's exit code (for example, `exit_code=0; run_evals || exit_code=$?` in a shell) and native report, then run `compare` even when evals fail. An unexplained exit 1, a reported runner lifecycle error, or a dropped or malformed history record must fail replay preparation.
- **Replay check.** Write the comparison to a private file. The generated workflow uses `_compare-workflow` with the same arguments as `compare`; it prints `complete=<file>` only after writing that file. Run `trialkit _check-replay "$runner" "$exit_code" "$report" "$results" "$side" replay-notes.md` for each replay (`head` or `base`). Use the Python CLI for pytest. Publish only after the checks finish and omit an incomplete comparison. A replay failure must come before any diagnostic comparison.
  If the comparison command exits 0 without confirming the write, fail the step and upload nothing, even if replay failed.
- **Gate.** Make the comparison step required, not the eval step. `--fail-on-regression` checks all base and head history files; a standalone `--max-cost` cap checks all head files. An unreadable required file blocks the verdict. Use the [regression rule](../packages/cli/README.md#the-regression-rule) to choose tags and options.
  A standalone cost cap can pass without a quality comparison when `--allow-missing-base` accepts a base with no usable runs.

### Dataset changes

Read the coverage line before accepting an intentional input edit or case removal. In the generated workflow, add the PR label `dataset-change`; this supplies `--allow-dataset-change` and reruns the comparison. The [regression rule](../packages/cli/README.md#the-regression-rule) defines what this option accepts.

## Gate a config change

Use `config` when the setting under test lives outside the code.

```sh
npx trialkit compare history history --by config --base-config sha256:<12-hex> --head-config sha256:<12-hex> --fail-on-regression
```

`config` is a JSON record in `RunStarted`, not an applied setting. Group reports with `--by config` or a field such as `--by config.effort`; a comparison lists changed config fields without treating them as a regression. Keep secrets out of it. [`examples/config-from-db`](../examples/config-from-db) shows the pattern, and its [studio](../packages/studio/README.md) (alpha, parked) edits the candidate before the gate sees it.

## An example report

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

| Outcome                         | `Gate failed:` categories           | Key evidence                                       | What to do next                                                            |
| ------------------------------- | ----------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------- |
| Regression                      | `quality regression`                | Tagged `refund`: pass to fail.                     | Fix or justify; do not re-run hoping for green.                            |
| Provider outage                 | `errors (infrastructure), coverage` | HTTP 503 from the provider.                        | Re-run when the provider is back.                                          |
| Replay miss after a prompt edit | `errors (infrastructure), coverage` | HTTP 404: no matching recording; inputs unchanged. | A person records the new request, commits the cassette and compares again. |

For intentional dataset edits, follow [Dataset changes](#dataset-changes). Read the [full comments](../examples/history/outcomes/README.md#regression) for the evidence behind each outcome.



## Python

Use pytest when your app is Python and you want the same trial policies, JSON Lines records and CLI reports. The example at the top of this guide is the whole setup, after `pip install pytest-trialkit`.

- Scorers and judges are separate installs: `pip install trialkit-scorers trialkit-judge` gives `from trialkit.scorers import exact` and `from trialkit.judge import from_function, rubric_judge`.
- Run `uvx trialkit report eval-results --format markdown` for a report without Node.js. The [Python CLI](../python/cli/README.md) also compares runs and writes JSON reports. HTML reports need the [npm CLI](../packages/cli/README.md#install).
- `eval_suite(definition)` is the shared-definition form. Python and TypeScript write the same JSON Lines events, hashes and run order; the default file is under `eval-results/`.
- Use `--dist loadfile` for a module eval (`--dist loadscope` for a class), so that xdist does not split one run.
- Do not call a blocking SDK or `time.sleep` in an `async def` task. Use a plain `def` for blocking work: core runs it in a daemon thread. When core cancels async trial work, it waits up to 0.25 seconds for cleanup.

See [`pytest-trialkit`](../python/pytest/README.md), [`trialkit-core`](../python/core/README.md), [`trialkit-scorers`](../python/scorers/README.md) and [`trialkit-judge`](../python/judge/README.md) for options, defaults and fake-model tests.

## Cases from a file

Use a reviewed file when a test and a script share cases.

YAML case and mapping readers accept at most one initial UTF-8 BOM. They reject a second at line 1 before checking the directive. Lone-surrogate values and keys fail at their scalar line; duplicate-key errors take precedence over aliases and tags.

Repeated block scalars with leading blank lines do not restart parsing of earlier cases. The scanner preserves literal content and indentation.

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

## Cases from a database or API

Use `casesFromRows` when the cases are in a database or behind an API. It checks each row with the rules of the file readers and returns cases for `it.for`, as above. It reads no file. It copies tags and metadata before validation. Metadata must be a flat object of strings, finite numbers or booleans; a method or nested value in that copy is rejected without serializing it.

TypeScript preserves the input and expected types of a typed row array, so a task still infers its input after `casesFromRows`. Unknown JSON remains unknown unless you supply trusted type parameters; runtime validation still checks case and JSON rules, not an application-specific schema.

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

The writer checks the draft rows before it creates the new file. Use YAML for drafts within its 64-level limit or JSON Lines for deeper data.

- Pass the dataset that the draft will join as `existing`, so that the model does not repeat it. Keep the generation metadata of each row after the review: it records the origin.
- A custom model must return string `text` and a nonempty `model` even with structured output. Empty text is valid. An invalid envelope stops generation before reading usage or the structured payload. Invalid usage also produces no draft.
- The generator checks the whole structured reply's size before its fields and count. The returned case values and IDs use only that checked JSON.
  A bounded validation message does not bound its cause. Logging the full error can show the provider's original message.
- There is no command: run this in a script of your app, with your own credentials. [`examples/generate-cases`](../examples/generate-cases) runs offline with a fake model.

The [TypeScript](../packages/judge/README.md#generate-cases) and [Python](../python/judge/README.md#generate-cases) references have the code, options, limits and errors.

## Draft cases from production traces

Use `trialkit cases from-traces --error` to select traces that have an error span from an OTLP/JSON, Phoenix or Langfuse export. Without a filter, every trace matches, up to the default limit of 50. For exports with GenAI evaluation events, `--score-below` also selects low scores. Langfuse scores are a separate export and are not read by this option. Supply a redaction module, or explicitly opt out with `--no-redact`. The command writes a draft and a separate evidence file with the observed output and spans; it does not turn a potentially wrong answer into `expected`. Review both before committing.

The library's score filter also excludes missing or non-finite scores in hand-built traces. If a redactor returns invalid data, validation errors name the field and received type without copying its value.

Folders contribute regular JSON Lines files and links to them. Pass a `.json` export as an explicit file.

A bad observation or resource in an export page produces a problem without removing valid sibling traces. A malformed span name or reversed time interval gives the record's line number in JSON Lines; a whole `.json` document uses line 1, not the physical line of a nested span. A trace with two roots points to its first source file without a line. Inspect the problems before using the surviving cases.

In OTLP/JSON, null scope `spans` and null `values` in AnyValue arrays and key-value lists are treated as empty. Other non-array values are reported as problems.

Projection validates the complete draft and evidence envelopes before hashing or deduplication. It refuses over-deep values and span strings that canonical evidence cannot write, with a redactor-field misuse error.

Pass the destination cases as `existing` to skip both duplicate inputs and duplicate generated IDs. A discarded candidate does not produce evidence.

Python's synchronous projection rejects async redactors even when no trace matches, and closes an accidentally returned coroutine before reporting misuse. TypeScript redactors may return a promise.

The converter snapshots each redacted input and output before the next callback. A reused redaction buffer cannot change a saved case or its input hash.

Trace readers trim only space and tab from MIME types. They reject invalid timezone offset hours or minutes instead of normalizing them into another instant.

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

### Import existing OpenTelemetry spans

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

A skipped trial span stays `skip`, even when earlier trials decided a passing or failing case. Its case span keeps the case verdict.

A case skipped before it starts still gets a zero-duration case span with its reason and no trial span.

## Level 3: a black-box eval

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

## Choose the level

Use this path when a black-box failure needs a durable fix.

| Failure                     | Next test                                   |
| --------------------------- | ------------------------------------------- |
| A public request fails      | Find the failing step in its trace.         |
| One step is wrong           | Add the case to that step's component eval. |
| Code around a call is wrong | Add a unit test with a fake reply.          |

Keep the component case after the fix. It protects the regression in PR CI.
