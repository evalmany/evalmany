# Migrating to trialkit

This page tells you how to move an existing eval to trialkit. It covers three starting points:

- [From vitest-evals](#from-vitest-evals): evals as Vitest tests, with a harness and judges.
- [From promptfoo](#from-promptfoo): a YAML config that the promptfoo CLI runs.
- [From a hand-written judge](#from-a-hand-written-judge): a prompt string, a model call and a `JSON.parse` in your own code.

Read the [guide](guide.md) first for the three levels of test, and for the way trialkit uses trial policies and set checks. Every code snippet here type-checks against the packages of this repository. Imports end in `.ts` because the [example app](../examples/support-triage) runs TypeScript directly in Node.js. The snippets show the test form first (`describeEval`: each case is a test). The definition form (`defineEval` with `evalSuite`) is for an eval that a script also runs.

The snippets are TypeScript. A Python app uses the same ideas with [`trialkit-core`](../python/core/README.md) and [`trialkit-pytest`](../python/pytest/README.md): a promptfoo `tests:` row is a test function in a module that `describe_eval` marks, or a row of `@pytest.mark.parametrize`; an assertion is an `assert`, or a scorer that the fixture `score` runs; `--repeat` is the `attempts` of the trial policy; and `promptfoo eval` is `pytest`. Python has no built-in scorers, judges or model adapters yet. Write a scorer as a function with the `@scorer` decorator.

## From vitest-evals

vitest-evals 0.17 writes evals as Vitest tests: `describeEval(name, options, (it) => …)`, with `it.for` for a table. The test form of trialkit has the same shape, so a move changes the options and a few calls, not the layout of the file. The claims about vitest-evals on this page come from the README of version 0.17.0 and its npm metadata (the links are at the end of this section), read on 2026-11-01.

### The mapping

| vitest-evals 0.17                                                                 | trialkit                                                                                                                                                          |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describeEval(name, { harness, judges, judgeThreshold }, (it) => …)`              | `describeEval(name, { task, attempts, verdict }, (it) => …)` from `@trialkit/vitest`. `trialTimeoutMs`, `reporters`, `labels` and `checks` go in the same options |
| `harness: piAiHarness({ agent })`, or `createHarness({ run })`                    | `task: (input, { signal }) => app(input, { signal })`: the app's own entry, with no harness                                                                       |
| `const result = await run(input)`, then `result.output`                           | `const output = await run(input)`                                                                                                                                 |
| `it.for(rows)('$name', async (row, { run }) => …)`                                | The same                                                                                                                                                          |
| `await expect(result).toSatisfyJudge(judge, { threshold })`                       | `await score(judge, output)`, with a judge from `@trialkit/judge`. The judge decides `pass`, so there is no threshold                                             |
| Suite `judges`, which run after each `run`                                        | A `score` call in the body, or the `scorers` of the definition form                                                                                               |
| `judgeHarness`, the model of the judges                                           | The `model` option of each judge: a `ModelClient` from `@trialkit/model-openai`, `@trialkit/model-ai-sdk` or `fromFunction`                                       |
| `toolCalls(result)` and the normalized session                                    | No transcript model: assert on the output of the task. Tool-call sequences are an open question ([design section 15](design.md#15-open-questions))                |
| `vitest-evals/reporter`, the JSON report, `vitest-evals serve`, the GitHub action | The reporters of Vitest, which show the trial counts; `jsonlFile`, then `trialkit report` and `trialkit compare`                                                  |
| Record and replay (`toolReplay` on the harness)                                   | `@trialkit/replay`, at the HTTP layer: `replayFetch` for the `fetch` option of the SDK client                                                                     |
| Vitest 4 (peer `vitest >=4 <5`)                                                   | Vitest 4 and 5, Jest 29 and 30, `node:test`, and pytest 8 and 9                                                                                                   |

What changes in meaning:

- Each test runs as up to `attempts` trials, and a verdict rule decides the case (`verdict: 'majority'`). In vitest-evals, a test runs once, as any Vitest test does.
- A throw that is about infrastructure (a timeout, an HTTP error status such as a 401, a 404 or a 503, a network failure, a judge reply that does not parse) ends the trial in `error`, not in `fail`, and pass rates leave it out. Any other throw is a `fail`, with its message as the reason, whether it comes from an assertion, a scorer or your code: a `JSON.parse` error on the output of the model is a wrong answer. See [Errors and failures](guide.md#errors-and-failures). To mark an error of your own as infrastructure, throw `infrastructureError(message, { cause })`.
- A score that does not pass fails the trial, as a failed `expect` does. A judge decides `pass` itself: a rubric judge from its reply, and a classifier judge with its `pass` option.

### An example

The comments name the part of vitest-evals that each line replaces:

```ts
// evals/migrated-vitest-evals.eval.test.ts
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { triageTicket } from '../src/triage.ts';
import { evalSetup } from './setup.ts';
import { summaryJudge } from './triage.eval.ts';

const { target, judge } = evalSetup('openrouter:z-ai/glm-5.3-flash');
const summary = summaryJudge(judge); // was: a judge with a judgeHarness

describeEval(
  'triage',
  {
    // was: harness: createHarness({ run })
    task: async (ticket: string, { signal }) =>
      (await triageTicket(ticket, { ...target, signal })).triage,
    attempts: 3, // new: up to three trials for each case
    verdict: 'majority',
  },
  (it) => {
    it.for([
      {
        name: 'double-charge',
        input: 'I was charged twice for my March invoice.',
        category: 'billing',
      },
      { name: 'outage', input: 'The app shows a blank page since this morning.', category: 'bug' },
    ])('$name', async ({ input, category }, { run, score }) => {
      const triage = await run(input); // was: const result = await run(input), then result.output
      expect(triage.category).toBe(category);
      await score(summary, triage); // was: await expect(result).toSatisfyJudge(judge, { threshold })
    });
  },
);
```

### Checklist

1. Replace the harness with `task`: the function that production calls.
2. Use the value of `run(input)` as the output: remove `.output`.
3. Replace `toSatisfyJudge` and the suite `judges` with `score` calls, and each judge with a `rubricJudge` or a `classifierJudge`. Calibrate each judge (see the [guide](guide.md#calibrate-before-you-trust-a-judge)).
4. Choose the trial fields: `attempts` and `verdict`.
5. Add a `jsonlFile` reporter and labels (`model`, `prompt`), and replace the report UI with `trialkit report`.
6. Record the replies of one real run with `@trialkit/replay`, and run the eval on the recording in CI (see the [guide](guide.md#record-and-replay-model-replies)).

### Sources

- README of vitest-evals 0.17.0 (`describeEval`, harnesses, judges, `toSatisfyJudge`, reporting, `toolReplay`): <https://unpkg.com/vitest-evals@0.17.0/README.md>
- npm metadata of vitest-evals 0.17.0 (the peer range of Vitest): <https://registry.npmjs.org/vitest-evals/0.17.0>

## From promptfoo

promptfoo is a command-line tool. It reads a YAML file, calls the providers that the file names, and checks each output against assertions. A trialkit eval is code: TypeScript that runs in your own test runner (Vitest, Jest or `node:test`), or Python that runs in pytest. It calls the same functions that production calls.

The claims about promptfoo on this page come from its public documentation (the links are at the end of this section), read on 2026-11-01. Check them against the version that you use.

### The mapping

| promptfoo                                               | trialkit                                                                                                                                                                                         |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `promptfooconfig.yaml`                                  | A test file with `describeEval` (`*.eval.test.ts`). For an eval that a script also runs: a definition (`defineEval`) and a test file that calls `evalSuite`                                      |
| `prompts:`                                              | The prompt of the app. The task calls the production function, so the eval does not hold a copy of the prompt                                                                                    |
| `providers:`                                            | The model client that the app already uses. The task calls it. A judge gets its own `ModelClient` (`@trialkit/model-openai`, `@trialkit/model-ai-sdk`)                                           |
| `tests:` with `vars`                                    | One test for each row: `it(id, body)`, or `it.for(rows)` for a table. In a definition: `dataset.cases`, each with an `id`, an `input`, an optional `expected` and `tags`                         |
| `defaultTest`                                           | A function that the bodies call, or a shared array of scorers in a definition                                                                                                                    |
| `assert:` with `type: equals`                           | `expect(output).toBe(value)`, or the scorer `exact`                                                                                                                                              |
| `contains`, `icontains`, `contains-all`, `contains-any` | `expect(output).toContain(text)`, or the scorer `includes` (`ignoreCase`, `mode: 'all'` or `'any'`)                                                                                              |
| `regex`                                                 | `expect(output).toMatch(pattern)`, or the scorer `regex`                                                                                                                                         |
| `is-json`, `contains-json` (with a JSON Schema)         | `schema`, with the validator that the app uses (any Standard Schema v1 library)                                                                                                                  |
| `levenshtein`                                           | `editDistance`. promptfoo compares a distance with a threshold. trialkit gives `1 - distance / longest length`, so convert the threshold                                                         |
| `javascript`, `python`, `ruby`                          | Code in the body that ends in an `expect`, or a scorer of your own: an object with `name`, `version` and a `score` function (in Python, an `assert`, or a function with the `@scorer` decorator) |
| `llm-rubric`                                            | `await score(rubricJudge(...), output)` (see [below](#llm-rubric-to-rubricjudge))                                                                                                                |
| `weight`, a test `threshold`, `assert-set`              | No weights. A trial passes when its body returns, so every `expect` and every `score` passed; in a definition, when every scorer passes. See [Thresholds](#thresholds)                           |
| `metric`                                                | The `name` of the scorer                                                                                                                                                                         |
| `transform`                                             | Code in the body, or the `output` picker of the scorer                                                                                                                                           |
| `--repeat`, `evaluateOptions.repeat`                    | `attempts` and `verdict`: options of `describeEval`, or fields of a definition                                                                                                                   |
| `--filter-pattern`                                      | The name filter of the runner: `vitest run -t <case id>`                                                                                                                                         |
| `--max-concurrency`                                     | `runEval(definition, { concurrency })`. The runner adapters run the cases of a suite one after another                                                                                           |
| `--grader`                                              | The `model` option of the judge                                                                                                                                                                  |
| `promptfoo eval`                                        | The test runner (`vitest run`)                                                                                                                                                                   |
| `promptfoo view`                                        | `trialkit report` and `trialkit compare` (`@trialkit/cli`)                                                                                                                                       |

Some promptfoo assertion types have no equivalent in trialkit:

- `similar` (embeddings), `latency` and `cost`: not built in. Write a scorer for the first. For the others, `ctx.metric(name, value)` and `ctx.addUsage(usage)` record the value on the trial, and `tokenBudget` caps the tokens of a run. No scorer gates on them.
- `factuality`, `g-eval`, `model-graded-closedqa`, `answer-relevance` and the `context-*` types: express the criterion as a rubric for `rubricJudge`, or as labels for `classifierJudge`. Then calibrate it.
- A `not-` prefix: write the negation in your own scorer.

### An example

This promptfoo config runs one prompt on one provider. It checks a ticket summary with a `contains` assertion and a rubric:

```yaml
# promptfooconfig.yaml
prompts:
  - file://triage-prompt.txt
providers:
  - openai:gpt-5-mini
tests:
  - vars:
      ticket: I was charged twice for my March invoice, please refund one of the charges.
    assert:
      - type: contains
        value: billing
      - type: llm-rubric
        value: The summary is faithful to the ticket and invents no amount, date or cause.
```

In trialkit, the output is a value, not text. So the check on the category is an `expect` on a field, and the rubric moves to a judge that `score` runs. The prompt stays in the app.

```ts
// evals/migrated.eval.test.ts
import { rubricJudge } from '@trialkit/judge';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { type Triage, triageTicket } from '../src/triage.ts';
import { evalSetup } from './setup.ts';

const { target, judge } = evalSetup('openai:gpt-5-mini'); // providers:

// assert: type: llm-rubric
const summary = rubricJudge({
  name: 'summary',
  model: judge,
  rubric: 'The summary is faithful to the ticket and invents no amount, date or cause.',
  output: (triage: Pick<Triage, 'summary'>) => triage.summary,
});

describeEval(
  'triage-migrated',
  {
    // prompts: the prompt stays in the app, and the task calls the production function
    task: async (ticket: string, ctx) => {
      const { triage, usage } = await triageTicket(ticket, { ...target, signal: ctx.signal });
      ctx.addUsage(usage);
      return triage;
    },
    attempts: 3, // --repeat
    verdict: 'majority',
    earlyStop: false,
    errorRetries: 1,
  },
  (it) => {
    // tests: one test for each row
    it('double-charge', async ({ run, score }) => {
      const triage = await run(
        'I was charged twice for my March invoice, please refund one of the charges.',
      );
      expect(triage.category).toBe('billing'); // assert: type: contains
      await score(summary, triage);
    });
  },
);
```

Then `vitest run` replaces `promptfoo eval`.

When a script also runs the eval, for example `runEval` over a model matrix, write it as a definition. The same eval, with the scorer `exact` for the category:

```ts
// evals/migrated.eval.ts
import { defineEval, type EvalCase, type ModelClient } from '@trialkit/core';
import { rubricJudge } from '@trialkit/judge';
import { exact } from '@trialkit/scorers';
import type { ModelTarget } from '../src/model.ts';
import { type Category, type Triage, triageTicket } from '../src/triage.ts';

interface Expected {
  category: Category;
}

const cases: EvalCase<string, Expected>[] = [
  {
    id: 'double-charge',
    input: 'I was charged twice for my March invoice, please refund one of the charges.',
    expected: { category: 'billing' },
  },
];

export function migratedEval(target: ModelTarget, judgeModel: ModelClient) {
  return defineEval({
    name: 'triage-migrated',
    dataset: { id: 'migrated-v1', cases },
    task: async (ticket, ctx) => {
      const { triage, usage } = await triageTicket(ticket, { ...target, signal: ctx.signal });
      ctx.addUsage(usage);
      return triage;
    },
    scorers: [
      exact({
        name: 'category',
        output: (triage: Triage) => triage.category,
        expected: (expected: Expected) => expected.category,
      }),
      rubricJudge({
        name: 'summary',
        model: judgeModel,
        rubric: 'The summary is faithful to the ticket and invents no amount, date or cause.',
        output: (triage: Pick<Triage, 'summary'>) => triage.summary,
      }),
    ],
    attempts: 3,
    verdict: 'majority',
    earlyStop: false,
    errorRetries: 1,
  });
}
```

The test file calls `evalSuite(migratedEval(target, judgeModel))`, as in the [guide](guide.md#the-definition-form-when-a-script-shares-the-eval).

### Providers: use the app's own client

promptfoo calls the model itself, through the providers in the config. So the config holds a copy of the request: a prompt file, the model name and the parameters. The copy can differ from what production sends.

In trialkit, the task calls the production function with the production client. Move the prompt and the request builder into the app if they live only in the config. The eval then tests what ships. To compare models, give the task a different client for each model. The example runs one Vitest suite for each model (`evalSuite(..., { name })`), and `examples/support-triage/scripts/run-evals.ts` runs a wide comparison with `runEval` and `concurrency`.

A judge needs a `ModelClient`. `openaiModel` from `@trialkit/model-openai` wraps the `openai` client that the app already has. It reaches OpenAI, Databricks Unity Gateway, OpenRouter, vLLM and any other server that speaks the Chat Completions API. For other clients, use `@trialkit/model-ai-sdk` or `fromFunction`.

### `llm-rubric` to `rubricJudge`

`llm-rubric` and `rubricJudge` work in the same way. Both give a rubric in plain words to a model, and the model decides whether the output meets it. But **verdicts are not comparable between the two, unless the prompt template matches.** These differences are the reason:

- The grader prompt differs. promptfoo has its own built-in prompt for `llm-rubric`. trialkit has `rubric@1`, a versioned template that is data in [`spec/judge-templates/`](../spec/judge-templates). trialkit has no template that copies the prompt of promptfoo.
- The reply differs. According to the promptfoo documentation, `llm-rubric` asks the model for a JSON object with `reason`, `score` (0.0 to 1.0) and `pass`. The `rubricJudge` reply has `reason` and `pass` only, and the value of the score is 1 or 0. A reply with any other field is unreadable, and the trial ends in `error`.
- The default grader model differs. The documentation says that promptfoo picks a default grader from the API keys that it finds. In trialkit, the judge uses the model that you give it, and nothing else.

So a pass rate from `llm-rubric` and a pass rate from `rubricJudge` are two different measurements. Do this:

1. Write the rubric again as the criteria only. trialkit puts the role, the tags and the JSON instruction around it (`rubric@1`).
2. Label real outputs by hand, and run `calibrate` on them (see the [guide](guide.md#calibrate-before-you-trust-a-judge)). Use the same labeled outputs for the judge that you use now.
3. Treat the first run as a new baseline. Do not compare it with the old history.

If you must keep the exact wording of a `rubricPrompt` of promptfoo, load it as a template of your own with `loadTemplate`. The placeholders are `{{input}}`, `{{output}}`, `{{expected}}` and `{{rubric}}`, and the reply must be `{ "reason", "pass" }`. A prompt that asks for a `score` gives a reply that the judge cannot read. Name and version the template (`id`, `version`), and never change a released version.

For a graded result, use `classifierJudge` with labels and a score for each label.

### Caching: nothing to turn off

promptfoo caches the results of provider calls by default, on disk, for 14 days. `--no-cache` or `evaluateOptions.cache: false` turns it off. trialkit has no response cache for a task or for a judge. Each attempt calls the model again, so repeated trials also measure the variance of the model and of the judge.

So remove `--no-cache` from your scripts. If you used the cache to make a rerun cheap, use a recording instead: record the HTTP replies of a real run once, and replay them in CI (see [Record and replay model replies](guide.md#record-and-replay-model-replies)). A replay answers only the exact request that was recorded, so a changed prompt is a visible error, not a stale hit.

### Thresholds

The promptfoo CLI exits with code 100 when a test fails, or when the pass rate is below `PROMPTFOO_PASS_RATE_THRESHOLD`. The default threshold is 100%: no failure is allowed. For a nondeterministic task, such a gate says little.

In trialkit, a failing case fails its test, so the runner's exit code reports it. For a rate, use a set check (the `checks` option of `describeEval`), and take the threshold from the low bound of the interval of a baseline:

```ts
// evals/migrated-checks.ts
import { rate, tag, wilson } from '@trialkit/core';

// `PROMPTFOO_PASS_RATE_THRESHOLD=90`, from data: a baseline of 222 passing trials out of 240.
const baseline = wilson(222, 240); // { low: 0.8845…, high: 0.9520… }

export const checks = [
  rate({ name: 'no regressions', where: tag('regression') }).atLeast(1),
  rate({ name: 'overall', over: 'trials' }).atLeast(Math.floor(baseline.low * 100) / 100),
];
```

A set check gives a verdict over many cases, and never over a subset. If a name filter drops cases, the check is `skip` with a reason. The [guide](guide.md#set-checks-and-thresholds) has the details.

A test `threshold` and `weight` in promptfoo combine the assertion scores of one test. trialkit has no weights: a trial passes when every scorer passes. When you accept a partial score, put the limit in the scorer. For example, `setMatch({ threshold: 0.8 })` passes at an F1 of 0.8, and `numeric({ tolerance: 1, scale: 3 })` gives a lower value for an answer that is one step off.

### Checklist

1. Put the prompt and the request builder in the app, if they live only in the YAML file.
2. Turn each row of `tests` into a test (`it`), or into a row of `it.for`. Give it an id, and tag the cases that must never fail (`regression`).
3. Turn each assertion into an `expect` or a scorer. Use deterministic checks first.
4. Rewrite each `llm-rubric` as a `rubricJudge` that `score` runs, and calibrate it.
5. Choose the trial fields. Replace `--repeat` with `attempts` and a `verdict`.
6. Replace the pass-rate threshold with set checks.
7. Declare the eval with `describeEval` in a test file of your runner. Add a `jsonlFile` reporter and labels (`model`, `prompt`).
8. Record the replies of one real run with `@trialkit/replay`, and run the eval on the recording in CI.
9. Replace `promptfoo view` with `trialkit report`, and keep the JSON Lines files as the history.

### Sources

- Configuration overview (providers, prompts, tests, assertions): <https://www.promptfoo.dev/docs/configuration/guide/>
- Assertions and metrics (types, `weight`, `threshold`, `assert-set`): <https://www.promptfoo.dev/docs/configuration/expected-outputs/>
- `llm-rubric` (reply fields, default graders, `rubricPrompt`, `--grader`): <https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/llm-rubric/>
- Caching (default on, disk, 14 days, `--no-cache`): <https://www.promptfoo.dev/docs/configuration/caching/>
- Command line (`--repeat`, exit code 100, `PROMPTFOO_PASS_RATE_THRESHOLD`): <https://www.promptfoo.dev/docs/usage/command-line/>

## From a hand-written judge

A hand-written judge is often a string, a model call and a `JSON.parse`. It works on the first day. Over time its problems show: nobody knows when its prompt changed, a bad reply gives a wrong verdict, and nobody knows how well it agrees with a person.

Here is a typical one:

```ts
// evals/old-judge.ts
import OpenAI from 'openai';

const client = new OpenAI();

/** Is the summary faithful to the ticket? */
export async function oldJudge(ticket: string, summary: string): Promise<boolean> {
  const prompt = `Is this summary faithful to the ticket, and does it invent nothing?
Answer with JSON: {"pass": true} or {"pass": false}.

Ticket: ${ticket}
Summary: ${summary}`;
  const res = await client.chat.completions.create({
    model: 'gpt-5-mini',
    messages: [{ role: 'user', content: prompt }],
  });
  const verdict = JSON.parse(res.choices[0]?.message.content ?? '{}');
  return Boolean(verdict.pass);
}
```

This code has four problems:

- **A bad reply can give a verdict.** An empty reply and a reply with no `pass` field give `false`, and a reply with `"pass": "false"` gives `true`. A reply in a Markdown fence makes `JSON.parse` throw, and so does an SDK error. Then the caller decides what a throw means. If the caller counts a throw as a fail, an infrastructure problem and a wrong answer look the same.
- **The prompt has no version.** Edit the string, and old and new results look comparable. They are not.
- **Nothing says how good the judge is.** Nobody measured its agreement with a person.
- **One call is one verdict.** A judge varies between calls, so a single call hides the variance.

### The same judge with `rubricJudge`

```ts
// evals/new-judge.ts
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/model-openai';
import OpenAI from 'openai';
import type { Triage } from '../src/triage.ts';

const model = openaiModel({ client: new OpenAI(), model: 'gpt-5-mini' });

export const summaryJudge = rubricJudge({
  name: 'summary',
  model,
  rubric: 'The summary is faithful to the ticket and invents nothing.',
  output: (triage: Pick<Triage, 'summary'>) => triage.summary,
  temperature: null, // the gpt-5 models reject `temperature: 0`
});
```

How each part of the old judge maps to trialkit:

| Hand-written judge                             | `rubricJudge`                                                                                                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The prompt string                              | `rubric`: the criteria only. The role, the tags and the JSON instruction come from the template (`rubric@1`)                                                          |
| `${ticket}` and `${summary}` in the string     | The pickers `input` and `output`. A picker takes a value, not the case. The judge puts them in tags that it marks as data                                             |
| A reference answer in the string               | The `expected` picker. By default the judge sends `expected` only when it is a string                                                                                 |
| `JSON.parse` and `Boolean(verdict.pass)`       | Strict reading. The reply must be exactly `{ "reason": string, "pass": boolean }`. Anything else ends the trial in `error`, never in `pass` or `fail`                 |
| A retry loop around the call                   | `errorRetries` for an unreadable reply and for a failed model call (the judge wraps it as an infrastructure error). `maxRetries` of the SDK client for a 429 or a 5xx |
| A fixed `temperature`                          | The `temperature` option (default 0; `null` leaves the field out of the request)                                                                                      |
| A version in a comment, or none                | The template id and version, and a hash of the rendered system prompt, on every score (`data.judge`). `trialkit compare` warns when they change                       |
| A hand count of the tokens                     | The judge adds the usage of each call to the trial, so `tokenBudget` and the reports count it                                                                         |
| A judge with a 1 to 5 scale, or several labels | `classifierJudge` with `choices`, a score for each label, and an optional `pass` function                                                                             |

A scale that the old judge returned as a number becomes labels:

```ts
// evals/new-classifier.ts
import type { ModelClient } from '@trialkit/core';
import { classifierJudge } from '@trialkit/judge';
import type { Triage } from '../src/triage.ts';

export function faithfulness(model: ModelClient) {
  return classifierJudge({
    name: 'faithfulness',
    model,
    rubric: 'Rate how faithful the summary is to the ticket.',
    choices: { faithful: 1, minor_error: 0.5, invents_facts: 0 },
    pass: (label) => label === 'faithful',
    output: (triage: Pick<Triage, 'summary'>) => triage.summary,
  });
}
```

### Check the new judge against the old one

Do not switch on trust. Run both judges on the same outputs that people labeled, and compare the agreement. `calibrate` takes any scorer, so wrap the old function as one:

```ts
// evals/compare-judges.ts
import { type Scorer } from '@trialkit/core';
import { calibrate, type LabeledOutput } from '@trialkit/judge';
import { oldJudge } from './old-judge.ts';
import { summaryJudge } from './new-judge.ts';
import type { Triage } from '../src/triage.ts';

const old: Scorer<string, Pick<Triage, 'summary'>> = {
  name: 'old-judge',
  version: '1',
  score: async ({ evalCase, output }) => {
    const pass = await oldJudge(evalCase.input, output.summary);
    return { value: pass ? 1 : 0, pass };
  },
};

export async function compareJudges(labeled: LabeledOutput<string, Pick<Triage, 'summary'>>[]) {
  const [before, after] = [await calibrate(old, labeled), await calibrate(summaryJudge, labeled)];
  return {
    before: { agreement: before.agreement, kappa: before.kappa },
    after: { agreement: after.agreement, kappa: after.kappa },
  };
}
```

- Build the labeled set from real outputs. The cases where the old judge and a person disagreed are the best first examples. Add cases near the boundary, and keep some cases aside.
- Read the agreement together with Cohen's kappa. A judge that always says "pass" agrees often when most outputs pass, and its kappa is 0.
- A `calibrate` report also lists the disagreements with the reason of the judge, and the cases where the judge threw (`errors`). Read them before you change the rubric.
- Switch when the new judge agrees at least as well. Treat its first run as a new baseline: verdicts of the old and the new prompt are not comparable.
- After the switch, never edit a released template. A new text is a new version, and a new rubric changes the prompt hash. Calibrate again.

### Checklist

1. Move the criteria into `rubric`. Keep the pickers narrow: send the judge only what it needs.
2. Delete your parser. The judge reads the reply strictly.
3. Delete your retry loop. Set `errorRetries`, and `maxRetries` on the SDK client.
4. Label real outputs. Run `calibrate` for the old judge and for the new one.
5. Run the judge with `score` in an eval with several attempts (or put it in the `scorers` of a definition), and give the eval a set check with a threshold from a baseline.
6. Record the judge replies once, so CI can run the calibration without a model call (see the [guide](guide.md#record-and-replay-model-replies)).
