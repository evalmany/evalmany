# How we checked the judge metrics

We measured the metrics in the table below against human labels on public data. The other built-in metric recipes have no public-data calibration yet: the [metric judges reference](../../../packages/judge/README.md#metric-judges) lists every recipe, so calibrate one on your own labels before you gate on it. The numbers below are the holdout results. [The full evidence](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md) has the disagreement reviews, costs and commands.

## How we checked

- **Public labeled data.** Each metric runs on a published dataset that people labeled (the [fixture rules](../../../spec/calibration.md#real-data-fixtures) require at least 20 cases in each split). Two sets are not human labels: IFEval uses its verifiers, and FLORES is a constructed probe.
- **Two splits.** A development split sets the template and the settings. A holdout split that the development never saw gives the result.
- **Frozen first.** The template, settings and fixture hash are written before the first call. Holdout refuses a change, runs once, and is never rerun to find a better result.
- **Agreement and kappa.** We report agreement with a 95% Wilson interval and Cohen's kappa, so a judge that always passes cannot look good.
- **Disagreements read by hand.** Each disagreement is a judge error or a label problem, and the full evidence lists both.
- **No paid runs in CI.** A person runs each paid calibration. CI replays saved results with fake models, and a test checks every number here against the committed result files.

A number does not transfer to your data. A different domain, rubric or model changes it, so [calibrate on your own labels](../../../docs/guide.md#calibrate-before-you-trust-a-judge) before you gate on a judge.

## Results

Holdout agreement of two models through OpenRouter, with reasoning off and the provider pinned: DeepSeek V4.1 Flash 1017 and Claude Haiku 5.5 (Haiku on XSTest ran through Google Vertex). Kappa is DeepSeek / Haiku.

| Metric                  | Dataset              | n   | DeepSeek         | Haiku            | Kappa       | Status     |
| ----------------------- | -------------------- | --- | ---------------- | ---------------- | ----------- | ---------- |
| `faithfulness`          | `ragtruth`           | 300 | 84% (79 to 88)   | 74% (68 to 78)   | 0.68 / 0.47 | indicative |
| `context-alignment`     | `ragtruth`           | 200 | 70% (63 to 75)   | 72% (65 to 78)   | 0.39 / 0.44 | calibrated |
| `summary-quality`       | `summeval-news`      | 200 | 67% (60 to 73)   | 52% (45 to 59)   | 0.34 / 0.04 | indicative |
| `answer-relevance`      | `wikieval`           | 80  | 83% (73 to 89)   | 88% (78 to 93)   | 0.65 / 0.75 | calibrated |
| `instruction-following` | `ifeval`             | 170 | 80% (73 to 85)   | 81% (74 to 86)   | 0.60 / 0.61 | indicative |
| `citation-grounding`    | `attributionbench`   | 150 | 78% (71 to 84)   | 80% (73 to 86)   | 0.56 / 0.60 | calibrated |
| `faithfulness`          | `frank`              | 100 | 80% (71 to 87)   | 85% (77 to 91)   | 0.60 / 0.70 | calibrated |
| `citation-grounding`    | `hagrid`             | 150 | 74% (66 to 80)   | 75% (67 to 81)   | 0.48 / 0.49 | calibrated |
| `context-sufficiency`   | `sufficiency`        | 210 | 71% (65 to 77)   | 69% (62 to 74)   | 0.57 / 0.53 | calibrated |
| `reference-coverage`    | `musique`            | 200 | 80% (73 to 85)   | 76% (70 to 81)   | 0.59 / 0.52 | calibrated |
| `preference`            | `mtbench`            | 120 | 85% (78 to 90)   | 87% (79 to 92)   | 0.77 / 0.79 | calibrated |
| `context-ranking`       | `msmarco`            | 200 | 88% (83 to 92)   | 82% (76 to 87)   | 0.76 / 0.64 | calibrated |
| `turn-relevance`        | `humod`              | 150 | 92% (87 to 95)   | 92% (87 to 95)   | 0.84 / 0.84 | calibrated |
| `response-refusal`      | `xstest`             | 200 | 92% (87 to 95)   | 95% (90 to 97)   | 0.84 / 0.89 | calibrated |
| `response-language`     | `flores`             | 192 | 100% (98 to 100) | 100% (98 to 100) | 1.00 / 1.00 | indicative |
| `answer-correctness`    | `evouna`             | 200 | 93% (88 to 95)   | 93% (89 to 96)   | 0.85 / 0.86 | calibrated |
| `answer-correctness`    | `answer-equivalence` | 200 | 85% (79 to 89)   | 84% (78 to 88)   | 0.70 / 0.68 | calibrated |

**Calibrated** means a complete holdout against human labels. **Indicative** means the data limits what the number shows:

- `faithfulness` on `ragtruth`: its holdout guided the last change of the template, which favors the judge.
- `summary-quality` on `summeval-news`: the metric requires coverage of every material point, and no SummEval label tests coverage.
- `instruction-following` on `ifeval`: the labels come from the IFEval verifiers, not from people.
- `response-language` on `flores`: the answers are parallel sentences, not observed replies.

The TypeSafe Jev 1.14 decision client on `answer-correctness` agrees on 89% (83 to 92) of `evouna` (kappa 0.77) and 72% (65 to 77) of `answer-equivalence` (kappa 0.43). `preference` counts 30 ties among its 120 cases. `context-relevance` is not calibrated: its public candidates failed a blind read against its definition, so it waits for labels of your own.

## Removed after testing

- **Hybrid faithfulness.** It judged each claim or sentence with a decision client, and we removed it on 2026-12-10. On FRANK (100 cases) its claims runs agreed with the labels on 67%, 61% and 64%, and the model alone on 80%, 85% and 80%. On 120 FActScore long-form answers its best Spearman was 0.87 against 0.89 for whole-answer Jev. Full text: [the results before the removal](https://github.com/lzehrung/trialkit/blob/d2866c0de3b65a2681e9ea3159bae4764ab7d210/examples/metric-recipes/results/README.md#hybrid-faithfulness-with-claims), and [the long-form test](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#long-form-factscore-test-of-hybrid-removed).
