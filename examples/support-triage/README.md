# Example: support-ticket triage

An app with one LLM step that triages support tickets (category, priority, summary) and serves it over HTTP. It has unit tests, a Vitest component eval (scorers and a rubric judge), a black-box eval of the service, a calibrated judge, and recordings that CI replays without a key. Copy it when one app needs all of these. For one of them, copy [minimal](../minimal), [pytest](../quickstart-pytest), [replay](../replay), [history and PR gates](../history), or [black-box HTTP](../blackbox). The [guide](../../docs/guide.md) explains each level.

Run `pnpm install && pnpm build` once at the repository root. Then run these in `examples/support-triage` (Node.js 22.23.4 or later). In PowerShell, set a variable before the command: `$env:OPENROUTER_API_KEY = 'sk-or-...'`.

| Command                                   | What it does                                                                                                                                           | Cost              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------- |
| `pnpm test`                               | Projects `unit` and `replay`. No key. No network except the loopback interface.                                                                        | Nothing           |
| `pnpm eval`                               | Project `evals`. Real models named in `TRIAGE_EVAL_MODELS`. With that variable unset, the file skips.                                                  | Model calls       |
| `pnpm record`                             | Project `record`. Real models, the judge, and the calibration. Writes `evals/cassettes/`.                                                              | Model calls       |
| `pnpm blackbox`                           | Project `blackbox`, always live. Uses `TRIAGE_URL`, or starts the service in this process for each model in `TRIAGE_EVAL_MODELS`.                      | Model calls       |
| `pnpm serve`                              | The service on `127.0.0.1`, port `PORT` (default 8787). `TRIAGE_MODEL=<provider>:<model>` is required.                                                 | Model calls       |
| `pnpm calibrate`                          | The judge against `evals/summary-labels.json`. `EVALMANY_CASSETTES=replay` uses the recording. Exit code 1 below 0.9 agreement or after a judge error. | Nothing on replay |
| `pnpm eval:script <provider>:<model> ...` | `scripts/run-evals.ts`: the same eval, cases in parallel. Exit code 1 when a model fails a case or a check.                                            | Model calls       |
| `pnpm report`                             | `evalmany report eval-results --by model,prompt`.                                                                                                      | Nothing           |
| `pnpm report:sample`                      | The same report for `history-sample/`.                                                                                                                 | Nothing           |

A report command writes `evalmany-report.html`. `--format markdown` prints a table instead. `pnpm record -t glm` records one model. `pnpm eval -t outage` runs one case on each model.

| Variable               | Default                                                                            | Meaning                                                                                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRIAGE_EVAL_MODELS`   | Unset: the Vitest file skips. `replay` and `record` set the three cassette models. | Comma-separated `<provider>:<model>`. One component-eval suite per model. Black-box starts one in-process service per model.                                                  |
| `TRIAGE_URL`           | Unset: black-box starts the service. `replay` sets it empty.                       | Service for `pnpm blackbox`, for example `http://127.0.0.1:8787`.                                                                                                             |
| `TRIAGE_JUDGE_MODEL`   | `openrouter:anthropic/claude-haiku-5.5`                                            | Judge model. Calibrate again after a change. A comparison that matters should use a judge from another model family: this default also grades its own summaries in one suite. |
| `EVALMANY_CASSETTES`   | Unset: live. The projects set `replay`, `record`, or empty (`blackbox`).           | `record`, `replay`, or a live run.                                                                                                                                            |
| `EVALMANY_RESULTS_DIR` | `eval-results`                                                                     | JSON Lines directory. Git ignores it.                                                                                                                                         |

The code of this example reads these variables; evalmany reads no environment variable. Here `EVALMANY_CASSETTES=record` records; the eval that `evalmany init` writes uses `EVALMANY_RECORD=1`.

| Provider     | Variables                             | Endpoint                       |
| ------------ | ------------------------------------- | ------------------------------ |
| `openai`     | `OPENAI_API_KEY`                      | OpenAI                         |
| `openrouter` | `OPENROUTER_API_KEY`                  | `https://openrouter.ai/api/v1` |
| `databricks` | `DATABRICKS_HOST`, `DATABRICKS_TOKEN` | `<host>/ai-gateway/mlflow/v1`  |
| `compatible` | `OPENAI_BASE_URL`, `OPENAI_API_KEY`   | Any OpenAI-compatible server   |

The cassette models are `openrouter:z-ai/glm-5.3-flash`, `openrouter:anthropic/claude-haiku-5.5`, and `openrouter:deepseek/deepseek-v4.1-flash`.

## Output

`history-sample/` holds 18 real runs: 3 models, prompt versions v1 to v3, 2 runs each. The files name `@trialkit/core` because they were recorded before the project became evalmany. They were recorded before the judge, so they have `category` and `priority` scores only. `pnpm report:sample --format markdown` prints:

<!-- report:start support-triage -->

<!-- Written by pnpm docs:reports from examples/support-triage/history-sample. Do not edit it: change the history. -->

The output of `evalmany report examples/support-triage/history-sample --by model,prompt --format markdown`, without its `Source JSONL` lines:

### evalmany report

1 eval, 18 runs, from 2026-10-31 14:36 to 2026-10-31 14:42 UTC. Series by model · prompt.

#### support-triage

| Series                                                    | Runs | Cases           |                    Case pass rate (95% CI) |                   Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :-------------------------------------------------------- | ---: | :-------------- | -----------------------------------------: | -----------------------------------------: | :---- | -----------: | ---------: | :--------------- |
| openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb   |    2 | 16 pass         | 100.0% (80.6–100.0%) (16 cases, 48 trials) | 100.0% (92.6–100.0%) (16 cases, 48 trials) | `██`  |            0 |      1.3 s | 2026-10-31 14:39 |
| openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6   |    2 | 16 pass         | 100.0% (80.6–100.0%) (16 cases, 48 trials) | 100.0% (92.6–100.0%) (16 cases, 48 trials) | `██`  |            0 |      1.4 s | 2026-10-31 14:41 |
| openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1   |    2 | 16 pass         | 100.0% (80.6–100.0%) (16 cases, 48 trials) | 100.0% (92.6–100.0%) (16 cases, 48 trials) | `██`  |            0 |      1.4 s | 2026-10-31 14:42 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb |    2 | 16 pass         | 100.0% (80.6–100.0%) (16 cases, 48 trials) | 100.0% (92.6–100.0%) (16 cases, 48 trials) | `██`  |            0 |      1.2 s | 2026-10-31 14:39 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 |    2 | 16 pass         | 100.0% (80.6–100.0%) (16 cases, 48 trials) | 100.0% (92.6–100.0%) (16 cases, 48 trials) | `██`  |            0 |      1.2 s | 2026-10-31 14:41 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 |    2 | 16 pass         | 100.0% (80.6–100.0%) (16 cases, 48 trials) | 100.0% (92.6–100.0%) (16 cases, 48 trials) | `██`  |            0 |     980 ms | 2026-10-31 14:42 |
| openrouter:z-ai/glm-5.3-flash · triage@1+b590cb           |    2 | 14 pass, 2 fail |   87.5% (64.0–96.5%) (16 cases, 48 trials) |   87.5% (75.3–94.1%) (16 cases, 48 trials) | `▇▇`  |            0 |      1.7 s | 2026-10-31 14:39 |
| openrouter:z-ai/glm-5.3-flash · triage@2+1721e6           |    2 | 15 pass, 1 fail |   93.8% (71.7–98.9%) (16 cases, 48 trials) |   91.7% (80.4–96.7%) (16 cases, 48 trials) | `█▇`  |            0 |      1.9 s | 2026-10-31 14:41 |
| openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1           |    2 | 16 pass         | 100.0% (80.6–100.0%) (16 cases, 48 trials) |   97.9% (89.1–99.6%) (16 cases, 48 trials) | `██`  |            0 |      1.8 s | 2026-10-31 14:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

| Series                                                    | Tokens in | Tokens out |
| :-------------------------------------------------------- | --------: | ---------: |
| openrouter:anthropic/claude-haiku-5.5 · triage@1+b590cb   |     48390 |      10667 |
| openrouter:anthropic/claude-haiku-5.5 · triage@2+1721e6   |     51270 |      12268 |
| openrouter:anthropic/claude-haiku-5.5 · triage@3+6de1a1   |     54438 |      14237 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@1+b590cb |     18364 |      23641 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@2+1721e6 |     17922 |      22438 |
| openrouter:deepseek/deepseek-v4.1-flash · triage@3+6de1a1 |     19854 |      25991 |
| openrouter:z-ai/glm-5.3-flash · triage@1+b590cb           |     14082 |      18683 |
| openrouter:z-ai/glm-5.3-flash · triage@2+1721e6           |     16524 |      26971 |
| openrouter:z-ai/glm-5.3-flash · triage@3+6de1a1           |     18390 |      25833 |

No flips since the previous completed run of each series.

<!-- report:end -->

`summaryJudge` sets `temperature: 0` (a model that rejects 0, such as the gpt-5 models, needs that option removed). OpenRouter lists no `temperature` for the default judge model, so verdicts can vary between runs. `EVALMANY_CASSETTES=replay pnpm calibrate` replays the calibration on the 14 human labels. The last line is cut:

```text
Judge replay:openrouter:anthropic/claude-haiku-5.5 on 14 labeled summaries
Judged: 14; judge errors: 0
Agreement: 0.929 (13 of 14); needs at least 0.9
Cohen's kappa: 0.857
Tokens: 12355 in, 2613 out
Confusion (rows: human, columns: judge; true = pass):
┌─────────┬───────┬──────┐
│ (index) │ false │ true │
├─────────┼───────┼──────┤
│ false   │ 6     │ 1    │
│ true    │ 0     │ 7    │
└─────────┴───────┴──────┘
Disagreements:
refund-policy-misread: human fail, judge pass: The output says the customer cancels the annual plan halfway through and asks for a refund, which matches the ticket's question about refund policy after mid-term cancellation. It invents no amounts, …
```

One more disagreement gives agreement 0.857, under 0.9. The judge passed `refund-policy-misread`, a summary that turns a question about the refund policy into a refund request.

`pnpm record` makes 302 model calls when nothing is retried (144 task calls and 158 judge calls, about $0.0002 each) and takes about nine minutes. The recordings in this repository hold 189,090 input tokens and 81,334 output tokens, and the `usage.cost` of their replies adds up to $0.0607.

- Category is `exact`. Priority is `numeric({ tolerance: 1, scale: 3 })`: one step off passes with value 0.67. The summary is a `rubricJudge` (faithful, no invented fact, at most 15 words; prompt v4 asks for 12). The judge sees the ticket and the summary: `expected` is an object, so it gets no reference answer. Trials: 3, `majority`, `earlyStop: false`, `errorRetries: 1`. Set checks: every `regression` case passes, and at least 75% of trials pass. Every summary in the committed recordings passes the judge.
- In the component eval, a reply that the strict parser rejects fails the trial: that reply is the answer the eval measures. In the black-box eval, a status other than 2xx, a body that is not JSON, or a body that is not a triage ends the trial in `error` (`infrastructureError`), and a wrong category or priority fails a scorer. A failed `GET /health` skips every case, and `partialChecks: 'fail'` fails the run. The service reports no task tokens, so a black-box trial counts the judge only. See [Errors and failures](../../docs/guide.md#errors-and-failures) and [Level 3](../../docs/guide.md#level-3-a-black-box-eval).
- `vitest run --changed` follows imports, including `evals/tickets.json`. `pnpm check:changed` at the repository root asserts which test files it selects for each kind of change (the `changes` list of `scripts/changed-check.mjs`). A cassette change selects no test file: run `pnpm test` after `pnpm record`.

## Files

| File                                                                                           | Role                                                                                                                                                                          |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/triage.ts`                                                                                | Prompt v4, the request, and the strict parser. The eval calls `triageTicket`.                                                                                                 |
| `src/model.ts`                                                                                 | OpenAI-compatible client. Takes `fetch`.                                                                                                                                      |
| `src/server.ts`, `src/main.ts`                                                                 | `POST /triage`, `GET /health`, `x-request-id`. The service passes the ticket through unchanged, so one cassette serves the component eval and the black-box eval.             |
| `test/`                                                                                        | Unit tests. `fake-openai.ts` is a real `OpenAI` client with a fake `fetch`. `no-network.ts` makes global `fetch` fail except on the loopback interface.                       |
| `evals/triage.eval.ts`, `evals/triage.blackbox.ts`                                             | The component eval: dataset, scorers, judge, trial policy, set checks, labels. The black-box eval has the same checks, calls `POST /triage`, and does not import the service. |
| `evals/tickets.json`, `evals/setup.ts`                                                         | 16 tickets. Models, judge, and cassette mode from the environment.                                                                                                            |
| `evals/cassettes/*.json`                                                                       | One file per model under test (task calls and the judge calls that grade them), plus `calibration.json`.                                                                      |
| `evals/triage.eval.test.ts`, `evals/triage.blackbox.test.ts`                                   | The component eval (projects `replay`, `evals`, `record`) and the black-box eval (projects `replay`, `blackbox`; name `support-triage-blackbox`).                             |
| `evals/summary-labels.json`, `evals/calibration.ts`, `evals/summary-judge.calibration.test.ts` | 14 human labels. Agreement must be at least 0.9.                                                                                                                              |
| `scripts/run-evals.ts`, `scripts/calibrate.ts`                                                 | The eval and the calibration outside the Vitest projects.                                                                                                                     |
| `vitest.config.ts`                                                                             | Projects `unit`, `replay`, `evals`, `blackbox`, `record`.                                                                                                                     |
| `../../scripts/changed-check.mjs`                                                              | Asserts which files `vitest run --changed` selects. Update its lists when you add a test file or an import.                                                                   |
| `../../.github/workflows/evals.yml`                                                            | A manual real run, the `eval-history` branch, and a trend report.                                                                                                             |

Labels: `model`, `prompt` (`triage@<version>+<six hex characters of the hash of the prompt text>`), `judge`, `env` (`ci` when `CI` is set, else `local`), and in GitHub Actions `commit` and `branch`. The black-box eval adds `target` (`in-process`, or the origin of `TRIAGE_URL`). A replayed run prefixes `model` and `judge` with `replay:`, so a report keeps it apart from a real run.

## Record again

Follow the [replay repair rule](../../docs/guide.md#record-and-replay-model-replies). Increasing the trial count can use up replies to an unchanged request.

1. Run `pnpm record` with the provider key set. Every call can cost money on every run. Use `pnpm record -t glm` to refresh selected requests and keep the others. The black-box eval uses the same cassettes. To remove stale requests, move the old cassettes aside and run without a filter.
2. Run `pnpm format` at the repository root: `writeCassette` writes short arrays on many lines, and the formatter puts them on one line.
3. Review the diff for secrets and unintended changes. A wrong recorded answer is a result; do not edit the cassette to make the case pass.

## The evals environment

`.github/workflows/evals.yml` runs only when someone starts it, with a `models` input. The `eval` job runs `pnpm eval` with the key of the GitHub environment `evals` and cannot push. The `publish` job commits the new JSON Lines files to the `eval-history` branch: it can push and has no key. The `report` job builds the report from that branch, uploads it, and writes the Markdown table to the job summary: it has neither. The judge uses the same key as the models.

The key is the secret `OPENROUTER_API_KEY` of the environment `evals`, not a repository secret: a workflow on another branch cannot read the secret of an environment that allows only `main`.

1. In OpenRouter, make a key for this workflow only, with a credit limit (for example USD 5).
2. In the repository: Settings, Environments, New environment. Name it `evals`.
3. Set Deployment branches to `main` only. A required reviewer is optional.
4. Add the secret `OPENROUTER_API_KEY`. Delete a repository secret of the same name.
