---

title: Moving from OpenAI Evals
description: OpenAI Evals shuts down on 2026-11-30. Move each eval to a test in your own repository, decided from repeated trials, with the history in JSON Lines files.
date: 2026-11-02T12:00:00Z
draft: true
excerpt: OpenAI Evals shuts down on 2026-11-30. Move each eval to a test in your own repository; here is the mapping, an example, and what has no equivalent.
---

OpenAI is closing its Evals platform. Existing evals became read-only on 2026-10-31. The dashboard and the API shut down on 2026-11-30, and the graders of eval workflows go with them ([OpenAI deprecations](https://developers.openai.com/api/docs/deprecations#2026-06-03-evals-platform)). OpenAI's notice links a guide to promptfoo. This post moves an eval into the test runner that your app already uses. Each item becomes a case, decided from repeated trials, and each run becomes a JSON Lines file in your repository.

> Pre-release: trialkit is not on npm or PyPI yet.

## Save your evals first

Save what you want to keep before 2026-11-30:

- [`GET /v1/evals/{eval_id}`](https://developers.openai.com/api/reference/resources/evals/methods/retrieve) returns the data source config and the testing criteria.
- [`GET /v1/evals/{eval_id}/runs/{run_id}/output_items`](https://developers.openai.com/api/reference/resources/evals/subresources/runs/subresources/output_items/methods/list) returns each item of a run: its data source item (`datasource_item`), the sample of the model and the grader results.

trialkit cannot import these runs, so its history starts with your first trialkit run.

## What maps to what

| OpenAI Evals                                                 | trialkit                                                                                                                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An eval: `name`, `data_source_config`, `testing_criteria`    | A test file with `describeEval(name, options, (it) => …)`. For an eval that a script also runs: a definition (`defineEval`) and `evalSuite`               |
| The `item_schema` of a `custom` data source                  | The type of the input of the task, and the fields of the rows                                                                                             |
| The items: a JSONL file (`file_id`) or `file_content`        | One `it` for each item, or `it.for(rows)` for a table. The rows can come from your export: top-level `await` works in a test file                         |
| The `model`, `input_messages` and `sampling_params` of a run | The task: the production function, which builds the request and calls the model. The prompt stays in the app                                              |
| `{{ item.<field> }}`                                         | A field of the row                                                                                                                                        |
| `{{ sample.output_text }}`, `{{ sample.output_json }}`       | The value that `run(input)` returns                                                                                                                       |
| `{{ sample.output_tools }}`                                  | The tool calls that the task returns, scored by `toolCalls` from `@trialkit/scorers`. Parse each `arguments` string first                                 |
| `string_check`: `eq`, `ne`, `like`, `ilike`                  | `expect(output).toBe(reference)`, `.not.toBe(reference)`, `.toContain(reference)`; or the scorers `exact` and `includes` (`ignoreCase: true` for `ilike`) |
| `text_similarity` with `fuzzy_match`                         | `editDistance({ threshold })`. Its value is `1 - levenshtein / longest`, not the ratio of rapidfuzz, so choose the threshold again                        |
| `label_model`: `labels`, `passing_labels`                    | `classifierJudge`: `choices` (a score for each label) and `pass`                                                                                          |
| `score_model`: a number in `range`, `pass_threshold`         | `classifierJudge` with a score for each label, or `rubricJudge` for pass or fail                                                                          |
| `python`: `grade(sample, item)`                              | A scorer of your own: `{ name, version, score }`. In Python, a function with `@scorer`                                                                    |
| `pass_threshold`                                             | The scorer decides `pass`. A scorer that grades takes a `threshold` (`editDistance`, `setMatch`)                                                          |
| A run                                                        | A run of the test runner (`vitest run`, `pytest`). It writes one JSON Lines file to `eval-results/`                                                       |
| Runs of one eval on several models                           | One suite for each model, with a `model` label. `trialkit compare` pairs the runs by that label                                                           |
| `result_counts`: `passed`, `failed`, `errored`               | The test results, with their trial counts. A trial in `error` counts apart, as an errored item does                                                       |
| `per_testing_criteria_results`                               | The scores of each scorer, in the JSON Lines file and in the histograms of `trialkit report`                                                              |
| `report_url`, the dashboard                                  | `trialkit report` (an HTML file) and `trialkit compare <base> <head>`                                                                                     |

What changes in meaning:

- An OpenAI run samples each item once. A trialkit case runs as up to `trials` trials, and `verdict` decides the case from them.
- An OpenAI run sends its own copy of the prompt (`input_messages`). The trialkit task calls the app, so the eval also tests the request builder and the parser that production uses.
- A timeout, an HTTP error status, a network failure, a failed judge call or an unreadable judge reply ends a trial in `error`. Pass rates leave `error` trials out. Any other throw is a `fail`, with its message as the reason. `trialkit compare --fail-on-regression` fails when a case that had a verdict now ends in `error`. See [Errors and failures](/trialkit/guide/errors-and-failures/).
- A judge has its own versioned template, so its verdicts are not comparable with those of a model grader. Calibrate it on outputs that people labeled, and treat its first run as a new baseline (see [`llm-rubric` to `rubricJudge`](/trialkit/migrating/#llm-rubric-to-rubricjudge)).

## An example

This eval triages support tickets: a `string_check` grader checks the category, and a `label_model` grader checks the summary. Before, on the OpenAI Evals API:

```ts
// before: the eval and one run on the OpenAI Evals API
import OpenAI from 'openai';

const openai = new OpenAI();

const triage = await openai.evals.create({
  name: 'triage',
  data_source_config: {
    type: 'custom',
    item_schema: {
      type: 'object',
      properties: { ticket: { type: 'string' }, category: { type: 'string' } },
    },
    include_sample_schema: true,
  },
  testing_criteria: [
    {
      type: 'string_check',
      name: 'category',
      input: '{{ sample.output_json.category }}',
      operation: 'eq',
      reference: '{{ item.category }}',
    },
    {
      type: 'label_model',
      name: 'summary',
      model: 'gpt-5-mini',
      input: [
        { role: 'developer', content: 'Is the summary faithful to the ticket?' },
        {
          role: 'user',
          content: 'Ticket: {{ item.ticket }}\nSummary: {{ sample.output_json.summary }}',
        },
      ],
      labels: ['faithful', 'invents_facts'],
      passing_labels: ['faithful'],
    },
  ],
});

await openai.evals.runs.create(triage.id, {
  data_source: {
    type: 'completions',
    model: 'gpt-5-mini',
    input_messages: {
      type: 'template',
      template: [
        { role: 'system', content: 'You triage customer support tickets. …' },
        { role: 'user', content: '{{ item.ticket }}' },
      ],
    },
    sampling_params: {
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'triage',
          schema: { type: 'object', required: ['category', 'summary'] },
        },
      },
    },
    // a JSONL file, one {"item": {"ticket": …, "category": …}} per line
    source: { type: 'file_id', id: 'file-abc123' },
  },
});
```

After, in a Vitest file. The prompt and the JSON schema stay in the app, in `triageTicket`:

```ts
// evals/migrated-openai-evals.eval.test.ts
import { classifierJudge } from '@trialkit/judge';
import { openaiModel } from '@trialkit/judge/openai';
import { describeEval } from '@trialkit/vitest';
import OpenAI from 'openai';
import { expect } from 'vitest';
import { type Triage, triageTicket } from '../src/triage.ts';

const client = new OpenAI();

// testing_criteria: the label_model grader
const summary = classifierJudge({
  name: 'summary',
  model: openaiModel({ client, model: 'gpt-5-mini' }),
  rubric: 'Is the summary faithful to the ticket?',
  choices: { faithful: 1, invents_facts: 0 }, // labels; a label with a score of 0.5 or more passes
  output: (triage: Pick<Triage, 'summary'>) => triage.summary,
});

describeEval(
  'triage',
  {
    // the run: the app builds the request (input_messages, sampling_params) and calls the model
    task: async (ticket: string, { signal }) =>
      (await triageTicket(ticket, { client, model: 'gpt-5-mini', signal })).triage,
    trials: 3, // new: up to three trials for each case
    verdict: 'majority',
  },
  (it) => {
    // the items of the data source
    it.for([
      {
        name: 'double-charge',
        ticket: 'I was charged twice for my March invoice.',
        category: 'billing',
      },
      { name: 'outage', ticket: 'The app shows a blank page since this morning.', category: 'bug' },
    ])('$name', async ({ ticket, category }, { run, score }) => {
      const triage = await run(ticket);
      expect(triage.category).toBe(category); // the string_check grader
      await score(summary, triage); // the label_model grader
    });
  },
);
```

Then `vitest run` replaces the run, and it writes the run to `eval-results/`. `trialkit report eval-results` replaces the dashboard.

In Python, `describe_eval` from [`pytest-trialkit`](/trialkit/reference/python/pytest/) marks the module, and `@pytest.mark.parametrize` gives the items. An `assert` replaces a `string_check`. Python has no judges yet, so a model grader becomes a scorer of your own (`@scorer`) that calls your model.

## What has no equivalent

- A hosted dashboard, dataset editing and human annotation. The record is JSON Lines files, and `trialkit report` writes a static HTML file.
- Grading of logged traffic: the `logs` and `stored_completions` data sources, and a `responses` source that selects stored responses. A trialkit task runs on the cases that the test declares.
- The `text_similarity` metrics other than fuzzy match: BLEU, GLEU, METEOR, ROUGE and `cosine` (embeddings). Write a scorer for them.
- A sandbox for `python` graders. A trialkit scorer runs in the test process, with its dependencies and its network access.
- An import of old runs. Keep your export, and treat the first trialkit run as the baseline.

The [migration guide](/trialkit/migrating/#from-openai-evals) keeps this mapping current and lists its sources.
