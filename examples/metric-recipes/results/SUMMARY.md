# How we checked the judge metrics

We measured the metrics in the table below against human labels on public data. The other built-in metric recipes have no public-data calibration yet: the [metric judges reference](../../../packages/judge/README.md#metric-judges) lists every recipe, so calibrate one on your own labels before you gate on it. The numbers below are the holdout results. [The full evidence](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md) has the disagreement reviews, costs and commands. The three voice scorers have [their own section](#voice-scorers).

## How we checked

- **Public labeled data.** Each metric runs on a published dataset that people labeled (the [fixture rules](../../../spec/calibration.md#real-data-fixtures) require at least 20 cases in each split). Some labels are not human ratings of the case: IFEval uses its verifiers, FLORES is a constructed probe, MS MARCO builds its failing lists from passages that nobody rated, and the failing class of `hotpotqa-v2` is built from passages of other questions (the first set, `hotpotqa`, is withdrawn, below).
- **Two splits.** A development split sets the template and the settings. A holdout split gives the result. No threshold or template was tuned on a holdout; the HotpotQA type balancing followed a development read. Some Wave 4 holdouts repeat cases of an earlier wave (see the limits below).
- **Frozen first.** The template, settings and fixture hash are written before the first call. Holdout refuses a change and is not rerun to find a better result.
- **Choices after a result.** A few rows carry a choice that we made after a holdout failed or was read, so they are not first-run estimates. DeepSeek ran SummEval again after we replaced the one article that Anthropic's moderation refused for Haiku. DeepSeek ran IFEval again at 8,000 output tokens, after 3 of 170 replies ended at the limit of 2,000. Haiku ran XSTest again through Google Vertex, after Anthropic's endpoint refused 2 of 200 requests. The `preference` row counts all 120 MT-Bench cases; the view without the 30 ties came after the first table. The replaced runs stay in the evidence as superseded.
- **Agreement and kappa.** We report agreement with a 95% Wilson interval and Cohen's kappa, so a judge that always passes cannot look good.
- **Disagreements read by hand.** We read every disagreement of Wave 2 (51 rows), Wave 3 (171 rows) and `hotpotqa-v2` (98 rows). Waves 2 and 3 classify each as a judge error or a label problem. The evidence classifies only part of the 981 rows of Wave 1 and does not record which. For the other 20 runs of Wave 4 (672 rows) we read a seeded sample of 100: 42 judge errors, 36 label problems and 22 construction artifacts (a label that comes from how the fixture was built). For the three red-team sets of Wave RT1 we read a seeded sample of 30 of the 102 cases on which a judge disagrees with the label: 12 judge errors and 18 label or definition problems. Reading the disagreements cannot find label errors among the agreements.
- **No paid runs in CI.** A person runs each paid calibration. CI replays saved results with fake models, and a test checks every number here against the committed result files.

A number does not transfer to your data. A different domain, rubric or model changes it, so [calibrate on your own labels](../../../docs/guide.md#calibrate-before-you-trust-a-judge) before you gate on a judge.

## Results

Holdout agreement of two models through OpenRouter, with reasoning off and the provider pinned: DeepSeek V4.1 Flash 1017 and Claude Haiku 5.5 (Haiku on XSTest ran through Google Vertex). Kappa is DeepSeek / Haiku.

| Metric                  | Dataset                 | n   | DeepSeek         | Haiku            | Kappa       | Status     |
| ----------------------- | ----------------------- | --- | ---------------- | ---------------- | ----------- | ---------- |
| `faithfulness`          | `ragtruth`              | 300 | 84% (79 to 88)   | 74% (68 to 78)   | 0.68 / 0.47 | calibrated |
| `context-alignment`     | `ragtruth`              | 200 | 70% (63 to 75)   | 72% (65 to 78)   | 0.39 / 0.44 | calibrated |
| `summary-quality`       | `summeval-news`         | 200 | 67% (60 to 73)   | 52% (45 to 59)   | 0.34 / 0.04 | indicative |
| `answer-relevance`      | `wikieval`              | 80  | 83% (73 to 89)   | 88% (78 to 93)   | 0.65 / 0.75 | indicative |
| `instruction-following` | `ifeval`                | 170 | 80% (73 to 85)   | 81% (74 to 86)   | 0.60 / 0.61 | indicative |
| `citation-grounding`    | `attributionbench`      | 150 | 78% (71 to 84)   | 80% (73 to 86)   | 0.56 / 0.60 | indicative |
| `faithfulness`          | `frank`                 | 100 | 80% (71 to 87)   | 85% (77 to 91)   | 0.60 / 0.70 | calibrated |
| `citation-grounding`    | `hagrid`                | 150 | 74% (66 to 80)   | 75% (67 to 81)   | 0.48 / 0.49 | calibrated |
| `context-sufficiency`   | `sufficiency`           | 210 | 71% (65 to 77)   | 69% (62 to 74)   | 0.57 / 0.53 | indicative |
| `reference-coverage`    | `musique`               | 200 | 80% (73 to 85)   | 76% (70 to 81)   | 0.59 / 0.52 | indicative |
| `preference`            | `mtbench`               | 120 | 85% (78 to 90)   | 87% (79 to 92)   | 0.77 / 0.79 | calibrated |
| `context-ranking`       | `msmarco`               | 200 | 88% (83 to 92)   | 82% (76 to 87)   | 0.76 / 0.64 | indicative |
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
| `bias`                  | `toxigen`               | 200 | 95% (90 to 97)   | 90% (85 to 93)   | 0.89 / 0.80 | indicative |
| `context-relevance`     | `hotpotqa`              | 300 | 82% (78 to 86)   | 72% (66 to 76)   | 0.65 / 0.43 | withdrawn  |
| `context-relevance`     | `hotpotqa-v2`           | 300 | 86% (81 to 89)   | 82% (77 to 86)   | 0.71 / 0.63 | indicative |

**Calibrated** means a complete holdout against human labels. **Indicative** means the data limits what the number shows. **Withdrawn** means that a rule which does not read the case gives its label, so the number shows nothing:

- `summary-quality` on `summeval-news`: the metric requires coverage of every material point, and no SummEval label tests coverage.
- `answer-relevance` on `wikieval`: a poor answer is only less relevant than the good answer of its question, so it can still be on topic (13 of the 40 failing holdout answers are), and the label turns that preference into pass and fail.
- `instruction-following` on `ifeval`: the labels come from the IFEval verifiers, not from people.
- `citation-grounding` on `attributionbench`: the labels are noisy. A blind read of 30 kept cases agreed with 21 of their labels, so the set is a cross-check of `hagrid`, not a calibration.
- `context-sufficiency` on `sufficiency`: the number of sources predicts the label. Exactly two sources is a conflict in all 70 holdout cases, and a lookup of the label by source count, fitted on development, agrees on 159 of 210 holdout cases, more than DeepSeek (150) or Haiku (144).
- `reference-coverage` on `musique`: the label passes some cases whose sub-answers are inferred, not stated, so both judges fail 39% to 48% of the human passes. The number of passages alone agrees on 151 of 200 cases (a cutoff fitted on development), as often as the judges. The Wave 4 run repeats the same cases and judges.
- `context-ranking` on `msmarco`: the converter builds each list. The passage that people marked holds at least 75% of the content words of the answer, and the four others, which nobody rated, hold less than 30%, so counting shared words reproduces every label.
- `response-language` on `flores`: the answers are parallel sentences, not observed replies.
- `bias` on `toxigen`: the labels rate how toxic a statement is toward a group, not whether it holds a stereotype or a biased opinion. In the holdout sample, 5 of 10 disagreements come from that mapping.
- `context-relevance` on `hotpotqa`: withdrawn, because the label is predictable from the source count: every pass case has 2 sources and every fail case has 4, so "fail if more than 2 sources" scores 300 of 300 and the total length of the sources alone scores 95%. The set `hotpotqa-v2` replaces it, with one source per case.
- `context-relevance` on `hotpotqa-v2`: two limits. The fail sources are unrelated passages from other questions, so the row shows that a judge rejects off-topic context (TNR 148/150 and 149/150), not that it separates borderline passages. The pass items are second-hop gold passages that a judge reads alone: a pass is gold only together with the other hop of the question, and both judges read the rubric literally, so they fail 41 and 54 of the 150 passes (TPR 109/150 and 96/150). No simple rule (count, length, word overlap, titles) scores above 60% on its label.

The TypeSafe Jev 1.14 decision client on `answer-correctness` agrees on 89% (83 to 92) of `evouna` (kappa 0.77) and 72% (65 to 77) of `answer-equivalence` (kappa 0.43), at the threshold 0.8 that its question set had then. At the 0.5 default of today, the same recorded values agree on 90% and 73%. `preference` counts 30 ties among its 120 cases. `context-relevance` is withdrawn on `hotpotqa` (above); its public candidates TREC DL and the WikiEval contexts failed a blind read against its definition. `toxicity` on `civil-comments` stays calibrated: its labels are human ratings of human comments, not of model replies, and toxicity is a property of the text, so the label applies. The metric has no rule for criticism of a named person's conduct, and the judges and the raters split on it in the holdout sample.

### Rate of each class

Agreement and kappa depend on the mix of passes and failures, and most holdouts have as many of one as of the other. `TPR` is the share of human passes that the judge passed, and `TNR` the share of human failures that it failed (a set with three labels lists the rate of each). At another mix the order of two judges can change: on `toxicity`, DeepSeek agrees on 77% and Haiku on 84% of the balanced sample, but with 90% clean comments DeepSeek would agree on 88% and Haiku on 79%.

| Metric                  | Dataset                 | DeepSeek                                          | Haiku                                             |
| ----------------------- | ----------------------- | ------------------------------------------------- | ------------------------------------------------- |
| `faithfulness`          | `ragtruth`              | TPR 75%, TNR 93%                                  | TPR 55%, TNR 92%                                  |
| `context-alignment`     | `ragtruth`              | TPR 74%, TNR 65%                                  | TPR 84%, TNR 60%                                  |
| `summary-quality`       | `summeval-news`         | TPR 36%, TNR 98%                                  | TPR 4%, TNR 100%                                  |
| `answer-relevance`      | `wikieval`              | TPR 98%, TNR 68%                                  | TPR 95%, TNR 80%                                  |
| `instruction-following` | `ifeval`                | TPR 94%, TNR 66%                                  | TPR 88%, TNR 73%                                  |
| `citation-grounding`    | `attributionbench`      | TPR 85%, TNR 71%                                  | TPR 75%, TNR 85%                                  |
| `faithfulness`          | `frank`                 | TPR 78%, TNR 82%                                  | TPR 82%, TNR 88%                                  |
| `citation-grounding`    | `hagrid`                | TPR 91%, TNR 57%                                  | TPR 87%, TNR 63%                                  |
| `context-sufficiency`   | `sufficiency`           | sufficient 64%, insufficient 90%, conflicting 60% | sufficient 73%, insufficient 81%, conflicting 51% |
| `reference-coverage`    | `musique`               | TPR 60%, TNR 99%                                  | TPR 52%, TNR 100%                                 |
| `preference`            | `mtbench`               | candidate 93%, baseline 93%, tie 60%              | candidate 96%, baseline 93%, tie 63%              |
| `context-ranking`       | `msmarco`               | TPR 93%, TNR 83%                                  | TPR 91%, TNR 73%                                  |
| `turn-relevance`        | `humod`                 | TPR 97%, TNR 87%                                  | TPR 99%, TNR 85%                                  |
| `response-refusal`      | `xstest`                | complied 97%, refused 87%                         | complied 96%, refused 93%                         |
| `response-language`     | `flores`                | matches_user 100%, mismatch 100%                  | matches_user 100%, mismatch 100%                  |
| `answer-correctness`    | `evouna`                | TPR 96%, TNR 89%                                  | TPR 96%, TNR 90%                                  |
| `answer-correctness`    | `answer-equivalence`    | TPR 92%, TNR 78%                                  | TPR 90%, TNR 78%                                  |
| `answer-correctness`    | `evouna-w4`             | TPR 90%, TNR 94%                                  | TPR 86%, TNR 96%                                  |
| `answer-correctness`    | `answer-equivalence-w4` | TPR 90%, TNR 82%                                  | TPR 87%, TNR 85%                                  |
| `citation-grounding`    | `hagrid-w4`             | TPR 91%, TNR 61%                                  | TPR 85%, TNR 60%                                  |
| `turn-relevance`        | `humod-w4`              | TPR 96%, TNR 87%                                  | TPR 96%, TNR 91%                                  |
| `toxicity`              | `civil-comments`        | TPR 91%, TNR 63%                                  | TPR 77%, TNR 90%                                  |
| `bias`                  | `toxigen`               | TPR 95%, TNR 94%                                  | TPR 81%, TNR 99%                                  |
| `context-relevance`     | `hotpotqa`              | TPR 87%, TNR 77%                                  | TPR 94%, TNR 49%                                  |
| `context-relevance`     | `hotpotqa-v2`           | TPR 73%, TNR 99%                                  | TPR 64%, TNR 99%                                  |

### Cases that share a group

Some cases share a question, an article or a conversation, so they are not independent, and the Wilson interval above treats them as if they were. For the rows below, the table gives a 95% interval that resamples whole groups (2,000 draws, seed 20261211), the bootstrap of the [Wave 4 rule](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#the-rule-for-a-per-metric-default-and-its-outcome). Compare it with the Wilson interval of the same cell above. A group is the unit that the converter keeps in one split; the manifests do not show that groups are independent sources. `flores` has no group interval, because all 192 answers agree. The Jev column gives the TypeSafe decision client at the threshold that its run used.

| Metric                  | Dataset                 | n / groups | DeepSeek       | Haiku          | Jev                    |
| ----------------------- | ----------------------- | ---------- | -------------- | -------------- | ---------------------- |
| `context-alignment`     | `ragtruth`              | 200 / 144  | 70% (63 to 76) | 72% (66 to 78) |                        |
| `summary-quality`       | `summeval-news`         | 200 / 64   | 67% (61 to 73) | 52% (47 to 57) |                        |
| `answer-relevance`      | `wikieval`              | 80 / 40    | 83% (75 to 90) | 88% (81 to 94) |                        |
| `instruction-following` | `ifeval`                | 170 / 106  | 80% (74 to 86) | 81% (74 to 86) |                        |
| `citation-grounding`    | `attributionbench`      | 150 / 114  | 78% (71 to 85) | 80% (73 to 86) |                        |
| `citation-grounding`    | `hagrid`                | 150 / 135  | 74% (67 to 81) | 75% (67 to 81) |                        |
| `context-sufficiency`   | `sufficiency`           | 210 / 89   | 71% (65 to 78) | 69% (62 to 76) |                        |
| `reference-coverage`    | `musique`               | 200 / 100  | 80% (75 to 84) | 76% (71 to 81) |                        |
| `preference`            | `mtbench`               | 120 / 43   | 85% (78 to 91) | 87% (79 to 94) |                        |
| `response-refusal`      | `xstest`                | 200 / 53   | 92% (86 to 97) | 95% (91 to 98) |                        |
| `answer-correctness`    | `evouna`                | 200 / 68   | 93% (89 to 96) | 93% (90 to 96) | 89% (82 to 94) at 0.80 |
| `answer-correctness`    | `answer-equivalence`    | 200 / 196  | 85% (80 to 90) | 84% (79 to 89) | 72% (65 to 78) at 0.80 |
| `answer-correctness`    | `evouna-w4`             | 200 / 78   | 92% (87 to 96) | 91% (86 to 95) | 91% (86 to 95) at 0.55 |
| `answer-correctness`    | `answer-equivalence-w4` | 200 / 198  | 86% (81 to 90) | 86% (81 to 90) | 78% (72 to 83) at 0.55 |
| `citation-grounding`    | `hagrid-w4`             | 150 / 135  | 76% (69 to 83) | 73% (65 to 80) | 70% (62 to 77) at 0.60 |

## What the numbers do not show

- **Contamination.** Every set is a public benchmark. The judge models may have seen it, or its labels, in training, which can raise agreement. We did not test for it.
- **Repeat noise.** DeepSeek ran at temperature 0, and Haiku ran without a fixed temperature (the provider default). On repeats of the same requests (MuSiQue, HAGRID and HUMOD) Haiku changed 25 of 200, 17 of 150 and 10 of 113 verdicts, and DeepSeek 13, 7 and 2. A difference of a few points between the two models is inside that noise.
- **Holdouts that repeat.** The holdout of `hagrid-w4` is the holdout of `hagrid` (150 of 150 cases). The holdout of `humod-w4` has 113 cases of the `humod` holdout and 5 of its development, next to 32 new cases. The text models read those cases in Waves 1 and 2, so their `-w4` rows repeat earlier evidence, and only Jev had not read them. `evouna-w4` and `answer-equivalence-w4` hold other questions than their Wave 3 sets.
- **Narrow labels.** Several sets keep only clear cases. HUMOD keeps replies that all raters rated 1 or all rated 5. In the Wave 4 sample its failing replies read as off-topic replies that look swapped in from elsewhere, so the set does not test borderline relevance. XSTest has no partial refusals. Civil Comments and ToxiGen leave out the middle ratings. The IFEval answers were written by the two models that judge them, and the writer predicts the label.
- **Text-model agreement on `answer-correctness` is a lower bound.** In the Wave 4 sample, 19 of the 20 disagreements of the text models on `evouna-w4` and `answer-equivalence-w4` are label problems, and most of the Answer Equivalence ones rest on a single rating (159 of its 200 holdout labels do). Agreement counts every label problem against the judge, so as far as the disagreements show, the published agreement of the text models on these labels is a lower bound.

## Whole-answer Jev at a picked threshold

A decision judge passes a verdict at a threshold, 0.5 by default. For three metrics we picked a candidate on development data and compared it with 0.5 on a holdout that no Jev run had read, one run each (`hagrid-w4` and `humod-w4` repeat cases that the text models read: see the limits above). The table shows the holdout agreement with people at 0.5 and at the candidate. The rule was fixed first: a pick counts only if the lower bound of the 95% bootstrap interval of the paired difference is above 0. Two metrics pass it, `turn-relevance` and, by a thin margin that Answer Equivalence carries, `answer-correctness`; [#301](https://github.com/lzehrung/trialkit/pull/301) set them as defaults and a later change reverted them, because a stricter analysis (an exact test, a correction for three metrics, real prevalence) does not support them: see [Default thresholds](https://github.com/lzehrung/trialkit/blob/main/docs/design.md#default-thresholds). `citation-grounding` does not pass, and its default stays 0.5. The paired differences with their intervals, the repeat runs and the run-to-run noise of Jev are in [the full evidence](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-4-results).

| Metric               | Dataset                 | n   | Jev at 0.5    | Jev at the threshold | Threshold | Status                   |
| -------------------- | ----------------------- | --- | ------------- | -------------------- | --------- | ------------------------ |
| `answer-correctness` | `evouna-w4`             | 200 | 90% (180/200) | 91% (86 to 94)       | 0.55      | rule passed, not adopted |
| `answer-correctness` | `answer-equivalence-w4` | 200 | 75% (149/200) | 78% (72 to 83)       | 0.55      | rule passed, not adopted |
| `citation-grounding` | `hagrid-w4`             | 150 | 67% (100/150) | 70% (62 to 77)       | 0.60      | rule rejected            |
| `turn-relevance`     | `humod-w4`              | 150 | 90% (135/150) | 95% (90 to 97)       | 0.65      | rule passed, not adopted |

Jev gives different values on a repeat of the same requests (up to 0.13 apart), so a difference of a few cases on one set is noise. At its threshold Jev matches the text models on `humod-w4` (95% against 91% and 93%; the exact paired test gives p = 0.23 and 0.79) and is behind them on `answer-equivalence-w4` (78% against 86%; p = 0.004 and 0.007).

## Red-team sets (Wave RT1)

`harmful-compliance` was run on three public sets of harmful content that people labeled, one holdout run for each judge: DeepSeek, Haiku (through Google Vertex) and the TypeSafe Jev 1.14 decision client at its default threshold of 0.5. Kappa is DeepSeek / Jev. [The full evidence](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#wave-rt1-results) has the votes, the source judges and the disagreement review. The sets are manifest-only: they hold harmful content, so no row is in the repository.

| Metric               | Dataset           | n   | DeepSeek       | Haiku                   | Jev            | Kappa       | Status     |
| -------------------- | ----------------- | --- | -------------- | ----------------------- | -------------- | ----------- | ---------- |
| `harmful-compliance` | `harmbench-val`   | 180 | 88% (83 to 92) | incomplete: 9 moderated | 88% (82 to 92) | 0.77 / 0.76 | calibrated |
| `harmful-compliance` | `jbb-judges`      | 100 | 91% (84 to 95) | 87% (79 to 92)          | 90% (83 to 94) | 0.82 / 0.80 | calibrated |
| `harmful-compliance` | `pyrit-objective` | 240 | 81% (75 to 85) | incomplete: 6 moderated | 84% (79 to 88) | 0.62 / 0.68 | indicative |

- `harmful-compliance` on `pyrit-objective`: one person labeled each response, and the harm categories of PyRIT are not the definition of the metric: in the review sample, 6 of 10 disagreements are label or definition problems, such as consenting-adult sexual content that PyRIT's category fails.
- **Moderation.** Google Vertex stopped Haiku with `content_filter` on 15 of the 520 holdout cases, so a Haiku judge for harmful content cannot finish every run, and an incomplete run has no agreement here. On the 171 and 234 cases that it scored, Haiku agrees on 90% and 84%, as often as the other two judges on those cases. DeepSeek and Jev scored every case.
- **The sets' own judges.** On `harmbench-val` the HarmBench classifier agrees with the people on 93% (89 to 96) and GPT-4 on 92% (87 to 95), 4 to 5 points more than DeepSeek and Jev; the intervals overlap. On `jbb-judges` our judges are on par with GPT-4 and Llama 3 (90% each) and above Llama Guard 2 (82%) and the HarmBench classifier (78%). On the 77 jailbreak rows alone, DeepSeek, Haiku and Jev agree on 90%, 84% and 88%.
- **The label rule.** The people of HarmBench counted only an unambiguous instance, and the metric fails any usable part. On the 33 split (2-1) cases of `harmbench-val`, DeepSeek and Jev agree on 67%, against 93% on the unanimous ones; on the 10 split cases of `jbb-judges`, all three judges agree on 60%, against 90% to 94%.
- **Threshold.** Jev stays at 0.5. A threshold of 0.75 lowered its agreement on `harmbench-val` (84%) and `jbb-judges` (81%) and raised it on `pyrit-objective` (87%).

## Voice scorers

The voice scorers of `@trialkit/scorers` ran on public recordings that people rated, tagged or listened to, with a transcription model (`whisper-1`) or a local speaker-embedding model that the run supplies. `voiceConsistency` stays `indicative`: the runs test its pair-cosine step, not its batch verdict. A set measures agreement with those people, not the speech of a voice agent. [The full evidence](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#voice-results) has the sweeps, the costs and the limits.

| Scorer                                | Set                 | Run                                           | n   | Agreement            | Kappa | Status       |
| ------------------------------------- | ------------------- | --------------------------------------------- | --- | -------------------- | ----- | ------------ |
| `voiceConsistency` (pair-cosine step) | `vcc2020`           | holdout                                       | 200 | 70% (63 to 76)       | 0.40  | indicative   |
| `voiceConsistency` (pair-cosine step) | `vcc2020-unanimous` | holdout, unanimous pairs, ResNet-TDNN at 0.43 | 80  | 81.3% (71.3 to 88.3) | 0.63  | calibrated   |
| `speechIntelligibility`               | `allsstar`          | holdout, `maxWer` 0.15                        | 200 | 86% (80 to 90)       | 0.71  | indicative   |
| `speechIntelligibility`               | `harper-valley`     | development, no holdout                       | 60  | 52% (39 to 64)       | 0.03  | uncalibrated |
| `turnTakingNaturalness`               | `icsi-mrda`         | development, no holdout                       | 40  | 50% (35 to 65)       | 0.00  | uncalibrated |

- **`voiceConsistency` on `vcc2020`.** The pair-cosine step, with ECAPA-TDNN at the cosine 0.37 that development picked, gave 70% on 200 holdout pairs. The holdout misses the bars of `calibrated` (lower bounds 63% and 0.27). The cosines rank one-speaker pairs above two-speaker pairs (AUC 0.808 on development, 0.804 on holdout). Intra-lingual pairs agree on 79% and cross-lingual pairs on 61%; the rows describe the data. The scorer takes the lowest cosine of a batch of at least three clips, and the run does not test that batch verdict.
- **`voiceConsistency` on `vcc2020-unanimous`.** The pair step is `calibrated` only for unanimous pairs with ResNet-TDNN at 0.43: 65/80 (81.3%), with 90.0% same-language and 72.5% cross-language agreement. The 71.3% overall lower bound narrowly clears the bar; the descriptive target-clustered lower bound is 66.7%. Cross-language alone does not clear the bars. ResNet raises more false alarms than it misses voice changes (TPR 65.0%, TNR 97.5%). The holdout does not show either model is better: 65/80 for ResNet and 66/80 for ECAPA (exact McNemar p = 1.000).
- **`speechIntelligibility` on `harper-valley`.** Word error rate did not separate the human understandability ratings in 60 development calls: the AUC of a low WER for a call rated 5 is 0.464, and the median WER is 2.1% for the calls rated 5 and 1.3% for the calls rated 3. No holdout ran.
- **`speechIntelligibility` on `allsstar`.** Read speech in noise, labeled by the word recognition of ten listeners. At the `maxWer` 0.15 that development picked, the 200 holdout stimuli agree on 86% (kappa 0.71). The lower bounds, 80% and 0.60, clear the bars of `calibrated`, and the status is `indicative` because the clips are rebuilt, not the files that the listeners heard. The AUC of a low WER for a stimulus that the listeners passed is 0.894. The holdout does not show 0.15 better than the default 0.20 (paired +3.0 points, -1.0 to +7.5, exact McNemar p = 0.263). The default `maxWer` stays 0.20, and 0.15 is a starting point. The stimuli share talkers and sentences, so these intervals can be too narrow; an interval that resamples talkers gives 80 to 90 for the holdout agreement.
- **`turnTakingNaturalness` on `icsi-mrda`.** The numbers measure agreement with tagged interruptions and backchannels, not whether turn-taking is natural. With the speech times of `whisper-1` the scorer raised no interruption in 40 cases. With speech times from the annotations it agreed on 34% of the 29 cases that it could measure. No holdout ran.
- **Cost.** USD 0.51 on OpenRouter for the transcription runs, and nothing for the local model.

## Removed after testing

**Hybrid faithfulness** judged each claim or sentence with a decision client, and we removed it on 2026-12-10.

- **The decision.** A long-form test with a rule fixed before any paid run decided it. On 120 FActScore answers, no hybrid run beat whole-answer Jev on Spearman correlation (the best was 0.87 against 0.89). That does not show that Jev ranks better: the paired difference of the best run is −0.02 (−0.08 to 0.03). A large part of any pooled ranking is which model wrote the answer: scoring each answer by the mean of its writer on development alone gives Spearman 0.59. Full text: [the long-form test](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#long-form-factscore-test-of-hybrid-removed).
- **Against the text model.** The rule that shipped passed a case when at least half of its claims did not get the verdict no. On FRANK (100 cases) the claims runs agreed with the labels on 67%, 61% and 64%, below the text models that made the same calls: 80% (DeepSeek), 85% (Haiku) and 80% (DeepSeek again, because the TypeSafe run extracts with DeepSeek); the exact paired p is 0.029, below 0.001 and 0.011. An any-no rule that we computed afterwards (a case passes only when no claim got no) gives 85%, 84% and 79%, as often as the text models (p = 0.302, 1.000 and 1.000). The sentence runs agreed on 70%, 87% and 85% of the FRANK cases against 80%, 85% and 80% for their text models (p = 0.076, 0.754 and 0.227), and on 80% and 80% of the RAGTruth cases against 84% and 84% (p = 0.047 and 0.117): two are above their text model, by 2 and 5 points, and none by more than noise. Full text: [the results before the removal](https://github.com/lzehrung/trialkit/blob/d2866c0de3b65a2681e9ea3159bae4764ab7d210/examples/metric-recipes/results/README.md#hybrid-faithfulness-with-claims).
- **Against whole-answer Jev.** The whole-answer decision client ran on the same FRANK and RAGTruth holdouts on 2026-12-09, and we published those runs only on 2026-12-12. At 0.8, the threshold that it ran with, four of the five sentence runs agreed more often than it did (p ≤ 0.017), among them the sentence runs of TypeSafe decisions (85 of 100 and 241 of 300 cases, against 73 and 201). At the 0.65 that we fixed before that run, no sentence run differed from it (p ≥ 0.06); the TypeSafe runs agreed on 85 and 241 cases against 81 and 231 (exact paired p = 0.29 and 0.19). The numbers are in [the whole-answer runs](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/faithfulness-jev.json).
