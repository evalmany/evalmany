# Example: support-ticket triage

> New to trialkit? Start with [`examples/minimal`](../minimal): one model call and one eval file in the test form, with exact checks, a judge, and a recording that [`@trialkit/replay`](../../packages/replay/README.md) replays. This example adds every level.

An LLM step from a small invoicing app: it reads a support ticket and returns a category, a priority and a summary. A small HTTP service serves the step. The example shows the levels of the design guide, each wired to real models: unit tests, a component eval of the step, and a black-box eval of the service. Deterministic scorers check the category and the priority. A judge (a second model) checks the summary. CI replays recorded HTTP responses, so it makes no model call and no call outside this machine.

| Level          | It calls                                          | The model                                                                                        | Runs                                                                                       |
| -------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| Unit test      | The code around a model call                      | A fake HTTP backend                                                                              | Every change                                                                               |
| Component eval | One step: `triageTicket`                          | Recorded replies; real models on demand                                                          | Every change on the recordings (`pnpm test`); real models on demand (`pnpm eval`)          |
| Black-box eval | The HTTP interface of the service: `POST /triage` | Recorded replies behind the service in the test process; a real service or real models on demand | Every change on the recordings (`pnpm test`); real environment on demand (`pnpm blackbox`) |

| File                                                | Level                                                                                                                                                                           | Runs                                                               | Costs                                                  |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------ |
| `src/triage.ts`                                     | Production code: prompt (versioned), request builder, strict parser                                                                                                             | In the app                                                         |                                                        |
| `src/model.ts`                                      | The app's model wiring: OpenAI, OpenRouter, Databricks Unity Gateway, any OpenAI-compatible server; takes a `fetch`                                                             | In the app                                                         |                                                        |
| `src/server.ts`                                     | Production code: the HTTP service (`POST /triage`, `GET /health`), built on `triageTicket`                                                                                      | In the app                                                         |                                                        |
| `src/main.ts`                                       | The service process: `pnpm serve`                                                                                                                                               | In the app                                                         |                                                        |
| `test/triage.test.ts`                               | Unit tests: the real SDK call against a fake HTTP backend                                                                                                                       | Every change (`pnpm test`)                                         | Nothing                                                |
| `test/cassette.test.ts`                             | Unit tests: record a fake server, replay it, answer 404 for a request that was not recorded                                                                                     | Every change (`pnpm test`)                                         | Nothing                                                |
| `test/server.test.ts`                               | Unit tests: the HTTP service: routes, refusals, errors, the request that the model gets, an abort                                                                               | Every change (`pnpm test`)                                         | Nothing                                                |
| `test/blackbox.test.ts`                             | Unit tests: what the black-box eval records, an error of the service, a setup that fails, the service URL                                                                       | Every change (`pnpm test`)                                         | Nothing                                                |
| `test/eval.test.ts`                                 | Unit tests: scorers, what the judge sees, labels, `TRIALKIT_CASSETTES`, the label set                                                                                           | Every change (`pnpm test`)                                         | Nothing                                                |
| `test/fake-openai.ts`                               | A fake OpenAI-compatible backend: a real `OpenAI` client with a fake `fetch`                                                                                                    | Used by the unit tests                                             |                                                        |
| `test/no-network.ts`                                | Setup file of the `unit` and `replay` projects: the global `fetch` fails, except for a call to the loopback interface                                                           | Every change (`pnpm test`)                                         |                                                        |
| `evals/triage.eval.ts`                              | The eval definition: dataset, scorers, the `summary` judge, the trial fields (`trialPolicy`), set checks, labels                                                                | Imported by every runner                                           |                                                        |
| `evals/triage.blackbox.ts`                          | The black-box eval definition: the dataset, scorers, trial fields and set checks of the component eval; the task calls the service over HTTP                                    | Imported by every runner                                           |                                                        |
| `evals/tickets.json`                                | The dataset: 16 tickets with the expected category and priority                                                                                                                 | Imported by the eval                                               |                                                        |
| `evals/setup.ts`                                    | Builds the models and the judge from environment variables, for the Vitest file, the calibration and the scripts                                                                | Imported by every runner                                           |                                                        |
| `evals/cassette.ts`                                 | `recordingFetch` and `replayFetch`: record and replay HTTP responses. An older copy of what `@trialkit/replay` packages (see [Cassettes](#cassettes))                           | Imported by `evals/setup.ts` and the unit tests                    |                                                        |
| `evals/cassettes/*.json`                            | The recordings: one file per model under test (with the judge calls that grade it), and `calibration.json`                                                                      | Read by `replay`, written by `record`                              |                                                        |
| `evals/triage.eval.test.ts`, project `replay`       | The whole eval on the recordings: every model and the judge                                                                                                                     | Every change (`pnpm test`, CI)                                     | Nothing                                                |
| `evals/triage.eval.test.ts`, project `evals`        | The same eval on real models, one suite per model                                                                                                                               | On demand (`pnpm eval`)                                            | Model calls                                            |
| `evals/triage.eval.test.ts`, project `record`       | The same eval and the calibration on real models; writes `evals/cassettes/`                                                                                                     | By a person after a prompt, model or rubric change (`pnpm record`) | Model calls                                            |
| `evals/triage.blackbox.test.ts`, project `replay`   | The whole black-box eval on the recordings: the service in the test process, every model and the judge                                                                          | Every change (`pnpm test`, CI)                                     | Nothing                                                |
| `evals/triage.blackbox.test.ts`, project `blackbox` | The black-box eval against a real service (`TRIAGE_URL`), or against the service in the test process on real models                                                             | On demand (`pnpm blackbox`)                                        | Model calls                                            |
| `evals/summary-labels.json`                         | Summaries that a person labeled pass or fail                                                                                                                                    | Read by the calibration                                            |                                                        |
| `evals/calibration.ts`                              | Joins the labels with their tickets, in the form that `calibrate` takes                                                                                                         | Imported by the calibration                                        |                                                        |
| `evals/summary-judge.calibration.test.ts`           | The calibration as a test: the judge must agree with the labels at least 90% of the time                                                                                        | Projects `replay` (every change) and `record`                      | Nothing in `replay`; model calls in `record`           |
| `scripts/run-evals.ts`                              | The same eval without a test framework, cases in parallel                                                                                                                       | Model comparisons                                                  | Model calls                                            |
| `scripts/calibrate.ts`                              | Calibrates the judge: prints agreement, kappa and the disagreements                                                                                                             | After a change of the rubric or the judge model                    | Model calls (nothing with `TRIALKIT_CASSETTES=replay`) |
| `vitest.config.ts`                                  | The projects: `unit`, `replay`, `evals`, `blackbox`, `record`                                                                                                                   |                                                                    |                                                        |
| `history-sample/`                                   | Real runs for the report, recorded before the judge existed                                                                                                                     | `pnpm report:sample`                                               | Nothing                                                |
| `../../scripts/changed-check.mjs`                   | Asserts which test files `vitest run --changed` selects when the prompt, the dataset, the eval definition, the judge labels, the model code, a unit test or the service changes | Every change (`pnpm check:changed`, CI)                            | Nothing                                                |
| `../../.github/workflows/evals.yml`                 | Real run by hand, history branch, trend report                                                                                                                                  | Only by hand, with the models typed in                             | Model calls                                            |

## What the eval checks

- **Category: `exact`.** A category is a class, so `category` is an exact match (`exact` from `@trialkit/scorers`). No judge is needed.
- **Priority: `numeric`.** `priority` uses `numeric({ tolerance: 1, scale: 3 })`. One step off passes with value 0.67, which makes the score histogram useful.
- **Summary: a judge.** `summary` is a rubric judge (`rubricJudge` from `@trialkit/judge`). Only a reader can tell that a summary is faithful and invents nothing, so a second model grades it. A judge costs more and varies more than a scorer, so use one only where a scorer cannot decide. The rubric says that the summary is faithful to the ticket, invents no fact (amount, date, product name, cause or promise), and has at most 15 words. The judge sees the ticket and the summary. It gets no reference answer: the expected category and priority say nothing about a summary, and a judge sends the `expected` of a case only when it is a string. Here it is an object, so the prompt shows `(none)`.
- **A judge only when there is a model.** `triageEval(target, judge?)` adds the `summary` scorer only when it gets a judge model. The unit tests run the eval without one.
- **The judge counts words by reading.** At the limit it can be off by one, so the prompt asks for 12 words and the rubric allows 15. A real project can check a word limit with a deterministic scorer and keep the judge for faithfulness.

The judge model is an `openaiModel` (from `@trialkit/judge/openai`) around an OpenAI-compatible client that `modelFromEnv` builds. It is the same kind of client that the app uses, so one setup reaches OpenAI, OpenRouter, Databricks Unity Gateway or a local server.

### The judge model

The default judge is `openrouter:anthropic/claude-haiku-5.5`. Set `TRIAGE_JUDGE_MODEL` to use another model, and calibrate it again.

- It runs on the server of the models under test, so one key is enough.
- It answered every judge call in the JSON that the template asks for: the 158 recorded judge calls gave no unreadable reply, and no trial ended in `error`.
- It is cheap: a judge call cost about $0.00015 when recorded.
- It is also one of the models under test, so it grades its own summaries in one suite. A judge can favor the wording of its own model, and the calibration does not measure that. For a comparison that matters, use a judge from another model family.
- OpenRouter did not list `temperature` as a supported parameter of this model when it was recorded, so the verdicts vary a little between runs (see the calibration below). The eval absorbs some of this with three trials and a majority verdict.
- `summaryJudge` (`evals/triage.eval.ts`) sets `temperature: 0`, because the recordings were made with it. A judge sends no temperature unless you set one, so a judge model that rejects `temperature: 0` (the OpenAI gpt-5 models) needs that option removed.

### Calibration

A judge with no calibration result is advisory. `evals/summary-labels.json` holds 14 summaries of tickets from the dataset, each with a human label (`pass` or not) and a note that says why. Seven pass and seven fail. Two are real outputs of `claude-haiku-5.5` from an older prompt (`refund-policy-faithful` and `delete-account-17-words`); the others are written for this file. The failing summaries show one defect each: an invented amount, an invented cause, an invented promise, a wrong product, a question that became a request, and two that are too long (17 and 30 words).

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

## The black-box eval

The component eval calls `triageTicket`, one step. A black-box eval calls what a user calls: the HTTP interface of the service. It asks a different question: do users get the right result, end to end? When it fails, find the failing step in the trace, and add a case to the component eval. That case keeps the fix covered in every pull request.

`src/server.ts` is the service. It needs no web framework: it uses `node:http`.

| Request                                    | Answer                                                                                                                                          |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /triage` with `{"ticket": "<text>"}` | 200 with `{"category", "priority", "summary"}`. 400 for a body that is not a ticket. 413 for a body over 64 KiB. 502 when the model call fails. |
| `GET /health`                              | 200 with `{"status": "ok"}`                                                                                                                     |

Each response has an `x-request-id` header, and the service logs a failed request with that id. `src/main.ts` starts the service (`pnpm serve`).

The service gives the ticket to `triageTicket` as it got it. So the model receives the same request from the service as from the component eval, and one recording replays for both. `test/server.test.ts` checks this.

`evals/triage.blackbox.ts` is the eval. It follows the design guide:

- **The same dataset and checks.** The cases, the scorers, the trial fields (`trialPolicy`) and the set checks are those of the component eval (`evals/triage.eval.ts`).
- **The environment is configuration.** `TRIAGE_URL` names the service. Without it, `evals/triage.blackbox.test.ts` starts the service in the test process on a free port, once for each model in `TRIAGE_EVAL_MODELS`. In the `replay` project, that service replays the recordings. The project also empties `TRIAGE_URL`, so a value in your shell cannot send a CI run to a real service.
- **Labels.** The eval has its own name, `support-triage-blackbox`, so the report keeps its runs apart from those of the component eval. A run in the test process has the labels of the component eval and `target=in-process`. A run against `TRIAGE_URL` has `target` (the origin of the URL) and `judge`, but no `model` and no `prompt`: it cannot know them. Its judge makes real calls.
- **The request, the response and a trace link.** Each trial has the attachments `request` and `response` (status, request id and body). The `traceId` of the trial is the request id, which is the key to the log line of the service. With a tracing backend, use its trace id.
- **A setup that fails skips the cases and fails the run.** Before its first case, the eval calls `GET /health`. When that fails, each case skips with the reason (`setup failed: GET <url>/health: …`), and `partialChecks: 'fail'` makes the set checks fail. Against `TRIAGE_URL`, one more test, `setup: <origin> is ready`, fails with the same reason, because the default reporter of Vitest does not show the reason of a skipped test. You read one cause, not 16 failed cases.
- **Errors are not failures.** A response with a status other than 2xx, a body that is not JSON, and a body that is not a triage end the trial in `error`: `fetch` does not throw for an HTTP status, so the task throws `infrastructureError` for each of them. A wrong value, such as a category that is not the expected one, fails a scorer.
- **No token usage.** The service does not report its tokens, so a trial counts the tokens of the judge only, and so does `tokenBudget`.
- **The component eval does not use the service.** A route that exists only so that a test can reach a step is an anti-pattern. Here the service is the interface of the product, and the component eval imports the step. A change of `src/server.ts` does not rerun the component eval (see [Which tests run for a change](#which-tests-run-for-a-change)).

```sh
pnpm test                                                        # the replay project: free
TRIAGE_MODEL=openrouter:z-ai/glm-5.3-flash pnpm serve            # a service on a real model; PORT defaults to 8787
TRIAGE_URL=http://127.0.0.1:8787 pnpm blackbox                   # the eval against that service; the judge costs money
TRIAGE_EVAL_MODELS=openrouter:z-ai/glm-5.3-flash pnpm blackbox   # the service in the test process, on a real model; costs money
```

Run a black-box eval against a real environment on demand, or on a schedule in your own CI. Do not gate pull requests on a shared environment.

## Mocked in CI: record once, replay on every change

CI never calls a model or another paid API. `pnpm test` (and so `pnpm check` and `check.yml`) runs these Vitest projects:

- `unit`: the request builder, the SDK and the parser against `fakeOpenAI`, a real `OpenAI` client whose `fetch` stays in the process. It also covers server errors and empty replies, the cassette, the wiring of the eval, the HTTP service, and the wiring of the black-box eval.
- `replay`: the whole component eval (scorers, judge, trial policy, set checks, JSON Lines output) for each model, the black-box eval, and the calibration, on recorded HTTP responses. In the black-box eval, the service runs in the test process, and its model calls replay the same recordings.

Both projects load `test/no-network.ts`, which replaces the global `fetch` with a function that fails. Only a call to the loopback interface (`127.0.0.1`) gets through: the black-box eval and the tests of the service call a service that the test started. Any other call fails at once, with a message that says what to do. Replay needs no key: it never reads your model keys.

### Cassettes

A cassette is a JSON file with the HTTP responses of one real run. `recordingFetch(path)` wraps the real `fetch` and writes the file. `replayFetch(path)` serves it. Both go to the `fetch` option of `modelFromEnv`, so the app's request builder, the real SDK and the parser run in every mode. Only the network is replaced.

This example keeps its own recorder, `evals/cassette.ts`. [`@trialkit/replay`](../../packages/replay/README.md) is the package form of it, and [`examples/minimal`](../minimal) uses the package. The two cassette formats differ: this one keys a request by the SHA-256 of its body, and the package keys a request by its method, its URL and its body as canonical JSON, and keeps the whole request next to its responses. So a cassette of one recorder does not replay with the other.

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
- `responses` holds the response bodies of that request in the order of the calls. A replay serves them in that order, and starts again from the first after the last. A trial that `errorRetries` or the next counted trial runs gets the next response.
- `model` and `lastUserMessage` are for the reader of the file. A replay does not use them.
- A request that the cassette does not hold gets HTTP 404. The message names the cassette and says to record again. The error of the SDK has the status 404, and an HTTP error status is infrastructure, so the trial ends in `error`. It never passes by accident.
- A recording keeps only 2xx JSON responses. Other responses go to the SDK as they are, so its retries work as in a live run. A 2xx response whose body has an `error` field is not kept either: some servers send an error with status 200, and a recorded error would replay for ever. Streams are not recorded.
- A recording replaces the file. The responses carry the token usage and, from OpenRouter, the `cost` of each call.

`TRIALKIT_CASSETTES` picks the mode: unset (live), `record` or `replay`. `evals/setup.ts` reads it. The `replay` project sets `replay`, the models and the judge model itself, and it empties `TRIAGE_URL`, so `pnpm test` stays free and the same when your shell has model keys or a service URL. The calls of a model under test and the judge calls that grade it share one cassette per model, `evals/cassettes/<spec>.json`. The component eval and the black-box eval both use it, because the service sends the model the same requests. The calibration has `evals/cassettes/calibration.json`.

Replayed runs are labeled `model=replay:<model>` and `judge=replay:<judge>`, so they never mix with real runs in a report. Real runs have `model=<model>`, `prompt` (`triage@4+879b9a`: the declared version plus a hash of the prompt text), `judge`, `commit`, `branch` and `env`. The history report groups by them.

### Record again

Replay checks the wiring, not the model. A recording is one sample. After a change of the prompt, the model list, the judge model, the rubric or a ticket, a request differs, and `pnpm test` fails with a 404 that says so. A person then records again. This costs money:

```sh
pnpm record               # real run: every model, the judge and the calibration; writes evals/cassettes/
pnpm record -t glm        # record one model again (the cassettes of the other models stay)
pnpm test                 # free: replay
```

`pnpm record` makes 302 model calls when nothing is retried, and takes about nine minutes. The recordings in this repository hold 181,282 input and 66,103 output tokens, which OpenRouter billed at $0.0515. A change of a scorer, a set check, the trial policy or a label needs no recording.

One model can answer differently from one recording to the next, because OpenRouter serves a model through several providers. In a first recording with prompt v4, `glm-5.3-flash` answered `billing` for `pdf-export-wrong-total` in three trials out of three (provider `OpenInference`). In the committed recording, provider `Modal` served that ticket, and the answer is `bug`, the expected category. The committed GLM cassette is that second recording; the other two cassettes come from the first. A recording that fails a case is a result, not a mistake: fix the prompt or the dataset, or record again. Do not edit a cassette.

The black-box eval replays the cassettes of the component eval, so `pnpm record` covers both.

## Which tests run for a change

`vitest run --changed` runs the test files that import a changed file, directly or through other files. A change of the prompt must rerun the evals. A change of one unit test must not. Vitest follows `import` statements only, so `evals/triage.eval.ts` imports the dataset (`tickets.json`) and does not read it from disk.

`pnpm check:changed` (`scripts/changed-check.mjs`, the last step of `pnpm check`) asserts the selection. It copies the example into a temporary Git repository and commits it. Then it edits one file at a time and compares `vitest list --changed HEAD` with the files that it expects. It leaves your working tree alone, it calls no model, and it takes a few seconds.

| You change                                     | `vitest run --changed` runs                                                                                                                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `README.md`                                    | Nothing                                                                                                                                                                                                                                    |
| `src/triage.ts` (the prompt)                   | Every test file: the unit tests, the component eval, the black-box eval and the calibration                                                                                                                                                |
| `evals/tickets.json` (the dataset)             | The component eval, the black-box eval, the calibration, `test/eval.test.ts` and `test/blackbox.test.ts`. Not the unit tests of the step, the cassette and the service                                                                     |
| `evals/triage.eval.ts` (the eval definition)   | The component eval, the black-box eval, the calibration, `test/eval.test.ts` and `test/blackbox.test.ts`. Not the unit tests of the step, the cassette and the service                                                                     |
| `evals/summary-labels.json` (the judge labels) | The calibration and `test/eval.test.ts`. Not the component eval and the black-box eval                                                                                                                                                     |
| `src/model.ts` (the model port)                | The component eval, the black-box eval, the calibration, `test/eval.test.ts`, `test/cassette.test.ts` and `test/triage.test.ts`. Not `test/blackbox.test.ts` and `test/server.test.ts`: the service imports only types from the model port |
| `test/triage.test.ts` (one unit test)          | That file only                                                                                                                                                                                                                             |
| `src/server.ts` (the service)                  | The black-box eval, `test/blackbox.test.ts` and `test/server.test.ts`. Not the component eval                                                                                                                                              |
| `evals/cassettes/*.json` (a recording)         | Nothing. A test reads a recording from disk when it runs, and Vitest sees imports only. Run `pnpm test` after `pnpm record`                                                                                                                |
| `vitest.config.ts`                             | Every test file                                                                                                                                                                                                                            |

The table covers the projects that `pnpm test` runs (`unit` and `replay`). When you add a test file, or an import that changes which tests reach a file, update the lists in `scripts/changed-check.mjs`.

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

TRIAGE_MODEL=openrouter:z-ai/glm-5.3-flash pnpm serve   # the service on a real model, on 127.0.0.1:8787
TRIAGE_URL=http://127.0.0.1:8787 pnpm blackbox          # the black-box eval against that service
TRIAGE_EVAL_MODELS=openrouter:z-ai/glm-5.3-flash pnpm blackbox   # the service in the test process, on a real model
```

The scripts and `pnpm serve` run TypeScript directly, so they need Node.js 22.18 or later. Vitest runs the tests on Node.js 22.12 or later. The judge model needs a key too: the default one runs on OpenRouter, so a run with only `OPENAI_API_KEY` needs `TRIAGE_JUDGE_MODEL=openai:<model>`.

| Variable               | Meaning                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TRIAGE_EVAL_MODELS`   | Models for the Vitest files, comma separated: one suite of the component eval for each, and for the black-box eval, one service in the test process for each. Unset: the files skip. |
| `TRIAGE_URL`           | The service that `pnpm blackbox` tests, for example `http://127.0.0.1:8787`. Unset: the black-box eval starts the service in the test process.                                       |
| `TRIAGE_JUDGE_MODEL`   | The judge model. Default: `openrouter:anthropic/claude-haiku-5.5`.                                                                                                                   |
| `TRIALKIT_CASSETTES`   | `record`, `replay`, or unset for a live run. The `blackbox` project is always live.                                                                                                  |
| `TRIALKIT_RESULTS_DIR` | The directory for the JSON Lines files of the runs. Default: `eval-results`.                                                                                                         |
| `TRIAGE_MODEL`         | The model of `pnpm serve` (`src/main.ts`), as `<provider>:<model>`. Required for that command.                                                                                       |
| `PORT`                 | The port of `pnpm serve` on `127.0.0.1`. Default: `8787`.                                                                                                                            |

Model specs are `<provider>:<model>`:

| Provider     | Variables                             | Endpoint                                                                                               |
| ------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `openai`     | `OPENAI_API_KEY`                      | OpenAI                                                                                                 |
| `openrouter` | `OPENROUTER_API_KEY`                  | `https://openrouter.ai/api/v1`                                                                         |
| `databricks` | `DATABRICKS_HOST`, `DATABRICKS_TOKEN` | Unity Gateway unified API, `<host>/ai-gateway/mlflow/v1`; models such as `system.ai.claude-sonnet-4-5` |
| `compatible` | `OPENAI_BASE_URL`, `OPENAI_API_KEY`   | vLLM, Ollama (`http://localhost:11434/v1`), LM Studio                                                  |

## What to look at

- **The eval calls the production function.** `task` calls `triageTicket` with the eval's `AbortSignal`, records token usage with `ctx.addUsage`, and attaches the parsed reply. The prompt is not copied into the eval. The judge adds its own tokens to the trial, so a trial's usage counts both calls.
- **A fixed trial count.** `trials: 3, earlyStop: false` runs every case three times, so trial pass rates compare across runs, models and prompt versions. `errorRetries: 1` retries one infrastructure error; the SDK retries 429 and 5xx itself.
- **Know which side a throw lands on.** A trial ends in `error` when the task or a scorer throws an error about infrastructure: a timeout, an HTTP error status (the error of the SDK has a `status`, so a 401, a 404 and a 503 count), a network failure, a judge reply that cannot be read, or an error with the brand of `infrastructureError`. Any other throw is a `fail`, with its message as the reason, and the pass rates count it. The strict parser of `triageTicket` is production code, and the app must not guess, so it throws for a reply that is not a valid triage. That trial fails: the reply is the answer that the eval measures. `errorRetries: 1` does not run it again, because a fail counts toward `trials`. Otherwise, return a wrong answer and let a scorer fail it: a wrong `category` fails the `category` scorer and lowers the pass rate. No recorded reply is malformed.
- **Set checks.** Every case tagged `regression` must pass (it counts cases, the default). At least 75% of all trials must pass (`over: 'trials'`).
- **The judge found what the exact scorers could not.** On prompt v3 ("at most 15 words"), the first recording with the judge had four failing cases out of 48. `claude-haiku-5.5` wrote 17 words for `delete-account` and 16 for `recurring-not-sent`, and once wrote "40 clients" where the ticket says 40 invoices. `glm-5.3-flash` put the amounts of `pdf-export-wrong-total` in the wrong order. `deepseek-v4.1-flash` wrote "account compromised" for `suspicious-login`, a regression case, which the ticket does not say. The category and the priority passed in all 144 trials. Prompt v4 asks for 12 words and only facts from the ticket. In the recordings, every summary passes the judge. The prompt was tuned on this dataset, as v1 to v3 were, so the pass rates show how the recording went, not how good a model is.
- **One suite per model in Vitest.** `evalSuite(..., { name: 'support-triage [<model>]' })` keeps the eval name the same for the report and the suite names apart in Vitest. Vitest runs the suites of a file one after another. With the judge, each trial makes two calls, and a recording takes about three minutes per model. Use `scripts/run-evals.ts` (cases in parallel) for wide comparisons, and gate CI on the production model.

## Results over time

Each run writes one JSON Lines file to `eval-results/` (`support-triage.<run id>.jsonl`). Set `TRIALKIT_RESULTS_DIR` to write them elsewhere. Keep the files: they are the history. `pnpm test` also writes its replayed runs there (`model=replay:…`): point `TRIALKIT_RESULTS_DIR` at a temporary directory when you want the history to hold real runs only.

```sh
pnpm exec trialkit report eval-results --by model,prompt               # trialkit-report.html
pnpm exec trialkit report eval-results --by model,prompt,judge         # also tell judge models apart
pnpm exec trialkit report eval-results --by model --format markdown    # for a PR comment or job summary
pnpm report:sample                                                     # the report for history-sample/
```

`history-sample/` holds 18 real runs: 3 models × 3 prompt versions (v1 to v3) × 2 runs. They were recorded before the judge and the `run` attachment existed, so they have `category` and `priority` scores only, no `judge` label, and no input and output in the run pages. Use them to try the report.

The report shows, per eval and per series (here: model × prompt version): the trial pass rate of each run over time with 95% intervals, a histogram of per-case pass rates (how consistent a model is on each ticket), a histogram of score values per scorer, the latest run, and the cases that flipped since the previous run. Select the start time of a run to see its cases and trials: the scores with their reasons, and for a newer run the input and the output of each call of the task.

<!-- report:start support-triage -->

<!-- Written by pnpm docs:reports from examples/support-triage/history-sample. Do not edit it: change the history. -->

The output of `trialkit report examples/support-triage/history-sample --by model,prompt --format markdown`:

### trialkit report

1 eval, 18 runs, from 2026-10-31 14:36 to 2026-10-31 14:42 UTC. Series by model · prompt.

#### support-triage

| Series                                                    | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :-------------------------------------------------------- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb   |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:39 |
| openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6   |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:41 |
| openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1   |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:42 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:39 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:41 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 |    2 |    100.0% (80.6–100.0%) |     100.0% (92.6–100.0%) | `██`  |            0 | 2026-10-31 14:42 |
| openrouter:z-ai/glm-5.3-flash · triage@1+b590cb           |    2 |      87.5% (64.0–96.5%) |       87.5% (75.3–94.1%) | `▇▇`  |            0 | 2026-10-31 14:39 |
| openrouter:z-ai/glm-5.3-flash · triage@2+1721e6           |    2 |      93.8% (71.7–98.9%) |       91.7% (80.4–96.7%) | `█▇`  |            0 | 2026-10-31 14:41 |
| openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1           |    2 |    100.0% (80.6–100.0%) |       97.9% (89.1–99.6%) | `██`  |            0 | 2026-10-31 14:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

**openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb usage** (series total of completed runs): Tokens in / out / cached / reasoning: 48390 / 10667 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb metric means**: none.

- Run `75a75702-874d-41a0-965f-ea935521e996`: Tokens in / out / cached / reasoning: 24195 / 5778 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `9b0035e6-4312-42e2-8b11-4fc0cf4caa01`: Tokens in / out / cached / reasoning: 24195 / 4889 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 51270 / 12268 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6 metric means**: none.

- Run `d03d1344-15f2-4477-a509-22ee13950699`: Tokens in / out / cached / reasoning: 25635 / 6197 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `03378131-9f85-483d-9096-fb35368d1e08`: Tokens in / out / cached / reasoning: 25635 / 6071 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 54438 / 14237 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1 metric means**: none.

- Run `b108cdab-a644-4e7b-a8a6-a7428b36490d`: Tokens in / out / cached / reasoning: 27219 / 7350 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `581f294d-9557-4ab6-a412-250db41fab6d`: Tokens in / out / cached / reasoning: 27219 / 6887 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb usage** (series total of completed runs): Tokens in / out / cached / reasoning: 18364 / 23641 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb metric means**: none.

- Run `e00d49cb-a385-4d81-b929-51c9ceb67f69`: Tokens in / out / cached / reasoning: 9184 / 11375 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `533881ac-803e-41c8-8075-e4569cc2258a`: Tokens in / out / cached / reasoning: 9180 / 12266 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 17922 / 22438 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 metric means**: none.

- Run `6686e7b7-8372-4b3b-b42f-29db62cd13a9`: Tokens in / out / cached / reasoning: 8961 / 11164 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `0cc6b085-9194-4d9f-893d-aae81e227695`: Tokens in / out / cached / reasoning: 8961 / 11274 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 19854 / 25991 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 metric means**: none.

- Run `17fa6703-f6c5-486c-8355-b41482a566d3`: Tokens in / out / cached / reasoning: 9792 / 14538 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `49b37ff7-f799-4c85-9e3d-f2aeccc2f4b3`: Tokens in / out / cached / reasoning: 10062 / 11453 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@1+b590cb usage** (series total of completed runs): Tokens in / out / cached / reasoning: 14082 / 18683 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@1+b590cb metric means**: none.

- Run `19c1db5c-c3a9-4dd7-a0bc-54a027ee2ef9`: Tokens in / out / cached / reasoning: 7053 / 9394 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `04afa8f6-4ef2-46fc-85bd-aef41ae5358c`: Tokens in / out / cached / reasoning: 7029 / 9289 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@2+1721e6 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 16524 / 26971 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@2+1721e6 metric means**: none.

- Run `95e215e0-380f-4982-9c55-4475c1229d2b`: Tokens in / out / cached / reasoning: 8253 / 13253 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `36fd9f0d-411c-4a0d-848d-7f5d4a5afd43`: Tokens in / out / cached / reasoning: 8271 / 13718 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1 usage** (series total of completed runs): Tokens in / out / cached / reasoning: 18390 / 25833 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1 metric means**: none.

- Run `f1daf85e-fe94-45c1-bb51-bbbc600943ff`: Tokens in / out / cached / reasoning: 9189 / 13074 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `029fb86b-4958-4fc2-b187-c6406017f867`: Tokens in / out / cached / reasoning: 9201 / 12759 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

No flips since the previous completed run of each series.

<!-- report:end -->

`.github/workflows/evals.yml` keeps the history in Git: it runs the eval on the models you type in, commits the new files to the `eval-history` branch, builds the report from the whole branch, uploads it as an artifact and writes the markdown table to the job summary. It has no schedule: it runs, and costs money, only when someone starts it. It needs the `OPENROUTER_API_KEY` secret of the `evals` environment (see below), and the judge uses the same key. Other stores work the same way: a bucket, CI artifacts, or a results backend that a reporter uploads to.

### The evals environment

The workflow reads its key from the secret `OPENROUTER_API_KEY` of a GitHub environment named `evals`, not from a repository secret. A workflow on another branch cannot read the secret of an environment that allows only `main`. Set it up once:

1. In OpenRouter, make a key for this workflow only, with a credit limit (for example USD 5). The limit is the most that a leaked key can spend.
2. In the repository, open Settings, then Environments, then New environment. Name it `evals`.
3. Set Deployment branches to `main` only. A required reviewer is optional: a person then approves each run before it can use the key.
4. Add the secret `OPENROUTER_API_KEY` to the environment, with the key from step 1. Delete a repository secret of the same name.

Only the `eval` job uses the environment. The `publish` job can push and has no key. The `report` job has neither.
