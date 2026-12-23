# Example: minimal

Run a small Vitest eval with the app's SDK. A deterministic scorer checks the ticket category and a rubric judge checks the summary. The saved replies let you run both offline.

Run `pnpm install && pnpm build` once at the repository root: the example imports the built packages. Then run these in `examples/minimal` (Node.js 22.23.4 or later). In PowerShell, set the key first: `$env:OPENROUTER_API_KEY = 'sk-or-...'`.

| Command                                                       | What it does                                                                                     | Cost                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------- |
| `node ../../scripts/run-offline.mjs "pnpm test"`              | Replay only. A live setting, a credential, a dotenv file, or a Node preload cannot call a model. | Nothing               |
| `TRIALKIT_LIVE=1 OPENROUTER_API_KEY=sk-or-... pnpm test`      | The same eval calls the real models.                                                             | Under one cent        |
| `TRIALKIT_RECORD=auto OPENROUTER_API_KEY=sk-or-... pnpm test` | Replay known calls and save missing replies to `cassette.json` on close.                         | New calls only        |
| `OPENROUTER_API_KEY=sk-or-... pnpm record`                    | Refresh replies for every request in this run.                                                   | Every call, every run |
| `pnpm report`                                                 | Reads `eval-results/` and writes `trialkit-report.html`. `--format markdown` prints a table.     | Nothing               |

`node ../../scripts/run-offline.mjs "pnpm test" -t crash` runs the case `crash`. The verbose reporter prints:

```text
 ✓ classify.eval.test.ts > classify > crash 14ms

   ❯ trials
     ↳ 2/2 trials passed
```

- `trials: 3` with `verdict: 'majority'`: a case stops when the verdict is sure, so a steady pass prints `2/2`. `2/3` means one trial failed. A failed case prints counts such as `0/2 trials passed, needs 2`. A trial in `error` (timeout, HTTP error status, replay 404) prints apart, for example `1 error`, and is not a fail. A reply that is not a classification fails the trial.
- The suite sets no `reporters`, so each run writes `eval-results/classify.<run id>.jsonl` (Git ignores the folder). A judge score records its template (`rubric@1`), the hash of its system prompt and the judge model. The `model` label is `z-ai/glm-5.3-flash`, with `replay:` for offline runs or `auto:` for runs that may mix saved and real replies.
- The committed recording holds 14 model calls (10 task, 4 judge): 4,035 input tokens, 2,650 output tokens and $0.0014 reported by OpenRouter. Follow the [replay repair rule](../../docs/guide.md#record-and-replay-model-replies). `pnpm record -t crash` refreshes the selected requests and keeps the rest. To remove stale requests, set the old cassette aside and record all cases without `-t`. Review the new file; do not edit model replies to change a verdict.
- `openrouter.ts` reads `TRIALKIT_LIVE` and `TRIALKIT_RECORD`, not trialkit. The eval that `trialkit init` writes uses the same `TRIALKIT_RECORD` settings.

## Files

| File                    | Role                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/classify.ts`       | The production call: category and a one-sentence summary. Takes the OpenAI client.                                                          |
| `classify.eval.test.ts` | The eval. `expect` checks the category (`crash` is tagged `regression`). `score` runs `rubricJudge` on the summary.                         |
| `openrouter.ts`         | One client for the task (`z-ai/glm-5.3-flash`) and the judge (`anthropic/claude-haiku-5.5`). Replay, live, add missing replies, or refresh. |
| `cassette.json`         | The replies of one real run.                                                                                                                |
| `vitest.config.ts`      | The verbose reporter. `pnpm record` is `vitest run --mode record`, which sets `TRIALKIT_RECORD` on Windows too.                             |

Next: [pytest](../quickstart-pytest), [replay](../replay), [history and PR gates](../history), [black-box HTTP](../blackbox), [compare models](../compare-models), [support triage](../support-triage).
