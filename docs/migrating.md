# Migrating to trialkit

Move the eval into the test runner that already tests your app: the task calls the production path, each case can run repeated trials, and the run writes JSON Lines instead of platform data. The [guide](guide.md) covers levels, policies, errors, replay and reports. In Python, use [`trialkit-core`](../python/core/README.md) with [`pytest-trialkit`](../python/pytest/README.md): a data row becomes a parametrized test, and an assertion stays an `assert`.

## From OpenAI Evals

OpenAI [shut down the Evals API and dashboard on 2026-11-30](https://developers.openai.com/api/docs/guides/evals). Start from an export that you saved, and [convert its cases](#convert-a-saved-export).

OpenAI defines the left column in its [graders guide](https://developers.openai.com/api/docs/guides/graders) and [Evals API reference](https://developers.openai.com/api/reference/resources/evals). The right column is in the [scorers](../packages/scorers/README.md) and [judge](../packages/judge/README.md) references.

| OpenAI Evals                                                          | trialkit                                                                                                                   |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Eval, data source and criteria                                        | A `describeEval` test, or `defineEval` plus `evalSuite` when a script also runs it                                         |
| JSONL item: `{ "item": { ... } }`                                     | A case with an `id`, an `input` and an `expected` value: convert the file once, then `readCases`                           |
| `input_messages`, model and sampling parameters                       | The application function called by `task`                                                                                  |
| `string_check` with `eq`                                              | `exact`                                                                                                                    |
| `string_check` with `like` or `ilike`                                 | `includes`; add `ignoreCase: true` for `ilike`                                                                             |
| `string_check` with `ne`                                              | `expect(...).not.toBe(...)`                                                                                                |
| `text_similarity`: `fuzzy_match`                                      | `editDistance`; its `threshold` is the `pass_threshold`                                                                    |
| `text_similarity`: sentence `bleu`                                    | `bleu`                                                                                                                     |
| `text_similarity`: ROUGE-1, ROUGE-2 or ROUGE-L                        | `rouge({ variant: 'rouge1' })` in TypeScript or `rouge(variant="rouge1")` in Python; choose `rouge1`, `rouge2` or `rougeL` |
| `text_similarity`: `gleu`, `meteor`, `cosine` or other ROUGE variants | Write a scorer                                                                                                             |
| `label_model`: `labels`, `passing_labels`                             | `classifierJudge`: `choices` gives each label a score, and `passLabel` replaces `passing_labels`                           |
| `score_model`: `range`, `pass_threshold`                              | `rubricJudge` for a yes or no; `classifierJudge` with a few scored labels for a scale                                      |
| Grader prompts with `{{ item.x }}` and `{{ sample.output_text }}`     | The judge's `rubric`, and its `input`, `expected` and `output` pickers                                                     |
| `python`: `grade(sample, item)`                                       | A scorer that you write: `{ name, version, score }` (Python: `@scorer`)                                                    |
| Dashboard and `report_url`                                            | JSON Lines, `trialkit report` and `trialkit compare`                                                                       |

The test calls the app and scores its output. The app's OpenAI SDK client points at OpenRouter:

```ts
import { classifierJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import { describeEval } from '@trialkit/vitest';
import { expect } from 'vitest';
import { client } from './client.js';
import { triageTicket } from '../src/triage.ts';

const judge = openaiModel({ client, model: 'z-ai/glm-5.3-flash' });
const summary = classifierJudge({
  name: 'summary',
  model: judge,
  rubric: 'Is the summary faithful to the ticket?',
  choices: { faithful: 1, invents_facts: 0 },
  output: (triage: { summary: string }) => triage.summary,
});

describeEval(
  'triage',
  {
    task: async (ticket: string, ctx) => {
      const { triage, usage } = await triageTicket(ticket, {
        client,
        model: 'z-ai/glm-5.3-flash',
        signal: ctx.signal,
      });
      ctx.addUsage(usage);
      return triage;
    },
    trials: 3,
    verdict: 'majority',
  },
  (it) => {
    it('double-charge', async ({ run, score }) => {
      const triage = await run('I was charged twice for my March invoice.');
      expect(triage.category).toBe('billing');
      await score(summary, triage);
    });
  },
);
```

Check tokenization and thresholds on saved outputs before you replace a text scorer. Calibrate replacement judges on human-labeled outputs. Treat the first trialkit run as a new baseline; do not assume that scores match the previous grader.

### Convert a saved export

An export from the [Evals API](https://developers.openai.com/api/reference/resources/evals) holds:

- The data schema and `testing_criteria` of each eval. These are your graders.
- The prompt template, model, sampling parameters, usage and counts of each run.
- The data, the sampled messages and the `passed` and `score` of each grader, for each output item.
- The JSONL files that you uploaded. If you no longer have one but still have its file ID, `GET /v1/files/{file_id}/content` returns it ([Files API](https://developers.openai.com/api/reference/resources/files/methods/content)). The Evals shutdown does not list the Files API.

trialkit can read the cases of an export, not its runs. An OpenAI line is `{ "item": ... }` and a trialkit line needs an `id` and an `input`, so convert the file once. `trialkit compare` pairs cases by `id`. If your `item_schema` has an id field, use it for `id`: it is the only id that survives an edit of the item as well as a reorder. The items of this example have none, so the script hashes the canonical JSON of the whole item (input and label). It refuses two identical items:

```ts
import { readFile, writeFile } from 'node:fs/promises';
import { canonicalJson, sha256Hex } from '@trialkit/core/util';

const file = 'openai-tickets.jsonl';
const lines = (await readFile(file, 'utf8')).split('\n');
const firstRow = new Map<string, number>();
const cases: { id: string; input: string; expected: string }[] = [];
for (const [index, line] of lines.entries()) {
  if (line.trim() === '') continue;
  const { item } = JSON.parse(line) as { item: { ticket_text: string; correct_label: string } };
  const id = `ticket-${(await sha256Hex(canonicalJson(item))).slice(0, 12)}`;
  const first = firstRow.get(id);
  if (first !== undefined) {
    throw new Error(`${file}: rows ${first} and ${index + 1} are the same item: remove one`);
  }
  firstRow.set(id, index + 1);
  cases.push({ id, input: item.ticket_text, expected: item.correct_label });
}
await writeFile('tickets.jsonl', `${cases.map((row) => JSON.stringify(row)).join('\n')}\n`);
```

A hash keeps the id of a case when you insert or reorder rows, and an edit of the item gives it a new id. `readCases('tickets.jsonl')` reads the file ([Cases from a file](guide.md#cases-from-a-file)). trialkit cannot import runs, grader results or dashboard reports, because its history is the event files that trialkit wrote. Keep the exported JSON as an archive, and start the history with the first trialkit run.

## From Evalite

Use this when your evals are `*.eval.ts` files that the `evalite` command runs. The maintainer [deprecated Evalite on 2026-11-09](https://github.com/mattpocock/evalite/commit/4129d73f). The repository is archived, and the [README names Langfuse as the replacement](https://github.com/mattpocock/evalite#evalite-is-deprecated). npm tags 0.19.0 as `latest` and 1.0.0-beta.16 as `beta`, and [marks both deprecated](https://registry.npmjs.org/evalite/latest). The table names the release when they differ.

Evalite runs on Vitest, so you keep the runner. `@trialkit/vitest` needs Vitest ^4.1.12 or ^5.0.3 ([Requirements](../README.md#requirements-and-install)). Move the prompt and the model call out of the `task` into the function that production runs, then let the task call it.

Before:

<!-- not type-checked: the Evalite API, not trialkit -->
```ts
// triage.eval.ts
import { evalite } from 'evalite';
import { client } from './client.js'; // your app's OpenAI SDK client
import { triageTicket } from '../src/triage.ts';

evalite('triage', {
  data: [{ input: 'I was charged twice.', expected: 'billing' }],
  task: async (input) => {
    const { triage } = await triageTicket(input, { client, model: 'z-ai/glm-5.3-flash' });
    return triage.category;
  },
  scorers: [{ name: 'category', scorer: ({ output, expected }) => (output === expected ? 1 : 0) }],
  trialCount: 3,
});
```

After:

```ts
// triage.eval.test.ts
import { exact } from '@trialkit/scorers';
import { describeEval } from '@trialkit/vitest';
import { client } from './client.js'; // your app's OpenAI SDK client
import { triageTicket } from '../src/triage.ts';

describeEval(
  'triage',
  {
    task: async (ticket: string, ctx) => {
      const { triage, usage } = await triageTicket(ticket, {
        client,
        model: 'z-ai/glm-5.3-flash',
        signal: ctx.signal,
      });
      ctx.addUsage(usage);
      return triage.category;
    },
    trials: 3,
    verdict: 'majority',
  },
  (it) => {
    it.for([{ id: 'double-charge', input: 'I was charged twice.', expected: 'billing' }])(
      '$id',
      async ({ input, expected }, { run, score }) => {
        await score(exact(), await run(input), expected);
      },
    );
  },
);
```

Vitest finds `*.test.ts` files, so the file is now `triage.eval.test.ts`. Run it with `vitest run`.

Each link in the left column is the Evalite page for its row. The right column is in the [Vitest adapter](../packages/vitest/README.md), [core](../packages/core/README.md), [scorers](../packages/scorers/README.md), [judge](../packages/judge/README.md) and [CLI](../packages/cli/README.md) references.

| Evalite                                                                                                                                            | trialkit                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `evalite(name, { data, task, scorers })` in `*.eval.ts` ([API](https://v1.evalite.dev/api/evalite/))                                               | `describeEval(name, { task, trials, verdict }, declare)` in a test file; each case is one test                                                                                                                                                                                                     |
| `data`: an array or an async function, with no case id                                                                                             | A unique `id` for each case: `it.for(rows)`, `readCases` or `casesFromRows` ([Cases](guide.md#cases-from-a-file))                                                                                                                                                                                  |
| `trialCount` ([configuration](https://www.evalite.dev/guides/configuration/))                                                                      | `trials` and a `verdict`; `earlyStop: false` runs every trial                                                                                                                                                                                                                                      |
| `testTimeout` and `maxConcurrency`, 30 s and 5 by default ([configuration](https://www.evalite.dev/guides/configuration/))                         | `trialTimeoutMs` for each trial, 120 s by default; `concurrent: true` on `describeEval` runs case tests together, up to Vitest's `maxConcurrency` ([Vitest adapter](../packages/vitest/README.md#run-cases-concurrently)); `evalSuite(definition, { concurrency })` does the same for a definition |
| `runEvalite()` ([guide](https://www.evalite.dev/guides/running-programmatically/))                                                                 | `runEval(definition, { reporters })` in a script; it needs `jsonlFile` to write history (example below)                                                                                                                                                                                            |
| `evalite.each(variants)` ([guide](https://www.evalite.dev/guides/variant-comparison/))                                                             | [`forConfigs(configs, run)`](../packages/core/README.md#compare-configs), then `npx trialkit report eval-results --by model` ([example](../examples/compare-models))                                                                                                                               |
| `evalite.skip` and `only: true` on a row ([guide](https://www.evalite.dev/guides/skipping/))                                                       | `it.skip`, `it.only` or a `skip` mark, and `vitest run -t <case id>`; no skip for a whole eval                                                                                                                                                                                                     |
| A `task` that returns a stream ([guide](https://www.evalite.dev/guides/streams/))                                                                  | `fromStream(stream, collect)`                                                                                                                                                                                                                                                                      |
| `Levenshtein`, `ExactMatch`, `NumericDiff` ([autoevals](https://github.com/braintrustdata/autoevals/blob/main/SCORERS.md))                         | `editDistance`, `exact`, `numeric`                                                                                                                                                                                                                                                                 |
| `contains`, `toolCallAccuracy` (`evalite/scorers`, 1.0 beta: [list](https://v1.evalite.dev/api/scorers/))                                          | `includes`, `toolCalls`                                                                                                                                                                                                                                                                            |
| `Factuality`, `ClosedQA`, `Battle` (LLM scorers of autoevals)                                                                                      | `classifierJudge` or `rubricJudge`; `pairwiseJudge` for `Battle`                                                                                                                                                                                                                                   |
| `faithfulness`, `answerRelevancy`, `contextRecall` (`evalite/scorers`, 1.0 beta)                                                                   | `metricJudge` with `faithfulnessV1`, `answerRelevanceV1`, `referenceCoverageV1`; the passages that Evalite calls `groundTruth` are `sources`                                                                                                                                                       |
| An inline `{ name, scorer }` or `createScorer` ([guide](https://www.evalite.dev/guides/scorers/))                                                  | A `Scorer` object: `{ name, version, score }`, where `score` returns `{ value, pass }`                                                                                                                                                                                                             |
| `reportTrace` ([API](https://v1.evalite.dev/api/report-trace/))                                                                                    | `ctx.span(...)` and `ctx.addUsage(...)` ([Agent sessions](guide.md#agent-sessions))                                                                                                                                                                                                                |
| `traceAISDKModel` ([0.19](https://www.evalite.dev/guides/traces/)), `wrapAISDKModel` ([beta](https://v1.evalite.dev/api/ai-sdk/))                  | `spansOfAiSdk(result)`, then `ctx.span` for each span                                                                                                                                                                                                                                              |
| `evalite watch`, `serve` and `export`, and the UI ([CLI](https://www.evalite.dev/guides/cli/))                                                     | `npx trialkit report eval-results --by model`: HTML, Markdown or JSON from the files of past runs                                                                                                                                                                                                  |
| SQLite results ([0.19](https://www.evalite.dev/quickstart/) default; the [beta](https://v1.evalite.dev/guides/storage/) needs a `storage` setting) | One JSON Lines file for each run, in `eval-results/`: `describeEval` and `evalSuite` write it by default, and `runEval` needs `jsonlFile`                                                                                                                                                          |
| `--outputPath` JSON ([CI](https://www.evalite.dev/guides/ci/))                                                                                     | The same files. trialkit reads no Evalite data: keep the SQLite file or the JSON as an archive                                                                                                                                                                                                     |
| `--threshold` and `scoreThreshold` ([CI](https://v1.evalite.dev/tips/run-evals-on-ci-cd/))                                                         | `mean({ name, scorer }).atLeast(0.8)` for the average score of one scorer, or `rate({ name }).atLeast(0.8)` for a pass rate; `npx trialkit compare eval-history eval-results --fail-on-regression` for a change                                                                                    |

In a script, `runEval` writes no file unless you give it a reporter. This one writes the files that `describeEval` writes by default, and `npx trialkit report eval-results --by model` reads them:

```ts
import { runEval } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { evaluation } from './evaluation.ts';

const result = await runEval(evaluation, {
  reporters: [jsonlFile({ dir: 'eval-results' })],
  labels: { model: 'z-ai/glm-5.3-flash' },
});
if (!result.summary.ok || result.reporterErrors.length > 0) process.exitCode = 1;
```

Differences that change how you read the first run:

- **Pass or fail.** Each Evalite scorer returns a number from 0 to 1, and Evalite averages every score of the run ([source](https://github.com/mattpocock/evalite/blob/4129d73f/packages/evalite/src/reporter.ts#L226-L229)). A trial passes only when every score passes, so give each scorer that you write a pass rule: `{ value, pass }`.
- **Error or fail.** Evalite records every throw as a failed result with no scores ([source](https://github.com/mattpocock/evalite/blob/4129d73f/packages/evalite/src/evalite.ts#L391-L413)). trialkit ends a trial in `error` for an outage and in `fail` for a wrong answer ([Errors and failures](guide.md#errors-and-failures)).
- **Spans.** `reportTrace` works anywhere under a `task` and does nothing outside `evalite` ([source](https://github.com/mattpocock/evalite/blob/4129d73f/packages/evalite/src/traces.ts#L12-L15)). A trialkit span goes on the `ctx` of the task. `spansOfAiSdk` reads a finished result, not a model, and needs AI SDK v6 or v7; the 0.19 `traceAISDKModel` wraps an AI SDK 5 model ([source](https://github.com/mattpocock/evalite/blob/4129d73f/packages/evalite/src/ai-sdk.ts#L82)).
- **Judges.** The LLM scorers of autoevals read `OPENAI_API_KEY` ([README](https://github.com/braintrustdata/autoevals#readme)); a trialkit judge gets its `model` from you. A trialkit metric returns a verdict, not a fraction, so scores do not carry over: [calibrate](../packages/judge/README.md#calibrate) each judge and treat the first run as a new baseline.

trialkit has no equivalent for:

- A watch mode, and a live results page for the runs of your test runner.
- `columns` for the UI. `ctx.metric(name, value)` records a number for each trial, and the report shows its mean.
- `EvaliteFile` and other values that are not JSON. Case fields are JSON.
- A model cache. The 1.0 beta caches the replies of `wrapAISDKModel` by default ([docs](https://v1.evalite.dev/api/ai-sdk/)). To avoid repeated calls, record the HTTP replies once with `@trialkit/replay` ([Record and replay](guide.md#record-and-replay-model-replies)).
- The scorers `answerSimilarity` and `noiseSensitivity`. For `answerCorrectness`, use `metricJudge` with `answerCorrectnessV1`; it is [calibrated on public data (Wave 3)](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-3-results), not on yours.
- A gate on the average score of the whole run. `mean({ name, scorer }).atLeast(0.8)` is a [set check](guide.md#set-checks-and-thresholds) on the mean of one scorer; `rate` gates a pass rate.

## From vitest-evals

Use this when your eval already has `describeEval`, a harness and `toSatisfyJudge`.

| vitest-evals                       | trialkit                                             |
| ---------------------------------- | ---------------------------------------------------- |
| `harness` / `createHarness`        | `task`, which calls the production function          |
| `result.output`                    | `await run(input)`                                   |
| `toSatisfyJudge` or suite `judges` | `await score(judge, output)` or definition `scorers` |
| `judgeHarness`                     | Each judge's `ModelClient`                           |
| `toolReplay`                       | `@trialkit/replay` at the HTTP boundary              |
| Reporter, `serve`, GitHub Action   | JSON Lines, `trialkit report` and `trialkit compare` |

Before:

<!-- not type-checked: the vitest-evals API, not trialkit -->
```ts
const result = await run(ticket);
await expect(result).toSatisfyJudge(summaryJudge, { threshold: 0.8 });
```

After:

<!-- not type-checked: a fragment of the test body in the section above -->
```ts
const triage = await run(ticket);
await score(summaryJudge, triage);
```

A judge decides its own pass result, so there is no matcher threshold. Put model variance in the eval policy (`trials`, `verdict`, `earlyStop`, `errorRetries`), not in a runner retry. Record one real HTTP run and replay it in CI.

## From promptfoo

Use this when a YAML config holds prompts, providers, tests and assertions. Move the prompt and request builder into the application first, then let the task call it.

| promptfoo                                      | trialkit                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------ |
| `promptfooconfig.yaml`                         | A test file with `describeEval`; use a definition for script-driven runs |
| `prompts` and `providers`                      | The production function and its client                                   |
| `tests` / `vars`                               | `it` or `it.for` cases; definition `dataset.cases`                       |
| `equals`, `contains`, `regex`, JSON assertions | `expect`, or `exact`, `includes`, `regex`, `schema`                      |
| `llm-rubric`                                   | `rubricJudge` and `await score`                                          |
| `--repeat`                                     | `trials` plus a `verdict`                                                |
| `promptfoo view`                               | `trialkit report` and `trialkit compare`                                 |

The test in [From OpenAI Evals](#from-openai-evals) is the model for a promptfoo test: a `contains` assertion becomes an `expect`, and an `llm-rubric` becomes a `rubricJudge` ([an example](#from-a-hand-written-judge)) that `await score` runs. There are no weighted assertions and no response cache. A trial passes only when all assertions and scores pass. Put partial-score thresholds in a scorer, and use a [set check](guide.md#set-checks-and-thresholds) for a rate gate. Each trial calls the model again: use a recording, not a cache, for cheap CI replays.

## From DeepEval

Use this when your tests call `assert_test` and run with `deepeval test run`. pytest, test cases, metrics with thresholds, and LLM and decision-model judges all have a counterpart. What changes: history is JSON Lines that `trialkit report` and `trialkit compare` read, with no hosted platform; cases can run repeated trials under a verdict rule; and infrastructure errors stay apart from failing scores. The left column follows [DeepEval 4.3.7 for Python](https://pypi.org/project/deepeval/4.3.7/). A "not provided" row links to the [checklist](https://trialkit.pages.dev/trialkit/comparison/deepeval-checklist/) or the [feature matrix](https://trialkit.pages.dev/trialkit/comparison/#deepeval-features).

| DeepEval                                                                                                                               | trialkit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LLMTestCase` ([docs](https://deepeval.com/docs/evaluation-test-cases))                                                                | No test-case class: a case has an `id`, an `input` and an optional `expected`. A metric reads evidence that you pass ([fields](../python/judge/README.md#metric-judges)); tool calls are spans ([Agent spans](../python/core/README.md#agent-spans))                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ConversationalTestCase` ([docs](https://deepeval.com/docs/evaluation-multiturn-test-cases))                                           | A `Conversation` for a [conversation metric](../python/judge/README.md#conversation-metrics); `simulate_user` plays the user ([docs](../python/judge/README.md#simulate-a-user))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `assert_test` and `deepeval test run` ([docs](https://deepeval.com/docs/evaluation-unit-testing-in-ci-cd))                             | `await eval_score(judge, evidence)` in a pytest test, run by `pytest` ([fixtures](../python/pytest/README.md#the-fixtures-eval_run-and-eval_score))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `evaluate()` ([docs](https://deepeval.com/docs/evaluation-end-to-end-single-turn#approach-2-evaluate))                                 | `await run_eval(definition, reporters=[jsonl_file(dir="eval-results")])`, or `eval_suite` ([definition form](../python/pytest/README.md#the-definition-form-eval_suite))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Built-in metrics: `threshold`, `strict_mode`, `include_reason` ([Faithfulness](https://deepeval.com/docs/metrics-faithfulness))        | `metric_judge(faithfulness_v1, model=model)`: a pass or fail verdict with a reason, so no `threshold` or `strict_mode` ([metrics](../python/judge/README.md#metric-judges))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `GEval` ([docs](https://deepeval.com/docs/metrics-llm-evals))                                                                          | `rubric_judge` or `classifier_judge` ([Judges](../python/judge/README.md#judges)); for a 1 to 10 grade, `generate_steps` then `steps_judge` ([Frozen steps](../python/judge/README.md#frozen-evaluation-steps))                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `DAGMetric` ([docs](https://deepeval.com/docs/metrics-dag))                                                                            | `dag_judge` ([Decision-graph judges](../python/judge/README.md#decision-graph-judges))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `JevEval`, `eval_mode="system_one"` ([docs](https://deepeval.com/docs/evaluation-eval-modes))                                          | `decision_judge`, or `metric_judge(..., decisions=client)` ([Decision judge](../python/judge/README.md#decision-judge)); `hybrid` is not provided ([row](https://trialkit.pages.dev/trialkit/comparison/deepeval-checklist/#judge-types-and-custom-metrics))                                                                                                                                                                                                                                                                                                                                                                                                                |
| `EvaluationDataset`, `Golden` ([docs](https://deepeval.com/docs/evaluation-datasets))                                                  | `read_cases`, `cases_from_rows` ([Cases from a file](../python/core/README.md#cases-from-a-file)), and `read_yaml_cases` from [`trialkit-cases`](../python/cases/README.md); no `push` or `pull`; [convert saved goldens](#convert-saved-goldens)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `Synthesizer` ([docs](https://deepeval.com/docs/golden-synthesizer))                                                                   | `generate_cases` drafts cases in one model call ([Generate cases](../python/judge/README.md#generate-cases)); evolutions, chunking, a critic filter and multi-turn goldens are not provided ([row](https://trialkit.pages.dev/trialkit/comparison/#cases-and-simulation))                                                                                                                                                                                                                                                                                                                                                                                                   |
| `@observe` ([docs](https://deepeval.com/docs/evaluation-llm-tracing))                                                                  | `ctx.span(...)`; `trajectory_judge` and `task_completion_v1` grade spans ([Agent sessions](guide.md#agent-sessions)); no decorator, and production tracing is not provided ([row](https://trialkit.pages.dev/trialkit/comparison/#results-and-tracing))                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Confident AI hosted runs ([docs](https://www.confident-ai.com/docs/llm-evaluation/no-code-evals/single-turn-evals))                    | JSON Lines in `eval-results/` and `trialkit report` ([History and reports](guide.md#history-and-reports)); a hosted service is not provided ([row](https://trialkit.pages.dev/trialkit/comparison/#hosted-platform))                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Confident AI Regressions ([docs](https://www.confident-ai.com/docs/llm-evaluation/no-code-evals/single-turn-evals#regression-testing)) | `trialkit compare base head --fail-on-regression` pairs cases by `id` ([Compare](../python/cli/README.md#compare))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Confident AI alignment ([docs](https://www.confident-ai.com/docs/human-in-the-loop/eval-alignment))                                    | `calibrate` against your labels ([Calibrate](../python/judge/README.md#calibrate)); an annotation tool is not provided ([row](https://trialkit.pages.dev/trialkit/comparison/#hosted-platform))                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `BaseMetric` ([docs](https://deepeval.com/docs/metrics-custom))                                                                        | `@scorer(name=..., version=...)` returning `ScoreValue(value, passed, reason)` ([Definitions](../python/core/README.md#definitions))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Voice metrics ([docs](https://deepeval.com/docs/metrics-voice-naturalness))                                                            | Local audio scorers for clipping, latency, dead streams, dropout, held tones, cut-offs and loops, and the composites `audio_glitch`, `audio_integrity`, `agent_responsiveness` and `voice_reliability` ([Local audio checks](../python/scorers/README.md#local-audio-checks)). Naturalness, noise and loudness checks, prosody checks and DeepEval's newer voice families are not provided ([row](https://trialkit.pages.dev/trialkit/comparison/deepeval-checklist/#images-and-voice))                                                                                                                                                                                     |
| Voice Consistency ([docs](https://deepeval.com/docs/metrics-voice-consistency)), Turn-Taking Naturalness and Speech Intelligibility    | `voice_consistency` (embeddings, not pitch and loudness), `turn_taking_naturalness` and `speech_intelligibility` (word error rate, not an acoustic composite): experimental. The pair-cosine step of `voice_consistency` is indicative on VCC 2020 pairs, `speech_intelligibility` on ALLSSTAR; `turn_taking_naturalness` is uncalibrated (agreement with tagged interruptions, not natural turn-taking). The pair step is calibrated only for unanimous pairs with ResNet-TDNN at 0.43: 65/80 (81.3%), with 90.0% same-language and 72.5% cross-language agreement. No run tests its batch verdict ([results](../examples/metric-recipes/results/README.md#voice-results)) |

Before:

<!-- not type-checked: the DeepEval API, not trialkit -->
```python
# test_support.py, run with `deepeval test run test_support.py`
import asyncio

from deepeval import assert_test
from deepeval.metrics import FaithfulnessMetric, PatternMatchMetric
from deepeval.test_case import LLMTestCase
from support_bot import ask  # your app's support bot


def test_phone_support() -> None:
    question = "Which plan includes phone support?"
    reply = asyncio.run(ask(question))
    test_case = LLMTestCase(
        input=question,
        actual_output=reply["text"],
        retrieval_context=reply["passages"],
    )
    assert_test(
        test_case,
        [
            FaithfulnessMetric(threshold=0.7, include_reason=True),
            PatternMatchMetric(pattern=r".*\bPro\b.*"),
        ],
    )
```

After:

```python
# test_support.py
import re

from judge_model import model  # your app's ModelClient
from support_bot import ask  # your app's support bot

from trialkit.judge import metric_judge
from trialkit.judge.metrics import faithfulness_v1
from trialkit.pytest import AsyncRunFixture, AsyncScoreFixture, describe_eval, eval_case
from trialkit.scorers import regex

faithfulness = metric_judge(faithfulness_v1, model=model)
names_plan = regex(pattern=re.compile(r"\bPro\b"), output=lambda reply: reply["text"])

pytestmark = describe_eval("support", task=ask, trials=3, verdict="majority")


@eval_case(tags=["pricing"])
async def test_phone_support(eval_run: AsyncRunFixture, eval_score: AsyncScoreFixture) -> None:
    question = "Which plan includes phone support?"
    reply = await eval_run(question)
    await eval_score(names_plan, reply)
    await eval_score(
        faithfulness,
        {"request": question, "answer": reply["text"], "sources": reply["passages"]},
    )
```

Install `pytest-trialkit`, `trialkit-judge` and `trialkit-scorers`, then run `pytest`. `trials=3` and `verdict="majority"` are new: drop both to run each case once, as DeepEval does.

Differences that change how you read the first run:

- **Threshold or verdict.** A DeepEval metric scores 0 to 1 and passes at `threshold`, 0.5 for most metrics ([source](https://deepeval.com/docs/metrics-introduction)); `strict_mode` sets it to 1 ([source](https://deepeval.com/docs/metrics-faithfulness)). A trialkit judge returns a verdict. With a decision client, a verdict metric passes at `threshold` 0.5 by default; a label (choice) metric passes by its label and takes no `threshold`. [Tune the threshold on your own labels](design.md#default-thresholds).
- **Same name, other rule.** DeepEval's Faithfulness passes a claim that the context does not contradict ([source](https://deepeval.com/docs/metrics-faithfulness#how-is-it-calculated)); `faithfulness_v1` fails a claim that the sources do not support.
- **One run or many.** `--repeat n` reruns a case, and `flaky=True` turns a failure into a warning ([CLI](https://deepeval.com/docs/command-line-interface#test), [source](https://deepeval.com/docs/evaluation-unit-testing-in-ci-cd#handling-flaky-test-cases)); `trials` and `verdict` decide each case ([Trial policies](guide.md#trial-policies)).
- **Error or fail.** `--ignore-errors` ignores exceptions raised while metrics run ([source](https://deepeval.com/docs/evaluation-flags-and-configs#error-configs)); trialkit ends an outage in `error`, outside pass rates ([Errors and failures](guide.md#errors-and-failures)).
- **Judges.** DeepEval's `hybrid` mode falls back to the LLM when Jev fails ([source](https://deepeval.com/docs/evaluation-eval-modes#hybrid)); a failed trialkit judge is an `error`, never another judge ([Model port](design.md#9-model-port)). [`calibrate`](../python/judge/README.md#calibrate) measures a judge against your labels. Some built-in metrics have public-data calibration evidence ([summary](../examples/metric-recipes/results/SUMMARY.md)); none is calibrated on your data.

### Convert saved goldens

[`dataset.save_as(file_type="json", ...)`](https://deepeval.com/docs/evaluation-datasets) writes an array of goldens with the keys `input`, `expected_output`, `context` and `name`. This script uses a golden's `name` as the `id`, or else a hash of its input, and a second golden with the same id fails with its row number:

```python
import json
from pathlib import Path

from trialkit.core import Dataset, cases_from_rows
from trialkit.core.util import sha256_hex

file = "goldens.json"  # written by dataset.save_as(file_type="json", ...)
goldens = json.loads(Path(file).read_text(encoding="utf-8"))
rows = [
    {
        "id": golden.get("name") or f"golden-{sha256_hex(golden['input'])[:12]}",
        "input": golden["input"],
        "expected": golden.get("expected_output"),
    }
    for golden in goldens
]
dataset = Dataset(id="support-goldens", cases=cases_from_rows(rows, source=file))
```

Pass `dataset` to an `EvalDefinition` ([definition form](../python/pytest/README.md#the-definition-form-eval_suite)). For JSONL, parse each non-blank line with `json.loads`; for CSV, use `csv.DictReader` (a list cell is split on `|`: [source](https://deepeval.com/docs/evaluation-datasets#load-dataset)). Keep a field that a metric needs, such as `context`, in `expected` as an object and pass it in the judge's `evidence`.

DeepEval's TypeScript package (`toPass()` under `npx deepeval test run`) moves to the Vitest path: see the [test in From OpenAI Evals](#from-openai-evals) and the [Vitest adapter](../packages/vitest/README.md).

## From a hand-written judge

Use this when a prompt, a model call and `JSON.parse` decide a score. Replace the parser and the retry loop with a versioned, strict judge.

| Hand-written judge              | trialkit                                               |
| ------------------------------- | ------------------------------------------------------ |
| Prompt string                   | `rubric`, plus a versioned template                    |
| Interpolated input/output       | Narrow `input` and `output` pickers                    |
| `JSON.parse` / boolean coercion | Strict template reply parsing                          |
| Retry loop                      | `errorRetries`; SDK `maxRetries` for transport retries |
| Hand-counted tokens             | Usage attached to the trial and token budget           |
| Numeric scale or labels         | `classifierJudge({ choices, passLabel })`              |

Before, the judge sends its prepared `messages` to your app's OpenAI SDK client:

<!-- not type-checked: a fragment that calls the OpenAI SDK -->
```ts
import { client } from './client.js';

const reply = await client.chat.completions.create({ model: 'z-ai/glm-5.3-flash', messages });
const verdict = JSON.parse(reply.choices[0]?.message.content ?? '{}');
return Boolean(verdict.pass);
```

After:

```ts
import { rubricJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import { client } from './client.js'; // your app's OpenAI SDK client

const summaryJudge = rubricJudge({
  name: 'summary',
  model: openaiModel({ client, model: 'z-ai/glm-5.3-flash' }),
  rubric: 'The summary is faithful to the ticket and invents nothing.',
  input: (ticket: { text: string }) => ticket.text,
  output: (triage: { summary: string }) => triage.summary,
});
```

Run it with `await score(summaryJudge, output)`. A malformed reply or a failed model call is `error`, never an invented verdict. Label real outputs, run [`calibrate`](../packages/judge/README.md#calibrate), and inspect agreement, Cohen's kappa, errors and disagreements; keep held-out cases. A changed rubric, template or judge model needs a new calibration and baseline.
