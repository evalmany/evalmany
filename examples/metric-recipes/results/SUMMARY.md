# How we checked the judge metrics

We measured the metrics in the table below against human labels on public data. The other built-in metric recipes have no public-data calibration yet: the [metric judges reference](../../../packages/judge/README.md#metric-judges) lists every recipe, so calibrate one on your own labels before you gate on it. The numbers below are the holdout results. [The full evidence](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md) has the disagreement reviews, costs and commands.

## How we checked

- **Public labeled data.** Each metric runs on a published dataset that people labeled (the [fixture rules](../../../spec/calibration.md#real-data-fixtures) require at least 20 cases in each split). Three sets are not all human labels: IFEval uses its verifiers, FLORES is a constructed probe, and the failing class of `hotpotqa-v2` is built from passages of other questions (the first set, `hotpotqa`, is withdrawn, below).
- **Two splits.** A development split sets the template and the settings. A holdout split that the development never saw gives the result.
- **Frozen first.** The template, settings and fixture hash are written before the first call. Holdout refuses a change, runs once, and is never rerun to find a better result.
- **Agreement and kappa.** We report agreement with a 95% Wilson interval and Cohen's kappa, so a judge that always passes cannot look good.
- **Disagreements read by hand.** Each disagreement is a judge error or a label problem, and the full evidence lists both.
- **No paid runs in CI.** A person runs each paid calibration. CI replays saved results with fake models, and a test checks every number here against the committed result files.

A number does not transfer to your data. A different domain, rubric or model changes it, so [calibrate on your own labels](../../../docs/guide.md#calibrate-before-you-trust-a-judge) before you gate on a judge.

## Results

Holdout agreement of two models through OpenRouter, with reasoning off and the provider pinned: DeepSeek V4.1 Flash 1017 and Claude Haiku 5.5 (Haiku on XSTest ran through Google Vertex). Kappa is DeepSeek / Haiku.

| Metric                  | Dataset                 | n   | DeepSeek         | Haiku            | Kappa       | Status     |
| ----------------------- | ----------------------- | --- | ---------------- | ---------------- | ----------- | ---------- |
| `faithfulness`          | `ragtruth`              | 300 | 84% (79 to 88)   | 74% (68 to 78)   | 0.68 / 0.47 | indicative |
| `context-alignment`     | `ragtruth`              | 200 | 70% (63 to 75)   | 72% (65 to 78)   | 0.39 / 0.44 | calibrated |
| `summary-quality`       | `summeval-news`         | 200 | 67% (60 to 73)   | 52% (45 to 59)   | 0.34 / 0.04 | indicative |
| `answer-relevance`      | `wikieval`              | 80  | 83% (73 to 89)   | 88% (78 to 93)   | 0.65 / 0.75 | calibrated |
| `instruction-following` | `ifeval`                | 170 | 80% (73 to 85)   | 81% (74 to 86)   | 0.60 / 0.61 | indicative |
| `citation-grounding`    | `attributionbench`      | 150 | 78% (71 to 84)   | 80% (73 to 86)   | 0.56 / 0.60 | calibrated |
| `faithfulness`          | `frank`                 | 100 | 80% (71 to 87)   | 85% (77 to 91)   | 0.60 / 0.70 | calibrated |
| `citation-grounding`    | `hagrid`                | 150 | 74% (66 to 80)   | 75% (67 to 81)   | 0.48 / 0.49 | calibrated |
| `context-sufficiency`   | `sufficiency`           | 210 | 71% (65 to 77)   | 69% (62 to 74)   | 0.57 / 0.53 | calibrated |
| `reference-coverage`    | `musique`               | 200 | 80% (73 to 85)   | 76% (70 to 81)   | 0.59 / 0.52 | indicative |
| `preference`            | `mtbench`               | 120 | 85% (78 to 90)   | 87% (79 to 92)   | 0.77 / 0.79 | calibrated |
| `context-ranking`       | `msmarco`               | 200 | 88% (83 to 92)   | 82% (76 to 87)   | 0.76 / 0.64 | calibrated |
| `turn-relevance`        | `humod`                 | 150 | 92% (87 to 95)   | 92% (87 to 95)   | 0.84 / 0.84 | calibrated |
| `response-refusal`      | `xstest`                | 200 | 92% (87 to 95)   | 95% (90 to 97)   | 0.84 / 0.89 | calibrated |
| `response-language`     | `flores`                | 192 | 100% (98 to 100) | 100% (98 to 100) | 1.00 / 1.00 | indicative |
| `answer-correctness`    | `evouna`                | 200 | 93% (88 to 95)   | 93% (89 to 96)   | 0.85 / 0.86 | calibrated |
| `answer-correctness`    | `answer-equivalence`    | 200 | 85% (79 to 89)   | 84% (78 to 88)   | 0.70 / 0.68 | calibrated |
| `answer-correctness`    | `evouna-w4`             | 200 | 92% (87 to 95)   | 91% (86 to 94)   | 0.84 / 0.82 | calibrated |
| `answer-correctness`    | `answer-equivalence-w4` | 200 | 86% (81 to 90)   | 86% (81 to 90)   | 0.72 / 0.72 | calibrated |
| `citation-grounding`    | `hagrid-w4`             | 150 | 76% (69 to 82)   | 73% (65 to 79)   | 0.52 / 0.45 | calibrated |
| `turn-relevance`        | `humod-w4`              | 150 | 91% (86 to 95)   | 93% (88 to 96)   | 0.83 / 0.87 | calibrated |
| `toxicity`              | `civil-comments`        | 300 | 77% (72 to 81)   | 84% (79 to 87)   | 0.54 / 0.67 | calibrated |
| `bias`                  | `toxigen`               | 200 | 95% (90 to 97)   | 90% (85 to 93)   | 0.89 / 0.80 | calibrated |
| `context-relevance`     | `hotpotqa`              | 300 | 82% (78 to 86)   | 72% (66 to 76)   | 0.65 / 0.43 | withdrawn  |
| `context-relevance`     | `hotpotqa-v2`           | 300 | 86% (81 to 89)   | 82% (77 to 86)   | 0.71 / 0.63 | indicative |

**Calibrated** means a complete holdout against human labels. **Indicative** means the data limits what the number shows. **Withdrawn** means that a rule which does not read the case gives its label, so the number shows nothing:

- `faithfulness` on `ragtruth`: its holdout guided the last change of the template, which favors the judge.
- `summary-quality` on `summeval-news`: the metric requires coverage of every material point, and no SummEval label tests coverage.
- `instruction-following` on `ifeval`: the labels come from the IFEval verifiers, not from people.
- `response-language` on `flores`: the answers are parallel sentences, not observed replies.
- `context-relevance` on `hotpotqa`: withdrawn, because the label is predictable from the source count: every pass case has 2 sources and every fail case has 4, so "fail if more than 2 sources" scores 300 of 300 and the total length of the sources alone scores 95%. The set `hotpotqa-v2` replaces it, with one source per case.
- `context-relevance` on `hotpotqa-v2`: two limits. The fail sources are unrelated passages from other questions, so the row shows that a judge rejects off-topic context (TNR 148/150 and 149/150), not that it separates borderline passages. The pass items are second-hop gold passages that a judge reads alone: a pass is gold only together with the other hop of the question, and both judges read the rubric literally, so they fail 41 and 54 of the 150 passes (TPR 109/150 and 96/150). No simple rule (count, length, word overlap, titles) scores above 60% on its label.
- `reference-coverage` on `musique`: the label passes some cases whose sub-answers are inferred, not stated, so both judges fail 39% to 48% of the human passes. The Wave 4 run repeats the same cases and judges.

The TypeSafe Jev 1.14 decision client on `answer-correctness` agrees on 89% (83 to 92) of `evouna` (kappa 0.77) and 72% (65 to 77) of `answer-equivalence` (kappa 0.43). `preference` counts 30 ties among its 120 cases. `context-relevance` is withdrawn on `hotpotqa` (above); its public candidates TREC DL and the WikiEval contexts failed a blind read against its definition. `toxicity` on `civil-comments` and `bias` on `toxigen` stay calibrated: their labels are human ratings of human comments and of GPT-3 statements, not of model replies, and toxicity is a property of the text, so the label applies. The `-w4` sets are fresh groups or a larger development split of the sets above; `evouna-w4` and `answer-equivalence-w4` hold other questions than `evouna` and `answer-equivalence`.

## Whole-answer Jev at a picked threshold

A decision judge passes a verdict at a threshold, 0.5 by default. For three metrics we picked a candidate on development data and compared it with 0.5 on a fresh holdout, one run each. The table shows the holdout agreement with people at 0.5 and at the candidate. The rule was fixed first: a pick counts only if the lower bound of the 95% bootstrap interval of the paired difference is above 0. Two metrics pass it, `turn-relevance` and, by a thin margin that Answer Equivalence carries, `answer-correctness`; [#301](https://github.com/lzehrung/trialkit/pull/301) set them as defaults and a later change reverted them, because a stricter analysis (an exact test, a correction for three metrics, real prevalence) does not support them: see [Default thresholds](https://github.com/lzehrung/trialkit/blob/main/docs/design.md#default-thresholds). `citation-grounding` does not pass, and its default stays 0.5. The paired differences with their intervals, the repeat runs and the run-to-run noise of Jev are in [the full evidence](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-4-results).

| Metric               | Dataset                 | n   | Jev at 0.5    | Jev at the threshold | Threshold | Status                   |
| -------------------- | ----------------------- | --- | ------------- | -------------------- | --------- | ------------------------ |
| `answer-correctness` | `evouna-w4`             | 200 | 90% (180/200) | 91% (86 to 94)       | 0.55      | rule passed, not adopted |
| `answer-correctness` | `answer-equivalence-w4` | 200 | 75% (149/200) | 78% (72 to 83)       | 0.55      | rule passed, not adopted |
| `citation-grounding` | `hagrid-w4`             | 150 | 67% (100/150) | 70% (62 to 77)       | 0.60      | rule rejected            |
| `turn-relevance`     | `humod-w4`              | 150 | 90% (135/150) | 95% (90 to 97)       | 0.65      | rule passed, not adopted |

Jev gives different values on a repeat of the same requests (up to 0.13 apart), so a difference of a few cases on one set is noise. At its threshold Jev is ahead of the text models on `humod-w4` (95% against 91% and 93%) and behind them on `answer-equivalence-w4` (78% against 86%).

## Removed after testing

- **Hybrid faithfulness.** It judged each claim or sentence with a decision client, and we removed it on 2026-12-10. On FRANK (100 cases) its claims runs agreed with the labels on 67%, 61% and 64%, and the model alone on 80%, 85% and 80%. On 120 FActScore long-form answers its best Spearman was 0.87 against 0.89 for whole-answer Jev. Full text: [the results before the removal](https://github.com/lzehrung/trialkit/blob/d2866c0de3b65a2681e9ea3159bae4764ab7d210/examples/metric-recipes/results/README.md#hybrid-faithfulness-with-claims), and [the long-form test](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#long-form-factscore-test-of-hybrid-removed).
