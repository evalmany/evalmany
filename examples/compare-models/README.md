# Example: compare models

Copy this when you compare models on one eval and a wrong answer should stay in the record as a result. Two sets: `compare-classify` (the default) and `routing` ([Testing Jev](#testing-jev)).

Run these in this directory. Node.js 22.23.4 or later. In PowerShell, set the key first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`.

| Command                                                                                                                            | What it does                                                                                                                                 | Cost                           |
| ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `pnpm test`                                                                                                                        | Replay. Every case gets a verdict, and the outcomes equal the latest run in `history/<set>/<model>/`. A wrong answer does not fail the test. | Nothing                        |
| `pnpm compare`                                                                                                                     | Replay of `compare-classify`. Prints each model. Exit code 1 only when a case gets no verdict.                                               | Nothing                        |
| `pnpm compare --set routing`                                                                                                       | The same for `routing`. `--live` and `pnpm record` take `--set` too.                                                                         | Nothing                        |
| `pnpm compare --live`                                                                                                              | Live models. Prints the result and keeps no record.                                                                                          | About 1.3 cents (`routing`: 3) |
| `OPENROUTER_API_KEY=sk-or-... pnpm record`                                                                                         | Live run. Replaces both cassettes of the set and adds one run under `history/<set>/`.                                                        | About 1.3 cents (`routing`: 3) |
| `pnpm report`                                                                                                                      | `trialkit report history --by model` writes `trialkit-report.html`. `--format markdown` prints a table.                                      | Nothing                        |
| `pnpm exec trialkit compare history/compare-classify/z-ai-glm-5.3-flash history/compare-classify/inclusionai-ling-3.0-flash --by=` | Latest run of each model, case by case. `--by=` pairs by eval name, so each directory holds one model.                                       | Nothing                        |

```text
$ pnpm compare
compare-classify [model=replay:z-ai/glm-5.3-flash, env=local]: 11 pass, 1 fail (run bfcaa22b-3310-404f-8a07-3a8015c37781)
  ✗ invite-greyed  fail  1 of 3 trials passed, needs 2; category: expected "account", got "bug"
compare-classify [model=replay:inclusionai/ling-3.0-flash, env=local]: 12 pass (run db9b6ffa-a92a-464a-8618-d4b54500b443)
```

The run ids change in each run. The label `replay:` keeps a replayed run apart from a real one.

## The models

OpenRouter's models API listed these prices on 2026-11-01, in US dollars for one million tokens. The list price is the cheapest endpoint (Relace for GLM, Novita for Ling). Neither endpoint lists `response_format`, and neither answered a call in the recording. The providers that answered charge more. Both task models think before they answer, and a thinking token is billed as output. Of the task-call output tokens in the recording, 78% (GLM) and 91% (Ling) are thinking tokens. Compare the cost per run below, which is the sum of `usage.cost` in the cassette of the second run (36 task replies and 36 judge replies).

| Model                        | List price, input / output | Providers that answered in the recording                            | Their prices, input / output |
| ---------------------------- | -------------------------- | ------------------------------------------------------------------- | ---------------------------- |
| `z-ai/glm-5.3-flash`         | $0.0285 / $0.0923          | Wafer, OpenInference, InferenceNet, Cohere, DeepInfra, DigitalOcean | $0.03–$0.15 / $0.16–$0.50    |
| `inclusionai/ling-3.0-flash` | $0.021 / $0.063            | DeepInfra                                                           | $0.06 / $0.18                |
| `anthropic/claude-haiku-5.5` | $0.10 / $0.50              | Azure                                                               | $0.10 / $0.50                |

## The result

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/compare-classify --by model --format markdown`:

### trialkit report

1 eval, 4 runs, from 2026-11-02 03:28 to 2026-11-02 03:29 UTC. Series by model.

#### compare-classify

| Series                     | prompt | Runs | Cases           | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :------------------------- | :----- | ---: | :-------------- | ----------------------: | -----------------------: | :---- | -----------: | ---------: | :--------------- |
| inclusionai/ling-3.0-flash | -      |    2 | 12 pass         |    100.0% (75.8–100.0%) |       97.2% (85.8–99.5%) | `██`  |            0 |      5.1 s | 2026-11-02 03:29 |
| z-ai/glm-5.3-flash         | -      |    2 | 11 pass, 1 fail |      91.7% (64.6–98.5%) |       94.4% (81.9–98.5%) | `▇█`  |            0 |      2.7 s | 2026-11-02 03:29 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

| Series                     | Tokens in | Tokens out |
| :------------------------- | --------: | ---------: |
| inclusionai/ling-3.0-flash |     54563 |       8185 |
| z-ai/glm-5.3-flash         |     54673 |       8415 |

No flips since the previous completed run of each series.

Source JSONL for run 77e054ea-7575-447e-a628-f477c92e722b: examples/compare-models/history/compare-classify/inclusionai-ling-3.0-flash/compare-classify.77e054ea-7575-447e-a628-f477c92e722b.jsonl

Source JSONL for run 228174ab-dead-47ac-9b6a-153dab3347f0: examples/compare-models/history/compare-classify/inclusionai-ling-3.0-flash/compare-classify.228174ab-dead-47ac-9b6a-153dab3347f0.jsonl

Source JSONL for run 1fc4b72c-67ce-484a-a7b4-31271775362c: examples/compare-models/history/compare-classify/z-ai-glm-5.3-flash/compare-classify.1fc4b72c-67ce-484a-a7b4-31271775362c.jsonl

Source JSONL for run 22dda106-96fa-4aae-a9d9-7a511a9088a0: examples/compare-models/history/compare-classify/z-ai-glm-5.3-flash/compare-classify.22dda106-96fa-4aae-a9d9-7a511a9088a0.jsonl

<!-- report:end -->

The report has no cost. This table adds it, from the cassette, and the cases that did not pass.

| Model                        | Cost of the run | Task calls | Judge calls | Cases that failed            | Cases with trials that disagreed              |
| ---------------------------- | --------------- | ---------- | ----------- | ---------------------------- | --------------------------------------------- |
| `z-ai/glm-5.3-flash`         | $0.0067         | $0.0019    | $0.0048     | `invite-greyed` in both runs | Run 2: `invite-greyed` (1 of 3 trials passed) |
| `inclusionai/ling-3.0-flash` | $0.0062         | $0.0014    | $0.0049     | None                         | Run 2: `sarcasm-crash` (2 of 3 trials passed) |

- The 95% intervals of the trial pass rates overlap (94.4%, 81.9–98.5%, and 97.2%, 85.8–99.5%), and so do the case pass rates. `trialkit compare` reports Ling 2.8 points higher, 95% interval −9.3 to +15.6, on 36 trials (an interval about 14 to 17 points wide). The models differ on `invite-greyed` only: the prompt rule is `account`; GLM answered `bug` in 5 of 6 trials and Ling answered `account` in 6 of 6. In the cassette, OpenInference served GLM's three trials of that ticket. Nothing pins a provider, so the comparison measures what OpenRouter routed. Pin one provider with `only` and `allow_fallbacks` ([provider routing](https://openrouter.ai/docs/guides/routing/provider-selection)). In run 2 the judge failed one Ling summary for adding the word "recent".
- The 36 judge calls cost 2.5 to 3.5 times the 36 task calls. The judge prompt holds the rubric, the ticket, and the summary.
- A case in `error` (a stale cassette answers 404) fails `pnpm test`. A wrong recorded answer leaves the test green. The example writes no `eval-results/` and stays out of [check.yml](../../.github/workflows/check.yml). The comparison is a script, the shape in the [guide](../../docs/guide.md).

## Testing Jev

[`typesafe/jev-router`](https://openrouter.ai/typesafe/jev-router) picks a model and a reasoning effort per request. The models API lists no price (`-1`): the request costs what the picked model costs. `routing` compares it with `z-ai/glm-5.3-flash`. Ten questions in `questions.ts` have one exact answer each. `easy` is the category of a one-line ticket (5 cases, check `atLeast(1)`). `hard` is a refund or a policy clause (5 cases, check `atLeast(0.8)`). `src/ask.ts` returns the answer, `completion.model`, and `usage.cost`. Each trial stores the attachment `servedModel` and the metric `costUsd`. The bars and "an easy trial costs less than a hard trial" were set before the first recording. A `rate` check counts passes only, so the cost claim is the tables below.

```text
$ pnpm compare --set routing
routing [model=replay:typesafe/jev-router, env=local]: 9 pass, 1 fail (run d63a8722-5503-4812-ae0e-d07e430d35d7)
  ✗ clause-upgrade  fail  0 of 3 trials passed, needs 2; answer: expected "4.3", got "Yearly plan began 20 January; 15 February is 26 days later, which is within 30 days, so a full refund applies under 4.3.\n\n**4.3**"
  ✓ check "easy"  pass  5/5 cases passed (100.0%, 95% CI 56.6%–100.0%); needs ≥ 100.0%
  ✓ check "hard"  pass  4/5 cases passed (80.0%, 95% CI 37.6%–96.4%); needs ≥ 80.0%
routing [model=replay:z-ai/glm-5.3-flash, env=local]: 10 pass (run 7bff5baf-f3d1-4ed5-a1f1-e276adc114eb)
  ✓ check "easy"  pass  5/5 cases passed (100.0%, 95% CI 56.6%–100.0%); needs ≥ 100.0%
  ✓ check "hard"  pass  5/5 cases passed (100.0%, 95% CI 56.6%–100.0%); needs ≥ 80.0%
```

The report shows the latest run of each model and has no price and no served model. The tables pool both runs (30 trials per row) from the metric `costUsd` and the attachment `servedModel`.

<!-- report:start compare-models-routing -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/routing. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/routing --by model --format markdown`:

### trialkit report

1 eval, 4 runs, from 2026-11-02 04:40 to 2026-11-02 04:42 UTC. Series by model.

#### routing

| Series              | prompt | Runs | Cases          | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Mean trial | Latest run (UTC) |
| :------------------ | :----- | ---: | :------------- | ----------------------: | -----------------------: | :---- | -----------: | ---------: | :--------------- |
| typesafe/jev-router | -      |    2 | 9 pass, 1 fail |      90.0% (59.6–98.2%) |       90.0% (74.4–96.5%) | `▇▇`  |            0 |      2.3 s | 2026-11-02 04:42 |
| z-ai/glm-5.3-flash  | -      |    2 | 10 pass        |    100.0% (72.2–100.0%) |       93.3% (78.7–98.2%) | `██`  |            0 |      1.6 s | 2026-11-02 04:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

| Series              | Metric means              |
| :------------------ | :------------------------ |
| typesafe/jev-router | costUsd: 0.0009284423333  |
| z-ai/glm-5.3-flash  | costUsd: 0.00007655463333 |

No flips since the previous completed run of each series.

Source JSONL for run c1fd9ee0-26e5-47b9-b0b7-a3d482c454bb: examples/compare-models/history/routing/typesafe-jev-router/routing.c1fd9ee0-26e5-47b9-b0b7-a3d482c454bb.jsonl

Source JSONL for run e6510e32-6e14-4556-9b3f-a090e42a655e: examples/compare-models/history/routing/typesafe-jev-router/routing.e6510e32-6e14-4556-9b3f-a090e42a655e.jsonl

Source JSONL for run 172b1821-1e76-43a0-81fe-90be27286b01: examples/compare-models/history/routing/z-ai-glm-5.3-flash/routing.172b1821-1e76-43a0-81fe-90be27286b01.jsonl

Source JSONL for run a1d65af4-5763-40ca-a1ce-322e7462cee2: examples/compare-models/history/routing/z-ai-glm-5.3-flash/routing.a1d65af4-5763-40ca-a1ce-322e7462cee2.jsonl

<!-- report:end -->

Easy tickets:

| Model                 | Trials passed (95% CI)         | Mean cost per trial | Served models (trials)                                                                                                                   |
| --------------------- | ------------------------------ | ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `typesafe/jev-router` | 30 of 30, 100.0% (88.6–100.0%) | $0.000700           | `anthropic/claude-sonnet-5.5` 12, `moonshotai/kimi-k3.1-pro` 6, `x-ai/grok-4.7` 6, `openai/gpt-6.1-sol` 5, `anthropic/claude-opus-5.5` 1 |
| `z-ai/glm-5.3-flash`  | 30 of 30, 100.0% (88.6–100.0%) | $0.000033           | `z-ai/glm-5.3-flash` 30                                                                                                                  |

Hard questions:

| Model                 | Trials passed (95% CI)       | Mean cost per trial | Served models (trials)                                                                           |
| --------------------- | ---------------------------- | ------------------- | ------------------------------------------------------------------------------------------------ |
| `typesafe/jev-router` | 24 of 30, 80.0% (62.7–90.5%) | $0.001157           | `anthropic/claude-sonnet-5.5` 12, `deepseek/deepseek-v4.1-flash-1017` 12, `openai/gpt-6.1-sol` 6 |
| `z-ai/glm-5.3-flash`  | 28 of 30, 93.3% (78.7–98.2%) | $0.000120           | `z-ai/glm-5.3-flash` 30                                                                          |

Jev met both bars in both runs. On hard trials the difference is −13.3 points, 95% interval −31.3 to +4.7. An easy trial cost Jev less than a hard trial ($0.000700 against $0.001157). Jev cost 21 times the baseline on easy trials and 10 times on hard trials. The easy case `invoice` cost more than the average hard trial: Grok 4.7 billed 1,371 input tokens for it. Five of Jev's six failed trials are `clause-upgrade`: Sonnet 5.5 wrote clause 4.3 after an explanation, and `exact` fails that. The sixth is `refund-credit`: DeepSeek V4.1 Flash gave 3160 for 3060. The baseline missed `clause-month-days` (4.3 for 4.4) and `refund-added-line` (9000 for 4000). The sample is 10 cases, the trials of one case are not independent, and Jev picks other models over time. This is the routing on 2026-11-02 (UTC).

## Record again

A changed prompt, schema, ticket, question, rubric, judge, or model gets `404 No recording matches POST …`, and `pnpm test` fails with a case in `error`.

1. Run `pnpm record` or `pnpm record --set routing` with `OPENROUTER_API_KEY` set. That replaces both cassettes of the set and adds one run to each folder of `history/<set>/`. `withoutStacks` in `compare-models.ts` drops error stacks, because their frames name the folders of the machine. Record twice, as here: both runs are in `history/<set>/`, and the cassettes hold the second run. When the eval changed, delete the old runs first.
2. Run `pnpm format` and `pnpm docs:reports` at the repository root (`pnpm build` first). `saveCassette` wraps short arrays; the formatter puts them on one line. `docs:reports` rewrites the report blocks above.
3. Update the price table, the cost table, and the served-model tables by hand. Read the diff and commit it.

A recording of `compare-classify` makes 144 model calls (36 task calls and 36 judge calls per model). OpenRouter billed $0.013 for the two cassettes together. A recording of `routing` makes 60 model calls (30 task calls per model). OpenRouter billed $0.029 for the two cassettes together, and $0.060 for the two recordings. A case that a model fails is a result. Do not edit a cassette, and do not change the prompt to suit one model. OpenRouter can route a model to other providers the next time. Jev can pick other models.

## Files

| File                                            | Role                                                                                                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/classify.ts`                               | One call: category and a one-sentence summary. For two categories, the first of `billing`, `account`, `bug`, `other` wins.                                                                                              |
| `tickets.ts`                                    | 12 tickets. Tags: `plain`, `ambiguous`, `sarcasm`, `non-english`, `two-problems`.                                                                                                                                       |
| `classify.eval.ts`                              | Eval name `compare-classify` (the eval in [minimal](../minimal) is named `classify`). `exact` on the category. `rubricJudge` (`anthropic/claude-haiku-5.5`) on every summary. 3 trials, `majority`, `earlyStop: false`. |
| `questions.ts`, `src/ask.ts`, `routing.eval.ts` | The `routing` questions, the call that records the served model and the price, and `exact` with the same trial policy.                                                                                                  |
| `compare-models.ts`, `scripts/compare.ts`       | The sets and `runEval`, four cases at a time. Labels: `model`, `env`. `--set` chooses the set. `pnpm compare` runs `compare-classify`.                                                                                  |
| `openrouter.ts`                                 | One OpenRouter client per model, shared by the task and the judge. Modes: replay, live, record.                                                                                                                         |
| `cassettes/<set>/`                              | Task replies and, for `compare-classify`, the judge replies.                                                                                                                                                            |
| `history/<set>/<model>/`                        | Recorded runs. Labels `model` and `env=local`.                                                                                                                                                                          |
| `compare-models.test.ts`                        | Replay outcomes for both sets, including the served model and the price on `routing`.                                                                                                                                   |

Keep eval names distinct across examples. A report can read their files together, and the duplicate-suite check does not cross saved histories.

Next: [support triage](../support-triage) puts the levels in one app.
