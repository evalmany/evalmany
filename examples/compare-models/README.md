# Example: compare models

This example teaches one thing: compare models on the same eval.

One eval classifies 12 support tickets with each of two models that cost about the same: `z-ai/glm-5.3-flash` and `inclusionai/ling-3.0-flash`. The prompt, the tickets, the checks and the trial policy are the same for both, so the model is the only thing that varies. A comparison is a measurement, not a gate: a ticket that one model gets wrong is a result. So the eval runs as a script, not as a Vitest suite that goes red.

- `src/classify.ts` is the production code: one model call that returns the category of a support ticket and a one-sentence summary. The prompt gives the rule for a ticket that fits more than one category: the first of `billing`, `account`, `bug` and `other` wins.
- `tickets.ts` is the dataset: 12 tickets, each with its expected category and a tag for its kind. 3 are `plain`. 9 are hard on purpose, so that the models can differ: 3 `ambiguous` (one problem that fits two categories), 2 `sarcasm`, 2 `non-english` (German and Japanese) and 2 `two-problems`.
- `classify.eval.ts` is the eval definition, `classifyEval(client, model)`. The `category` scorer is `exact`, because a category is a class. The `summary` scorer is a `rubricJudge` from `@trialkit/judge`: a second model (`anthropic/claude-haiku-5.5`) that reads the ticket and the summary. A definition scores every case with every scorer, so the judge grades all 12 summaries. A case runs 3 trials and passes when 2 pass (`verdict: 'majority'`). `earlyStop: false` makes every case run all 3 trials, so both models count the same 36 trials.
- `compare-models.ts` runs the definition for each model with `runEval`, four cases at a time, and labels each run with its `model` and `env`. `scripts/compare.ts` calls it and prints the result of each model.
- `openrouter.ts` makes the OpenAI client for [OpenRouter](https://openrouter.ai) and decides where its HTTP calls go: to the network or to a cassette. A model has one client for its task and for the judge that grades it, so its cassette in `cassettes/` holds its task replies and the judge replies about them.
- `history/` holds the JSON Lines record of two recorded runs of each model, in one folder for each model. Each run has the labels `model` and `env=local`.
- `compare-models.test.ts` is the only test. See Why a script, below.

## The models

OpenRouter's models API listed these prices on 2026-11-01, in US dollars for one million tokens. The list price of a model is the price of its cheapest endpoint (Relace for GLM, Novita for Ling). Neither endpoint lists `response_format` among its parameters, and neither answered a call in the recording. The providers that answered charge more:

| Model                        | List price, input / output | Providers that answered in the recording                            | Their prices, input / output |
| ---------------------------- | -------------------------- | ------------------------------------------------------------------- | ---------------------------- |
| `z-ai/glm-5.3-flash`         | $0.0285 / $0.0923          | Wafer, OpenInference, InferenceNet, Cohere, DeepInfra, DigitalOcean | $0.03–$0.15 / $0.16–$0.50    |
| `inclusionai/ling-3.0-flash` | $0.021 / $0.063            | DeepInfra                                                           | $0.06 / $0.18                |
| `anthropic/claude-haiku-5.5` | $0.10 / $0.50              | Azure                                                               | $0.10 / $0.50                |

Both task models think before they answer, and a thinking token is billed as an output token. Of the output tokens of the task calls in the recording, 78% (GLM) and 91% (Ling) are thinking tokens. So compare the cost per run, which is in the result below, and not the list price.

## Run it

| Command                                                                                          | What it does                                                                                                                                                      | Cost            |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `pnpm test`                                                                                      | Replay: the cassettes answer. No network and no key. The test checks that every case gets a verdict and that the outcomes equal those of the latest recorded run. | Nothing         |
| `pnpm compare`                                                                                   | Replay as a script: prints the result of each model. The exit code is 1 only when a case gets no verdict.                                                         | Nothing         |
| `pnpm compare --live`                                                                            | Live: the real models answer. Prints the result and keeps no record.                                                                                              | About 1.3 cents |
| `OPENROUTER_API_KEY=sk-or-... pnpm record`                                                       | Record: a live run that replaces both cassettes and adds one run to each folder of `history/`.                                                                    | About 1.3 cents |
| `pnpm report`                                                                                    | `trialkit report history --by model` writes `trialkit-report.html`. `pnpm report --format markdown` prints a table.                                               | Nothing         |
| `pnpm exec trialkit compare history/z-ai-glm-5.3-flash history/inclusionai-ling-3.0-flash --by=` | `trialkit compare` of the latest run of each model, case by case. `--by=` pairs runs by eval name, so each side needs the runs of one model.                      | Nothing         |

In PowerShell, set the variable first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`. The script runs TypeScript directly, so it needs Node.js 22.18 or later. The test needs 22.12 or later.

```text
$ pnpm compare
classify [model=replay:z-ai/glm-5.3-flash, env=local]: 11 pass, 1 fail (run bfcaa22b-3310-404f-8a07-3a8015c37781)
  ✗ invite-greyed  fail  1 of 3 trials passed, needs 2; category: expected "account", got "bug"
classify [model=replay:inclusionai/ling-3.0-flash, env=local]: 12 pass (run db9b6ffa-a92a-464a-8618-d4b54500b443)
```

The run ids change in each run. The label `replay:` keeps a replayed run apart from a real one in a report.

## Why a script, and one test

A Vitest suite for each model (`describeEval`, or `evalSuite` for a definition) fails when a case fails. That is right for a gate on the model that you ship. It is wrong for a comparison: a ticket that one model gets wrong is the result, and it must not turn `pnpm test` red. So the comparison is a script with `runEval`, as the [guide](../../docs/guide.md) shows for a comparison of models.

`pnpm test` runs one test. It replays the cassettes through the same code as the script, and it checks two things. Every case gets a verdict: a case in `error` means that the cassette is stale, because the prompt, a ticket or the rubric changed and the replay answers 404. And the outcomes of each case equal those of the latest run in `history/`. A wrong answer in the recording does not fail the test.

## The result

The report below comes from the four runs in `history/`. `pnpm docs:reports` (in the repository root) writes it from them. Do not edit it by hand.

<!-- report:start compare-models -->

<!-- Written by pnpm docs:reports from examples/compare-models/history. Do not edit it: change the history. -->

The output of `trialkit report examples/compare-models/history --by model --format markdown`:

### trialkit report

1 eval, 4 runs, from 2026-11-02 03:28 to 2026-11-02 03:29 UTC. Series by model.

#### classify

| Series                     | prompt | Runs | Case pass rate (95% CI) | Trial pass rate (95% CI) | Trend | Error trials | Latest run (UTC) |
| :------------------------- | :----- | ---: | ----------------------: | -----------------------: | :---- | -----------: | :--------------- |
| inclusionai/ling-3.0-flash | -      |    2 |    100.0% (75.8–100.0%) |       97.2% (85.8–99.5%) | `██`  |            0 | 2026-11-02 03:29 |
| z-ai/glm-5.3-flash         | -      |    2 |      91.7% (64.6–98.5%) |       94.4% (81.9–98.5%) | `▇█`  |            0 | 2026-11-02 03:29 |

_Trend: the trial pass rate of each completed run in the window, oldest first, on a fixed scale from ▁ 0% to █ 100%, so rows compare._

No flips since the previous completed run of each series.

<!-- report:end -->

The report has no cost. This table has it, and the cases that did not pass. The cost is the sum of `usage.cost` of the replies in the cassette of the model: 36 task replies and 36 judge replies. The cassette holds the second run.

| Model                        | Cost of the run | Task calls | Judge calls | Cases that failed            | Cases with trials that disagreed              |
| ---------------------------- | --------------- | ---------- | ----------- | ---------------------------- | --------------------------------------------- |
| `z-ai/glm-5.3-flash`         | $0.0067         | $0.0019    | $0.0048     | `invite-greyed` in both runs | Run 2: `invite-greyed` (1 of 3 trials passed) |
| `inclusionai/ling-3.0-flash` | $0.0062         | $0.0014    | $0.0049     | None                         | Run 2: `sarcasm-crash` (2 of 3 trials passed) |

How to read it:

- **No proven difference in the rates.** The 95% intervals of the two trial pass rates overlap (94.4% with 81.9–98.5%, and 97.2% with 85.8–99.5%), and so do those of the case pass rates. Overlapping intervals mean that the data do not prove a difference. `trialkit compare` says the same: the trial pass rate is 2.8 points higher for Ling, with a 95% interval from −9.3 to +15.6 points. With 36 trials, the interval of a trial pass rate is 14 to 17 points wide.
- **One ticket is a lead.** The models differ on `invite-greyed`, and only there. The rule of the prompt gives `account`: the ticket is about team members and the plan, and it is also a broken button. In the two runs, GLM answered `bug` in 5 of 6 trials, and Ling answered `account` in 6 of 6. Two earlier recordings of this eval (made with a Vitest suite for each model, and not kept here) gave `bug` in 6 of 6 trials of GLM. The ticket was not picked blind: before the first recording I tried 26 tickets on both models, 10 of the 12 tickets here are among them, and `invite-greyed` stayed in after GLM answered `bug` once in three trials. A lead is not a proof. Read the replies, and add tickets of that kind.
- **A provider is not a model.** OpenRouter picks a provider for each request. In the cassette, OpenInference answered the three trials of `invite-greyed` for GLM (`bug`, `bug`, `account`), and it answered that ticket in the two earlier recordings too. Nothing here pins a provider, so the comparison measures what OpenRouter routed. To compare the models alone, pin one provider with the `provider` field of the request: `only` and `allow_fallbacks` in [provider routing](https://openrouter.ai/docs/guides/routing/provider-selection).
- **The judge costs more than the task.** The 36 judge calls cost 2.5 to 3.5 times as much as the 36 task calls, because a judge call has a prompt about four times as long: the rubric, the ticket and the summary. The judge is also a source of failures: in run 2 it failed one summary of Ling, because the summary added the word "recent" before "update".

## Record again

A replay answers only the exact request that was recorded. A change to the prompt, the schema, a ticket, the rubric, the judge or a model makes a new request, and `pnpm test` fails with a case in `error` (`404 No recording matches POST …`). Then:

1. Run `pnpm record` with `OPENROUTER_API_KEY` set. A recording replaces both cassettes and adds one run to each folder of `history/`. Record twice to have two runs of each model, as here: both runs are in `history/`, and the cassettes hold the second. When the eval changed, delete the old runs first, so that a report does not mix two evals.
2. Run `pnpm format` and `pnpm docs:reports` in the repository root (`pnpm build` first). `saveCassette` writes short arrays on many lines, and the formatter puts them on one line. `docs:reports` writes the report above again.
3. Update the table of costs and flaky cases by hand, read the diff, and commit.

A recording is one sample, and OpenRouter can route a model to other providers the next time. A case that a model fails is a result of the comparison. Do not edit a cassette, do not mark the case as expected to fail, and do not tune the prompt to one model: a change of the prompt changes the question for both.

The recording in this repository made 144 model calls: for each model, 36 task calls (12 tickets, 3 trials) and 36 judge calls. OpenRouter billed $0.013 for the two cassettes together (`usage.cost` of each reply).

Next: [`examples/support-triage`](../support-triage) shows everything together: unit tests, a component eval on three models, a black-box eval of an HTTP service, a calibrated judge, recorded replies for CI, and a history of runs.
