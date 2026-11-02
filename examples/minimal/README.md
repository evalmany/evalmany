# Example: minimal

This example teaches one thing: an eval as tests, with exact checks and a judge.

- `src/classify.ts` is the production code: one model call that returns the category of a support ticket and a one-sentence summary. It takes the OpenAI client as an argument, so an eval can give it a client that replays.
- `classify.eval.test.ts` is the eval. It is a normal Vitest file. `describeEval` makes each `it` one case, and the body of an `it` runs as up to three trials (`trials: 3`). A case passes when most of its trials pass (`verdict: 'majority'`).
  - Three cases check the category with `expect`, because a category is a class. One of them has the tag `regression`.
  - Two cases grade the summary with a judge, because a summary is free text. `score(summary, output)` runs a `rubricJudge` from `@trialkit/judge`: a second model call that reads the ticket and the summary, and decides whether the summary meets the rubric.
- `openrouter.ts` makes the OpenAI client for [OpenRouter](https://openrouter.ai) and decides where its HTTP calls go: to the cassette, or to the network. The app step and the judge use this one client.
- `cassette.json` holds the replies of the models in one real run: the task model (`z-ai/glm-5.3-flash`) and the judge model (`anthropic/claude-haiku-5.5`).
- `vitest.config.ts` turns on the verbose reporter, and makes `pnpm record` set `TRIALKIT_RECORD` in every shell.

## Run it

| Command                                                  | What it does                                                                                              | Cost           |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | -------------- |
| `pnpm test`                                              | Replay: `cassette.json` answers each model call. No network and no key. The SDK and `classify` still run. | Nothing        |
| `TRIALKIT_LIVE=1 OPENROUTER_API_KEY=sk-or-... pnpm test` | Live: the same eval calls the real models.                                                                | Under one cent |
| `OPENROUTER_API_KEY=sk-or-... pnpm record`               | Record: a live run that also replaces `cassette.json`.                                                    | About 0.1 cent |
| `pnpm report`                                            | Reads `eval-results/` and writes `trialkit-report.html`. `pnpm report --format markdown` prints a table.  | Nothing        |

In PowerShell, set the variables first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`.

## What the output shows

Each case is one Vitest test, named by the case id, so `pnpm test -t crash` runs one case. The verbose reporter prints the trial counts under the test:

```text
 ✓ classify.eval.test.ts > classify > double-charge

   ❯ trials
     ↳ 2/2 trials passed
```

- `trials: 3` is the most trials that count. A case ends as soon as its verdict is certain, so a steady case shows `2/2`: two passes already decide a majority of three. A case that passed 2 trials of 3 shows `2/3`, so you can tell it from a steady case.
- A case that fails shows its counts and the verdict, for example `0/2 trials passed, needs 2`, and the failed assertion of each trial. A trial in which `classify` threw on a reply that is not a classification also fails, with the message of the error as its reason. A trial that ends in `error` (a timeout, an HTTP error status such as a 503, a 404 from the replay) is counted apart: `1 error`. An error never counts as a fail.
- The suite has no `reporters` option, so it writes one file for each run, `eval-results/classify.<run id>.jsonl`, and Git ignores that folder. A file records every trial with its scores. A judge score has the template (`rubric@1`), a hash of the system prompt that the judge got, and the judge model, so a report can tell when verdicts stop being comparable.
- The `model` label of a run is `z-ai/glm-5.3-flash`, or `replay:z-ai/glm-5.3-flash` for a replay. `pnpm report` shows them as two series, so a replay never mixes with a real run.

## Record again

A replay answers only the exact request that was recorded. A change to the prompt, the schema, a ticket, the rubric or a model makes a new request, and `pnpm test` fails: the trial ends in `error` with `404 No recording matches POST …`. Then:

1. Run `pnpm record` with `OPENROUTER_API_KEY` set. A recording replaces the whole file, so record all the cases in one run (do not use `-t`).
2. Format the new file. `saveCassette` writes short arrays on many lines, and this repository's formatter (`pnpm format` in the root) puts them on one line.
3. Read the diff of `cassette.json`, and commit it.

A recording is one sample of the models. When a case fails in a recording, that is a result: fix the prompt in `src/classify.ts` and record again. Do not edit the cassette, and do not mark the case as expected to fail.

The recording in this repository made 14 model calls: 10 for the task (5 cases, 2 trials each) and 4 for the judge (2 cases, 2 trials each). They used 3,827 input tokens and 2,615 output tokens, and OpenRouter billed $0.0013 (the `usage.cost` of each reply in `cassette.json`). A failing trial adds calls, because a case runs at most three trials.

Models: [`examples/compare-models`](../compare-models) runs one eval on two similarly priced models, and its report and `trialkit compare` show how they differ.

Next: [`examples/support-triage`](../support-triage) shows everything together: unit tests, a component eval on three models, a black-box eval of an HTTP service, a calibrated judge, recorded replies for CI, and a history of runs.
