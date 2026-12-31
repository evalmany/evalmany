# Example: compare models

Compare models on the same cases and retain wrong answers as results. Use `compare-classify` by default, or select [`routing`](#routing) for the router comparison. Each set runs as a script, replays recordings in `pnpm test` and keeps JSON Lines history.

The [comparison script](./compare-models.ts) uses `forConfigs` to run one eval per model and set the `model` label for reports.

Run `pnpm install && pnpm build` once at the repository root. Then run these in `examples/compare-models` (Node.js 22.23.4 or later). In PowerShell, set the key first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`.

| Command                                                                                                                            | What it does                                                                                                                                 | Cost                           |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `pnpm test`                                                                                                                        | Replay. Every case gets a verdict, and the outcomes equal the latest run in `history/<set>/<model>/`. A wrong answer does not fail the test. | Nothing                        |
| `pnpm compare`                                                                                                                     | Replay of `compare-classify`. Prints each model. Exit code 1 when a case gets no verdict or a reporter fails.                                | Nothing                        |
| `pnpm compare --set routing`                                                                                                       | The same for `routing`. `--live` and `pnpm record` take `--set` too.                                                                         | Nothing                        |
| `pnpm compare --live`                                                                                                              | Live models. Prints the result and keeps no record.                                                                                          | About 1.5 cents (`routing`: 3) |
| `OPENROUTER_API_KEY=sk-or-... pnpm record`                                                                                         | Live run. Replaces both cassettes of the set and adds one run under `history/<set>/`.                                                        | About 1.5 cents (`routing`: 3) |
| `pnpm report`                                                                                                                      | `evalmany report history --by model` writes `evalmany-report.html`. `--format markdown` prints a table.                                      | Nothing                        |
| `pnpm exec evalmany compare history/compare-classify/z-ai-glm-5.3-flash history/compare-classify/inclusionai-ling-3.0-flash --by=` | Compare the latest replays, by eval name. This selects different runs from the live pair below.                                              | Nothing                        |

```text
$ pnpm compare
compare-classify [model=replay:z-ai/glm-5.3-flash, env=local]: 12 pass (run e40ab427-8156-409d-9ec5-b3f96b4896c1)
compare-classify [model=replay:inclusionai/ling-3.0-flash, env=local]: 12 pass (run 1c192cf4-611f-4b12-9158-a7c51ae91519)
```

The run ids change in each run. The label `replay:` keeps a replayed run apart from a real one.

## The result

Run each report command shown below from the repository root with `evalmany` available. Older files in `history/` name `@trialkit/core` because they were recorded before the project became evalmany.

**Cassette costs (November 23).** The `replay:` rows track only judge usage. “100%” is the judge's share of **recorded** usage, not of all model calls. Each cassette includes 36 task replies and 36 judge replies:

| Model | Task cost (USD) | Judge cost (USD) | Total recorded cost (USD) |
| ----- | --------------: | ---------------: | ------------------------: |
| Ling  |     0.001569972 |      0.004828300 |               0.006398272 |
| GLM   |     0.004006839 |      0.004607300 |               0.008614139 |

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

**Live run costs (November 2).** The table and observations below describe the November 2 live runs. Costs come from `usage.cost` in the [recordings for the second run](https://github.com/evalmany/evalmany/tree/389bc1f37c884301c486485ea32a286bbac2d0d9/examples/compare-models/cassettes/compare-classify): 36 task replies and 36 judge replies per model. The November 23 `replay:` rows use newer recordings; their durations measure local replay, not model latency.

| Model                        | Cost of the run | Task calls | Judge calls | Cases that failed            | Cases with trials that disagreed              |
| ---------------------------- | --------------- | ---------- | ----------- | ---------------------------- | --------------------------------------------- |
| `z-ai/glm-5.3-flash`         | $0.0067         | $0.0019    | $0.0048     | `invite-greyed` in both runs | Run 2: `invite-greyed` (1 of 3 trials passed) |
| `inclusionai/ling-3.0-flash` | $0.0062         | $0.0014    | $0.0049     | None                         | Run 2: `sarcasm-crash` (2 of 3 trials passed) |

- Both task models think before they answer, and a thinking token is billed as output: 78% (GLM) and 91% (Ling) of the task-call output tokens in the recording are thinking tokens. The 36 judge calls cost 2.5 to 3.5 times the 36 task calls.
- The live comparison below uses the second November 2 run of each model. Only `invite-greyed` changes verdict. The paired interval uses cases, not independent trials, and includes zero.
- The `provider` field of each reply names who answered: six providers for GLM (OpenInference served the three trials of `invite-greyed`), DeepInfra for Ling, and Azure for the judge. Nothing pins a provider, so the comparison measures what OpenRouter routed. Pin one with `only` and `allow_fallbacks` ([provider routing](https://openrouter.ai/docs/guides/routing/provider-selection)).
- A replay miss fails `pnpm test`. A wrong recorded answer is a result, not a test failure. This example does not write `eval-results/` for the repository's PR comparison. See [History and reports](../../docs/guide.md#history-and-reports).

<!-- report:start compare-models-live -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify/z-ai-glm-5.3-flash/compare-classify.22dda106-96fa-4aae-a9d9-7a511a9088a0.jsonl and examples/compare-models/history/compare-classify/inclusionai-ling-3.0-flash/compare-classify.228174ab-dead-47ac-9b6a-153dab3347f0.jsonl. Do not edit it: change the history. -->

The output of `evalmany compare examples/compare-models/history/compare-classify/z-ai-glm-5.3-flash/compare-classify.22dda106-96fa-4aae-a9d9-7a511a9088a0.jsonl examples/compare-models/history/compare-classify/inclusionai-ling-3.0-flash/compare-classify.228174ab-dead-47ac-9b6a-153dab3347f0.jsonl --by= --format markdown --fail-on-regression`:

### evalmany compare

Total coverage: 12 of 12 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

- compare-classify: 12 of 12 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

1 eval compared; gate passed. Runs are paired by eval name. A change is head minus base, in percentage points (pp), with its 95% interval.

#### compare-classify

Coverage: 12 of 12 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).

Gate passed. The paired case interval can miss smaller regressions.

- Base: run 22dda106-96fa-4aae-a9d9-7a511a9088a0, started 2026-11-02 03:29 UTC
- Head: run 228174ab-dead-47ac-9b6a-153dab3347f0, started 2026-11-02 03:29 UTC
- Labels that differ: model z-ai/glm-5.3-flash → inclusionai/ling-3.0-flash

1 case changed outcome (outcome, passed / counted trials), gate failures first:

| Case          | Base       | Head       | Kind        |
| :------------ | :--------- | :--------- | :---------- |
| invite-greyed | fail (1/3) | pass (3/3) | improvement |

Paired mean case trial pass rate (equal case weights; 95% interval for new cases, not trial noise):

| Scope            |                        Base |                        Head |           Change (95% CI) |
| :--------------- | --------------------------: | --------------------------: | ------------------------: |
| All cases        | 94.4% (12 cases, 36 trials) | 97.2% (12 cases, 36 trials) |  +2.8 pp (-15.0 to +19.8) |
| Tag ambiguous    |   77.8% (3 cases, 9 trials) |  100.0% (3 cases, 9 trials) | +22.2 pp (-32.3 to +59.0) |
| Tag non-english  |  100.0% (2 cases, 6 trials) |  100.0% (2 cases, 6 trials) |   0.0 pp (-49.0 to +49.0) |
| Tag plain        |  100.0% (3 cases, 9 trials) |  100.0% (3 cases, 9 trials) |   0.0 pp (-39.2 to +39.2) |
| Tag sarcasm      |  100.0% (2 cases, 6 trials) |   83.3% (2 cases, 6 trials) | -16.7 pp (-59.3 to +42.7) |
| Tag two-problems |  100.0% (2 cases, 6 trials) |  100.0% (2 cases, 6 trials) |   0.0 pp (-49.0 to +49.0) |

Usage (head minus base):

| Name             |    Base |    Head |  Change |
| :--------------- | ------: | ------: | ------: |
| cost USD         | unknown | unknown | unknown |
| tokens cached    | unknown | unknown | unknown |
| tokens input     |   27332 |   27274 |     -58 |
| tokens output    |    4189 |    4254 |      65 |
| tokens reasoning | unknown | unknown | unknown |

<!-- report:end -->

## Routing

The `routing` set compares [`typesafe/jev-router`](https://openrouter.ai/typesafe/jev-router), a router model on OpenRouter that picks a model and a reasoning effort for each request, with `z-ai/glm-5.3-flash`. The models API lists the price of the router as `-1`: a request costs what the picked model costs. So `src/ask.ts` returns the answer, `completion.model` and `usage.cost`, and each trial stores the attachment `servedModel` and the metric `costUsd`. `evalmany report` shows the mean of `costUsd` but drops attachments, so the served model is only in the files of `history/routing/`. Ten questions in `questions.ts` have one exact answer each: `easy` is the category of a one-line ticket (5 cases, check `atLeast(1)`) and `hard` is a refund or a policy clause (5 cases, check `atLeast(0.8)`).

<!-- report:start compare-models-routing -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/routing. Do not edit it: change the history. -->

The output of `evalmany report examples/compare-models/history/routing --by model --format markdown`, without its `Source JSONL` lines:

### evalmany report

1 eval, 4 runs, from 2026-11-02 04:40 to 2026-11-02 04:42 UTC. Series by model.

#### routing

| Series              | prompt | Runs | Cases          |                    Case pass rate (95% CI) |                 Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :------------------ | :----- | ---: | :------------- | -----------------------------------------: | ---------------------------------------: | :---- | -----------: | ---------: | :--------------- |
| typesafe/jev-router | -      |    2 | 9 pass, 1 fail |   90.0% (59.6–98.2%) (10 cases, 30 trials) | 90.0% (74.4–96.5%) (10 cases, 30 trials) | `▇▇`  |            0 |      2.3 s | 2026-11-02 04:42 |
| z-ai/glm-5.3-flash  | -      |    2 | 10 pass        | 100.0% (72.2–100.0%) (10 cases, 30 trials) | 93.3% (78.7–98.2%) (10 cases, 30 trials) | `██`  |            0 |      1.6 s | 2026-11-02 04:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

| Series              | Metric means              |
| :------------------ | :------------------------ |
| typesafe/jev-router | costUsd: 0.0009284423333  |
| z-ai/glm-5.3-flash  | costUsd: 0.00007655463333 |

No flips since the previous completed run of each series.

<!-- report:end -->

The table pools both November 2 runs per model: 30 trials per tag, 60 in all. The report above shows each model's latest run. The router met both bars in both runs.

|                            | `typesafe/jev-router` | `z-ai/glm-5.3-flash` |
| -------------------------- | --------------------: | -------------------: |
| Hard trials passed         |              24 of 30 |             28 of 30 |
| Mean cost of an easy trial |             $0.000700 |            $0.000033 |
| Mean cost of a hard trial  |             $0.001157 |            $0.000120 |

- Pool the trials from both runs within each hard case before comparing cases. Router minus GLM is −13.3 pp (approximate 95% interval −46.2 to +27.1 pp; 5 paired cases, 30 trials per model). This is not a latest-run comparison, and the interval includes zero. The recorded costs, not list prices, put the router at about 21 times the baseline on an easy trial and 10 times on a hard trial.
- The router served `anthropic/claude-sonnet-5.5` in 24 of its 60 trials, `deepseek/deepseek-v4.1-flash-1017` in 12, `openai/gpt-6.1-sol` in 11, `moonshotai/kimi-k3.1-pro` in 6, `x-ai/grok-4.7` in 6 and `anthropic/claude-opus-5.5` in 1. Five of its six failed trials are one case, `clause-upgrade`: `anthropic/claude-sonnet-5.5` answered with an explanation, and `exact` fails that. The sample is 10 cases, the trials of one case are not independent, and the router picks other models over time.

## Record again

Follow the [replay repair rule](../../docs/guide.md#record-and-replay-model-replies). To refresh the published live sample on purpose:

1. Run `pnpm record` or `pnpm record --set routing` with `OPENROUTER_API_KEY` set. Each run replaces both cassettes of the set and adds history under `history/<set>/`. The published sample retains two live runs per model. `withoutStacks` removes local stack paths.
2. At the repository root, run `pnpm format` and, after `pnpm build`, `pnpm docs:reports`. To change which live pair the comparison shows, select its files in `scripts/reports.mjs`.
3. Update the cost table and routing observations only when their sources change. Review the diff before committing.

A recording of `compare-classify` makes 144 model calls (36 task calls and 36 judge calls per model), and OpenRouter billed $0.015 for the two cassettes together. A recording of `routing` makes 60 model calls (30 task calls per model): OpenRouter billed $0.029 for the two cassettes together, and $0.060 for the two recordings. A case that a model fails is a result: do not edit a cassette, and do not change the prompt to suit one model. OpenRouter can route a model to other providers the next time, and the router can pick other models.

## Files

| File                                            | Role                                                                                                                                                            |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/classify.ts`                               | One call: category and a one-sentence summary. For two categories, the first of `billing`, `account`, `bug`, `other` wins.                                      |
| `tickets.ts`                                    | 12 tickets. Tags: `plain`, `ambiguous`, `sarcasm`, `non-english`, `two-problems`.                                                                               |
| `classify.eval.ts`                              | Eval name `compare-classify`. `exact` on the category. `rubricJudge` (`anthropic/claude-haiku-5.5`) on every summary. 3 trials, `majority`, `earlyStop: false`. |
| `questions.ts`, `src/ask.ts`, `routing.eval.ts` | The `routing` questions, the call that records the served model and the price, and `exact` with the same trial policy.                                          |
| `compare-models.ts`, `scripts/compare.ts`       | The sets and `runEval`, four cases at a time. Labels: `model`, `env`. `--set` chooses the set.                                                                  |
| `openrouter.ts`                                 | One OpenRouter client per model, shared by the task and the judge. Modes: replay, live, record.                                                                 |
| `cassettes/<set>/`                              | Task replies and, for `compare-classify`, the judge replies.                                                                                                    |
| `history/<set>/<model>/`                        | Recorded runs. Labels `model` and `env=local`.                                                                                                                  |
| `compare-models.test.ts`                        | Replay outcomes for both sets, including the served model and the price on `routing`.                                                                           |

Keep eval names distinct across examples (the eval in [minimal](../minimal) is named `classify`): a report can read their files together.

Next: [support triage](../support-triage) puts the levels in one app.
