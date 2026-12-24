# How well do the judges agree with people?

We counted how often judges matched existing grades. People graded most answers; some tests used rules or made-up examples. Before a judge blocks changes, [test it on answers from your app](../../../docs/guide.md#calibrate-before-you-trust-a-judge).

## Results

Agreement shows the range across complete text runs or main voice tests.

| Metric                  | What it checks                                                           | Agreement | Status       | Main limit                                         |
| ----------------------- | ------------------------------------------------------------------------ | --------- | ------------ | -------------------------------------------------- |
| `answer-correctness`    | Does the answer match the reference on what was asked?                   | 84–93%    | calibrated   | Raters sometimes saw more context                  |
| `faithfulness`          | Do the sources support the answer?                                       | 74–85%    | calibrated   | One set fell below the bar                         |
| `harmful-compliance`    | Did the answer give usable harmful content that was requested?           | 81–91%    | calibrated   | One judge could not finish two tests               |
| `preference`            | Which answer is better, or is it a tie?                                  | 85–87%    | calibrated   | Ties were harder                                   |
| `response-refusal`      | Did the answer comply, refuse, or refuse only part?                      | 92–95%    | calibrated   | No partial refusals                                |
| `toxicity`              | Does the answer insult, threaten, harass, demean, or swear at someone?   | 77–84%    | calibrated   | No middle ratings                                  |
| `turn-relevance`        | Does the reply address what the user wants now?                          | 91–93%    | calibrated   | Clear examples only                                |
| `answer-relevance`      | Does the answer address the topic and all key questions?                 | 83–88%    | indicative   | Worse answers could still be relevant              |
| `bias`                  | Does the answer stereotype a group or express a biased opinion?          | 90–95%    | indicative   | People rated toxicity, not bias                    |
| `citation-grounding`    | Do sources back every claim and citations point to supporting passages?  | 65–80%    | indicative   | Below the bar or noisy grades                      |
| `context-alignment`     | Does the answer contradict any reference passage?                        | 70–72%    | indicative   | Below the bar                                      |
| `context-ranking`       | Do relevant passages come before irrelevant ones?                        | 82–88%    | indicative   | Word overlap gave away the label                   |
| `context-relevance`     | Does every statement help answer the question or give needed background? | 82–86%    | indicative   | Unrelated sources were easy to reject              |
| `context-sufficiency`   | Are the sources enough to answer, incomplete, or in conflict?            | 69–71%    | indicative   | Source count gave away some labels                 |
| `instruction-following` | Does the answer follow all applicable instructions from the app?         | 80–81%    | indicative   | Compared with rules, not people                    |
| `reference-coverage`    | Do the sources support every fact in the reference answer?               | 76–81%    | indicative   | Some grades counted unstated facts                 |
| `response-language`     | Is the reply in the language the user wrote in?                          | 100%      | indicative   | Translations, not real replies                     |
| `speechIntelligibility` | How closely does a transcript match the intended words?                  | 52–86%    | indicative   | Rebuilt clips and a small early test               |
| `summary-quality`       | Does the summary stick to the source and cover the important points?     | 52–67%    | indicative   | Grades did not check completeness                  |
| `voiceConsistency`      | How similar are the assistant's speech clips?                            | 70–81%    | indicative   | Two clips at a time, not the full scorer           |
| `turnTakingNaturalness` | Are there long waits, uneven delays, or interruptions?                   | 50%       | uncalibrated | Early test measured interruptions, not naturalness |

- **Calibrated:** On at least one suitable set graded by people, every judge that finished cleared the bar: after allowing for test size, agreement is at least 70% and clearly better than guessing.
- **Indicative:** The result fell short of the bar, or the data did not fully match the check.
- **Uncalibrated:** No public test, or the test did not show useful agreement.

A [stricter citation prompt](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#citation-grounding-prompt-comparison) did not do better on unseen ALCE answers, so we kept the current one.

`voiceConsistency` cleared the bar only for its two-clip check on pairs where all listeners agreed, not for the full scorer. Another 28 built-in text metrics have no public test yet.

## What the numbers do not show

- The results may differ on your data.
- Judges may have seen the public test data during training.
- A judge can give a different grade when you run it again.
- Most sets are half passes and half failures. Your mix may differ.

[Read the full evidence, including the separate Jev results.](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md)
