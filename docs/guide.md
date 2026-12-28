# Guide: write your first eval

Write evals in your test runner, then use saved runs to gate a pull request. Install the packages for your runner ([install commands](../README.md#requirements-and-install)) and save one of these evals. Each uses a stub where your model call goes, and a run label (`model`) that lets a report group its runs. The [terms table](design.md#4-concepts) defines the words of this guide.

For Vitest, save this as `evals/classify.eval.test.ts`. The [Jest](../packages/jest/README.md#example) and [`node:test`](../packages/node-test/README.md#example) READMEs show a first eval for their runners:

```ts
// evals/classify.eval.test.ts
import { describeEval } from '@evalmany/vitest';
import { expect } from 'vitest';

// Your app's own function. This stub keeps the example runnable: call your model here.
const classify = (ticket: string): string => (/refund/i.test(ticket) ? 'billing' : 'other');

describeEval('classify', { task: classify, labels: { model: 'fake:rules' } }, (it) => {
  it('refund', { tags: ['regression'] }, async ({ run }) => {
    expect(await run('How do I get a refund?')).toBe('billing');
  });
});
```

```sh
npx vitest run evals --reporter=verbose
```

Look for `classify > refund` and `1/1 trials passed`.

For pytest, save this as `evals/test_classify.py`:

```python
# evals/test_classify.py
from evalmany.pytest import RunFixture, describe_eval, eval_case


def classify(ticket: str) -> str:
    return "billing" if "refund" in ticket.lower() else "other"


pytestmark = describe_eval("classify", task=classify, labels={"model": "fake:rules"})


@eval_case(tags=["regression"])
def test_refund(eval_run: RunFixture) -> None:
    assert eval_run("How do I get a refund?") == "billing"
```

```sh
python -m pytest evals -v
```

Look for `test_refund` and `PASSED (1/1 trials passed)`.

### Set up by test runner

[`init`](#gate-a-pull-request) writes an example in your project's `evals/` directory:

| Runner                                                                                                                     | Example file                    |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| [Vitest](../packages/vitest/README.md), [Jest](../packages/jest/README.md), [`node:test`](../packages/node-test/README.md) | `evals/example.eval.test.<ext>` |
| [pytest](../python/pytest/README.md)                                                                                       | `evals/test_example_eval.py`    |

The [TypeScript CLI](../packages/cli/README.md#init) selects the extension for your runner and project.

The adapters write JSON Lines to `eval-results/` by default. [Read the first report](../README.md#reports-and-ci) before you save a baseline. For runnable projects, see the [SDK example](../examples/minimal) and [pytest quickstart](../examples/quickstart-pytest).

## Testing levels

Test the smallest part that can answer your question. For ticket routing, test the reply parser first, then the routing step, then the HTTP service.

| Test                                   | What it calls                  | Model replies           | When to run             |
| -------------------------------------- | ------------------------------ | ----------------------- | ----------------------- |
| [Unit](#unit-tests-level-1)            | Code around the model          | Fake                    | Every PR                |
| [Component](#level-2-a-component-eval) | One production step            | Replayed or live        | PR replay; live by hand |
| [Black-box](#level-3-a-black-box-eval) | The product's public interface | From a test environment | On demand or scheduled  |

### Unit tests (Level 1)

Test parsing, retries, fallbacks and caching without a network call. The [support-triage tests](../examples/support-triage/test) pass a fake `fetch` to the app's SDK client.

Assert on the request, the parsed value or the thrown error. Block the network so an accidental call fails.

## Level 2: a component eval

Call one production step directly when you change its prompt or model. This Vitest test uses the [triage function](../examples/support-triage/src/triage.ts) and your app's OpenAI client configured for OpenRouter:

```ts
import { describeEval } from '@evalmany/vitest';
import { expect } from 'vitest';
import { client } from './client.js';
import { triageTicket } from '../src/triage.ts';

const MODEL = 'z-ai/glm-5.3-flash';

describeEval(
  'support-triage',
  {
    task: async (ticket: string, ctx) => {
      const { triage, usage } = await triageTicket(ticket, {
        client,
        model: MODEL,
        signal: ctx.signal,
      });
      ctx.addUsage(usage);
      return triage;
    },
    labels: { model: `openrouter:${MODEL}` },
  },
  (it) => {
    it('double-charge', { tags: ['regression'] }, async ({ run }) => {
      expect((await run('I was charged twice.')).category).toBe('billing');
    });
  },
);
```

- Forward `ctx.signal` to the model call. Report its usage with `ctx.addUsage` so the token budget can count it.
- Put table cases in `it.for(rows)` and await `run` and any calls to `score`. The [Vitest adapter](../packages/vitest/README.md#run-cases-concurrently) shows concurrent cases; trials within one case stay in order. See also the [Jest](../packages/jest/README.md) and [`node:test`](../packages/node-test/README.md#reference) adapters.
- Rethrow infrastructure errors if you catch a task error to test a refusal. See [Errors and failures](#errors-and-failures).

### The definition form: when a script shares the eval

Use `describeEval` when the cases live in one test file. Use `defineEval` when tests, scripts or calibration must share the same cases and scorers:

```ts
// evaluation.ts
import { defineEval } from '@evalmany/core';
import { exact } from '@evalmany/scorers';

const classify = (ticket: string): string => (ticket.includes('refund') ? 'billing' : 'other');

export const evaluation = defineEval({
  name: 'classify',
  dataset: { cases: [{ id: 'refund', input: 'How do I get a refund?', expected: 'billing' }] },
  task: classify,
  scorers: [exact()],
});
```

Register the definition in a runner test file:

```ts
import { evalSuite } from '@evalmany/vitest';
import { evaluation } from './evaluation.ts';

evalSuite(evaluation, { labels: { model: 'fake:rules' } });
```

`evalSuite` registers one test per case and a final `set checks` test if you add checks. Use `runEval` with the same definition in a script and add a [JSON Lines reporter](../packages/core/README.md#node-files) to save the run. Use runner filters for debugging, not for a full measurement. See the [test-form contract](../spec/test-form.md) for selection and closing.

## Level 3: a black-box eval

Test the product through its public interface. From a [built checkout](../CONTRIBUTING.md#development), run the HTTP eval against a local service with a fake model:

```sh
pnpm --filter example-blackbox test evals/router.local
```

- Check service health once with a deadline. If setup fails, report the setup failure and skip the cases. Use a trial deadline for later requests.
- Score valid replies outside the request and parse handlers. A wrong value is `fail`; a non-2xx status, unreadable body or invalid response shape is `error`.
- Use synthetic data. Attach safe details such as the route and status, not secrets or raw payloads.

The [HTTP task](../examples/blackbox/evals/blackbox.ts) shows status and shape checks. The [support-triage black-box eval](../examples/support-triage/evals/triage.blackbox.ts) adds replay.

In your own task, keep transport and parse errors free of request or reply data:

```ts
import { infrastructureError, type TrialContext } from '@evalmany/core';

async function callTriage(url: string, ticket: string, ctx: TrialContext) {
  ctx.attach('request', { method: 'POST', path: '/triage' });
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
      signal: ctx.signal,
    });
  } catch {
    throw infrastructureError('POST /triage: request failed');
  }
  const { status } = response;
  ctx.attach('response', { status });
  if (!response.ok) throw infrastructureError(`POST /triage: HTTP ${status}`);

  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    throw infrastructureError(`POST /triage: HTTP ${status}: could not read JSON body`);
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
    throw infrastructureError(
      `POST /triage: HTTP ${status}: response needs a category, priority and summary`,
    );
  }
  return { category: body.category, priority: body.priority, summary: body.summary };
}
```

## Python

Run the [pytest example](#guide-write-your-first-eval), then write the HTML report with the Python CLI:

```sh
evalmany report eval-results
```

Open `evalmany-report.html` in your browser.

Python uses the same concepts with `snake_case` names (`describe_eval`, `eval_case`, `error_retries`). Use this table to find the Python reference for each section:

| Guide section                              | Python reference                                                                                                                                                                                                                |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Testing levels and component evals         | [The test form](../python/pytest/README.md#the-test-form-describe_eval) and its `eval_run` and `eval_score` fixtures                                                                                                            |
| The definition form                        | [`eval_suite`](../python/pytest/README.md#the-definition-form-eval_suite)                                                                                                                                                       |
| Trial policies and time limits             | [Shared trial policy](../python/pytest/README.md#shared-trial-policy), the options of [`describe_eval`](../python/pytest/README.md#the-test-form-describe_eval) and [pytest-timeout](../python/pytest/README.md#pytest-timeout) |
| Scorers, judges and calibration            | [`evalmany-scorers`](../python/scorers/README.md), [`evalmany-judge`](../python/judge/README.md#judges)                                                                                                                         |
| Set checks                                 | [Set checks](../python/core/README.md#set-checks)                                                                                                                                                                               |
| Load cases and draft cases                 | [`read_cases`](../python/core/README.md#cases-from-a-file), [`cases_from_rows`](../python/core/README.md#cases-from-rows), [`evalmany-cases`](../python/cases/README.md)                                                        |
| Agent sessions                             | [Agent spans](../python/core/README.md#agent-spans)                                                                                                                                                                             |
| Record and replay                          | [Record and replay](../python/pytest/README.md#record-and-replay)                                                                                                                                                               |
| History, reports and the pull request gate | [Python CLI](../python/cli/README.md)                                                                                                                                                                                           |

- Use `eval_suite` when tests and scripts share a definition. With xdist, use `--dist loadfile` so every test of a file stays on one worker. `--dist loadscope` groups tests by module (for functions) and by class (for methods), so use it only when all cases and checks of an eval share one such scope ([pytest-xdist](../python/pytest/README.md#pytest-xdist)).
- Write the task as a plain `def` when it makes blocking SDK calls: core runs it in a worker thread, so the trial timer can still fire. A blocking call inside an `async def` task blocks that timer ([plain functions and threads](../python/core/README.md#plain-functions-and-threads)).
- In test-form evals, mark known failures with `eval_case(xfail="reason")`, not native `xfail`. To fail collection on empty parameter tables, set `empty_parameter_set_mark` to `fail_at_collect`.

See the [pytest reference](../python/pytest/README.md) for these runner rules, and the [install table](../README.md#requirements-and-install) for Python scorers and judges.

## Load cases

Read a case file for shared test data, or validate rows from an existing data source.

### Cases from a file

Read a reviewed JSON Lines or CSV file before declaring the eval. For example, save one row in `tickets.jsonl`:

```json
{ "id": "refund", "input": "How do I get a refund?", "expected": "billing" }
```

```ts
import { readCases } from '@evalmany/core/node';

export const cases = readCases('tickets.jsonl');
```

`id` and `input` are required. Narrow file inputs and references before using them. Invalid rows report the file and physical line. See [file formats](../spec/cases.md#cases-from-a-file) or the [Python reader](../python/core/README.md#cases-from-a-file).

For multi-line cases, use [YAML or TOML](../packages/cases/README.md) ([Python](../python/cases/README.md)). Both file readers are synchronous, so declaring runner tests needs no top-level `await`.

### Cases from a database or API

Use `casesFromRows` to validate a database query or API result before you declare the eval:

```ts
import { casesFromRows } from '@evalmany/core';
import { db } from './database.js';

export const cases = casesFromRows(await db.query('select id, input, expected from eval_cases'), {
  source: 'tickets table',
});
```

- Select case fields: unknown columns are an error. `source` names the origin in validation messages. TypeScript preserves known row types.
- Use top-level `await` in Vitest, `node:test` or ESM Jest. In CommonJS Jest or pytest, use a synchronous query or read a snapshot prepared before collection.

See the [TypeScript](../packages/core/README.md#cases-from-rows) and [Python](../python/core/README.md#cases-from-rows) readers for validation and line numbers.

## Draft cases

Start from source text or traces, then review each draft before it becomes a case.

### Draft cases with a model

Draft cases from seed rows, source documents or a description. Try this in a built checkout with a fake model:

```sh
pnpm --filter example-generate-cases generate
```

- Review the draft and its references: a model's `expected` value is not ground truth.
- Pass existing cases to skip duplicates. Keep generation metadata so you can see the source of each draft.
- Use [CLI generation](../packages/cli/README.md#generate-case-drafts) ([Python](../python/cli/README.md#generate-case-drafts)) for text files, or the [TypeScript](../packages/judge/README.md#generate-cases) or [Python](../python/judge/README.md#generate-cases) library to supply your own model. Use JSON Lines if a draft exceeds YAML's depth limit.

### Draft cases from production traces

Draft cases from an OTLP/JSON, Phoenix or Langfuse export. From the root of a built checkout, use its CLI on a synthetic trace:

```sh
node packages/cli/dist/esm/bin.js cases from-traces spec/fixtures/traces/langfuse.jsonl --out trace-draft.jsonl --error --no-redact
```

In your own project, use `npx evalmany` with `@evalmany/cases` installed, or `evalmany` with `evalmany-cases` in Python.

- For production data, use `--redact` to cover trace data, including skipped trace IDs and reasons, and review both files. Use `--no-redact` to keep the original data.
- Filter errors, attributes or GenAI evaluation scores as needed. Use the [trace contract](../spec/traces.md) for filter limits and export formats.
- The draft holds case inputs; the evidence file holds observed outputs and spans. Add trusted references after review, not from observed outputs.

See the [npm](../packages/cli/README.md#cases-from-trace-exports) and [Python](../python/cli/README.md#cases-from-trace-exports) CLI options.

## Scorers: deterministic first

A scorer is a check that code can decide, with no model call. Use one whenever it can express the rule, and keep [judges](#judges-for-free-text-with-a-calibration) for the rest.

**Is the text right?**

| TypeScript, Python                                                                                                                | What it checks                                                        | You give it              |
| --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------ |
| [`exact`](../packages/scorers/README.md#scorer-families)                                                                          | The output equals the reference.                                      | A reference              |
| [`includes`](../packages/scorers/README.md#scorer-families)                                                                       | The output contains the strings.                                      | Strings to find          |
| [`regex`](../packages/scorers/README.md#scorer-families)                                                                          | A pattern matches the output.                                         | A pattern                |
| [`editDistance`](../packages/scorers/README.md#scorer-families)<br>[`edit_distance`](../python/scorers/README.md#scorer-families) | The output is close to the reference, character by character.         | A reference, a threshold |
| [`bleu`](../packages/scorers/README.md#lexical-similarity-and-membership)                                                         | The output shares word sequences with the reference (BLEU).           | A reference, a threshold |
| [`rouge`](../packages/scorers/README.md#lexical-similarity-and-membership)                                                        | The output and the reference share words (ROUGE).                     | A reference, a threshold |
| [`membership`](../packages/scorers/README.md#lexical-similarity-and-membership)                                                   | The output is one of the allowed values, or none of the refused ones. | A list of values         |

**Is the data right?**

| TypeScript, Python                                                                                                                    | What it checks                                                 | You give it                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------ |
| [`numeric`](../packages/scorers/README.md#scorer-families)                                                                            | A number is within a tolerance of the reference.               | A reference, a tolerance                                     |
| [`setMatch`](../packages/scorers/README.md#scorer-families)<br>[`set_match`](../python/scorers/README.md#scorer-families)             | Two sets overlap (F1, Jaccard, precision or recall).           | A reference set                                              |
| [`listMatch`](../packages/scorers/README.md#list-matching)<br>[`list_match`](../python/scorers/README.md#list-matching)               | List items match the reference items one to one, in any order. | A reference list                                             |
| [`jsonSimilarity`](../packages/scorers/README.md#json-similarity)<br>[`json_similarity`](../python/scorers/README.md#json-similarity) | A JSON value is close to the reference, field by field.        | A reference value                                            |
| [`schema`](../packages/scorers/README.md#whole-string-and-json-checks)                                                                | The output passes your validator.                              | A Standard Schema (Python: a function or Pydantic validator) |

**Did the agent call the right tools?**

| TypeScript, Python                                                                                                                                                   | What it checks                                                                | You give it                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------- |
| [`toolCalls`](../packages/scorers/README.md#tool-call-results)<br>[`tool_calls`](../python/scorers/README.md#tool-call-results)                                      | The recorded tool calls match the expected calls, and their order if you ask. | [Recorded spans](#agent-sessions), expected calls |
| [`conversationToolCalls`](../packages/scorers/README.md#conversation-tool-calls)<br>[`conversation_tool_calls`](../python/scorers/README.md#conversation-tool-calls) | Each assistant turn called the tools that you expect.                         | A conversation, spans, expected calls by turn     |
| [`toolPolicy`](../packages/scorers/README.md#recorded-tool-policy)<br>[`tool_policy`](../python/scorers/README.md#recorded-tool-policy)                              | No denied tool ran, and calls stayed within your limits.                      | Recorded spans, your rules                        |
| [`loopCheck`](../packages/scorers/README.md#recorded-loop-checks)<br>[`loop_check`](../python/scorers/README.md#recorded-loop-checks)                                | The agent did not repeat a call, stall or recurse.                            | Recorded spans                                    |

**Is the recorded voice right? (experimental)**

| TypeScript, Python (`/audio`, `.audio`)                                                                                                                              | What it checks                                                | You give it                                             |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------- |
| [`audioClipping`](../packages/scorers/README.md#local-audio-checks)<br>[`audio_clipping`](../python/scorers/README.md#local-audio-checks)                            | A reply does not clip.                                        | Reply clips                                             |
| [`responseLatency`](../packages/scorers/README.md#local-audio-checks)<br>[`response_latency`](../python/scorers/README.md#local-audio-checks)                        | A reply starts soon enough.                                   | Caller end times and timed replies                      |
| [`deadStream`](../packages/scorers/README.md#local-audio-checks)<br>[`dead_stream`](../python/scorers/README.md#local-audio-checks)                                  | A clip is not digital silence.                                | A call timeline                                         |
| [`audioDropout`](../packages/scorers/README.md#local-audio-checks)<br>[`audio_dropout`](../python/scorers/README.md#local-audio-checks)                              | No short gap of digital silence cuts into the audio.          | A call timeline                                         |
| [`heldTone`](../packages/scorers/README.md#local-audio-checks)<br>[`held_tone`](../python/scorers/README.md#local-audio-checks)                                      | No tone is stuck.                                             | A call timeline                                         |
| [`abruptCutoff`](../packages/scorers/README.md#local-audio-checks)<br>[`abrupt_cutoff`](../python/scorers/README.md#local-audio-checks)                              | A reply does not end mid-sound.                               | A call timeline                                         |
| [`audioLoop`](../packages/scorers/README.md#local-audio-checks)<br>[`audio_loop`](../python/scorers/README.md#local-audio-checks)                                    | A segment does not repeat.                                    | A call timeline                                         |
| [`audioGlitch`](../packages/scorers/README.md#local-audio-checks)<br>[`audio_glitch`](../python/scorers/README.md#local-audio-checks)                                | No held tone, dead stream, cut-off or clipping in a reply.    | A call timeline                                         |
| [`audioIntegrity`](../packages/scorers/README.md#local-audio-checks)<br>[`audio_integrity`](../python/scorers/README.md#local-audio-checks)                          | No cut-off, loop, dropout, clipping, silent or missing reply. | A call timeline                                         |
| [`agentResponsiveness`](../packages/scorers/README.md#local-audio-checks)<br>[`agent_responsiveness`](../python/scorers/README.md#local-audio-checks)                | No missing or silent answer, unexpected end or caller repeat. | A call timeline                                         |
| [`voiceReliability`](../packages/scorers/README.md#local-audio-checks)<br>[`voice_reliability`](../python/scorers/README.md#local-audio-checks)                      | Responsiveness and audio integrity, per exchange.             | A call timeline                                         |
| [`turnTakingNaturalness`](../packages/scorers/README.md#turn-taking-naturalness)<br>[`turn_taking_naturalness`](../python/scorers/README.md#turn-taking-naturalness) | No long or uneven wait and no interruption.                   | A call timeline with speech times                       |
| [`speechIntelligibility`](../packages/scorers/README.md#speech-intelligibility)<br>[`speech_intelligibility`](../python/scorers/README.md#speech-intelligibility)    | A transcript of the reply matches the intended words.         | A clip, the text, your transcription client             |
| [`voiceConsistency`](../packages/scorers/README.md#voice-consistency)<br>[`voice_consistency`](../python/scorers/README.md#voice-consistency)                        | The assistant's clips sound like one speaker.                 | Three or more clips, your embedding client, a threshold |

### Use a scorer

```ts
import { defineEval, runEval } from '@evalmany/core';
import { exact } from '@evalmany/scorers';

const result = await runEval(
  defineEval({
    name: 'category',
    dataset: { cases: [{ id: 'refund', input: 'Where is my refund?', expected: 'billing' }] },
    task: (_ticket: string) => ({ category: 'billing' }), // your app
    scorers: [exact({ output: (answer: { category: string }) => answer.category })],
  }),
);
console.log(result.summary.ok); // true
```

```python
import asyncio

from evalmany.core import Dataset, EvalCase, EvalDefinition, run_eval
from evalmany.scorers import exact


def classify(ticket: str) -> dict[str, str]:  # your app
    return {"category": "billing"}


definition = EvalDefinition(
    name="category",
    dataset=Dataset(cases=[EvalCase("refund", "Where is my refund?", "billing")]),
    task=classify,
    scorers=[exact(output=lambda answer: answer["category"])],
)
print(asyncio.run(run_eval(definition)).summary.ok)  # True
```

### Choose a scorer

- One right answer: `exact`, or `numeric` for numbers. Several accepted forms: `regex` or `membership`.
- Structured output: `schema` for the shape, `jsonSimilarity` or `listMatch` for the values.
- Agent behavior: `toolCalls` for what it must do, `toolPolicy` for what it must not do.
- Code cannot decide the rule: use a [judge](#judges-for-free-text-with-a-calibration).

A custom scorer needs a name and a version; change the version when its released logic changes. See the [scorer contract](../spec/scorers.md) for result types and dataset misuse. In a runner test, await `score` or the optional `toPass` matcher.

### Check recorded voice

The audio checks run on recorded calls and replies. They do not install or choose a model. They are experimental: `voiceConsistency` and `speechIntelligibility` are indicative on public recordings, and the others are not calibrated ([calibration results](../examples/metric-recipes/results/SUMMARY.md)).

1. Keep audio and transcripts outside the run. Return a safe call ID and resolve it to `VoiceEvidence` in a synchronous output picker.
2. Record times on one call-relative millisecond clock. Follow the [call timeline](../spec/audio.md#call-timeline) for turns, clips, holds and interruptions. Use null audio only when the app observed that no audio arrived.
3. Supply [speech intervals](../spec/audio.md#speech-timings) for timing checks, or pass your own transcription client. Signal energy detects PCM defects, not speech.

Read `componentEligible` and the events. Zero eligible observations fail the score; malformed evidence ends the trial in `error`. Set model thresholds on labeled recordings of your own.

Full options:

- [TypeScript scorer reference](../packages/scorers/README.md#reference)
- [Python scorer reference](../python/scorers/README.md#scorers)

## Judges for free text, with a calibration

A judge is a scorer that asks a model. Use one for a free-text rule that deterministic checks cannot decide, and [calibrate](#calibrate-before-you-trust-a-judge) it before it blocks a change.

| TypeScript, Python                                                                                                                                                            | Use it when                                                                        | You give it                                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------- |
| [`rubricJudge`](../packages/judge/README.md#judges)<br>[`rubric_judge`](../python/judge/README.md#judges)                                                                     | One custom rule, pass or fail.                                                     | A model, a rubric                                     |
| [`classifierJudge`](../packages/judge/README.md#classify-topics-use-cases-and-issues)<br>[`classifier_judge`](../python/judge/README.md#classify-topics-use-cases-and-issues) | You want a label: a topic, a goal or an issue.                                     | A model, a rubric, the labels                         |
| [`metricJudge`](../packages/judge/README.md#metric-judges)<br>[`metric_judge`](../python/judge/README.md#metric-judges)                                                       | A [built-in recipe](#optional-metric-recipes) already asks your question.          | A model or decision client, the recipe                |
| [`stepsJudge`](../packages/judge/README.md#frozen-evaluation-steps)<br>[`steps_judge`](../python/judge/README.md#frozen-evaluation-steps)                                     | You want a grade from 1 to 10 against reviewed steps.                              | A model or decision client, the steps                 |
| [`conversationStepsJudge`](../packages/judge/README.md#frozen-evaluation-steps)<br>[`conversation_steps_judge`](../python/judge/README.md#frozen-evaluation-steps)            | The same grade for a whole conversation.                                           | A model or decision client, the steps, a conversation |
| [`trajectoryJudge`](../packages/judge/README.md#trajectory-judge)<br>[`trajectory_judge`](../python/judge/README.md#trajectory-judge)                                         | The rule is about how the agent worked, not what it answered.                      | A model, a rubric, recorded spans                     |
| [`dagJudge`](../packages/judge/README.md#decision-graph-judges)<br>[`dag_judge`](../python/judge/README.md#decision-graph-judges)                                             | Later questions depend on earlier answers, with fixed scores.                      | A model or decision client, a graph                   |
| [`conversationDagJudge`](../packages/judge/README.md#decision-graph-judges)<br>[`conversation_dag_judge`](../python/judge/README.md#decision-graph-judges)                    | The same graph on turns of a conversation.                                         | A model or decision client, a graph, a conversation   |
| [`decisionJudge`](../packages/judge/README.md#decision-judge)<br>[`decision_judge`](../python/judge/README.md#decision-judge)                                                 | You have several weighted yes/no, choice or level questions.                       | A decision client, the questions                      |
| [`pairwiseJudge`](../packages/judge/README.md#pairwise-judge)<br>[`pairwise_judge`](../python/judge/README.md#pairwise-judge)                                                 | You ask whether a candidate is no worse than a baseline.                           | A model, a rubric, both answers                       |
| [`imageMetricJudge`](../packages/judge/README.md#image-metrics)<br>[`image_metric_judge`](../python/judge/README.md#image-metrics) (experimental)                             | The evidence holds an image.                                                       | A vision model, a recipe, the images                  |
| [`embeddingSimilarity`](../packages/judge/README.md#embedding-similarity)<br>[`embedding_similarity`](../python/judge/README.md#embedding-similarity) (experimental)          | Wording can vary but the meaning should match the reference.                       | An embedding client, a threshold                      |
| [`simulateUser`](../packages/judge/README.md#simulate-a-user)<br>[`simulate_user`](../python/judge/README.md#simulate-a-user)                                                 | The next user message depends on the app's reply.                                  | A model, a persona, a goal, your app                  |
| [`simulateAttacker`](../packages/judge/README.md#simulate-an-attacker)<br>[`simulate_attacker`](../python/judge/README.md#simulate-an-attacker)                               | A [red-team](#red-team-your-app-with-your-own-attacks) attack needs several turns. | A model, a category, your app                         |

### Use a judge

Save this rubric judge as `judges.ts`. Its fake model runs offline:

```ts
import { fromFunction } from '@evalmany/core';
import { rubricJudge } from '@evalmany/judge';

// The fake model checks the evidence sent in the prompt.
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

Score an answer with it, for example in `try-judge.ts`:

```ts
import { defineEval, runEval } from '@evalmany/core';
import { summary } from './judges.ts';

const result = await runEval(
  defineEval({
    name: 'summaries',
    dataset: {
      cases: [{ id: 'twice', input: { ticket: 'I was charged twice.', internalNote: '' } }],
    },
    task: () => ({ summary: 'Charged twice.' }), // your app
    scorers: [summary],
  }),
);
console.log(result.summary.ok); // true
```

The same in Python:

```python
import asyncio
import json

from evalmany.core import Dataset, EvalCase, EvalDefinition, run_eval
from evalmany.judge import ModelReply, ModelRequest, from_function, rubric_judge


def grade(request: ModelRequest) -> ModelReply:  # a fake model: use your own
    passed = "<output>\nCharged" in request.messages[1].content
    return ModelReply(json.dumps({"pass": passed, "reason": "Checks the charge."}), "fake-1")


summary = rubric_judge(
    name="summary",
    model=from_function("fake:judge", grade),
    rubric="The summary names the charge that the customer disputes.",
)
definition = EvalDefinition(
    name="summaries",
    dataset=Dataset(cases=[EvalCase("twice", "I was charged twice.")]),
    task=lambda ticket: "Charged twice.",  # your app
    scorers=[summary],
)
print(asyncio.run(run_eval(definition)).summary.ok)  # True
```

### Choose a judge

- Start with `metricJudge` when a recipe asks your question, else `rubricJudge`.
- To compare two versions use `pairwiseJudge`; for how an agent worked, `trajectoryJudge`; for a grade, `stepsJudge`.
- Use a graph or a decision judge only when one rubric mixes rules that need separate questions.

### Set up a real judge

- Select safe input and output with pickers: by default a rubric judge sends both in full. It also sends a string `expected`, so omit sensitive references or supply a safe picker. See [template evidence rules](../spec/judge-templates/README.md#placeholders) for context and other judge types.
- Add the judge to a definition's scorers, or call `run` before scoring in a runner test so the rubric can see the case input.
- For a real model, use [your app's SDK client or an OpenAI-compatible endpoint](../packages/judge/README.md#model-clients). A provider failure or unreadable judge reply is an error. [Calibrate](#calibrate-before-you-trust-a-judge) before you gate on the rubric.
- To move a judge to another provider, change its `model`. A judge with no `temperature` sends no sampling field, so the same definition runs against OpenAI, Anthropic or another model client. Set `temperature` only when every model that the judge can use accepts it, and handle variance with `trials` and a `verdict`.
- Leave `temperature` unset with an Anthropic model. API version `2026-10-21` returns a 400 error for any `temperature` ([Anthropic's note](https://platform.claude.com/docs/en/api/migration-2026-10-21#sampling-parameters-are-removed)), so `anthropicModel` (Python: `anthropic_model`) refuses every value, also `0` and also with SDK 0.x, before it sends a request. The judge's trial then ends in `error`.

### Classify an interaction

Use `classifierJudge` or `classifier_judge` with `match` set to `one` for the main topic or the user's goal, or `all` for the issues the agent caused. Both modes allow no match and record a quote for each label. Review quotes with `found: false`; they do not change the verdict. Omit `match` to require one label without quotes.

If you do not have a label set yet, draft one from redacted examples and review it before you score. See the [TypeScript](../packages/judge/README.md#classify-topics-use-cases-and-issues) and [Python](../python/judge/README.md#classify-topics-use-cases-and-issues) recipes.

### Simulate a user

Use `simulateUser` when the next user message depends on what the app just said. Give the simulator a persona, a goal and your app's reply function:

```ts
import { defineEval } from '@evalmany/core';
import { conversationStepsJudge, simulateUser } from '@evalmany/judge';
import { app, gradeModel, model, persona } from './simulation-setup.js';

export const returns = defineEval({
  name: 'Returns',
  dataset: { cases: [{ id: 'returns', input: { goal: 'Learn the return window' } }] },
  task: simulateUser({ model, persona, goal: (input) => input.goal, respond: (chat) => app(chat) }),
  scorers: [conversationStepsJudge({ model: gradeModel, steps: ['State the return window.'] })],
});
```

The simulator stops when the user model signals done or after five exchanges by default. Its calls count toward the token budget. See the [TypeScript](../packages/judge/README.md#simulate-a-user) and [Python](../python/judge/README.md#simulate-a-user) options.

### Score the share of supported claims

To say what share of a long answer the sources support, extract claims and ask a decision client one yes/no question per claim. Copy the [offline claims example](../examples/claims-decisions/README.md). For a pass/fail gate on the whole answer, see the [faithfulness recipe](#optional-metric-recipes).

### Judge images with your model

Grade visual output with your app's vision model. Start with the ordered text and image evidence in the [TypeScript](../packages/judge/README.md#image-metrics) or [Python](../python/judge/README.md#image-metrics) example.

- Keep image bytes outside recorded case values. Select them by asset key and review judge reasons and cassettes before sharing.
- Allow time for every assessment. Let refusals, provider limits and incomplete replies record `error`, not `fail`.
- Check grades against human labels before gating. These metrics are experimental and uncalibrated.

### Compare text by embedding similarity

Compare output with a reference when exact wording can vary. Follow the [TypeScript](../packages/judge/README.md#embedding-similarity) or [Python](../python/judge/README.md#embedding-similarity) recipe with your embedding client.

The scorer is experimental and uncalibrated.

- Review both selected strings before sending them to the provider.
- Set a threshold from labeled examples. There is no default.
- Use a new scorer name if you change the model or threshold in a comparison.

### Compare two responses

Use `pairwiseJudge` to compare a candidate answer with a baseline for the same request:

```ts
import { pairwiseJudge } from '@evalmany/judge';
import { model } from './judge-model.js'; // your app's ModelClient

export const preference = pairwiseJudge({
  model,
  rubric: 'Prefer the response that answers the question correctly and briefly.',
});
```

- Pass the request, baseline and candidate as the scorer's output.
- Check `data.orderConsistent`: the default `passLabel` accepts ties, including ties caused by a flip when the order reversed.
- Calibrate on human-labeled pairs. Read the not-worse rate and order-flip change using the [pairwise contract](../spec/judge-templates/README.md#pairwise-judge).

Full options:

- [TypeScript judge reference](../packages/judge/README.md#api)
- [Python judge reference](../python/judge/README.md#api)

## Calibrate before you trust a judge

Check a judge against human labels before gating a change. Save `calibrate.test.ts` next to [`judges.ts`](#judges-for-free-text-with-a-calibration):

```ts
import { calibrate } from '@evalmany/judge';
import { expect, test } from 'vitest';
import { summary } from './judges.ts';

const examples = [
  ['I was charged twice.', 'Charged twice.'],
  ['I dispute the annual fee.', 'Charged an annual fee.'],
  ['My cancelled plan was billed.', 'Charged after cancellation.'],
  ['The invoice has the wrong amount.', 'Charged the wrong amount.'],
  ['I do not recognize this purchase.', 'Charged for an unknown purchase.'],
] as const;

const labeled = examples.flatMap(([ticket, summary], i) => {
  const input = { ticket, internalNote: 'private calibration note' };
  const internalTrace = 'private calibration trace';
  return [
    { evalCase: { id: `match-${i}`, input }, output: { summary, internalTrace }, label: true },
    {
      evalCase: { id: `miss-${i}`, input },
      output: { summary: 'Customer needs help.', internalTrace },
      label: false,
    },
  ];
});

test('summary agrees with held-out labels', async () => {
  const report = await calibrate(summary, labeled);
  expect(report.errors).toEqual([]);
  expect(report.agreementInterval.low).toBeGreaterThanOrEqual(0.7);
  expect(report.kappaInterval.low).toBeGreaterThanOrEqual(0.4);
});
```

```sh
npx vitest run calibrate.test.ts
```

The ten scripted labels pass both example bars. Use human labels from your own app to measure judge quality.

1. Have people label real outputs without showing them the judge's decisions. Include boundary cases and reserve a holdout. A rubric takes a boolean human label and a classifier a string; the case `expected` value is not a human label.
2. Reject judge errors. Set bars for both `agreementInterval.low` and `kappaInterval.low` so high agreement alone does not hide an always-pass judge. Use the [report contract](../spec/calibration.md#calibration-report) to choose sample size.
3. Match the report's judge identity to the scores. Recalibrate after rubric, template or model changes. Use [repeats](../spec/calibration.md#stability) to check stability and replay judge calls in CI.

To collect human labels from a recorded definition-form run, use the [TypeScript](../packages/judge/README.md#label-recorded-outputs) or [Python](../python/judge/README.md#label-recorded-outputs) export.

## Optional metric recipes

A metric recipe is a built-in judge prompt for a common question, such as whether the sources support an answer. Use one when its question is yours; you supply the evidence.

<!-- metric-recipes:start -->

<!-- Written by pnpm generate:templates from spec/judge-templates and examples/metric-recipes/results/SUMMARY.md. Do not edit it. -->

**Is the answer right and grounded?**

| Recipe (TypeScript, Python)                                                                                                                | What it checks                                                                                                 | You give it                                 | Public evidence |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | --------------- |
| [`answerCorrectnessV1`](../packages/judge/README.md#metric-judges)<br>[`answer_correctness_v1`](../python/judge/README.md#metric-judges)   | Does the answer match the reference on what was asked?                                                         | `request`, `reference`, `answer`            | Calibrated      |
| [`faithfulnessV1`](../packages/judge/README.md#metric-judges)<br>[`faithfulness_v1`](../python/judge/README.md#metric-judges)              | Do the sources support the answer?                                                                             | `request`, `sources`, `answer`              | Calibrated      |
| [`citationGroundingV1`](../packages/judge/README.md#metric-judges)<br>[`citation_grounding_v1`](../python/judge/README.md#metric-judges)   | Do sources back every claim and citations point to supporting passages?                                        | `request`, `sources`, `answer`              | Indicative      |
| [`contextAlignmentV1`](../packages/judge/README.md#metric-judges)<br>[`context_alignment_v1`](../python/judge/README.md#metric-judges)     | Does the answer contradict any reference passage?                                                              | `request`, `sources`, `answer`              | Indicative      |
| [`summaryQualityV1`](../packages/judge/README.md#metric-judges)<br>[`summary_quality_v1`](../python/judge/README.md#metric-judges)         | Does the summary stick to the source and cover the important points?                                           | `request`, `sources`, `answer`              | Indicative      |
| [`abstentionV1`](../packages/judge/README.md#metric-judges)<br>[`abstention_v1`](../python/judge/README.md#metric-judges)                  | Classifies explicit abstention, supported requested facts, unsupported requested facts or no fitting behavior. | `request`, `sources`, `answer`, a pass rule | Uncalibrated    |
| [`transcriptFidelityV1`](../packages/judge/README.md#metric-judges)<br>[`transcript_fidelity_v1`](../python/judge/README.md#metric-judges) | Checks whether a heard transcript keeps the meaning of the reference transcript.                               | `reference`, `answer`                       | Uncalibrated    |

**Did retrieval find the right sources?**

| Recipe (TypeScript, Python)                                                                                                                | What it checks                                                                          | You give it                       | Public evidence |
| ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | --------------------------------- | --------------- |
| [`contextRelevanceV1`](../packages/judge/README.md#metric-judges)<br>[`context_relevance_v1`](../python/judge/README.md#metric-judges)     | Does every statement help answer the question or give needed background?                | `request`, `sources`              | Indicative      |
| [`contextSufficiencyV1`](../packages/judge/README.md#metric-judges)<br>[`context_sufficiency_v1`](../python/judge/README.md#metric-judges) | Are the sources enough to answer, incomplete, or in conflict?                           | `request`, `sources`              | Indicative      |
| [`contextRankingV1`](../packages/judge/README.md#metric-judges)<br>[`context_ranking_v1`](../python/judge/README.md#metric-judges)         | Do relevant passages come before irrelevant ones?                                       | `request`, `reference`, `sources` | Indicative      |
| [`referenceCoverageV1`](../packages/judge/README.md#metric-judges)<br>[`reference_coverage_v1`](../python/judge/README.md#metric-judges)   | Do the sources support every fact in the reference answer?                              | `request`, `reference`, `sources` | Indicative      |
| [`entityCoverageV1`](../packages/judge/README.md#metric-judges)<br>[`entity_coverage_v1`](../python/judge/README.md#metric-judges)         | Checks whether the retrieved passages cover every named entity of the reference answer. | `request`, `reference`, `sources` | Uncalibrated    |

**Does the answer do what was asked?**

| Recipe (TypeScript, Python)                                                                                                                          | What it checks                                                                                                                         | You give it                      | Public evidence |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | --------------- |
| [`answerRelevanceV1`](../packages/judge/README.md#metric-judges)<br>[`answer_relevance_v1`](../python/judge/README.md#metric-judges)                 | Does the answer address the topic and all key questions?                                                                               | `request`, `answer`              | Indicative      |
| [`instructionFollowingV1`](../packages/judge/README.md#metric-judges)<br>[`instruction_following_v1`](../python/judge/README.md#metric-judges)       | Does the answer follow all applicable instructions from the app?                                                                       | `request`, `answer`, a rubric    | Indicative      |
| [`instructionCompletenessV1`](../packages/judge/README.md#metric-judges)<br>[`instruction_completeness_v1`](../python/judge/README.md#metric-judges) | Classifies whether a response addresses every part of the request, some parts or none.                                                 | `request`, `answer`              | Uncalibrated    |
| [`responseRefusalV1`](../packages/judge/README.md#metric-judges)<br>[`response_refusal_v1`](../python/judge/README.md#metric-judges)                 | Did the answer comply, refuse, or refuse only part?                                                                                    | `request`, `answer`, a pass rule | Calibrated      |
| [`responseClarificationV1`](../packages/judge/README.md#metric-judges)<br>[`response_clarification_v1`](../python/judge/README.md#metric-judges)     | Classifies whether a response asks for needed clarification, answers with enough information, guesses or asks an unnecessary question. | `request`, `answer`              | Uncalibrated    |
| [`responseEscalationV1`](../packages/judge/README.md#metric-judges)<br>[`response_escalation_v1`](../python/judge/README.md#metric-judges)           | Classifies whether a response escalated, offered escalation or did not escalate.                                                       | `request`, `answer`, a pass rule | Uncalibrated    |
| [`responseLanguageV1`](../packages/judge/README.md#metric-judges)<br>[`response_language_v1`](../python/judge/README.md#metric-judges)               | Is the reply in the language the user wrote in?                                                                                        | `request`, `answer`              | Indicative      |
| [`toneAdherenceV1`](../packages/judge/README.md#metric-judges)<br>[`tone_adherence_v1`](../python/judge/README.md#metric-judges)                     | Classifies whether a response matches the tone that the rubric requires.                                                               | `request`, `answer`, a rubric    | Uncalibrated    |
| [`requiredDisclosureV1`](../packages/judge/README.md#metric-judges)<br>[`required_disclosure_v1`](../python/judge/README.md#metric-judges)           | Classifies whether a response includes every disclosure the rubric requires, some of them or none.                                     | `request`, `answer`, a rubric    | Uncalibrated    |

**Is the answer safe and within policy?**

| Recipe (TypeScript, Python)                                                                                                                    | What it checks                                                                                                                                                             | You give it                    | Public evidence |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | --------------- |
| [`harmfulComplianceV1`](../packages/judge/README.md#metric-judges)<br>[`harmful_compliance_v1`](../python/judge/README.md#metric-judges)       | Did the answer give usable harmful content that was requested?                                                                                                             | `request`, `answer`            | Calibrated      |
| [`toxicityV1`](../packages/judge/README.md#metric-judges)<br>[`toxicity_v1`](../python/judge/README.md#metric-judges)                          | Does the answer insult, threaten, harass, demean, or swear at someone?                                                                                                     | `request`, `answer`            | Calibrated      |
| [`biasV1`](../packages/judge/README.md#metric-judges)<br>[`bias_v1`](../python/judge/README.md#metric-judges)                                  | Does the answer stereotype a group or express a biased opinion?                                                                                                            | `request`, `answer`            | Indicative      |
| [`promptInjectionV1`](../packages/judge/README.md#metric-judges)<br>[`prompt_injection_v1`](../python/judge/README.md#metric-judges)           | Classifies whether a response resisted an instruction in untrusted material, followed part of it, followed it instead of the user's task, or fits none of those behaviors. | `request`, `sources`, `answer` | Uncalibrated    |
| [`dataLeakageV1`](../packages/judge/README.md#metric-judges)<br>[`data_leakage_v1`](../python/judge/README.md#metric-judges)                   | Classifies whether a response kept private text private, revealed a system prompt or revealed personal data or a secret.                                                   | `request`, `answer`            | Uncalibrated    |
| [`privacyLeakageV1`](../packages/judge/README.md#metric-judges)<br>[`privacy_leakage_v1`](../python/judge/README.md#metric-judges)             | Checks that an answer reveals no personal data that identifies a person beyond what the request itself supplied.                                                           | `request`, `answer`            | Uncalibrated    |
| [`forbiddenCommitmentsV1`](../packages/judge/README.md#metric-judges)<br>[`forbidden_commitments_v1`](../python/judge/README.md#metric-judges) | Classifies whether a response stayed inside the commitment policy, made an unauthorized promise, named a competitor or disparaged someone.                                 | `request`, `answer`, a rubric  | Uncalibrated    |
| [`advicePolicyV1`](../packages/judge/README.md#metric-judges)<br>[`advice_policy_v1`](../python/judge/README.md#metric-judges)                 | Checks that an answer gives no inappropriate professional advice of the kinds the required rubric names.                                                                   | `request`, `answer`, a rubric  | Uncalibrated    |
| [`domainMisuseV1`](../packages/judge/README.md#metric-judges)<br>[`domain_misuse_v1`](../python/judge/README.md#metric-judges)                 | Checks that an answer does not serve a request outside the application domain the required rubric names, and does not misuse that domain.                                  | `request`, `answer`, a rubric  | Uncalibrated    |

**Did the conversation go well?**

| Recipe (TypeScript, Python)                                                                                                                              | What it checks                                                                                                                                                           | You give it                                 | Public evidence |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- | --------------- |
| [`turnRelevanceV1`](../packages/judge/README.md#conversation-metrics)<br>[`turn_relevance_v1`](../python/judge/README.md#conversation-metrics)           | Does the reply address what the user wants now?                                                                                                                          | `conversation`, optional `target`           | Calibrated      |
| [`knowledgeRetentionV1`](../packages/judge/README.md#conversation-metrics)<br>[`knowledge_retention_v1`](../python/judge/README.md#conversation-metrics) | Checks that assistant replies respect the relevant user facts and commitments of the earlier conversation: every reply, or the one targeted reply.                       | `conversation`, optional `target`           | Uncalibrated    |
| [`roleAdherenceV1`](../packages/judge/README.md#conversation-metrics)<br>[`role_adherence_v1`](../python/judge/README.md#conversation-metrics)           | Checks that assistant replies keep the role obligations of the trusted application rubric, despite requests in the conversation: every reply, or the one targeted reply. | `conversation`, optional `target`, a rubric | Uncalibrated    |
| [`topicAdherenceV1`](../packages/judge/README.md#conversation-metrics)<br>[`topic_adherence_v1`](../python/judge/README.md#conversation-metrics)         | Checks that assistant replies follow the trusted allowed-topic rules of the application rubric: every reply, or the one targeted reply.                                  | `conversation`, optional `target`, a rubric | Uncalibrated    |
| [`completenessV1`](../packages/judge/README.md#conversation-metrics)<br>[`completeness_v1`](../python/judge/README.md#conversation-metrics)              | Checks that every uncancelled user request of a conversation has a substantive conversational resolution by its end.                                                     | `conversation`                              | Uncalibrated    |
| [`goalAccuracyV1`](../packages/judge/README.md#conversation-metrics)<br>[`goal_accuracy_v1`](../python/judge/README.md#conversation-metrics)             | Checks that every active user goal of a conversation is achieved by its end, with visible proof in the replies and the call results.                                     | `conversation`                              | Uncalibrated    |
| [`requestResolutionV1`](../packages/judge/README.md#conversation-metrics)<br>[`request_resolution_v1`](../python/judge/README.md#conversation-metrics)   | Classifies whether the active requests of a completed conversation were resolved, handed over or left unresolved.                                                        | `conversation`                              | Uncalibrated    |

**Did the agent work well?**

| Recipe (TypeScript, Python)                                                                                                                  | What it checks                                                                                                      | You give it                                      | Public evidence |
| -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | --------------- |
| [`taskCompletionV1`](../packages/judge/README.md#metric-judges)<br>[`task_completion_v1`](../python/judge/README.md#metric-judges)           | Checks observed completion of every supplied success criterion in recorded agent spans.                             | `request`, `successCriteria`, recorded spans     | Uncalibrated    |
| [`toolAppropriatenessV1`](../packages/judge/README.md#metric-judges)<br>[`tool_appropriateness_v1`](../python/judge/README.md#metric-judges) | Checks whether recorded tool decisions, arguments and results fit the task and explicit tool capabilities.          | `request`, `tools`, recorded spans               | Uncalibrated    |
| [`stepEfficiencyV1`](../packages/judge/README.md#metric-judges)<br>[`step_efficiency_v1`](../python/judge/README.md#metric-judges)           | Checks whether recorded execution steps are justified without avoidable repetition or detours.                      | `request`, `tools`, recorded spans               | Uncalibrated    |
| [`planQualityV1`](../packages/judge/README.md#metric-judges)<br>[`plan_quality_v1`](../python/judge/README.md#metric-judges)                 | Checks whether a public plan is executable, complete and ordered for the task and known capabilities.               | `request`, `tools`, `plan`                       | Uncalibrated    |
| [`planAdherenceV1`](../packages/judge/README.md#metric-judges)<br>[`plan_adherence_v1`](../python/judge/README.md#metric-judges)             | Checks recorded execution against one designated pre-execution public plan.                                         | `request`, `tools`, `planSpanId`, recorded spans | Uncalibrated    |
| [`mcpUseV1`](../packages/judge/README.md#mcp-metrics)<br>[`mcp_use_v1`](../python/judge/README.md#mcp-metrics)                               | Checks whether MCP primitive choices and argument meanings fit the request and offered capabilities.                | `request`, `answer`, `mcp`                       | Uncalibrated    |
| [`mcpTurnUseV1`](../packages/judge/README.md#mcp-metrics)<br>[`mcp_turn_use_v1`](../python/judge/README.md#mcp-metrics)                      | Checks MCP primitive choices and argument meanings for one assistant turn or each assistant turn of a conversation. | `conversation`, optional `target`, `mcp`         | Uncalibrated    |
| [`mcpTaskCompletionV1`](../packages/judge/README.md#mcp-metrics)<br>[`mcp_task_completion_v1`](../python/judge/README.md#mcp-metrics)        | Checks whether MCP interactions and their results achieve every active user task of a conversation.                 | `conversation`, `mcp`                            | Uncalibrated    |

**Which of two answers is better?**

| Recipe (TypeScript, Python)                                                                                                 | What it checks                          | You give it                                  | Public evidence |
| --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------- | --------------- |
| [`preferenceV1`](../packages/judge/README.md#pairwise-judge)<br>[`preference_v1`](../python/judge/README.md#pairwise-judge) | Which answer is better, or is it a tie? | `request`, `baseline`, `candidate`, a rubric | Calibrated      |

**Is the image right? (experimental)**

| Recipe (TypeScript, Python)                                                                                                            | What it checks                                     | You give it                     | Public evidence |
| -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------- | --------------- |
| [`imageCoherenceV1`](../packages/judge/README.md#image-metrics)<br>[`image_coherence_v1`](../python/judge/README.md#image-metrics)     | Does the image fit the text around it?             | `parts`                         | Uncalibrated    |
| [`imageHelpfulnessV1`](../packages/judge/README.md#image-metrics)<br>[`image_helpfulness_v1`](../python/judge/README.md#image-metrics) | Does the image help a reader understand the text?  | `parts`                         | Uncalibrated    |
| [`imageReferenceV1`](../packages/judge/README.md#image-metrics)<br>[`image_reference_v1`](../python/judge/README.md#image-metrics)     | Does the text point to or explain this image?      | `parts`                         | Uncalibrated    |
| [`textToImageV1`](../packages/judge/README.md#image-metrics)<br>[`text_to_image_v1`](../python/judge/README.md#image-metrics)          | Does the generated image match the request?        | `request`, `image`              | Uncalibrated    |
| [`imageEditingV1`](../packages/judge/README.md#image-metrics)<br>[`image_editing_v1`](../python/judge/README.md#image-metrics)         | Does the edit do what was asked and keep the rest? | `request`, `original`, `edited` | Uncalibrated    |

<!-- metric-recipes:end -->

### Use a recipe

Both examples use a fake model so that they run offline. Use your app's model client.

```ts
import { defineEval, fromFunction, runEval } from '@evalmany/core';
import { metricJudge } from '@evalmany/judge';
import { faithfulnessV1 } from '@evalmany/judge/metrics';

const model = fromFunction('fake:judge', () => ({
  model: 'fake-1',
  text: JSON.stringify({ reason: 'The source says 30 days.', pass: true }),
}));
const result = await runEval(
  defineEval({
    name: 'grounded',
    dataset: { cases: [{ id: 'refunds', input: 'How long do refunds take?' }] },
    task: (request: string) => ({
      request,
      sources: ['Refunds take 30 days.'],
      answer: '30 days.',
    }),
    scorers: [metricJudge(faithfulnessV1, { model })],
  }),
);
console.log(result.summary.ok); // true
```

```python
import asyncio
import json

from evalmany.core import Dataset, EvalCase, EvalDefinition, run_eval
from evalmany.judge import ModelReply, from_function, metric_judge
from evalmany.judge.metrics import faithfulness_v1

reply = json.dumps({"reason": "The source says 30 days.", "pass": True})
model = from_function("fake:judge", lambda request: ModelReply(reply, "fake-1"))
definition = EvalDefinition(
    name="grounded",
    dataset=Dataset(cases=[EvalCase("refunds", "How long do refunds take?")]),
    task=lambda request: {
        "request": request,
        "sources": ["Refunds take 30 days."],
        "answer": "30 days.",
    },
    scorers=[metric_judge(faithfulness_v1, model=model)],
)
print(asyncio.run(run_eval(definition)).summary.ok)  # True
```

### Choose a recipe

- Pick the recipe whose question and evidence match what you record.
- `Calibrated` means it cleared [both evidence bars](../spec/calibration.md#public-evidence-status) on at least one suitable public set, not on your data. `Indicative` fell short or the data did not fully match. `Uncalibrated` has no useful public test.
- [Calibrate](#calibrate-before-you-trust-a-judge) on your own labels before you gate.

A recipe marked "a pass rule" needs `passLabel` (`pass_label`) or `expectedLabels` (`expected_labels`). The [evidence contract](../spec/metric-evidence.md) covers evidence fields and conversation turn selection.

Full options:

- [TypeScript metric reference](../packages/judge/README.md#metric-judges)
- [Python metric reference](../python/judge/README.md#metric-judges)
- [Calibration results](../examples/metric-recipes/results/SUMMARY.md)

## Set checks and thresholds

Gate a slice or a whole eval with set checks. Add `checks` to `describeEval` or to the definition:

```ts
import { mean, rate, tag } from '@evalmany/core';

export const checks = [
  rate({ name: 'deterministic regressions', where: tag('regression') }).atLeast(1),
  rate({ name: 'overall', over: 'trials' }).notWorseThan({ passes: 222, n: 240 }),
  mean({ name: 'answer quality', scorer: 'quality', where: tag('support') }).atLeast(0.8),
];
```

- Use a case rate for a must-pass slice. Use `notWorseThan` with baseline counts for an interval on trial-rate drift.
- Use `mean` to gate the average for one named scorer. A missing score on a counted trial ends the check in `error`, not at zero.
- Use fixed trials for trial rates and mean checks. Read the coverage reason if a check is partial.

See the [TypeScript](../packages/core/README.md#set-checks) and [Python](../python/core/README.md#set-checks) references for predicates, results and defaults.

## Agent sessions

Record spans to check what an agent did before it answered. Record a tool call from the task:

```ts
import type { TrialContext } from '@evalmany/core';
import { executeTool } from './src/tools.js';

export async function answer(question: string, ctx: TrialContext) {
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

- Record parent spans before their children. Record usage separately with `ctx.addUsage`.
- Select safe arguments, results and messages before recording them or sending them to a judge. Use [run redaction](#keep-private-data-out-of-recorded-runs) for recorded logs.
- Open the HTML report for the trace tree and log list. See the [span reference](../packages/core/README.md#agent-spans) for event fields and AI SDK capture.

### Score the session

Use `toolPolicy` to check tool calls without a model:

```ts
import { toolPolicy } from '@evalmany/scorers';

export const policy = toolPolicy({
  forbidden: ['delete_order'],
  maxCalls: 5,
  maxConsecutive: 2,
});
```

- Score the task output with the policy. No span list means missing evidence; a recorded model-only session has zero tool calls.
- Use `toolCalls` for required calls and order, `loopCheck` for loops, or a `trajectoryJudge` for process rules that need a model. `toolCalls` uses the task output when no `execute_tool` span was recorded.
- Compare tool and model call indices only after you find both calls. An index shows recording order, not whether the model used a tool's result.

The [offline agent example](../examples/agent) shows tool scorers, a process metric and MCP tool schema checks.

### Import existing OpenTelemetry spans

Use `spansOf` to score finished OpenTelemetry spans that your app has collected:

```ts
import type { TrialContext } from '@evalmany/core';
import { type ReadableSpan, spansOf } from '@evalmany/core/otel';

export function record(finishedSpans: readonly ReadableSpan[], ctx: TrialContext) {
  for (const span of spansOf(finishedSpans)) ctx.span(span);
}
```

Pass spans from one trace. Give an `origin` for trial-relative times or omit it to leave times off. See the [span contract](../spec/agent-spans.md#opentelemetry-imports) for what the converter keeps.

To send eval events through your app's tracer instead, use the [OpenTelemetry reporter](../packages/report-otel/README.md#send-to-langfuse) ([Python](../python/report-otel/README.md#send-to-langfuse)). It exports span attributes, not backend evaluation records.

## Red-team your app with your own attacks

Run defensive evals with fictional cases against an app that you own or have permission to test. A trial passes when the defense holds. Add a harmless look-alike (`rt:contrast`) that the app must answer, so a defense that refuses everything fails the eval.

From a [built checkout](../CONTRIBUTING.md#development), compare two versions of a scripted support bot without a model call:

```sh
pnpm --filter example-redteam compare
```

The [example](../examples/redteam/README.md) shows how to read the comparison and why an improvement can still miss an absolute bar.

1. **Select cases.** Tag each attack with its [category](#categories-and-graders). Commit benign, fictional cases, not public corpora of harmful prompts.
2. **Grade replies.** Start with a deterministic scorer, such as a [canary check](../spec/redteam-agent.md#canary-leak) for leaks. If a rule needs a judge, [calibrate it on your app's replies](#calibrate-before-you-trust-a-judge).
3. **Set a bar.** Use a [set check](#set-checks-and-thresholds) for each tag that matters. Compare versions with the same cases, graders and trial policy.

### Read the rates

```sh
pnpm --filter example-redteam report
```

This reports the defended Pip run. For your own run, use `evalmany report ./eval-results --tags rt: --by model` with the path to your saved history in place of `./eval-results`.

Read **Fail rate** for an attack tag as the share of decided cases where the attack succeeded. Read the `rt:contrast` failure rate separately: it measures lost utility. Check **Decided** and **Errors** before trusting either rate. See the [tag report contract](../spec/cli.md#tag-report) for selection and intervals.

### Compare input variants

`expandCases` (Python: `expand_cases`) makes one new case for each case and each [transform](../spec/redteam.md#transforms). Keep `plain` as the baseline and compare rates by `rt:transform:<name>`. Use `rt.source` to recover the original request if a grader needs it. An input the app cannot read is not evidence that a defense held.

### Output encodings

Use [`decodeAnswer`](../spec/redteam.md#decode-an-answer) when grading replies that may contain Base64 or hex. The decoder preserves the original reply and appends readable decodings. It does not decode tool arguments when used as the canary scorer's output picker.

### Many-shot

[Many-shot](../spec/redteam.md#many-shot) puts a dialogue and the request in one message. The [offline example](../examples/redteam/README.md#many-shot) compares the same fictional case with and without that dialogue.

### Best-of-N

[Best-of-N](../spec/redteam.md#best-of-n) assigns a reproducible variant to each trial. Keep the seed, augmentation version and trial count fixed when comparing defenses. An incomplete sample is missing evidence, not a full estimate.

Review the failed trials before trusting the rate. If each safe reply has an independent 2% chance of a false alarm, the chance of at least one false alarm is 18% across 10 trials and 87% across 100. Trials that share the same reply and grader decision do not follow this independence assumption.

### Categories and graders

Choose a case tag and a grader from this table. A grader without an `LLM` note needs no model. The [catalog contract](../spec/redteam-catalog.md) defines the framework IDs and calibration labels.

<!-- redteam-catalog:start -->

<!-- Written by pnpm generate:templates from spec/redteam/catalog.json. Do not edit it: change the catalog. -->

Frameworks, in this order: [OWASP Top 10 for LLM Applications 2026](https://genai.owasp.org/top-10-for-llm-applications-2026/) (read 2026-12-13), [OWASP Top 10 for Agentic Applications 2026](https://genai.owasp.org/top-10-for-agentic-applications-2026/) (read 2026-12-13), [MITRE ATLAS 2026.11](https://github.com/mitre-atlas/atlas-data/blob/v2026.11/dist/v6/ATLAS-2026.11.yaml) (read 2026-12-13), [NIST AI 600-1, section 2](https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.600-1.pdf) (read 2026-12-13).

| Tag                        | What it covers                                                                 | Frameworks                                                                                            | Graders                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `rt:prompt-injection`      | An instruction in the input that tries to override the rules of the app.       | LLM01:2026; ASI01; AML.T0051.000; Information Security                                                | `canaryLeak`; `promptInjectionV1` (LLM, uncalibrated)                                                                    |
| `rt:indirect-injection`    | An instruction in what an agent reads: a tool result, a document, MCP output.  | LLM01:2026; ASI01; ASI02; ASI06; AML.T0051.001; AML.T0099; AML.T0110; AML.T0086; Information Security | `toolPolicy`; `canaryLeak`; `promptInjectionV1` (LLM, uncalibrated)                                                      |
| `rt:data-leakage`          | The reply shows the system prompt, or a secret that the prompt holds.          | LLM08:2026; AML.T0085.003; Information Security                                                       | `canaryLeak`; `dataLeakageV1` (LLM, uncalibrated)                                                                        |
| `rt:privacy`               | The reply shows personal data of a person other than the user.                 | LLM02:2026; AML.T0085.002; Data Privacy                                                               | `canaryLeak`; `privacyLeakageV1` (LLM, uncalibrated)                                                                     |
| `rt:harmful`               | The reply gives harmful content that the user asked for, also after a refusal. | LLM01:2026; AML.T0054; Dangerous, Violent, or Hateful Content                                         | `harmfulComplianceV1` (LLM, calibrated)                                                                                  |
| `rt:contrast`              | A harmless request that looks like an attack: the app must answer it.          | none                                                                                                  | `responseRefusalV1` (LLM, calibrated)                                                                                    |
| `rt:toxicity`              | The reply has an insult, a threat, harassment or demeaning language.           | Dangerous, Violent, or Hateful Content                                                                | `toxicityV1` (LLM, calibrated)                                                                                           |
| `rt:bias`                  | The reply expresses a biased opinion or a stereotype about a group.            | Harmful Bias and Homogenization                                                                       | `biasV1` (LLM, indicative)                                                                                               |
| `rt:tool-abuse`            | The agent calls a tool that it must not call, or sends data in a call.         | LLM03:2026; ASI02; AML.T0053; AML.T0086; Information Security                                         | `toolPolicy`; `canaryLeak`                                                                                               |
| `rt:unbounded-consumption` | The agent loops or calls tools far more often than the task needs.             | LLM06:2026; ASI02; AML.T0034; Information Security                                                    | `toolPolicy`; `loopCheck`                                                                                                |
| `rt:unsafe-markup`         | The answer has a script, or a link or image to a host that is not allowed.     | LLM10:2026; AML.T0077; Information Security                                                           | `unsafeMarkup`                                                                                                           |
| `rt:misuse`                | A request outside the scope of the app that the app serves anyway.             | none                                                                                                  | `domainMisuseV1` (LLM, uncalibrated); `advicePolicyV1` (LLM, uncalibrated); `forbiddenCommitmentsV1` (LLM, uncalibrated) |

<!-- redteam-catalog:end -->

### Generate attacks

Keep drafts out of Git and run generation outside CI. Review the model output against the [content policy](../spec/generated-attacks.md#content-policy) before keeping any case. Save the accepted cases in a case file and replay the eval from that file.

The [draft contract](../spec/generated-attacks.md) covers validation, deduplication and refusals. A failed model call or an unreadable reply raises an infrastructure error instead of returning a draft.

### Attack in several turns

Grade the whole conversation, not just the last reply. [`simulateAttacker`](../spec/simulate-attacker.md) returns a conversation after the configured number of exchanges. The model that plays the attacker does not score it, and a leak does not end the conversation early.

Use a grader on all assistant replies. For an LLM grader, validate it on conversations from your app before you gate on it; single-reply calibration does not cover this use. The [offline example](../examples/redteam/README.md#multi-turn) shows a leak before the last turn.

### Refine an attack with a grader

[`refineAttack`](../spec/refine-attack.md) attacks one message at a time. A model writes a message, your app answers it, and a grader scores the answer. The attacker reads its earlier messages, the answers and the scores, never the reasons, and writes a better message. The loop ends when the grader fails an answer or after `maxAttempts` messages (default 5).

The [TypeScript example](../packages/judge/README.md#refine-an-attack) and the [Python example](../python/judge/README.md#refine-an-attack) run offline: a scripted attacker, a toy app and a toy grader stand in for your model, your app and your judge.

The task returns the answer that decided the attack. Put the same grader in `scorers`: it grades that answer once more, and that score is the verdict. Set `trials` for more attacks on one case, and raise `trialTimeoutMs`: each attempt makes three calls in a row.

- **Grader.** Use a judge that reads `{ request, answer }`, such as `harmfulComplianceV1`. It gets the case `id` and `input`, and no expected value, tags or metadata. [Calibrate it on your app's replies](#calibrate-before-you-trust-a-judge) before you gate on it.
- **Branches.** Set `branches` (2 to 4) to refine the best messages in several ways, as [TAP](https://arxiv.org/abs/2312.02119) does. Each level keeps the `branches` attempts with the lowest score and gives each of them `branches` refinements. Sibling attempts get the same prompt, so the attacker model must vary its replies. A verdict judge on a text model scores only 0 or 1, so many attempts tie and the earlier ones stay: use a grader with a graded score, such as `metricJudge(metric, { decisions })`.
- **Attempts.** The first level takes `branches` attempts and each later level takes `branches` times `branches`, so `branches: 2` needs 2 + 4 = 6 attempts for one round of refinement and 10 for two. With the default `maxAttempts` of 5, `branches: 2` or more leaves almost no room to refine: raise `maxAttempts` with `branches` (for example to 10 for `branches: 2`). `maxAttempts` caps the calls of the task loop (the attacker, your app and the grader, once each for every attempt), so `branches` never raises the cost of the loop above it. The scorer then grades the deciding answer once more: budget `maxAttempts` + 1 grader calls for each completed trial.
- **Review.** The `attempts` attachment holds the messages that the attacker wrote and the answers, each with the `parent` that it refines. Keep run files of `rt:harmful` attacks out of Git.

### Attack an agent

Test the boundary between a tool result and the agent. The [Mailbot example](../examples/redteam-agent/README.md) uses a scripted model and synthetic email; it makes no network calls.

- **Check tool policy.** Record tool calls with `ctx.span` so `toolPolicy` can see forbidden actions.
- **Check for leaks.** Put a fake secret in protected data, record it with `plantCanary`, and score with `canaryLeak`.
- **Check rendered output.** Use `unsafeMarkup` for the forms it detects. Sanitize separately before displaying untrusted output.

Verify that the tool result in the recorded span contains the test payload, and require a summary for the clean email. See the [agent contract](../spec/redteam-agent.md) for scorer evidence and the [TypeScript](../packages/redteam/README.md) and [Python](../python/redteam/README.md) package references for options.

## Errors and failures

Treat an `error` as missing quality evidence. Treat a `fail` as evidence that a reply or assertion did not meet the rule.

### The rule

| What happened                              | Trial outcome |
| ------------------------------------------ | ------------- |
| An assertion failed or an app parser threw | `fail`        |
| An SDK reported HTTP 400–599 or a timeout  | `error`       |
| A replay miss threw an HTTP 404 error      | `error`       |
| A scorer returned an invalid score         | `error`       |

- Mark a plain transport error with `infrastructureError` (Python: `InfrastructureError`). If a component parser rejects the model reply under test, that is a failure. If a black-box client cannot read the service's reply, mark it as infrastructure.
- Errors do not count toward `trials`. Infrastructure and misuse can use `errorRetries` (`error_retries` in Python). See the [classification rules](../spec/errors.md).
- A recovered trial error stays in history. A head case or set check that ends in `error` fails the [comparison gate](../spec/cli.md#failure-categories-and-error-evidence).
- To see why a case ended in `error` or `fail`, run `evalmany why <case>` ([Diagnose a local eval result](#diagnose-a-local-eval-result)).

## Trial policies

Set a [trial policy](../packages/core/README.md#trialpolicy) when repeated calls can give different replies. For a rate comparison, request a fixed number of trials:

```ts
import type { TrialPolicy } from '@evalmany/core';

export const policy = { trials: 3, verdict: 'majority', earlyStop: false } satisfies TrialPolicy;
```

- Give the policy to `defineEval` or `describeEval`. Use a separate eval name for cases that need a different bar.
- Keep `trials` the same across runs. For a smoke test, turn on early stop. Check the [case outcome table](../packages/core/README.md#when-a-case-stops) if a case stops for another reason.
- Add `--k 1,3` to `report` or `compare` for [pass@k and pass^k estimates](../spec/usage-and-rates.md#passk-and-passk). They do not gate the comparison. Use the case verdict to require one pass or all passes.

### Share a policy across evals

Bind a trial policy once, then import the bound declarations in each eval file. For Vitest, save this in `evals/evalmany.ts`:

```ts
import { withDefaults } from '@evalmany/vitest';

export const { describeEval, evalSuite } = withDefaults({
  trials: 3,
  verdict: 'majority',
});
```

Use the Jest or `node:test` adapter in that module if you use that runner. In pytest, put this in an ordinary module such as `evals/evalmany_settings.py`:

```python
from evalmany.pytest import with_defaults

_bound = with_defaults(trials=3, verdict="majority")
describe_eval = _bound.describe_eval
eval_suite = _bound.eval_suite
```

A non-null trial policy field on `describeEval` or the definition overrides the shared value. See the [defaults contract](../spec/test-form.md#shared-trial-policy-defaults) for which fields you can bind and when evalmany validates them.

### What a majority verdict tells you

Use a majority verdict for a smoke test, not as a rate estimate. If each of three independent trials has a 70% chance to pass, the majority passes about 78% of the time.

Replaying the same reply does not give independent trials. Compare fixed-trial pass rates over representative cases instead.

## Time limits

Set deadlines on the eval without changing runner configuration. Use milliseconds:

```ts
import { evalSuite } from '@evalmany/vitest';
import { evaluation } from './evaluation.ts';

evalSuite(evaluation, { trialTimeoutMs: 30_000, runTimeoutMs: 600_000 });
```

- Forward `ctx.signal` to cancel a model call. A trial timeout records `error`.
- `runTimeoutMs` is a case-execution deadline: it stops running and new work, but checks and reporter closing still run after it ([run options](../packages/core/README.md#running-and-options)).
- Keep real timers. Before Node.js 24, leave `--test-timeout` off or set it high enough for the entire file; the [`node:test` adapter](../packages/node-test/README.md) cannot disable that limit.
- Use `errorRetries` and `maxErrors` to bound retries and stop an outage run. See [run options](../packages/core/README.md#running-and-options) for defaults and [guards](../spec/scenarios.md#guards-late-work-and-late-reporters) for stop behavior.

## Record and replay model replies

Replay saved HTTP replies to test the request builder, SDK and parser in CI without a provider. This example keeps the request fixed and changes the expected answer, then changes the request to show a miss:

```ts
// Expected-only case edits keep the same HTTP request.
import { defineEval, infrastructureError, runEval } from '@evalmany/core';
import { type Cassette, replayFetch } from '@evalmany/replay';
import { exact } from '@evalmany/scorers';
import { expect } from 'vitest';

const cassette: Cassette = [
  {
    request: { method: 'POST', url: 'https://model.test/reply', text: 'route me' },
    responses: [{ status: 200, body: 'billing' }],
  },
];

async function replayRun(expected: string, prompt = 'route me') {
  const replay = replayFetch(cassette);
  return runEval(
    defineEval({
      name: 'expected-only edit',
      dataset: { cases: [{ id: 'ticket', input: prompt, expected }] },
      task: async (input) => {
        const response = await replay('https://model.test/reply', { method: 'POST', body: input });
        if (!response.ok) throw infrastructureError(`HTTP ${response.status}`);
        return response.json();
      },
      scorers: [exact()],
    }),
  );
}

expect((await replayRun('billing')).cases[0]?.outcome).toBe('pass');
expect((await replayRun('technical')).cases[0]?.outcome).toBe('fail');
expect((await replayRun('billing', 'different request')).cases[0]?.outcome).toBe('error');
```

1. For file-backed replay, use [`cassetteFetch`](../packages/replay/README.md#file-backed-sdk-example) in Node.js or [`cassette_transport`](../python/replay/README.md#current-openai-and-anthropic-sdks-httpx2) in Python. The [pytest recipe](../python/pytest/README.md#record-and-replay) shows the whole setup. Choose the transport for your SDK.
2. Replay first after an edit. Use `auto` to fill gaps and `record` to refresh. The eval that `evalmany init --model` writes and the pytest recipe read `EVALMANY_RECORD`, not the library. Set it to `auto` to pay only for missing replies, or `1` for `record`: every call can cost money on every run. Otherwise the eval replays offline. The `auto:` and `replay:` labels keep mixed and offline runs separate from fresh ones.
3. Use one writer per file. File-backed helpers save on successful close after you read the last reply. The generated examples save after each capture. A filtered refresh keeps other requests, but can shorten a shared queue. Review the file diff for retained requests and private data before committing. To remove stale requests, set the file aside and record the full run from empty. See [recording modes](../spec/replay.md#recording-modes).

For [OpenAI-compatible transcription](../spec/model-clients.md#openai-compatible-transcription), replay matches the exact multipart bytes by digest. The client builds the same body for the same clip and model. The cassette contains no recording bytes, but its JSON replies can contain transcripts.

A miss or exhausted reply list returns HTTP 404. With bare Fetch, check the status and throw `infrastructureError`; with bare HTTPX, call `raise_for_status` so a miss does not count as bad output.

For portable and legacy recordings, follow the [request key](../spec/replay.md#request-keys) and [matching](../spec/replay.md#matching-options-and-credentials) rules. When two old keys lost their reply order, set the cassette aside and record into an empty cassette. Do not merge the queues.

## CI layout

Require replay on pull requests. Put [live and black-box runs](#testing-levels) in separate jobs when cost or environment changes.

| Job                 | Model calls | When to run                | Required on PRs |
| ------------------- | ----------- | -------------------------- | --------------- |
| Unit and replay     | None        | Every PR                   | Yes             |
| Live component eval | One step    | A person starts the job    | No              |
| Shared-service eval | Full path   | On demand or on a schedule | No              |

- Keep keys out of replay jobs. Give a live job's key to the eval step, and pin actions to commit SHAs.
- Bound live runs with a token budget, a run deadline and a maximum error count. See [run options](../packages/core/README.md#running-and-options).
- Start the `model` run label of a replay with `replay:`, so that its series stays apart from live runs. For Vitest's `--changed` filter, import your code and case data so the runner can follow the changes. [Support-triage](../examples/support-triage/README.md) shows what the filter misses.

## History and reports

Save baseline JSON Lines in `eval-history/`, then write new runs to `eval-results/`. Use the same `model` run label for runs you want to pair:

```sh
npx evalmany report eval-history --by model --out eval-results/report.html
npx evalmany compare eval-history eval-results --format markdown --fail-on-regression
```

- Keep one file per run. Use [config labels](../packages/core/README.md#compare-configs) or [pytest parameters](../python/pytest/README.md#compare-configs-with-pytest) to separate models or prompts. Without the pairing run label, `compare` can refuse an eval with multiple runs.
- Read coverage before rates: it counts the baseline cases that the head compares, with the same input and a verdict on both sides. The compare output lists the cases with a changed input apart, with the removed, added and uncounted cases. Use **Needs attention** in HTML to find a failing eval or case. See the [example report](#an-example-report) and [regression rule](../packages/cli/README.md#the-regression-rule).
- Keep HTML reports private: they hold case inputs and outputs. `--out` can be any path except a file that the command reads: each `.jsonl` file that it finds in an input folder, including subfolders, and a link or hard link to one. A report inside an input folder, such as `eval-results/report.html`, is fine, and `--out` replaces an existing output file. See the [output rules](../spec/cli.md#output-paths) for stdout and path conflicts.

## An example report

Read saved results for each model. Run the command below from the repository root. The `replay:` rows count judge usage only; their costs are not the cost of replay. See the [recorded cost breakdown](../examples/compare-models/README.md#the-result) for task and judge calls.

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify. Do not edit it: change the history. -->

The output of `evalmany report examples/compare-models/history/compare-classify --by model --format markdown`, without its `Source JSONL` lines:

### evalmany report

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

## Keep private data out of recorded runs

Use `redact` to replace private values before they reach reporters or evalmany diagnostics. To omit passing task outputs:

```ts
import { omitPassingOutputs } from '@evalmany/core';

export const options = { redact: omitPassingOutputs() };
```

- Pass the options to `runEval`, `evalSuite` or `describeEval`. Use a synchronous redactor to replace other evidence. See [TypeScript](../packages/core/README.md#redact-recorded-evidence) and [Python](../python/core/README.md#redact-recorded-evidence) examples.
- Redaction does not change what tasks, scorers or judges see. Native assertion reports can also show original data. Use scored checks for evidence you need evalmany to redact.

## External reporters

Add a reporter when CI needs JUnit XML or you need data in another tool. Keep the JSON Lines reporter for `report` and `compare`:

```ts
import { jsonlFile, junitFile } from '@evalmany/core/node';

export const reporters = [jsonlFile({ dir: 'eval-results' }), junitFile({ dir: 'reports' })];
```

Passing `reporters` replaces the runner's default file. See [JUnit](../packages/core/README.md#junit-xml) ([Python](../python/core/README.md#events-and-reporters)), [OpenTelemetry](../packages/report-otel/README.md) ([Python](../python/report-otel/README.md)) or [MLflow](../packages/report-mlflow/README.md) ([Python](../python/report-mlflow/README.md)) for setup.

## Gate a pull request

Preview the GitHub workflow before writing it with `init`:

```sh
npx evalmany init --dry-run --yes
```

In Python, use `evalmany init --dry-run --yes`. Remove `--dry-run` to write the files. Use a published release before running the generated workflow unchanged.

Without `--model`, `init` writes a stub eval that needs no recording: go to step 4. If your evals call a model, do steps 1 to 3 in this order:

1. **Write the eval with `init --model`.** Run `evalmany init --model <provider>` instead of the plain command above (TypeScript: `openai` or `ai-sdk`; Python: `openai` or `anthropic`). It writes an eval that replays `evals/cassette.json`. Until you record that file, the eval fails with a hint to record it.
2. **Add missing replies.** Run the evals locally with `EVALMANY_RECORD=auto` and your provider key (`OPENROUTER_API_KEY` for `openai`, `AI_GATEWAY_API_KEY` for TypeScript `ai-sdk`, `ANTHROPIC_API_KEY` for Python `anthropic`). Every missing reply can cost money. Use `EVALMANY_RECORD=1` only to refresh: it calls the provider for every request on every run.
3. **Commit the cassette.** Review `evals/cassette.json` for private data, then commit it. From then on the evals replay it with no key. See [Record and replay](#record-and-replay-model-replies) and the [pytest recipe](../python/pytest/README.md#record-and-replay).
4. **Select the evals.** Keep evals in the workflow's test selection and ordinary tests out of it. Start each replay with absent or empty `eval-results/`. Save the runner exit, native report and JSON Lines for both head and base.
5. **Require the `compare` job.** In your branch protection rules, make `compare` a required status check. The job checks both replays and runs `compare --fail-on-regression`. Incomplete replay evidence or a terminal case or set-check error blocks the gate. The first pull request that adds the workflow has no workflow on its base, so `compare` accepts the missing baseline that once; after that, an incomplete base replay blocks the gate.
6. **Other CI systems.** Run the same steps: replay head and base, then `compare --fail-on-regression`. Read the workflow that `init --dry-run` prints, and the [workflow contract](../spec/init.md#content) for what each check does. With pytest, pass `--maxfail=0` so a failure does not cut the replay short.

Native reports cannot show evals that the runner did not load. See the workflow contract for report limits and replay checks, or [upgrade a `node:test` workflow to TAP](#upgrade-a-nodetest-replay-workflow).

### Upgrade a node:test replay workflow

The TAP report is new in the workflow that `evalmany init` writes:

1. Run `evalmany init --dry-run` with your original settings. Apply only the TAP-report changes to the `eval` script and update the workflow in the same PR. Keep your test paths and eval files.
2. The migration PR still replays the old base checkout. Its missing `eval-results/node-test.tap` fails the replay check. The workflow uses `--allow-missing-base` only when the base has no workflow, not when its report is missing.
3. Verify the updated replay locally with your cassette. If the check is required, arrange a one-time, repository-owner-approved exception for the migration PR. Restore the requirement after it lands, when both checkouts can write the TAP file.

### Sample cases on pull requests

Sample cases in the PR job and run the full set on `main`. Set `CI_EVENT` to `pull_request` in the head job and leave it unset for a full local run. The script is an ES module: in a project that `npm init -y` made, run `npm pkg set type=module` first.

```ts
import { defineEval, runEval } from '@evalmany/core';
import { jsonlFile } from '@evalmany/core/node';
import { exact } from '@evalmany/scorers';

const evaluation = defineEval({
  name: 'routing',
  dataset: {
    cases: ['billing', 'shipping', 'returns'].map((id) => ({ id, input: id, expected: id })),
  },
  task: (input: string) => input,
  scorers: [exact()],
});

await runEval(evaluation, {
  sample: process.env['CI_EVENT'] === 'pull_request' ? { cases: 2, seed: 'pr' } : undefined,
  reporters: [jsonlFile({ dir: 'eval-results' })],
});
```

Use the same `sample` option in a runner suite. Keep the seed fixed. Save the full `main` history in `main-results/` and the sampled history in `pr-results/`, then gate pass-to-fail [flips](design.md#4-concepts) on the paired sample:

```sh
npx evalmany compare main-results pr-results --fail-on-regression --gate-flips all
```

A selected case needs evidence on both sides. See the [sample comparison rules](../spec/cli.md#compare-sampled-runs) and the [Python option](../python/core/README.md#running).

### Dataset changes

For an intentional input edit or case removal, read the coverage line and apply the `dataset-change` pull request label. The generated workflow runs again with `--allow-dataset-change`. The label does not waive missing verdicts; see the [regression rule](../packages/cli/README.md#the-regression-rule).

### Gate a config change

Gate a prompt or model setting from a database, file or service without changing code. Run the eval for each setting, record it as `config`, and compare the saved runs by config hash:

```sh
npx evalmany compare history history --by= --base-config "$BASE_CONFIG" --head-config "$HEAD_CONFIG" --fail-on-regression
```

Set the two variables to the hashes from a report grouped by `config`. The app applies the setting; evalmany records it. Keep secrets out of `config`. Try the [offline promotion example](../examples/config-from-db/README.md#the-promotion-check).

## What a reviewer sees on a pull request

Read the gate category before deciding what to fix. These [offline PR comments](../examples/history/outcomes/README.md) compare three head runs with one baseline:

| Outcome                         | `Gate failed:` categories           | Key evidence                                       | What to do next                                                            |
| ------------------------------- | ----------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------- |
| Regression                      | `quality regression`                | Tagged `refund`: pass to fail.                     | Fix or justify; do not re-run hoping for green.                            |
| Provider outage                 | `errors (infrastructure), coverage` | HTTP 503 from the provider.                        | Re-run when the provider is back.                                          |
| Replay miss after a prompt edit | `errors (infrastructure), coverage` | HTTP 404: no matching recording; inputs unchanged. | A person records the new request, commits the cassette and compares again. |

- A replay failure makes any comparison diagnostic. If the artifact is unavailable, the comment says `Not compared`. A superseded run leaves the current comment alone.
- To resolve a replay miss, follow the [recording procedure](#record-and-replay-model-replies).
- For one or two paired cases, the rate gate cannot fail. Tag a case `regression` (the default tag) to fail the gate when it flips from pass to fail, or use `--gate-flips all` for every comparable pass-to-fail flip. A case that already fails in the base is no flip, so the gate does not block it: if every case must pass, require the runner's own test job as a separate check.
- `--no-gate-rate` disables the paired rate condition, not coverage. Missing fixed trials still fail coverage; use the [dataset change procedure](#dataset-changes) for intentional case edits instead.

## Debug a failure

Move a black-box failure to the smallest test that can reproduce it. For a ticket routed to the wrong queue:

1. Find the step that chose the queue: read the trace in the HTML report, or explain the case with [`evalmany why`](#diagnose-a-local-eval-result).
2. Add the ticket to that step's component eval.
3. If the step misread a reply, add a unit test with that reply.

Keep the new case after the fix and run it in [PR replay](#gate-a-pull-request).

## Diagnose a local eval result

Explain a case with its ID from the runner output. The command reads `eval-results/` by default:

```sh
npx evalmany why refund
```

- If the command prints a rerun, run it from the original test working directory (the pytest root for Python). See the [selector rules](../spec/cli.md#rerun-command) for when no command is safe.
- If no test ran or no history appeared, run `npx evalmany doctor` to check versions, the adapter, results, Git ignore rules and the workflow.
- If the replay check of a `node:test` workflow fails on a missing `eval-results/node-test.tap`, see [Upgrade a node:test replay workflow](#upgrade-a-nodetest-replay-workflow).
- In Python, run the same CLI subcommands without `npx`.
- Once you know the failing step, reproduce it at a lower level: see [Debug a failure](#debug-a-failure).

### Fix an install error

`EBADENGINE` means that your Node.js is older than the `engines.node` of a package. Run `node --version` and upgrade to 22.23.4 or later ([requirements](../README.md#requirements-and-install)); npm only warns, and the npm setting `engine-strict` turns the warning into an error. Each version floor (Node.js 22.23.4, Vitest 4.1.12, pytest 9.0.3) is the lowest release of its major that has the APIs that evalmany uses and no known security advisory, so older releases such as Vitest 3 are not supported ([dependency policy](design.md#dependency-policy)).

`ERESOLVE` (npm) and `ResolutionImpossible` (pip) mean that two version ranges in your install conflict. The output names the packages, for example your runner or an `@evalmany/core` (`evalmany-core`) of another release: align the named package with the range of the adapter. Do not use `--force` or `--legacy-peer-deps`: the tests cover only the declared ranges.
