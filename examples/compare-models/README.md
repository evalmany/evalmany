# Example: compare models

Compare models on the same eval. Each comparison is called a set: `compare-classify` (the default) and `routing` (see Testing Jev, below).

`compare-classify` classifies support tickets with each of two models that cost about the same: `z-ai/glm-5.3-flash` and `inclusionai/ling-3.0-flash`. The prompt, the tickets, the checks and the trial policy are the same for both, so the model is the only thing that varies. A comparison is a measurement, not a gate: a ticket that one model gets wrong is a result. So the eval runs as a script, not as a Vitest suite that goes red.

- `src/classify.ts` is the production code: one model call that returns the category of a support ticket and a one-sentence summary. The prompt gives the rule for a ticket that fits more than one category: the first of `billing`, `account`, `bug` and `other` wins.
- `tickets.ts` is the dataset: 12 tickets, each with its expected category and a tag for its kind. `plain` tickets are easy. The others are hard on purpose, so that the models can differ: `ambiguous` (one problem that fits two categories), `sarcasm`, `non-english` (German and Japanese) and `two-problems`.
- `classify.eval.ts` is the eval definition, `classifyEval(client, model)`. Its name is `compare-classify`, because the eval of [`examples/minimal`](../minimal) is named `classify` and a report pairs runs by eval name. The `category` scorer is `exact`, because a category is a class. The `summary` scorer is a `rubricJudge` from `@trialkit/judge`: a second model (`anthropic/claude-haiku-5.5`) that reads the ticket and the summary. A definition scores every case with every scorer, so the judge grades every summary. A case runs 3 trials and passes when 2 pass (`verdict: 'majority'`). `earlyStop: false` makes every case run all its trials, so both models count the same trials.
- `compare-models.ts` lists the sets (`SETS`: an eval and its models) and runs the eval of a set for each of its models with `runEval`, four cases at a time. It labels each run with its `model` and `env`. `scripts/compare.ts` calls it and prints the result of each model. `--set <name>` chooses the set.
- `openrouter.ts` makes the OpenAI client for [OpenRouter](https://openrouter.ai) and decides where its HTTP calls go: to the network or to a cassette. A model has one client for its task and for the judge that grades it, so its cassette in `cassettes/<set>/` holds its task replies and, in `compare-classify`, the judge replies about them.
- `history/` holds the JSON Lines record of the recorded runs of each model of each set, in `history/<set>/<model>/`. Each run has the labels `model` and `env=local`.
- `compare-models.test.ts` is the only test file. See Why a script, and what the test checks, below.

The duplicate-suite check is per test file, not across saved histories. Keep eval names distinct across examples, because a report can read their files together.

## The models

OpenRouter's models API listed these prices on 2026-11-01, in US dollars for one million tokens. The list price of a model is the price of its cheapest endpoint (Relace for GLM, Novita for Ling). Neither endpoint lists `response_format` among its parameters, and neither answered a call in the recording. The providers that answered charge more:

| Model                        | List price, input / output | Providers that answered in the recording                            | Their prices, input / output |
| ---------------------------- | -------------------------- | ------------------------------------------------------------------- | ---------------------------- |
| `z-ai/glm-5.3-flash`         | $0.0285 / $0.0923          | Wafer, OpenInference, InferenceNet, Cohere, DeepInfra, DigitalOcean | $0.03–$0.15 / $0.16–$0.50    |
| `inclusionai/ling-3.0-flash` | $0.021 / $0.063            | DeepInfra                                                           | $0.06 / $0.18                |
| `anthropic/claude-haiku-5.5` | $0.10 / $0.50              | Azure                                                               | $0.10 / $0.50                |

Both task models think before they answer, and a thinking token is billed as an output token. Of the output tokens of the task calls in the recording, 78% (GLM) and 91% (Ling) are thinking tokens. So compare the cost per run, which is in the result below, and not the list price.

## Run it

| Command                                                                                                                            | What it does                                                                                                                                                                    | Cost                           |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `pnpm test`                                                                                                                        | Replay: the cassettes answer. No network and no key. The test checks that every case gets a verdict and that the outcomes equal those of the latest recorded run, for each set. | Nothing                        |
| `pnpm compare`                                                                                                                     | Replay as a script: prints the result of each model of the default set. The exit code is 1 only when a case gets no verdict.                                                    | Nothing                        |
| `pnpm compare --set routing`                                                                                                       | The same for the `routing` set. `--live` and `pnpm record` take `--set` too.                                                                                                    | Nothing                        |
| `pnpm compare --live`                                                                                                              | Live: the real models answer. Prints the result and keeps no record.                                                                                                            | About 1.3 cents (`routing`: 3) |
| `OPENROUTER_API_KEY=sk-or-... pnpm record`                                                                                         | Record: a live run that replaces both cassettes of the set and adds one run to each folder of `history/<set>/`.                                                                 | About 1.3 cents (`routing`: 3) |
| `pnpm report`                                                                                                                      | `trialkit report history --by model` writes `trialkit-report.html`. `pnpm report --format markdown` prints a table.                                                             | Nothing                        |
| `pnpm exec trialkit compare history/compare-classify/z-ai-glm-5.3-flash history/compare-classify/inclusionai-ling-3.0-flash --by=` | `trialkit compare` of the latest run of each model, case by case. `--by=` pairs runs by eval name, so each side needs the runs of one model.                                    | Nothing                        |

In PowerShell, set the variable first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`. The script runs TypeScript directly, so it needs Node.js 22.18 or later. The test needs 22.12 or later.

```text
$ pnpm compare
compare-classify [model=replay:z-ai/glm-5.3-flash, env=local]: 11 pass, 1 fail (run bfcaa22b-3310-404f-8a07-3a8015c37781)
  ✗ invite-greyed  fail  1 of 3 trials passed, needs 2; category: expected "account", got "bug"
compare-classify [model=replay:inclusionai/ling-3.0-flash, env=local]: 12 pass (run db9b6ffa-a92a-464a-8618-d4b54500b443)
```

The run ids change in each run. The label `replay:` keeps a replayed run apart from a real one in a report.

## Why a script, and what the test checks

A Vitest suite for each model (`describeEval`, or `evalSuite` for a definition) would fail when a case fails: right for a gate on the model that you ship, wrong for a comparison. So the comparison is a script with `runEval`, as the [guide](../../docs/guide.md) shows for a comparison of models.

`pnpm test` replays the cassettes through the same code as the script. For each set, it checks that every case gets a verdict (a case in `error` means that the cassette is stale: the prompt, a ticket, a question or the rubric changed, and the replay answers 404), and that the outcomes of each case and of each set check equal those of the latest run in `history/<set>/<model>/`. A wrong answer in the recording does not fail the test. Another test checks that every trial of `routing` recorded the model that served it and its price.

This example stays out of the PR gate (`.github/workflows/check.yml`): its test writes no `eval-results/` for the gate to compare.

## The result

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/compare-classify. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/compare-classify --by model --format markdown`:

### trialkit report

1 eval, 4 runs, from 2026-11-02 03:28 to 2026-11-02 03:29 UTC. Series by model.

#### compare-classify

| Series                     | prompt | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :------------------------- | :----- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| inclusionai/ling-3.0-flash | -      |    2 |    100.0% (75.8–100.0%) |       97.2% (85.8–99.5%) | `██`  |            0 | 2026-11-02 03:29 |
| z-ai/glm-5.3-flash         | -      |    2 |      91.7% (64.6–98.5%) |       94.4% (81.9–98.5%) | `▇█`  |            0 | 2026-11-02 03:29 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

**inclusionai/ling-3.0-flash usage** (series total of completed runs): Tokens in / out / cached / reasoning: 54563 / 8185 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**inclusionai/ling-3.0-flash metric means**: none.

- Run `77e054ea-7575-447e-a628-f477c92e722b`: Tokens in / out / cached / reasoning: 27289 / 3931 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `228174ab-dead-47ac-9b6a-153dab3347f0`: Tokens in / out / cached / reasoning: 27274 / 4254 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**z-ai/glm-5.3-flash usage** (series total of completed runs): Tokens in / out / cached / reasoning: 54673 / 8415 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**z-ai/glm-5.3-flash metric means**: none.

- Run `1fc4b72c-67ce-484a-a7b4-31271775362c`: Tokens in / out / cached / reasoning: 27341 / 4226 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `22dda106-96fa-4aae-a9d9-7a511a9088a0`: Tokens in / out / cached / reasoning: 27332 / 4189 / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

No flips since the previous completed run of each series.

<!-- report:end -->

The report has no cost. This table adds it, and the cases that did not pass. The cost is the sum of `usage.cost` of the replies in the cassette of the model (36 task replies and 36 judge replies). The cassette holds the second run.

| Model                        | Cost of the run | Task calls | Judge calls | Cases that failed            | Cases with trials that disagreed              |
| ---------------------------- | --------------- | ---------- | ----------- | ---------------------------- | --------------------------------------------- |
| `z-ai/glm-5.3-flash`         | $0.0067         | $0.0019    | $0.0048     | `invite-greyed` in both runs | Run 2: `invite-greyed` (1 of 3 trials passed) |
| `inclusionai/ling-3.0-flash` | $0.0062         | $0.0014    | $0.0049     | None                         | Run 2: `sarcasm-crash` (2 of 3 trials passed) |

How to read it:

- **No proven difference in the rates.** The 95% intervals of the two trial pass rates overlap (94.4% with 81.9–98.5%, and 97.2% with 85.8–99.5%), and so do those of the case pass rates. `trialkit compare` says the same: the trial pass rate is 2.8 points higher for Ling, with a 95% interval from −9.3 to +15.6 points. With 36 trials, the interval of a trial pass rate is 14 to 17 points wide.
- **One ticket is a lead.** The models differ on `invite-greyed`, and only there. The rule of the prompt gives `account`: the ticket is about team members and the plan, and it is also a broken button. In the two runs, GLM answered `bug` in 5 of 6 trials, and Ling answered `account` in 6 of 6. Two earlier recordings of this eval (made with a Vitest suite for each model, and not kept here) gave `bug` in 6 of 6 trials of GLM. The ticket was not picked blind: before the first recording I tried 26 tickets on both models, 10 of the 12 tickets here are among them, and `invite-greyed` stayed in after GLM answered `bug` once in three trials. A lead is not a proof. Read the replies, and add tickets of that kind.
- **A provider is not a model.** OpenRouter picks a provider for each request. In the cassette, OpenInference answered the three trials of `invite-greyed` for GLM (`bug`, `bug`, `account`), and it answered that ticket in the two earlier recordings too. Nothing here pins a provider, so the comparison measures what OpenRouter routed. To compare the models alone, pin one provider with the `provider` field of the request: `only` and `allow_fallbacks` in [provider routing](https://openrouter.ai/docs/guides/routing/provider-selection).
- **The judge costs more than the task.** The 36 judge calls cost 2.5 to 3.5 times as much as the 36 task calls, because a judge call has a prompt about four times as long: the rubric, the ticket and the summary. The judge is also a source of failures: in run 2 it failed one summary of Ling, because the summary added the word "recent" before "update".

## Testing Jev

[`typesafe/jev-router`](https://openrouter.ai/typesafe/jev-router) (Jev) is a router: it picks the model and the reasoning effort for each request. The models API lists no price for it (`-1`): a request costs what the model that Jev picked costs. A router promises to be cheap on easy requests and to lose no quality on hard ones. The `routing` eval tests both, with `z-ai/glm-5.3-flash` as the baseline.

- `questions.ts` has 10 questions with one exact answer each. `easy` questions ask the category of a one-line ticket. `hard` questions ask the refund for three invoice lines under a rule with a trap (a line that began in the middle of the period, a currency, a credit), or the clause of a short policy that decides, when a date has to be counted. I wrote them all before any model answered one.
- `src/ask.ts` is the production code: one model call that returns the answer, the model that served the request (`completion.model`) and its price (`usage.cost`). `routing.eval.ts` scores each answer with `exact`: no judge. It has the trial policy of `compare-classify`. Each trial records the served model (the attachment `servedModel`) and the price (the metric `costUsd`).
- The set checks are the bars, and I set them before the first recording. `easy` needs all 5 easy cases (`atLeast(1)`). `hard` needs at least 4 of the 5 hard cases (`atLeast(0.8)`). A bar is a result of one run, not a gate. "Cheap on easy requests" is a reading of the cost tables below, because a `rate` check counts passes only: Jev must cost less for an easy trial than for a hard trial.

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

The report shows the latest run of each model, and it has no price and no served model. The tables after it read those from the same files (the metric `costUsd` and the attachment `servedModel` of each trial) and pool the two runs of a model, so each row counts 30 trials.

<!-- report:start compare-models-routing -->

<!-- Written by pnpm docs:reports from examples/compare-models/history/routing. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history/routing --by model --format markdown`:

### trialkit report

1 eval, 4 runs, from 2026-11-02 04:40 to 2026-11-02 04:42 UTC. Series by model.

#### routing

| Series              | prompt | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :------------------ | :----- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| typesafe/jev-router | -      |    2 |      90.0% (59.6–98.2%) |       90.0% (74.4–96.5%) | `▇▇`  |            0 | 2026-11-02 04:42 |
| z-ai/glm-5.3-flash  | -      |    2 |    100.0% (72.2–100.0%) |       93.3% (78.7–98.2%) | `██`  |            0 | 2026-11-02 04:42 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

**typesafe/jev-router usage** (series total of completed runs): Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**typesafe/jev-router metric means**: costUsd: 0.0009284423333.

- Run `c1fd9ee0-26e5-47b9-b0b7-a3d482c454bb`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `e6510e32-6e14-4556-9b3f-a090e42a655e`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**z-ai/glm-5.3-flash usage** (series total of completed runs): Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

**z-ai/glm-5.3-flash metric means**: costUsd: 0.00007655463333.

- Run `172b1821-1e76-43a0-81fe-90be27286b01`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.
- Run `a1d65af4-5763-40ca-a1ce-322e7462cee2`: Tokens in / out / cached / reasoning: unknown / unknown / unknown / unknown; cost (USD): unknown; judge share: unknown tokens, unknown cost.

No flips since the previous completed run of each series.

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

Jev met both bars in both runs, and the test does not show that it pays off. Both models passed 30 of 30 easy trials. On hard trials Jev passed 24 of 30 and the baseline 28 of 30: a difference of −13.3 points with a 95% interval from −31.3 to +4.7, so the data do not prove a loss. Five of the six failed trials of Jev are one case. In `clause-upgrade` Jev picked Sonnet 5.5 for all 6 trials, and in 5 of them it wrote the right clause, 4.3, after an explanation, where the question asked for the number only. `exact` fails that. The sixth failed trial is a wrong answer: DeepSeek V4.1 Flash gave 3160 for 3060 in `refund-credit`. The two failed trials of the baseline were wrong answers too (4.3 for 4.4 in `clause-month-days`, and 9000 for 4000 in `refund-added-line`). On cost, an easy trial cost Jev less than a hard trial ($0.000700 against $0.001157), as I set before recording. But Jev cost 21 times the baseline on easy trials and 10 times on hard trials, and the easy case `invoice` cost more than the average hard trial: in the cassette, Grok 4.7 billed 1,371 input tokens for it. A router pays off when a cheap model fails the hard requests, and this baseline failed 2 of 30 hard trials. The sample is small: 10 cases, and the trials of one case are not independent, so the intervals are too narrow. Jev also picks other models over time. This is what it did on 2026-11-02 (UTC).

## Record again

A replay answers only the exact request that was recorded. A change to the prompt, the schema, a ticket, a question, the rubric, the judge or a model makes a new request, and `pnpm test` fails with a case in `error` (`404 No recording matches POST …`). Then:

1. Run `pnpm record` (or `pnpm record --set routing`) with `OPENROUTER_API_KEY` set. A recording replaces both cassettes of the set and adds one run to each folder of `history/<set>/`. The history has no error stacks: `withoutStacks` in `compare-models.ts` drops them, because their frames name the folders of your machine. Record twice to have two runs of each model, as here: both runs are in `history/<set>/`, and the cassettes hold the second. When the eval changed, delete the old runs first, so that a report does not mix two evals.
2. Run `pnpm format` and `pnpm docs:reports` in the repository root (`pnpm build` first). `saveCassette` writes short arrays on many lines, and the formatter puts them on one line. `docs:reports` writes the reports above again.
3. Update the tables of costs and flaky cases by hand, read the diff, and commit.

A recording is one sample, and OpenRouter can route a model to other providers the next time. Jev can pick other models, too. A case that a model fails is a result of the comparison. Do not edit a cassette, do not mark the case as expected to fail, and do not tune the prompt to one model: a change of the prompt changes the question for both.

A recording of `compare-classify` makes 144 model calls (for each model, 36 task calls and 36 judge calls). OpenRouter billed $0.013 for the two cassettes together (`usage.cost` of each reply). A recording of `routing` makes 60 model calls (30 task calls for each model). OpenRouter billed $0.029 for the two cassettes together, and $0.060 for the two recordings.

Next: [`examples/support-triage`](../support-triage) combines unit tests, a component eval, a black-box eval of an HTTP service, a calibrated judge, recorded replies for CI, and a history of runs.
