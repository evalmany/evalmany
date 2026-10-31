# Example: support-ticket triage

An LLM step from a small invoicing app: it reads a support ticket and returns a category, a priority and a summary. The example shows the three levels from the design guide, wired to real models.

| File                                | Level                                                                                              | Runs                                   |
| ----------------------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `src/triage.ts`                     | Production code: prompt (versioned), request builder, strict parser                                | In the app                             |
| `src/model.ts`                      | The app's model wiring: OpenAI, OpenRouter, Databricks Unity Gateway, any OpenAI-compatible server | In the app                             |
| `test/triage.test.ts`               | Unit tests: the real SDK call with a fake HTTP response                                            | Every change (`pnpm test`)             |
| `evals/triage.eval.ts`              | The eval definition: dataset, scorers, trial policy, set checks, labels                            | Imported by both runners               |
| `evals/triage.eval.test.ts`         | Component eval in Vitest: one suite per model                                                      | On demand (`pnpm eval`), on a schedule |
| `scripts/run-evals.ts`              | The same eval without a test framework, cases in parallel                                          | Model comparisons                      |
| `../../.github/workflows/evals.yml` | Scheduled run, history branch, trend report                                                        | Weekly, or by hand                     |

## Run it

```sh
pnpm install && pnpm build            # from the repository root
cd examples/support-triage
pnpm test                             # unit tests; no key needed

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

`.github/workflows/evals.yml` keeps the history in Git: it runs the eval, commits the new files to the `eval-history` branch, builds the report from the whole branch, uploads it as an artifact and writes the markdown table to the job summary. Other stores work the same way: a bucket, CI artifacts, or a results backend that a reporter uploads to.

The workflow needs the `OPENROUTER_API_KEY` repository secret; it skips without it.
