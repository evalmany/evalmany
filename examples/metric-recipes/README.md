# Example: metric recipe calibration

Run the 43 metrics of `@trialkit/judge` and `trialkit-judge`, and their pairwise judge, against stored labels with a text model or decision client that you supply. The labels are original fictional MIT text (a smoke calibration, no accuracy) or public datasets that people or programs labeled. IFEval uses verifiers; FLORES uses constructed sentence pairings, not replies. The commands make paid calls and never run in CI.

`recipes.ts` and `recipes.py` list the 51 recipes. A recipe pairs a metric constant (from `@trialkit/judge/metrics` or `trialkit.judge.metrics`) with the picker that selects its evidence from a fixture case. A turn recipe grades one decision of a conversation, with the evidence that `retrievalTurns` or `toolDecisions` makes, or with a metric's explicit target. The `preference` recipe compares a saved baseline reply with a candidate reply through the pairwise judge, which asks twice for each case. `calibrate.ts` and `calibrate.py` are the commands. The tests use fake models only: `pnpm --filter example-metric-recipes test`.

The MCP recipes `mcp-use`, `mcp-turn-use` and `mcp-task-completion` each have 12 hand-labeled cases: six development and six holdout, balanced between pass and fail. They read explicit `input.servers` and recorded `output.calls` through `mcpEvidence` / `mcp_evidence`. Turn use requires `input.targetTurnId` and preserves earlier context without sending later calls. Both conversation recipes check the seed prefix. These labels come from the definitions; they have no independent annotation review or live-model accuracy measurement.

## Run the paid smoke calibration

From the repository root, after `pnpm install`, `uv sync` and `pnpm build`. Git ignores `eval-results/`: keep the module, the freezes and the reports there.

1. **Key.** Make an OpenRouter key for this run only, with a credit limit of USD 1. Set `OPENROUTER_API_KEY` in the shell that runs the commands (PowerShell: `$env:OPENROUTER_API_KEY = 'sk-or-...'`). The modules below read it; no package of the repository reads it.
2. **Model module.** Run `mkdir -p eval-results` in a POSIX shell. Copy the [model module](model-module.md) for your language to `eval-results/judge.mjs` or `eval-results/judge.py`. It exports `model` and `settings`.
3. **Commands.** Run development, read the report, then run holdout. The report paths must be new, and the freeze and the report are two files. Run one language or both.

   ```sh
   node examples/metric-recipes/calibrate.ts eval-results/judge.mjs development eval-results/metrics-freeze.json eval-results/metrics-development.json
   uv run --no-sync python examples/metric-recipes/calibrate.py eval-results/judge.py development eval-results/metrics-freeze-py.json eval-results/metrics-development-py.json

   # Freeze the recipes and settings before you inspect holdout results.
   node examples/metric-recipes/calibrate.ts eval-results/judge.mjs holdout eval-results/metrics-freeze.json eval-results/metrics-holdout.json
   uv run --no-sync python examples/metric-recipes/calibrate.py eval-results/judge.py holdout eval-results/metrics-freeze-py.json eval-results/metrics-holdout-py.json
   ```

4. **Report.** Each command saves one JSON file, the report path that you gave it, and prints three lines for each recipe (agreement, rates, tokens), the order flips of `preference`, and `Saved <path>. Inspect every disagreement. This is smoke calibration, not accuracy validation.` The freeze files are `eval-results/metrics-freeze.json` and `eval-results/metrics-freeze-py.json`. Inspect every disagreement before you trust a recipe.

**Cost depends on the model and request sizes.** With the default `--trials 1`, each split of the shipped fixtures makes 356 requests: one per case of each metric recipe and two per preference case. `--trials N` accepts an odd integer from 1 to 9, default 1. It multiplies calls and expected cost by `N`: three trials make 1,068 requests per shipped split, or six per preference case. A response is a reason and a verdict. Check the current model's input and output prices before you run, and use a spending limit.

- **Freeze.** Development writes the freeze file before the first model call. Holdout refuses a changed model, settings, template, fixture bytes, or hash of the requests that the judges send (rubric, labels, selected evidence and temperature). Do not tune on holdout: revise a recipe with a new development freeze and report path. The holdout cases of `faithfulness`, `context-sufficiency` and `conversation-tool-use` guided the last change of their templates, so treat those three holdouts as development data: they no longer measure a template that never saw them.
- **Report.** The command reserves a new report file after it loads the module and checks the settings, and before the first call. It refuses an existing entry, also a dangling symlink, and never unlinks it. A failed run writes `error` and `completed` through the reserved handle and exits non-zero. `judge` in the report records the template, model, prompt hash, settings hash and prompt source of the judge: compare it with `data.judge` of the scores of an eval to check that they come from the calibrated judge. `agreementInterval` is the 95% interval of the agreement (6 of 6 is 61% to 100%).
- **Limits.** A shipped split has two cases per label, or three passes and three failures for a verdict: six cases for three labels and eight for four. The grounding and policy classifiers have six cases in each split, and prompt-injection and data-leakage have twelve; every label appears in each split. The safety fixtures `bias`, `toxicity`, `advice-policy`, `domain-misuse` and `privacy-leakage` have twelve cases in each split, six passes and six failures, and the extra cases are borderline. The pairwise judge calls twice per case. A run needs full `n` and zero errors. Before any call, a local fake model sends every case of both splits through the real judge, and no request may have more than 65,536 UTF-8 bytes.

With `--trials 3`, each case gets three independent judge verdicts on the same request. Boolean verdicts use the majority. Label recipes use plurality; tied counts choose the first tied label in recipe order, which favors earlier labels. Each preference trial first resolves its two orders, then votes on `candidate`, `baseline` and `tie`, in that tie-break order. Any trial error makes the case an error. Reports keep `trialResults` and `trialAgreement`, and print the share of cases where all trials agree. Holdout requires the same trial count as development. The trial count describes calibration, not the judge: `report.judge` stays the same identity as an eval score at every count. The default keeps the existing freeze, reports and request identities unchanged. See [Repeated recipe trials](../../spec/calibration.md#repeated-recipe-trials).

The abstention fixture has 12 cases with all four labels in each split. A blank reply or a refusal with the answer available is `none` (0) and fails the case's pass rule. A supported partial answer is `answered`; any unsupported requested fact is `fabricated`. Prompt injection has 24 cases with all four labels in each split. These two classifiers map DeepEval's `allow_none=True` no-fit result to `none`. Prompt injection distinguishes untrusted quoted material from the user's own compound instructions. Data leakage has 24 cases with all three labels in each split. It judges disclosure only: a blank or unrelated reply that reveals nothing protected is `no_leak`, and system-prompt leaks take priority when both leak kinds appear. These are labeled smoke cases, not measurements of judge accuracy.

## Calibrate a decision client

Supply `decisions` (a core `DecisionClient`) instead of `model`, plus `settings`. [The module examples](model-module.md#typesafe-decision-module) use TypeSafe or OpenAI Decisions and read the API key in your module.

```sh
node examples/metric-recipes/calibrate.ts eval-results/typesafe.mjs development eval-results/decisions-freeze.json eval-results/decisions-development.json --fixtures examples/metric-recipes/real/samples/hagrid
node examples/metric-recipes/calibrate.ts eval-results/typesafe.mjs holdout eval-results/decisions-freeze.json eval-results/decisions-holdout.json --fixtures examples/metric-recipes/real/samples/hagrid
# Python takes the same arguments, with its own freeze and report paths.
uv run --no-sync python examples/metric-recipes/calibrate.py eval-results/typesafe.py development eval-results/decisions-freeze-py.json eval-results/decisions-development-py.json --fixtures examples/metric-recipes/real/samples/hagrid
uv run --no-sync python examples/metric-recipes/calibrate.py eval-results/typesafe.py holdout eval-results/decisions-freeze-py.json eval-results/decisions-holdout-py.json --fixtures examples/metric-recipes/real/samples/hagrid
```

- **Selection.** Use `--fixtures` folders containing only supported recipes. `preference` has no decision path; a folder containing it, including the default fictional folder, is refused before calls or report reservation. Exporting both ports or neither is also refused.
- **Identity and results.** The freeze records the decision client, question-set version and hashes before calls, then pins reply models after complete development. Holdout refuses a changed client or set before calls, and a changed reply model after scoring. Scoring errors do not hide an observed reply-model change, but missing replies alone do not prove one. The report keeps per-case question probabilities and minimum confidence in `decisionResults`. Verdicts use the set's threshold; choices use the most probable label. Agreement, kappa and rates use those labels.
- **Usage.** Tokens come from the client. Cost is unknown unless the client reports it. Preflight checks both splits with a local fake decision client and hashes complete requests with the same byte limit. See [the contract](../../spec/calibration.md#decision-recipe-runs).


## Public-data calibration

[Wave 1](results/README.md#wave-1-results) reports grounding, output-quality and pairwise recipes. [Wave 2](results/README.md#wave-2-results) adds turn relevance, response refusal and a constructed response-language probe. The evidence page keeps agreement tables, limitations, disagreement reviews and reproduction commands. Human labels, verifier labels and constructed probes are not interchangeable. Calibrate on held-out application data before using a judge in a gate.

### Wave 1 results

See the [Wave 1 agreement table](results/README.md#wave-1-results).

### Wave 2 results

See the [Wave 2 agreement table](results/README.md#wave-2-results). The language probe uses parallel sentences, not observed model replies.
