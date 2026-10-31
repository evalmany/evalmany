# Example: support-ticket triage

An LLM step from a small invoicing app: it reads a support ticket and returns a category, a priority and a summary. The example shows the levels from the design guide, wired to real models, and a CI path that makes no model calls.

| File                                          | Level                                                                                              | Runs                                   | Costs       |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------- | ----------- |
| `src/triage.ts`                               | Production code: prompt (versioned), request builder, strict parser                                | In the app                             |             |
| `src/model.ts`                                | The app's model wiring: OpenAI, OpenRouter, Databricks Unity Gateway, any OpenAI-compatible server | In the app                             |             |
| `test/triage.test.ts`                         | Unit tests: the real SDK call against a fake HTTP backend (`test/fake-openai.ts`)                  | Every change (`pnpm test`)             | Nothing     |
| `evals/triage.eval.ts`                        | The eval definition: dataset, scorers, trial policy, set checks, labels                            | Imported by every runner               |             |
| `evals/triage.eval.test.ts`, project `replay` | The whole eval on recorded replies (`evals/replay.ts`, `evals/recordings.json`)                    | Every change (`pnpm test`, CI)         | Nothing     |
| `evals/triage.eval.test.ts`, project `evals`  | The same eval on real models, one suite per model                                                  | On demand (`pnpm eval`)                | Model calls |
| `scripts/run-evals.ts`                        | The same eval without a test framework, cases in parallel                                          | Model comparisons                      | Model calls |
| `scripts/record.ts`                           | Refreshes `recordings.json` from a real run's JSON Lines files                                     | After a real run                       | Nothing     |
| `../../.github/workflows/evals.yml`           | Real run by hand, history branch, trend report                                                     | Only by hand, with the models typed in | Model calls |

## Mocked in CI: record once, replay on every change

CI never calls a model or another paid API. `pnpm test` (and so `pnpm check` and `check.yml`) runs two projects:

- `unit`: the request builder, the SDK and the parser against `fakeOpenAI`, a real `OpenAI` client whose `fetch` stays in the process. It also covers server errors and empty replies.
- `replay`: the full eval (scorers, trial policy, set checks, JSON Lines output) for three models, on replies that those models really gave. `replayModel('replay:<model spec>')` returns a client that answers each ticket with the recorded reply for that case and attempt, with the recorded token usage. An unknown ticket gets HTTP 404, so the trial fails with `error` instead of passing silently.

The replay project sets `TRIAGE_EVAL_MODELS` itself, so `pnpm test` stays free even when your shell has model keys. Replayed runs are labeled `model=replay:<model>` and `recordedPrompt=<prompt of the recording>`, so they never mix with real runs in a report.

Replay checks the wiring, not the model. After a prompt or model change, run the real eval once and record it:

```sh
node scripts/run-evals.ts openrouter:z-ai/glm-5.3-flash openrouter:anthropic/claude-haiku-5.5   # paid
pnpm record                                                                                       # free: writes evals/recordings.json
```

`record` takes, per model, the latest completed run whose prompt label matches the current prompt.

## Run it against real models

```sh
pnpm install && pnpm build            # from the repository root
cd examples/support-triage
pnpm test                             # unit + replay; no key, no cost

export OPENROUTER_API_KEY=...         # or OPENAI_API_KEY, or DATABRICKS_HOST + DATABRICKS_TOKEN
TRIAGE_EVAL_MODELS=openrouter:z-ai/glm-5.3-flash,openrouter:anthropic/claude-haiku-5.5 pnpm eval
pnpm eval -t outage                   # one case, on each model

node scripts/run-evals.ts openrouter:z-ai/glm-5.3-flash databricks:system.ai.claude-sonnet-4-5
```

Model specs are `<provider>:<model>`:

| Provider     | Variables                             | Endpoint                                                                                               |
| ------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `openai`     | `OPENAI_API_KEY`                      | OpenAI                                                                                                 |
| `openrouter` | `OPENROUTER_API_KEY`                  | `https://openrouter.ai/api/v1`                                                                         |
| `databricks` | `DATABRICKS_HOST`, `DATABRICKS_TOKEN` | Unity Gateway unified API, `<host>/ai-gateway/mlflow/v1`; models such as `system.ai.claude-sonnet-4-5` |
| `compatible` | `OPENAI_BASE_URL`, `OPENAI_API_KEY`   | vLLM, Ollama (`http://localhost:11434/v1`), LM Studio                                                  |

## What to look at

- **The eval calls the production function.** `subject` calls `triageTicket` with the eval's `AbortSignal`, records token usage with `ctx.addUsage`, and attaches the parsed reply. The prompt is not copied into the eval.
- **Deterministic scorers.** A category is a class, so `category` is an exact match. `priority` gives partial credit (one step off passes with value 0.67), which makes the score histogram useful.
- **A fixed trial count.** `attempts: 3, earlyStop: false` runs every case three times, so trial pass rates compare across runs, models and prompt versions. `errorRetries: 1` retries one infrastructure error; the SDK retries 429 and 5xx itself.
- **Set checks.** Every case tagged `regression` must pass; at least 75% of all trials must pass.
- **Labels.** `runLabels` records `model`, `prompt` (`triage@3+6de1a1`: the declared version plus a hash of the prompt text), `commit`, `branch` and `env` on each run. The history report groups by them.
- **One suite per model in Vitest.** `evalSuite(..., { name: 'support-triage [<model>]' })` keeps the eval name the same for the report and the suite names apart in Vitest. Vitest runs the suites of a file one after another (about 70 s per model here); use `scripts/run-evals.ts` (cases in parallel, about 20 s for three models) for wide comparisons, and gate CI on the production model.

## Results over time

Each run writes one JSON Lines file to `eval-results/` (`support-triage.<run id>.jsonl`). Keep the files: they are the history.

```sh
pnpm exec trialkit report eval-results --by model,prompt               # trialkit-report.html
pnpm exec trialkit report eval-results --by model --format markdown    # for a PR comment or job summary
```

The report shows, per eval and per series (here: model × prompt version): the trial pass rate of each run over time with 95% intervals, a histogram of per-case pass rates (how consistent a model is on each ticket), a histogram of score values per scorer, the latest run, and the cases that flipped since the previous run.

`.github/workflows/evals.yml` keeps the history in Git: it runs the eval on the models you type in, commits the new files to the `eval-history` branch, builds the report from the whole branch, uploads it as an artifact and writes the markdown table to the job summary. It has no schedule: it runs, and costs money, only when someone starts it. It needs the `OPENROUTER_API_KEY` repository secret. Other stores work the same way: a bucket, CI artifacts, or a results backend that a reporter uploads to.
