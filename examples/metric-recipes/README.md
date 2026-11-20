# Example: metric recipe calibration

Run the 25 metrics of `@trialkit/judge` and `trialkit-judge`, and their pairwise judge, against stored labels with a model that you supply. The labels are original fictional MIT text (a smoke calibration, no accuracy) or public datasets that people labeled, except IFEval, whose verifiers label it (a measurement). The commands make paid model calls and never run in CI.

`recipes.ts` and `recipes.py` list the 33 recipes. A recipe pairs a metric constant (from `@trialkit/judge/metrics` or `trialkit.judge.metrics`) with the picker that selects its evidence from a fixture case. A turn recipe grades one decision of a conversation, with the evidence that `retrievalTurns` or `toolDecisions` makes. The `preference` recipe compares a saved baseline reply with a candidate reply through the pairwise judge, which asks twice for each case. `calibrate.ts` and `calibrate.py` are the commands. The tests use fake models only: `pnpm --filter example-metric-recipes test`.

## Run the paid smoke calibration

From the repository root, after `pnpm install`, `uv sync` and `pnpm build`. Git ignores `eval-results/`: keep the module, the freezes and the reports there.

1. **Key.** Make an OpenRouter key for this run only, with a credit limit of USD 1. Set `OPENROUTER_API_KEY` in the shell that runs the commands (PowerShell: `$env:OPENROUTER_API_KEY = 'sk-or-...'`). The modules below read it; no package of the repository reads it.
2. **Model module.** Copy [the module](#the-model-module) to `eval-results/judge.mjs` and `eval-results/judge.py`. It exports `model` and `settings`.
3. **Commands.** Run development, read the report, then run holdout. The report paths must be new. Run one language or both.

   ```sh
   mkdir eval-results
   node examples/metric-recipes/calibrate.ts eval-results/judge.mjs development eval-results/metrics-freeze.json eval-results/metrics-development.json
   uv run --no-sync python examples/metric-recipes/calibrate.py eval-results/judge.py development eval-results/metrics-freeze-py.json eval-results/metrics-development-py.json

   # Freeze the recipes and settings before you inspect holdout results.
   node examples/metric-recipes/calibrate.ts eval-results/judge.mjs holdout eval-results/metrics-freeze.json eval-results/metrics-holdout.json
   uv run --no-sync python examples/metric-recipes/calibrate.py eval-results/judge.py holdout eval-results/metrics-freeze-py.json eval-results/metrics-holdout-py.json
   ```

4. **Report.** Each command saves one JSON file, the report path that you gave it, and prints three lines for each recipe (agreement, rates, tokens), the order flips of `preference`, and `Saved <path>. Inspect every disagreement. This is smoke calibration, not accuracy validation.` The freeze files are `eval-results/metrics-freeze.json` and `eval-results/metrics-freeze-py.json`. Inspect every disagreement before you trust a recipe.

**Cost depends on the model and request sizes.** Each split of the shipped fixtures makes 206 requests: one per case of each metric recipe and two per preference case. A response is a reason and a verdict. Check the current model's input and output prices before you run, and use a spending limit.

- **Freeze.** Development writes the freeze file before the first model call. Holdout refuses a changed model, settings, template, fixture bytes, or hash of the requests that the judges send (rubric, labels, selected evidence and temperature). Do not tune on holdout: revise a recipe with a new development freeze and report path. The holdout cases of `faithfulness`, `context-sufficiency` and `conversation-tool-use` guided the last change of their templates, so treat those three holdouts as development data: they no longer measure a template that never saw them.
- **Report.** The command reserves a new report file after it loads the module and checks the settings, and before the first call. It refuses an existing entry, also a dangling symlink, and never unlinks it. A failed run writes `error` and `completed` through the reserved handle and exits non-zero. `judge` in the report records the template, model, prompt hash, settings hash and prompt source of the judge: compare it with `data.judge` of the scores of an eval to check that they come from the calibrated judge. `agreementInterval` is the 95% interval of the agreement (6 of 6 is 61% to 100%).
- **Limits.** A shipped split has two cases per label, or three passes and three failures for a verdict: six cases for three labels and eight for four. The pairwise judge calls twice per case. A run needs full `n` and zero errors. Before any call, a local fake model sends every case of both splits through the real judge, and no request may have more than 65,536 UTF-8 bytes.

## Calibrate on public data (Wave 1)

Wave 1 measures 10 recipes on public datasets that people labeled: 2,519 items, 439 for development and 2,080 for holdout. `context-relevance` is not among them: its public candidates (TREC DL and the WikiEval contexts) failed a blind read against its definition, so it waits for in-house labels. The labels of IFEval come from its strict and loose verifiers, not from people. A person runs every paid command. Two models: DeepSeek V4.1 Flash 1017 and Claude Haiku 5.5, both through OpenRouter, with reasoning off. A real fixture has at least 20 cases in each split, provenance in `evalCase.metadata` and the marker `real`: [the rules](../../spec/calibration.md#real-data-fixtures).

1. **Key.** Make an OpenRouter key for this run only, with a credit limit of USD 5. Wave 1 costs under USD 1 for each model (the table below), and the limit also covers a pilot, a second run and a mistake in the reasoning setting.
2. **Model module.** [The module](#the-model-module) takes `JUDGE=deepseek` (default) or `JUDGE=haiku`, and `JUDGE_MAX_TOKENS` for the output limit (default 500; IFEval needs more). It pins the provider, turns reasoning off, caps the output, and returns the cost and the reasoning tokens of each reply.
3. **Data.** Read a committed set from `examples/metric-recipes/real/samples/<set>` (no download), and a manifest-only set from `eval-results/real/<set>`, where its converter rebuilds it; the table below says which kind each set is. A converter downloads the pinned files into a cache outside the repository, makes no model call, and writes the fixtures, the manifest and the notice; `--check` rebuilds and compares with the committed bytes and writes nothing.

   ```sh
   # ragtruth, hagrid, attributionbench, summeval, frank, sufficiency, musique, mtbench,
   # msmarco, wikieval, ifeval (after ifeval-generate.ts --paid)
   node examples/metric-recipes/real/ragtruth.ts --cache ../trialkit-cache
   node examples/metric-recipes/real/ragtruth.ts --cache ../trialkit-cache --check
   ```

4. **Pilot.** Measure the tokens, the reasoning tokens, the cost and the errors on 20 cases of three recipes (60 calls) before the full run. The three recipes are `faithfulness` (set `ragtruth`), `citation-grounding` (set `hagrid`) and `context-sufficiency` (set `sufficiency`), so name the folder of each. The pilot reads no freeze and never touches holdout. It cost USD 0.0054 on DeepSeek and USD 0.0139 on Haiku, with no reasoning tokens and no errors.

   ```sh
   node examples/metric-recipes/calibrate.ts eval-results/judge.mjs pilot eval-results/pilot-deepseek.json \
     --fixtures eval-results/real/ragtruth \
     --fixtures examples/metric-recipes/real/samples/hagrid \
     --fixtures examples/metric-recipes/real/samples/sufficiency \
     --concurrency 8
   ```

5. **Development, then holdout.** One folder of fixtures for each run, and `--concurrency` for the calls at the same time (an integer from 1 to 32, default 1; the report is the same at any value). At about 3 s a call, one call at a time takes about 2.2 hours for Wave 1, and 8 at a time about 20 minutes. Run holdout once, after the templates are frozen. A template change after it needs a new holdout before its numbers are published.

   ```sh
   # ragtruth is manifest-only, so it is read from eval-results/real. A committed set is read from
   # examples/metric-recipes/real/samples, for example --fixtures examples/metric-recipes/real/samples/hagrid.
   node examples/metric-recipes/calibrate.ts eval-results/judge.mjs development eval-results/ragtruth-freeze.json eval-results/ragtruth-development.json --fixtures eval-results/real/ragtruth --concurrency 8
   node examples/metric-recipes/calibrate.ts eval-results/judge.mjs holdout eval-results/ragtruth-freeze.json eval-results/ragtruth-holdout.json --fixtures eval-results/real/ragtruth --concurrency 8
   # The Python commands keep a freeze of their own, so the Python development run comes first.
   uv run --no-sync python examples/metric-recipes/calibrate.py eval-results/judge.py development eval-results/ragtruth-freeze-py.json eval-results/ragtruth-development-py.json --fixtures eval-results/real/ragtruth --concurrency 8
   uv run --no-sync python examples/metric-recipes/calibrate.py eval-results/judge.py holdout eval-results/ragtruth-freeze-py.json eval-results/ragtruth-holdout-py.json --fixtures eval-results/real/ragtruth --concurrency 8
   ```

6. **Read the summary.** For each recipe the command prints the agreement with its interval and kappa, the rate of each class with a 95% Wilson interval (`TPR` is the share of human passes that the judge passed, `TNR` the share of human failures that it failed, and balanced accuracy is their mean), and the tokens, reasoning tokens and cost. A judge that over-flags failures shows a low `TNR` next to a high `TPR`, which agreement alone hides. A report keeps `confusion` for the rest.

**Cost.** The pilot (60 calls of `faithfulness`, `citation-grounding` and `context-sufficiency`, reasoning off, provider pinned) cost USD 0.0054 on DeepSeek and USD 0.0139 on Haiku, with no reasoning tokens and no errors: USD 0.00009 and USD 0.00023 a call. Haiku used about 1.8 times the input tokens of DeepSeek for the same prompts. The table multiplies the calls of each recipe by that cost. A recipe with longer evidence (`summary-quality`, `preference`) costs more a call than the pilot's three, so read the table as the least; the USD 5 limit leaves room.

| Recipe                  | Items | Calls | DeepSeek | Haiku  |
| ----------------------- | ----- | ----- | -------- | ------ |
| `faithfulness`          | 480   | 480   | $0.043   | $0.111 |
| `context-alignment`     | 240   | 240   | $0.022   | $0.056 |
| `citation-grounding`    | 360   | 360   | $0.032   | $0.083 |
| `summary-quality`       | 240   | 240   | $0.022   | $0.056 |
| `context-sufficiency`   | 255   | 255   | $0.023   | $0.059 |
| `context-ranking`       | 240   | 240   | $0.022   | $0.056 |
| `reference-coverage`    | 240   | 240   | $0.022   | $0.056 |
| `preference`            | 160   | 320   | $0.029   | $0.074 |
| `instruction-following` | 204   | 204   | $0.018   | $0.047 |
| `answer-relevance`      | 100   | 100   | $0.009   | $0.023 |
| **Wave 1**              | 2,519 | 2,679 | $0.241   | $0.621 |

`preference` asks twice, so it makes two calls for each item. Each row is rounded on its own, so the rows can differ from the total by $0.001. `faithfulness` has two sets (RAGTruth and FRANK) and `citation-grounding` two (HAGRID and AttributionBench). The pinned DeepInfra endpoint charges USD 0.098 and 0.294 per million input and output tokens. OpenRouter lists a doubled DeepSeek price on weekdays from 01:00 to 04:00 and from 06:00 to 10:00 UTC: run outside those hours. A reply that carries hidden reasoning costs more, and the pilot had none: DeepSeek reasons at `high` and Haiku at `medium` unless a request says `none`, which is why the module sends it.

**The provider pin.** OpenRouter routes a model to about 50 providers that differ in precision, price and the parameters that they accept, so the default routing would mix them and change verdicts between runs. The module sends `provider: { order: [...], allow_fallbacks: false, require_parameters: true }`: DeepSeek goes to `deepinfra/fp8` (fp8, structured output, `temperature`, `reasoning`, `seed`) and Haiku to `anthropic`. No endpoint of Haiku takes `temperature`, so its `settings.temperature` is `null`. A reply that came from another provider shows in `replyModels` of the report, because the module writes the provider that answered into `model`. To measure the provider effect, run 100 holdout items through a second provider.

**Converters.** `real/common.ts` holds what they share: pinned downloads, ranking, the split by group, and the writers. The rules are in [the spec](../../spec/calibration.md#conversion). A set whose license allows redistribution (MIT, Apache-2.0, CC0, CC BY, CC BY-SA) has its samples and a `NOTICE` in `real/samples/<name>/`; every other set stays manifest-only, and the converter rebuilds it into `eval-results/real/<name>/`. `real/manifests/<name>.json` is always committed. Biome does not format `real/manifests/` and `real/samples/`, because the `fixtureHash` of a freeze is the hash of the bytes that the converter wrote.

**Sets built so far.** `node examples/metric-recipes/real/<file>.ts [--cache DIR] [--check] [--rewrite-manifest]` writes the folder below that has the name of the file. Run a folder with `--fixtures examples/metric-recipes/real/samples/hagrid` or `--fixtures eval-results/real/<folder>`.

| Folder             | Recipe                                                     | Source (pinned)                                                                                                              | Sample        | License and decision                                                                                                                                                                                                          | Cases per label, development / holdout                                                 |
| ------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `hagrid`           | `citation-grounding` (primary)                             | `miracl/hagrid` b2a0859 (train / dev)                                                                                        | committed     | Apache-2.0 (dataset card); the quotes are English Wikipedia text, CC BY-SA 3.0, credited in the notice                                                                                                                        | 15 / 75                                                                                |
| `ragtruth`         | `faithfulness`, `context-alignment`                        | `ParticleMedia/RAGTruth` c103204 (train / test)                                                                              | manifest-only | MIT repo, but the texts come from MS MARCO (non-commercial research terms) and news publishers                                                                                                                                | faithfulness 30 / 150; alignment 20 conflict, 10 clean, 10 baseless-only / 100, 50, 50 |
| `attributionbench` | `citation-grounding` (secondary cross-check)               | `osunlp/AttributionBench` 62569e6 (dev / test, test_ood): the parts Stanford-GenSearch, AttributedQA and AttrScore-GenSearch | manifest-only | `Apache-2.0 AND LicenseRef-third-party-text`: Apache-2.0 for the compilation; Stanford-GenSearch and AttrScore-GenSearch hold third-party web text with no stated license, and AttributedQA holds CC BY-SA 3.0 Wikipedia text | 15 / 75                                                                                |
| `summeval-news`    | `summary-quality` (the news rubric fixed in `summeval.ts`) | `model_annotations.aligned.jsonl` (release 2020-04-19, SHA-256 pinned) with the articles of `mteb/summeval` bfc1211          | manifest-only | MIT repo, but the authors share the annotations without the articles (CNN/DM text, no license)                                                                                                                                | 20 / 100                                                                               |
| `frank`            | `faithfulness` (cross-check)                               | `artidoro/frank` 80a88fb (valid / test)                                                                                      | manifest-only | MIT repo, but CNN/DM and BBC article text with no stated terms                                                                                                                                                                | 10 / 50                                                                                |
| `sufficiency`      | `context-sufficiency`                                      | SQuAD 2.0 validation, MuSiQue-Full dev, WikiContradict                                                                       | committed     | SQuAD CC-BY-SA-4.0, MuSiQue CC-BY-4.0, WikiContradict MIT; the Wikipedia text is CC BY-SA, credited in the notice                                                                                                             | 15 / 70 of each of sufficient, insufficient, conflicting                               |
| `musique`          | `reference-coverage`                                       | MuSiQue-Full dev                                                                                                             | committed     | CC-BY-4.0 (files read from the copy `bdsaglam/musique`); the Wikipedia text is CC BY-SA, credited in the notice                                                                                                               | 20 + 20 / 100 + 100                                                                    |
| `mtbench`          | `preference`                                               | MT-Bench human judgments, turn 1                                                                                             | committed     | CC-BY-4.0; the answers are model outputs, and providers may set terms                                                                                                                                                         | 15 / 45 of each of candidate and baseline; 10 / 30 of tie                              |
| `msmarco`          | `context-ranking`                                          | MS MARCO v2.1 QnA validation                                                                                                 | manifest-only | non-commercial research purposes only                                                                                                                                                                                         | 20 + 20 / 100 + 100                                                                    |
| `wikieval`         | `answer-relevance`                                         | WikiEval                                                                                                                     | manifest-only | the card states no license                                                                                                                                                                                                    | 10 + 10 / 40 + 40                                                                      |
| `ifeval`           | `instruction-following`                                    | IFEval prompts (`google/IFEval` 966cd89) and the responses of DeepSeek V4.1 Flash 1017 and Haiku 5.5                         | committed     | Apache-2.0 prompts; each response is the output of the model that `metadata.model` names, whose provider may set terms                                                                                                        | 17 / 85 of each label (the most that the responses allow)                              |

- Holdout comes from the test split of the source where it has one. SummEval has none and splits by article. RAGTruth holdout uses all 300 test text sources, so no spare sources exist.
- The `rules` of each manifest state the choices. RAGTruth keeps one answer per source for faithfulness and at most two for alignment; `metadata.implicitOnly` is true on a failing faithfulness case whose spans are all `implicit_true`, so report that subset apart (the sensitivity run). SummEval keeps at most two summaries per article and label; it also excludes one article for every model, because Anthropic's moderation refused it on OpenRouter on 2026-11-19 (`rules.excluded` of its manifest); every other article keeps its split, and the next cases by rank took the place of the article's 4 holdout cases (20 / 100 per label stay); `metadata.failBy` (`none`, `consistency`, `relevance`, `both`) reports the relevance-only failures apart, and the shipped rubric is not run, because it fails news summaries that the experts passed. HAGRID is the primary `citation-grounding` set. It turns `[a, b]` into `[a][b]` and drops an answer that no strict reading of its citations can judge as labeled (a chunk without `[N]`, also a cut-off tail; a marker after the full stop of its sentence; no final punctuation or marker), so it stays a loose set: annotator leniency caps a strict judge near 0.75. `metadata.repeatsSentence` is true on the answers that say one sentence twice (16 of the 90 failures, 1 of the 90 passes): report TNR with and without them. AttributionBench is a secondary cross-check, and a noisy one: a blind read of 30 of its cases agreed with 21 labels. It keeps the items with one reference and changes each `[N]` to `[1]`, and only the parts above, because a first blind read agreed on 16 of 16 items of them and on 7 of 14 of ExpertQA and BEGIN. FRANK fails a summary only for a relation, entity, circumstance or out-of-article error, and leaves out a summary that has only grammar, coreference or discourse-link errors, and any summary with the token `UNK`. FRANK also excludes one article for every model, because Anthropic's moderation refused it on OpenRouter on 2026-11-19 (`rules.excluded` of its manifest); the next case by rank took its place, so the counts stay 10 / 50 per label.
- Strata (task, domain, part, answer type) match across labels; SummEval has none.
- **`sufficiency`, `musique`.** SQuAD and MuSiQue each give half of the `sufficient` and `insufficient` cases. A WikiContradict question whose two passages are the same text (60 of 253) gives no case, because such a contradiction often needs knowledge from outside the text, and the Wikipedia tag `[contradictory]` is cut from the passages. A MuSiQue question with a knowledge-base step (`>>`, 3,188 of 4,834 rows) gives no case, because its paragraph need not state the triple; 51 questions with 4 hops remain, so 2, 3 and 4 hops are equal parts. The answerable twin of a MuSiQue question passes and its unanswerable twin fails; the reference is the decomposition.
- **`mtbench`.** An item needs at least 2 votes, all alike, for every label: 290 of 910 items have no dissenting vote, 47 of them ties. At most 4 items of a question stay, by rank. Ties get 10 development and 30 holdout cases where candidate and baseline get 15 and 45, and `metadata.tie` is true on them: a tie is the weak class even when unanimous (a blind read agreed with 0 of 4 unanimous ties), so report ties apart and keep them out of the headline agreement. Five items with identical answers (all ties) carry `identical` true.
- **`msmarco`.** A list is the selected passage with 4 hard negatives: unselected passages of the same query that hold under 30% of the content words of every answer, chosen by rank and kept in file order. A query with fewer than 4 of them is dropped: 11,107 of the 49,952 rows that reach that check (`rules.dropped` of the manifest counts every drop; 38,842 rows make a case). The selected passage must hold 75% of the content words of the reference (2,490 rows go). Words cannot detect a passage that only implies the answer, and a negative can still support it in part (a blind read of 142 passages that the filter keeps found 6, 4%), so a person re-reads 50 items before the paid run. A guess from the words of the query alone puts the selected passage strictly first in 83 of the 240 cases.
- **`wikieval`.** 50 pages: the good answer passes and the poor answer fails.
- **`ifeval`.** `node examples/metric-recipes/real/ifeval-generate.ts --paid` wrote the 772 responses of DeepSeek and Haiku into the cache, and `real/ifeval.ts` labels them with the ported verifiers. It reads `<cache>/ifeval/responses.jsonl`, whose SHA-256 is in the manifest, so a rebuild with `--check` needs the cache of the paid run; the committed sample is what the judges read. The port verifies 20 of 25 instruction types, so 386 of 541 prompts remain. The writer predicts the label: Haiku wrote 78 of the 102 failing responses and DeepSeek 70 of the 102 passing ones, so read agreement with that confound in mind (a Haiku judge grades mostly its own failures). The tests are `test/real/{converters,ifeval,ifeval-verifiers}.test.ts`, and the port is checked against 313 verdicts of the official code (commit e2c3f9b85ff9, nltk 3.9.1) in `test/real/fixtures/ifeval-verdicts.json`.

## Wave 1 results

The holdout of each set, run on 2026-11-19 with the two models of the run, reasoning off and the provider pinned. [`results/wave1.json`](results/wave1.json) holds every number below with the identity of the judge, its settings, the fixture hash, the mapping, the cost and the verdict of each case, and no dataset text. `node examples/metric-recipes/results/summarize.ts` writes it from the reports of the run, and `--check` rebuilds it and compares. A cell is the agreement with the stored labels and its 95% Wilson interval, in percent; n is the number of holdout cases. The labels are human, except those of IFEval, which its strict and loose verifiers give.

| Set / recipe                                         | n   | DeepSeek       | Haiku          |
| ---------------------------------------------------- | --- | -------------- | -------------- |
| `ragtruth` / `faithfulness`                          | 300 | 84% (79 to 88) | 74% (68 to 78) |
| `ragtruth` / `context-alignment`                     | 200 | 70% (63 to 75) | 72% (65 to 78) |
| `summeval-news` / `summary-quality`                  | 200 | 67% (60 to 73) | 52% (45 to 59) |
| `wikieval` / `answer-relevance`                      | 80  | 83% (73 to 89) | 88% (78 to 93) |
| `ifeval` / `instruction-following` (verifier labels) | 170 | incomplete     | 81% (74 to 86) |
| `attributionbench` / `citation-grounding`            | 150 | 78% (71 to 84) | 80% (73 to 86) |
| `frank` / `faithfulness`                             | 100 | 80% (71 to 87) | 85% (77 to 91) |
| `hagrid` / `citation-grounding`                      | 150 | 74% (66 to 80) | 75% (67 to 81) |
| `sufficiency` / `context-sufficiency`                | 210 | 71% (65 to 77) | 69% (62 to 74) |
| `musique` / `reference-coverage`                     | 200 | 80% (73 to 85) | 76% (70 to 81) |
| `mtbench` / `preference`                             | 120 | 85% (78 to 90) | 87% (79 to 92) |
| `msmarco` / `context-ranking`                        | 200 | 88% (83 to 92) | 82% (76 to 87) |

These are public-data numbers, with intervals of about ±4 to ±8 points. They do not replace calibrating on your own labeled data.

- **IFEval on DeepSeek is incomplete.** 3 of 170 replies never ended at 2,000 tokens, plus 1 transient 503. No agreement is published; its entry in the JSON lists the four cases.
- **SummEval news shows a definition gap.** The metric requires coverage of every material point, and no SummEval label tests coverage, so its numbers measure the gap, with judge strictness on top (43 of 83 classified rows are judge errors).
- **WikiEval's holdout has 13 on-topic "bad" answers.** DeepSeek passed none of the development bad answers (Haiku passed one), so its 20 of 20 there says little. A bad answer is a deliberately incomplete answer that annotators judged less relevant than the good one, so it can still answer the question.
- **The main judge weaknesses**, counted in rows (a row is one model's disagreement with one stored label, read and classified): MS MARCO position misreads, 40 of 48 judge-error rows, where the judge states that a source comes before or after another when it does not; leniency on unsupported citation claims, 65 judge-error rows on 45 cases of HAGRID and AttributionBench; IFEval judge errors, 44 of 60 rows, mostly miscounts of commas, words and letters (27 of the rows are DeepSeek's incomplete run); and failing an unsupported addition that the `context-alignment` template passes, 19 rows.
- **The known label limits.** MuSiQue has two families of questions that share a garbled step: they are 17 of its 100 stored passes, and the judges pass 3 and 1 of them. In most RAGTruth faithfulness disagreements the stored label is wrong and the judge right (66 of 77 rows: 55 annotator misses, 11 false alarms).
- **The known converter defect.** WikiContradict 164 and 165 are two passages that differ only by a doubled space, so the converter kept them as a conflict and both judges call them sufficient. The fix makes a new fixture, so it comes in the next wave; the `sufficiency` agreement would move by less than a point.

## The model module

Export `model` and `settings`. `settings` is a flat JSON object of the non-secret provider settings; its optional `temperature` (`null` means none) also goes to each judge. Return `usage.cost` and `usage.reasoningTokens` from the reply: OpenRouter gives both, and the report then holds the dollars and the hidden tokens of the run. Return text only for a finished reply: one that does not end with `stop` (`length` when the output limit cut it) is no verdict, so the module raises an infrastructure error with the reason of the provider, and the case is in `errors` of the report, where a cut reply would otherwise show as "not valid JSON". `JUDGE_MAX_TOKENS` sets the output limit, 500 by default; the module refuses a value that is no positive integer when it loads. IFEval ran at 1000 for Haiku and 2000 for DeepSeek, and DeepSeek still did not finish 3 of 170 holdout replies.

```js
// eval-results/judge.mjs
import { fromFunction, infrastructureError } from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';

const MODELS = {
  deepseek: { id: 'deepseek/deepseek-v4.1-flash-1017', provider: 'deepinfra/fp8', temperature: 0 },
  haiku: { id: 'anthropic/claude-haiku-5.5', provider: 'anthropic', temperature: null },
};
const choice = MODELS[process.env.JUDGE ?? 'deepseek'];
if (!choice) throw new Error(`JUDGE must be deepseek or haiku, got ${process.env.JUDGE}`);
// 500 for most recipes; IFEval needs more, because its reasons quote long answers.
const limit = process.env.JUDGE_MAX_TOKENS ?? '500';
if (!/^[0-9]+$/.test(limit) || Number(limit) < 1) {
  throw new Error(`JUDGE_MAX_TOKENS must be a positive integer, got ${describeValue(limit)}`);
}
const MAX_OUTPUT_TOKENS = Number(limit);

export const settings = {
  temperature: choice.temperature,
  provider: choice.provider,
  reasoning_effort: 'none',
  max_tokens: MAX_OUTPUT_TOKENS,
};
export const model = fromFunction(`openrouter:${choice.id}`, async (request, signal) => {
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    signal,
    headers: {
      authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: choice.id,
      messages: request.messages,
      temperature: request.temperature,
      max_tokens: MAX_OUTPUT_TOKENS,
      reasoning: { effort: 'none' },
      provider: { order: [choice.provider], allow_fallbacks: false, require_parameters: true },
      response_format: {
        type: 'json_schema',
        json_schema: { ...request.jsonSchema, strict: true },
      },
    }),
  });
  if (!response.ok) throw new Error(`OpenRouter ${response.status}: ${await response.text()}`);
  const body = await response.json();
  const [first] = body.choices;
  // A reply cut at the token limit is not a verdict: it is an infrastructure error.
  if (first.finish_reason !== 'stop') {
    throw infrastructureError(`OpenRouter reply ended with ${first.finish_reason}`);
  }
  return {
    text: first.message.content,
    // The provider that answered, so that `replyModels` of a report shows a provider that changed.
    model: `${body.model} via ${body.provider}`,
    usage: {
      inputTokens: body.usage.prompt_tokens,
      outputTokens: body.usage.completion_tokens,
      reasoningTokens: body.usage.completion_tokens_details?.reasoning_tokens,
      cost: body.usage.cost,
    },
  };
});
```

```python
# eval-results/judge.py
import asyncio
import json
import os
import urllib.request
from typing import Any

from trialkit.core import InfrastructureError, TokenUsage
from trialkit.core.util import describe_value
from trialkit.judge import ModelReply, ModelRequest, from_function

MODELS = {
    "deepseek": ("deepseek/deepseek-v4.1-flash-1017", "deepinfra/fp8", 0),
    "haiku": ("anthropic/claude-haiku-5.5", "anthropic", None),
}
choice = os.environ.get("JUDGE", "deepseek")
if choice not in MODELS:
    raise ValueError(f"JUDGE must be deepseek or haiku, got {choice!r}")
MODEL, PROVIDER, TEMPERATURE = MODELS[choice]
# 500 for most recipes; IFEval needs more, because its reasons quote long answers.
limit = os.environ.get("JUDGE_MAX_TOKENS", "500")
if not (limit.isascii() and limit.isdigit() and int(limit) > 0):
    raise ValueError(f"JUDGE_MAX_TOKENS must be a positive integer, got {describe_value(limit)}")
MAX_OUTPUT_TOKENS = int(limit)

settings = {
    "temperature": TEMPERATURE,
    "provider": PROVIDER,
    "reasoning_effort": "none",
    "max_tokens": MAX_OUTPUT_TOKENS,
}


def post(body: dict[str, Any]) -> dict[str, Any]:
    http = urllib.request.Request(
        "https://openrouter.ai/api/v1/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {os.environ['OPENROUTER_API_KEY']}",
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(http, timeout=120) as response:
        return json.load(response)  # type: ignore[no-any-return]


async def generate(request: ModelRequest) -> ModelReply:
    body: dict[str, Any] = {
        "model": MODEL,
        "messages": [{"role": item.role, "content": item.content} for item in request.messages],
        "max_tokens": MAX_OUTPUT_TOKENS,
        "reasoning": {"effort": "none"},
        "provider": {"order": [PROVIDER], "allow_fallbacks": False, "require_parameters": True},
        "response_format": {
            "type": "json_schema",
            "json_schema": {**request.json_schema, "strict": True},
        },
    }
    if request.temperature is not None:
        body["temperature"] = request.temperature
    reply = await asyncio.to_thread(post, body)
    first = reply["choices"][0]
    # A reply cut at the token limit is not a verdict: it is an infrastructure error.
    if first.get("finish_reason") != "stop":
        raise InfrastructureError(f"OpenRouter reply ended with {first.get('finish_reason')}")
    usage = reply["usage"]
    details = usage.get("completion_tokens_details") or {}
    return ModelReply(
        text=first["message"]["content"],
        # The provider that answered, so that `replyModels` of a report shows a provider that changed.
        model=f"{reply['model']} via {reply.get('provider')}",
        usage=TokenUsage(
            input_tokens=usage["prompt_tokens"],
            output_tokens=usage["completion_tokens"],
            reasoning_tokens=details.get("reasoning_tokens"),
            cost=usage.get("cost"),
        ),
    )


model = from_function(f"openrouter:{MODEL}", generate)
```

Definitions and data contracts: [judge templates](../../spec/judge-templates/README.md#metric-templates), [fixture contract, real-data rules and report](../../spec/calibration.md#metric-recipe-calibration), [TypeScript API](../../packages/judge/README.md#metric-judges), [Python API](../../python/judge/README.md#metric-judges).
