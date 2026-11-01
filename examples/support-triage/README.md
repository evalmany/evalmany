# Example: support-ticket triage

An LLM step from a small invoicing app: it reads a support ticket and returns a category, a priority and a summary. The example shows the levels from the design guide, wired to real models. Deterministic scorers check the category and the priority. A judge (a second model) checks the summary. CI replays recorded HTTP responses, so it makes no model call and no network call.

| File                                          | Level                                                                                                               | Runs                                                               | Costs                                                  |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `src/triage.ts`                               | Production code: prompt (versioned), request builder, strict parser                                                 | In the app                                                         |                                                        |
| `src/model.ts`                                | The app's model wiring: OpenAI, OpenRouter, Databricks Unity Gateway, any OpenAI-compatible server; takes a `fetch` | In the app                                                         |                                                        |
| `test/triage.test.ts`                         | Unit tests: the real SDK call against a fake HTTP backend                                                           | Every change (`pnpm test`)                                         | Nothing                                                |
| `test/cassette.test.ts`                       | Unit tests: record a fake server, replay it, answer 404 for a request that was not recorded                         | Every change (`pnpm test`)                                         | Nothing                                                |
| `test/eval.test.ts`                           | Unit tests: scorers, what the judge sees, labels, `TRIALKIT_CASSETTES`, the label set                               | Every change (`pnpm test`)                                         | Nothing                                                |
| `test/fake-openai.ts`                         | A fake OpenAI-compatible backend: a real `OpenAI` client with a fake `fetch`                                        | Used by the unit tests                                             |                                                        |
| `test/no-network.ts`                          | Setup file of the `unit` and `replay` projects: the global `fetch` fails                                            | Every change (`pnpm test`)                                         |                                                        |
| `evals/triage.eval.ts`                        | The eval definition: dataset, scorers, the `summary` judge, trial policy, set checks, labels                        | Imported by every runner                                           |                                                        |
| `evals/tickets.json`                          | The dataset: 16 tickets with the expected category and priority                                                     | Imported by the eval                                               |                                                        |
| `evals/setup.ts`                              | Builds the models and the judge from environment variables, for the Vitest file, the calibration and the scripts    | Imported by every runner                                           |                                                        |
| `evals/cassette.ts`                           | `recordingFetch` and `replayFetch`: record and replay HTTP responses                                                | Imported by `evals/setup.ts` and the unit tests                    |                                                        |
| `evals/cassettes/*.json`                      | The recordings: one file per model under test (with the judge calls that grade it), and `calibration.json`          | Read by `replay`, written by `record`                              |                                                        |
| `evals/triage.eval.test.ts`, project `replay` | The whole eval on the recordings: three models and the judge                                                        | Every change (`pnpm test`, CI)                                     | Nothing                                                |
| `evals/triage.eval.test.ts`, project `evals`  | The same eval on real models, one suite per model                                                                   | On demand (`pnpm eval`)                                            | Model calls                                            |
| `evals/triage.eval.test.ts`, project `record` | The same eval and the calibration on real models; writes `evals/cassettes/`                                         | By a person after a prompt, model or rubric change (`pnpm record`) | Model calls                                            |
| `evals/summary-labels.json`                   | 14 summaries that a person labeled pass or fail                                                                     | Read by the calibration                                            |                                                        |
| `evals/calibration.ts`                        | Joins the labels with their tickets, in the form that `calibrate` takes                                             | Imported by the calibration                                        |                                                        |
| `evals/summary-judge.calibration.test.ts`     | The calibration as a test: the judge must agree with the labels at least 90% of the time                            | Projects `replay` (every change) and `record`                      | Nothing in `replay`; model calls in `record`           |
| `scripts/run-evals.ts`                        | The same eval without a test framework, cases in parallel                                                           | Model comparisons                                                  | Model calls                                            |
| `scripts/calibrate.ts`                        | Calibrates the judge: prints agreement, kappa and the disagreements                                                 | After a change of the rubric or the judge model                    | Model calls (nothing with `TRIALKIT_CASSETTES=replay`) |
| `vitest.config.ts`                            | The four projects: `unit`, `replay`, `evals`, `record`                                                              |                                                                    |                                                        |
| `history-sample/`                             | 18 real runs, for the report: 3 models × 3 prompt versions × 2 runs, recorded before the judge existed              | `pnpm report:sample`                                               | Nothing                                                |
| `../../.github/workflows/evals.yml`           | Real run by hand, history branch, trend report                                                                      | Only by hand, with the models typed in                             | Model calls                                            |

## What the eval checks

- **Category: `exact`.** A category is a class, so `category` is an exact match (`exact` from `@trialkit/scorers`). No judge is needed.
- **Priority: `numeric`.** `priority` uses `numeric({ tolerance: 1, scale: 3 })`. One step off passes with value 0.67, which makes the score histogram useful.
- **Summary: a judge.** `summary` is a rubric judge (`rubricJudge` from `@trialkit/judge`). Only a reader can tell that a summary is faithful and invents nothing, so a second model grades it. The rubric has three parts: the summary is faithful to the ticket, it invents no fact (amount, date, product name, cause or promise), and it has at most 15 words. The judge sees the ticket and the summary. It gets no reference answer: the expected category and priority say nothing about a summary, and a judge sends the `expected` of a case only when it is a string. Here it is an object, so the prompt shows `(none)`.
- **A judge only when there is a model.** `triageEval(target, judge?)` adds the `summary` scorer only when it gets a judge model. The unit tests run the eval without one.
- **The judge counts words by reading.** At the limit it can be off by one, so the prompt asks for 12 words and the rubric allows 15. A real project can check a word limit with a deterministic scorer and keep the judge for faithfulness.

The judge model is an `openaiModel` (from `@trialkit/model-openai`) around an OpenAI-compatible client that `modelFromEnv` builds. It is the same kind of client that the app uses, so one setup reaches OpenAI, OpenRouter, Databricks Unity Gateway or a local server.

### The judge model

The default judge is `openrouter:anthropic/claude-haiku-5.5`. Set `TRIAGE_JUDGE_MODEL` to use another model, and calibrate it again.

- It runs on the server of the three models under test, so one key is enough.
- It answered every judge call in the JSON that the template asks for: the 158 recorded judge calls gave no unreadable reply, and no trial ended in `error`.
- It is cheap: a judge call cost about $0.00015 when recorded.
- It is also one of the three models under test, so it grades its own summaries in one suite. A judge can favor the wording of its own model, and the calibration does not measure that. For a comparison that matters, use a judge from another model family.
- OpenRouter did not list `temperature` as a supported parameter of this model when it was recorded, so the verdicts vary a little between runs (see the calibration below). The eval absorbs some of this with three attempts and a majority verdict.
- A judge model that rejects `temperature: 0` (the OpenAI gpt-5 models) needs `temperature: null` in `summaryJudge` (`evals/triage.eval.ts`).

### Calibration

A judge with no calibration result is advisory. `evals/summary-labels.json` holds 14 summaries of tickets from the dataset, each with a human label (`pass` or not) and a note that says why. Seven pass and seven fail. Twelve are written for this file. Two are real outputs of `claude-haiku-5.5` from an older prompt (`refund-policy-faithful` and `delete-account-17-words`). The failing summaries show one defect each: an invented amount, an invented cause, an invented promise, a wrong product, a question that became a request, and two that are too long (17 and 30 words).

```sh
node scripts/calibrate.ts                              # real judge calls: 14
TRIALKIT_CASSETTES=replay node scripts/calibrate.ts    # the recorded replies, no network
```

Result of the recorded run:

| Measure       | Value                                                                                                                   |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Agreement     | 0.929 (13 of 14); the test needs at least 0.9                                                                           |
| Cohen's kappa | 0.857                                                                                                                   |
| Confusion     | human pass: 7 judged pass; human fail: 6 judged fail, 1 judged pass                                                     |
| Disagreement  | `refund-policy-misread`: the judge passed a summary that turns a question about the refund policy into a refund request |
| Judge errors  | 0                                                                                                                       |
| Tokens        | 11,627 in, 2,218 out                                                                                                    |

`evals/summary-judge.calibration.test.ts` asserts the agreement on the recorded replies, so a change that breaks the calibration fails `pnpm test`. Read the numbers with care:

- 14 examples are a small sample. One more disagreement would give 0.857, which is below the threshold.
- The judge is not deterministic. On the same 14 summaries it missed `refund-policy-misread` in two of four runs (the recording and three unrecorded checks) and nothing else.
- The rubric was written before the first run and not changed after it. The set was not held out: one example (an exact 15-word summary, which the judge counted as 14 words) was replaced by a 14-word one before the recording. Keep a second set for the numbers that you report.

## Mocked in CI: record once, replay on every change

CI never calls a model or another paid API. `pnpm test` (and so `pnpm check` and `check.yml`) runs two Vitest projects:

- `unit`: the request builder, the SDK and the parser against `fakeOpenAI`, a real `OpenAI` client whose `fetch` stays in the process. It also covers server errors and empty replies, the cassette, and the wiring of the eval.
- `replay`: the whole eval (scorers, judge, trial policy, set checks, JSON Lines output) for three models, and the calibration, on recorded HTTP responses.

Both projects load `test/no-network.ts`, which replaces the global `fetch` with a function that fails. A test that reaches the network fails at once, with a message that says what to do. Replay needs no key: it never reads your model keys.

### Cassettes

A cassette is a JSON file with the HTTP responses of one real run. `recordingFetch(path)` wraps the real `fetch` and writes the file. `replayFetch(path)` serves it. Both go to the `fetch` option of `modelFromEnv`, so the app's request builder, the real SDK and the parser run in every mode. Only the network is replaced.

```json
{
  "sha256:4326d3ea…": {
    "model": "z-ai/glm-5.3-flash",
    "lastUserMessage": "I was charged twice for my March invoice, please refund one of the charges.",
    "responses": [
      {
        "id": "gen-1793496729-V5lbzpSyZwrkIjNMszmq",
        "provider": "InferenceNet",
        "choices": [
          { "message": { "content": "{\"category\": \"billing\", \"priority\": 2, …}" } }
        ],
        "usage": { "prompt_tokens": 196, "completion_tokens": 649, "cost": 0.000248318 }
      }
    ]
  }
}
```

- The key is `sha256:` and the SHA-256 of the request body as canonical JSON (keys sorted, no white space). The cassette gets both from `@trialkit/core/util`: `canonicalJson` and `sha256Hex`. A replay answers only the exact request that was recorded.
- `responses` holds the response bodies of that request in the order of the calls. A replay serves them in that order, and starts again from the first after the last. A trial that the policy retries gets the next response.
- `model` and `lastUserMessage` are for the reader of the file. A replay does not use them.
- A request that the cassette does not hold gets HTTP 404. The message names the cassette and says to record again, so the trial ends in `error`. It never passes by accident.
- A recording keeps only 2xx JSON responses. Other responses go to the SDK as they are, so its retries work as in a live run. A 2xx response whose body has an `error` field is not kept either: some servers send an error with status 200, and a recorded error would replay for ever. Streams are not recorded.
- A recording replaces the file. The responses carry the token usage and, from OpenRouter, the `cost` of each call.

`TRIALKIT_CASSETTES` picks the mode: unset (live), `record` or `replay`. `evals/setup.ts` reads it. The `replay` project sets `replay`, the three models and the judge model itself, so `pnpm test` stays free and the same when your shell has model keys. The calls of a model under test and the judge calls that grade it share one cassette per model, `evals/cassettes/<spec>.json`. The calibration has `evals/cassettes/calibration.json`.

Replayed runs are labeled `model=replay:<model>` and `judge=replay:<judge>`, so they never mix with real runs in a report. Real runs have `model=<model>`, `prompt` (`triage@4+879b9a`: the declared version plus a hash of the prompt text), `judge`, `commit`, `branch` and `env`.

### Record again

Replay checks the wiring, not the model. A recording is one sample. After a change of the prompt, the model list, the judge model, the rubric or a ticket, a request differs, and `pnpm test` fails with a 404 that says so. A person then records again. This costs money:

```sh
pnpm record               # real run: three models, the judge and the calibration; writes evals/cassettes/
pnpm record -t glm        # record one model again (the cassettes of the other models stay)
pnpm test                 # free: replay
```

`pnpm record` makes 302 model calls when nothing is retried, and takes about nine minutes. The recordings in this repository hold 181,282 input and 66,103 output tokens, which OpenRouter billed at $0.0515. A change of a scorer, a set check, the trial policy or a label needs no recording.

One model can answer differently from one recording to the next, because OpenRouter serves a model through several providers. In a first recording with prompt v4, `glm-5.3-flash` answered `billing` for `pdf-export-wrong-total` in three trials out of three (provider `OpenInference`). In the committed recording, provider `Modal` served that ticket, and the answer is `bug`, the expected category. The committed GLM cassette is that second recording; the other two cassettes come from the first. A recording that fails a case is a result, not a mistake: fix the prompt or the dataset, or record again. Do not edit a cassette.

## Run it against real models

```sh
pnpm install && pnpm build            # from the repository root
cd examples/support-triage
pnpm test                             # unit + replay; no key, no network, no cost

export OPENROUTER_API_KEY=...         # or OPENAI_API_KEY, or DATABRICKS_HOST + DATABRICKS_TOKEN
TRIAGE_EVAL_MODELS=openrouter:z-ai/glm-5.3-flash,openrouter:anthropic/claude-haiku-5.5 pnpm eval
pnpm eval -t outage                   # one case, on each model

node scripts/run-evals.ts openrouter:z-ai/glm-5.3-flash databricks:system.ai.claude-sonnet-4-5
node scripts/calibrate.ts             # the judge against the human labels
```

The scripts run TypeScript directly, so `node scripts/*.ts` needs Node.js 22.18 or later. Vitest runs the tests on Node.js 22.12 or later. The judge model needs a key too: the default one runs on OpenRouter, so a run with only `OPENAI_API_KEY` needs `TRIAGE_JUDGE_MODEL=openai:<model>`.

| Variable               | Meaning                                                                      |
| ---------------------- | ---------------------------------------------------------------------------- |
| `TRIAGE_EVAL_MODELS`   | Models for the Vitest file, comma separated. Unset: the file skips.          |
| `TRIAGE_JUDGE_MODEL`   | The judge model. Default: `openrouter:anthropic/claude-haiku-5.5`.           |
| `TRIALKIT_CASSETTES`   | `record`, `replay`, or unset for a live run.                                 |
| `TRIALKIT_RESULTS_DIR` | The directory for the JSON Lines files of the runs. Default: `eval-results`. |

Model specs are `<provider>:<model>`:

| Provider     | Variables                             | Endpoint                                                                                               |
| ------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `openai`     | `OPENAI_API_KEY`                      | OpenAI                                                                                                 |
| `openrouter` | `OPENROUTER_API_KEY`                  | `https://openrouter.ai/api/v1`                                                                         |
| `databricks` | `DATABRICKS_HOST`, `DATABRICKS_TOKEN` | Unity Gateway unified API, `<host>/ai-gateway/mlflow/v1`; models such as `system.ai.claude-sonnet-4-5` |
| `compatible` | `OPENAI_BASE_URL`, `OPENAI_API_KEY`   | vLLM, Ollama (`http://localhost:11434/v1`), LM Studio                                                  |

## What to look at

- **The eval calls the production function.** `subject` calls `triageTicket` with the eval's `AbortSignal`, records token usage with `ctx.addUsage`, and attaches the parsed reply. The prompt is not copied into the eval. The judge adds its own tokens to the trial, so a trial's usage counts both calls.
- **Each kind of check has its tool.** An exact class, a number with a tolerance and a free-text summary use `exact`, `numeric` and a rubric judge. A judge costs more and varies more than a scorer, so use one only where a scorer cannot decide.
- **A fixed trial count.** `attempts: 3, earlyStop: false` runs every case three times, so trial pass rates compare across runs, models and prompt versions. `errorRetries: 1` retries one infrastructure error; the SDK retries 429 and 5xx itself.
- **Throw only for infrastructure.** A trial ends in `error` when the subject or a scorer throws, and the pass rates leave `error` trials out. So throw for a problem of the infrastructure only: a timeout, an HTTP 5xx, a missing recording, a judge reply that cannot be read. Return a wrong answer, and let a scorer fail it: a wrong `category` fails the `category` scorer and lowers the pass rate. The strict parser of `triageTicket` is the one exception. It is production code, and the app must not guess, so it throws for a reply that is not a valid triage. Such a trial ends in `error`, not in `fail`, and `errorRetries: 1` runs it once more. No recorded reply is malformed.
- **Set checks.** Every case tagged `regression` must pass (it counts cases, the default). At least 75% of all trials must pass (`over: 'trials'`).
- **The judge found what the exact scorers could not.** On prompt v3 ("at most 15 words"), the first recording with the judge had four failing cases out of 48. `claude-haiku-5.5` wrote 17 words for `delete-account` and 16 for `recurring-not-sent`, and once wrote "40 clients" where the ticket says 40 invoices. `glm-5.3-flash` put the amounts of `pdf-export-wrong-total` in the wrong order. `deepseek-v4.1-flash` wrote "account compromised" for `suspicious-login`, a regression case, which the ticket does not say. The category and the priority passed in all 144 trials. Prompt v4 asks for 12 words and only facts from the ticket. In the recordings, every summary passes the judge. The prompt was tuned on this dataset, as v1 to v3 were, so the pass rates show how the recording went, not how good a model is.
- **Labels.** `runLabels` records `model`, `prompt`, `judge`, `commit`, `branch` and `env` on each run. The history report groups by them.
- **One suite per model in Vitest.** `evalSuite(..., { name: 'support-triage [<model>]' })` keeps the eval name the same for the report and the suite names apart in Vitest. Vitest runs the suites of a file one after another. With the judge, each trial makes two calls, and a recording takes about three minutes per model. Use `scripts/run-evals.ts` (cases in parallel) for wide comparisons, and gate CI on the production model.

## Results over time

Each run writes one JSON Lines file to `eval-results/` (`support-triage.<run id>.jsonl`). Set `TRIALKIT_RESULTS_DIR` to write them elsewhere. Keep the files: they are the history. `pnpm test` also writes its replayed runs there (`model=replay:…`): point `TRIALKIT_RESULTS_DIR` at a temporary directory when you want the history to hold real runs only.

```sh
pnpm exec trialkit report eval-results --by model,prompt               # trialkit-report.html
pnpm exec trialkit report eval-results --by model,prompt,judge         # also tell judge models apart
pnpm exec trialkit report eval-results --by model --format markdown    # for a PR comment or job summary
pnpm report:sample                                                     # the report for history-sample/
```

`history-sample/` holds 18 real runs: 3 models × 3 prompt versions (v1 to v3) × 2 runs. They were recorded before the judge existed, so they have `category` and `priority` scores only, and no `judge` label. Use them to try the report.

The report shows, per eval and per series (here: model × prompt version): the trial pass rate of each run over time with 95% intervals, a histogram of per-case pass rates (how consistent a model is on each ticket), a histogram of score values per scorer, the latest run, and the cases that flipped since the previous run.

`.github/workflows/evals.yml` keeps the history in Git: it runs the eval on the models you type in, commits the new files to the `eval-history` branch, builds the report from the whole branch, uploads it as an artifact and writes the markdown table to the job summary. It has no schedule: it runs, and costs money, only when someone starts it. It needs the `OPENROUTER_API_KEY` repository secret, and the judge uses the same key. Other stores work the same way: a bucket, CI artifacts, or a results backend that a reporter uploads to.
