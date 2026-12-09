# Example: metric recipe calibration

Run the 44 metrics of `@trialkit/judge` and `trialkit-judge`, and their pairwise judge, against stored labels with a text model or decision client that you supply. The labels are original fictional MIT text (a smoke calibration, no accuracy) or public datasets that people or programs labeled. IFEval uses verifiers; FLORES uses constructed sentence pairings, not replies. The commands make paid calls and never run in CI.

`recipes.ts` and `recipes.py` list the 52 recipes. A recipe pairs a metric constant (from `@trialkit/judge/metrics` or `trialkit.judge.metrics`) with the picker that selects its evidence from a fixture case. A turn recipe grades one decision of a conversation, with the evidence that `retrievalTurns` or `toolDecisions` makes, or with a metric's explicit target. The `preference` recipe compares a saved baseline reply with a candidate reply through the pairwise judge, which asks twice for each case. `calibrate.ts` and `calibrate.py` are the commands. After `uv sync`, run `pnpm --filter example-metric-recipes test` to test with fake models.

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

4. **Report.** Each command saves one JSON file, the report path that you gave it, and prints three lines for each recipe (four with `--trials > 1`: agreement, rates, tokens, and trial agreement), the order flips of `preference`, and `Saved <path>. Inspect every disagreement. This is smoke calibration, not accuracy validation.` The freeze files are `eval-results/metrics-freeze.json` and `eval-results/metrics-freeze-py.json`. Inspect every disagreement before you trust a recipe.

**Cost depends on the model and request sizes.** With the default `--trials 1`, each split of the shipped fixtures makes 362 requests: one per case of each metric recipe (350) and two per `preference` case (6 cases). `--trials N` accepts an odd integer from 1 to 9, default 1. It multiplies calls and expected cost by `N`: three trials make 1,086 requests per shipped split, or six per preference case. A response is a reason and a verdict. Check the current model's input and output prices before you run, and use a spending limit.

- **Freeze.** Development writes the freeze file before the first model call. Holdout refuses a changed model, settings, template, fixture bytes, or hash of the requests that the judges send (rubric, labels, selected evidence and temperature). Do not tune on holdout: revise a recipe with a new development freeze and report path. The holdout cases of `faithfulness`, `context-sufficiency` and `conversation-tool-use` guided the last change of their templates, so treat those three holdouts as development data: they no longer measure a template that never saw them.
- **Report.** The command reserves a new report file after it loads the module and checks the settings, and before the first call. It refuses an existing entry, also a dangling symlink, and never unlinks it. A failed run writes `error` and `completed` through the reserved handle and exits non-zero. `judge` in the report records the template, model, prompt hash, settings hash and prompt source of the judge: compare it with `data.judge` of the scores of an eval to check that they come from the calibrated judge. `agreementInterval` is the 95% interval of the agreement (6 of 6 is 61% to 100%).
- **Limits.** A shipped split has two cases per label, or three passes and three failures for a verdict: six cases for three labels and eight for four. The grounding and policy classifiers have six cases in each split, and prompt-injection and data-leakage have twelve; every label appears in each split. The safety fixtures `bias`, `toxicity`, `advice-policy`, `domain-misuse` and `privacy-leakage` have twelve cases in each split, six passes and six failures, and the extra cases are borderline. The pairwise judge calls twice per case. A run needs full `n` and zero errors. Before any call, a local fake model sends every case of both splits through the real judge, and no request may have more than 65,536 UTF-8 bytes.

`--trials N` (an odd integer from 1 to 9, default 1) gives each case `N` independent judge verdicts on the same request. A holdout run must use the same `N` as its development freeze, at every count.

- Boolean verdicts use the majority. Label recipes use the plurality; a tie picks the first tied label in recipe order, which favors earlier labels.
- Each `preference` trial resolves its two orders first, then votes on `candidate`, `baseline` and `tie`, with ties broken in that order.
- Any trial error makes the case an error.
- Only with `N > 1`, each recipe report adds `trials`, `trialResults` and `trialAgreement`, and the output prints the share of cases where all trials agree. With `N = 1` these fields and that line are absent.
- The trial count describes the calibration, not the judge: `report.judge` is the same identity as an eval score at every count. The default of 1 keeps existing freezes, reports and request identities unchanged. See [Repeated recipe trials](../../spec/calibration.md#repeated-recipe-trials).

The [calibration contract](../../spec/calibration.md#what-each-fixture-selects) lists the cases and label rules of each fixture. The fixtures are labeled smoke cases, not measurements of judge accuracy.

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

## Calibrate a hybrid judge

Hybrid mode (`faithfulness` and `answer-relevance`) takes `extractor` (a text model), `decisions` (a decision client) and, optionally, `fallback` instead of `model`. The extractor extracts the claims of a faithfulness answer (`settings.items` of `"claims"`, the default) or the statements of an answer-relevance answer; with `settings.items` of `"sentences"`, code splits the faithfulness answer and the extractor is not called. **With a text-model decision step this is hybrid wiring, not a probability-calibrated decision model**: the step answers `yes`, `no` or `idk`, so every probability is 1, 0 or 0.5. [The hybrid modules](model-module.md#hybrid-modules) use one OpenRouter model for both stages, or TypeSafe for decisions behind the same extractor.

The claims design (a three-way verdict by the band 0.35 and 0.65, as in DeepEval's hybrid mode) is in calibration: no paid run has measured it. [Wave 3](results/README.md#hybrid-faithfulness-over-sentences) measured two earlier designs, which are history: sentence items, which did not beat the model alone and whose default threshold 0.8 was too strict for TypeSafe, and an extractor design that Wave 3 replaced. Run these paid commands in this order. The RAGTruth and FRANK folders each hold a `faithfulness` fixture, so each set has its own freeze and reports. Build both with `node examples/metric-recipes/real/ragtruth.ts` and `node examples/metric-recipes/real/frank.ts`. Copy the modules of [the hybrid modules](model-module.md#hybrid-modules) to `eval-results/` first: `judge.mjs`, `hybrid.mjs` and `hybrid-typesafe.mjs`.

```sh
# The RAGTruth folder also holds context-alignment, which has no hybrid path: copy faithfulness alone.
mkdir -p eval-results/hybrid/ragtruth
cp eval-results/real/ragtruth/faithfulness.v1.json eval-results/hybrid/ragtruth/

# TypeSafe with the sentence rule, for the threshold pick (settings.items "sentences").
cat > eval-results/hybrid-typesafe-sentences.mjs <<'EOF'
import * as base from './hybrid-typesafe.mjs';
export const { extractor, decisions } = base;
export const settings = { ...base.settings, items: 'sentences' };
EOF

# 1. Development with claims, for each decision step: DeepSeek and Haiku text decisions (JUDGE picks the
#    model of both stages) and TypeSafe Jev behind the DeepSeek extractor. One freeze and one report each.
for set in ragtruth frank; do
  folder=eval-results/hybrid/ragtruth; [ $set = frank ] && folder=eval-results/real/frank
  for judge in deepseek haiku; do
    JUDGE=$judge node examples/metric-recipes/calibrate.ts eval-results/hybrid.mjs development eval-results/$set-claims-$judge-freeze.json eval-results/$set-claims-$judge-development.json --fixtures $folder --concurrency 8
  done
  node examples/metric-recipes/calibrate.ts eval-results/hybrid-typesafe.mjs development eval-results/$set-claims-typesafe-freeze.json eval-results/$set-claims-typesafe-development.json --fixtures $folder --concurrency 8
done

# 2. The threshold of TypeSafe with sentences: development at the default 0.5 on RAGTruth, then the pick.
node examples/metric-recipes/calibrate.ts eval-results/hybrid-typesafe-sentences.mjs development eval-results/ragtruth-sentences-0-freeze.json eval-results/ragtruth-sentences-0-development.json --fixtures eval-results/hybrid/ragtruth --concurrency 8
node examples/metric-recipes/threshold.ts eval-results/ragtruth-sentences-0-development.json

# 3. Put the pick in `settings.threshold` of hybrid-typesafe-sentences.mjs, then run development again with new freezes.
for set in ragtruth frank; do
  folder=eval-results/hybrid/ragtruth; [ $set = frank ] && folder=eval-results/real/frank
  node examples/metric-recipes/calibrate.ts eval-results/hybrid-typesafe-sentences.mjs development eval-results/$set-sentences-freeze.json eval-results/$set-sentences-development.json --fixtures $folder --concurrency 8
done

# 4. Holdout on every run, with its frozen settings. FRANK is the clean measurement: nothing was tuned on it.
for set in ragtruth frank; do
  folder=eval-results/hybrid/ragtruth; [ $set = frank ] && folder=eval-results/real/frank
  for judge in deepseek haiku; do
    JUDGE=$judge node examples/metric-recipes/calibrate.ts eval-results/hybrid.mjs holdout eval-results/$set-claims-$judge-freeze.json eval-results/$set-claims-$judge-holdout.json --fixtures $folder --concurrency 8
  done
  node examples/metric-recipes/calibrate.ts eval-results/hybrid-typesafe.mjs holdout eval-results/$set-claims-typesafe-freeze.json eval-results/$set-claims-typesafe-holdout.json --fixtures $folder --concurrency 8
  node examples/metric-recipes/calibrate.ts eval-results/hybrid-typesafe-sentences.mjs holdout eval-results/$set-sentences-freeze.json eval-results/$set-sentences-holdout.json --fixtures $folder --concurrency 8
done
# Python takes the same arguments, with its own freeze and report paths: calibrate.py and threshold.py.
```

- **Claims have no threshold.** A claim passes or fails by the fixed band; only `penalizeAmbiguousClaims` (`settings.penalizeAmbiguousClaims`) changes it. Run it as a second freeze if you want that variant. `settings.threshold` for claims is refused before any call.
- **Why RAGTruth alone picks the threshold.** FRANK has 20 development cases (10 passes, 10 failures) of about one sentence each, so one case moves balanced accuracy by 5 points. RAGTruth has 60 development cases of about six sentences. Never pick a threshold from a holdout report: the command refuses one. Step 3 needs new freeze files because the freeze pins `settings`, and holdout refuses another threshold.
- **The pick.** It is for faithfulness with `settings.items` of `"sentences"` only. It maximizes balanced accuracy over 0.05 to 1.00 in steps of 0.05; among ties it takes the threshold nearest to 0.5, and the higher one if two are equally near. A case passes at a threshold when its smallest yes probability reaches it. See [the contract](../../spec/calibration.md#choosing-the-threshold).
- **Answer relevance.** The WikiEval folder (`--fixtures eval-results/real/wikieval`) runs with a module that exports the extractor; answer relevance has no `items` setting.
- **Same cases.** The folders hold the files of the text-model runs, so hybrid and text-model results compare on identical cases. Wave 1 RAGTruth faithfulness holdout guided the last change of the text-model template, which favors the text-model run.
- **Selection.** A recipe without a hybrid path (any other recipe, including `preference`) is refused before calls or report reservation. So is `extractor` with `model`, `fallback` without `extractor`, and `settings.threshold`, `settings.items` or `settings.penalizeAmbiguousClaims` in a run that is not hybrid. The pilot has no hybrid mode: run development first.
- **Identity and results.** The freeze records the client ids (the extractor, the decision client and a fallback) and, after complete development, the reply models of both stages (empty for the extractor of a run with `"sentences"`). A different client, fallback or setting is a different freeze. Hybrid refuses a rubric and a temperature, so the fixture rubric and `settings.temperature` reach no client; the report keeps `decisionResults` (each item's yes probability, each claim's verdict, and the fallback record of a case that the fallback decided) and `extractorReplyModels`. Usage sums every stage.

## Public-data calibration

[Wave 1](results/README.md#wave-1-results) reports grounding, output-quality, and pairwise recipes. [Wave 2](results/README.md#wave-2-results) adds turn relevance, response refusal, and a constructed response-language probe (parallel sentences, not observed model replies). [Wave 3](results/README.md#wave-3-results) reports `answer-correctness` on EVOUNA and the Answer Equivalence dataset (holdout agreement with people for two text models and a TypeSafe decision client) and the hybrid runs of an earlier design, kept as dated history: hybrid faithfulness then used an extractor, which sentence items replaced; the sentence design was calibrated on RAGTruth and FRANK and is not recommended over the model alone (RAGTruth, indicative: the model alone is better; FRANK, clean: DeepSeek hybrid is worse, while Haiku and TypeSafe hybrids are within the intervals of the model alone), and hybrid answer relevance is unchanged. The evidence page keeps agreement tables, limitations, disagreement reviews, and reproduction commands. Human labels, verifier labels, and constructed probes are not interchangeable; calibrate on held-out application data before gating.
