# Calibration

`calibrate` compares a scorer, usually a judge, with human labels.

## Calibration report

`calibrate(judge, labeled)` takes any scorer.

- Besides `n`, `agreement`, `kappa`, `confusion`, `results`, `disagreements`, `errors` and `usage`, its report has four fields that `fixtures/calibration-report.json` pins in both languages: `judge`, `agreementInterval`, `kappaInterval` and `orderFlips`.
- Python names them `judge` (a `JudgeIdentity` with `prompt_hash`, `settings_hash` and `prompt_source`), `agreement_interval`, `kappa_interval` and `order_flips`.
- The JSON of a report uses camelCase.

Each result and disagreement has a `judgeLabel` (`judge_label` in Python), the label given to that case. An unstable case has `judgeLabels` (`judge_labels`) in call order. These are labels, not the report's `judge` identity.

Every human label must be a boolean or string.

- Validate all labels before the first scorer call; an invalid label raises `TypeError` naming its case, value and required kinds.
- Homogeneous confusion matrices keep their existing text keys.
- A report containing both kinds prefixes every key with `boolean:` or `string:` (for example `boolean:true` and `string:true`).
- Boolean and string labels never share a cell.
- Agreements plus disagreements equal `n`.
- `fixtures/calibration-labels.json` pins invalid and mixed labels.

TypeScript checks the abort signal before each text or decision invocation, including the second order of a pairwise score. Cancellation starts no new invocation and propagates the original signal reason without wrapping it as model failure.

- `agreementInterval` is `{ low, high }`: `wilson(T, n)` of core, where `n` is the number of cases that have a verdict and `T` the number where judge and human agree. A case in `errors` is in neither. With no verdict `n` is 0 and the interval is `{ low: 0, high: 1 }`, the rule of core for `n = 0`, while `agreement` and `kappa` are `NaN` (`null` in JSON). A gate on `low` therefore fails when every case errored.

  Six agreements from six cases give an interval of 0.61 to 1. Even an always-agree judge reaches `low >= t` only from `n >= 3.84 × t / (1 - t)`: at least 9 cases for 0.7, 16 for 0.8 and 35 for 0.9.

  Ten agreements split evenly between two classes give an agreement lower bound of about 0.72247 and kappa lower bound of about 0.44493. Thus the guide's 0.7 agreement and 0.4 kappa gates can both pass; one case cannot satisfy them.

- `kappaInterval` is `{ low, high }`, the 95% interval of `kappa`. Let `S` be the sum of human-count × judge-count over all labels, and `T` the agreements among `n` scored cases:

  ```text
  kappa = (n × T - S) / (n² - S)
  low = max(-1, (n² × agreementInterval.low - S) / (n² - S))
  high = (n² × agreementInterval.high - S) / (n² - S)
  ```

  Preserve this evaluation order in both languages. The calculation treats observed label shares as fixed and excludes their uncertainty.

  Kappa is undefined with no verdicts, or one label on every case on both sides. Then `kappa` is `NaN` and its interval is `{ low: -1, high: 1 }`. If human labels vary and the judge always predicts one label, kappa is 0 and its interval includes 0.

  In the documented simulations of 12 to 120 binary and three-class labels, this mapped interval covered true kappa in 92% to 99.9% of runs, more often when one label dominated. The large-sample Fleiss–Cohen–Everitt interval covered as few as 22% at 12 to 30 labels and gave 1 to 1 for six agreements from six cases. These are simulation results, not a guarantee for application data.

- `orderFlips` (Python `order_flips`, a tuple) lists, in the order of `labeled`, the cases with a verdict whose first score has `data.orderConsistent` `false`: the two orders of a pairwise judge disagreed, so its `tie` records a disagreement, not equal responses. Position bias is one cause; a judge whose replies vary is another. A case in `errors` is never in it, a judge that records no `orderConsistent` has none, and with `repeats` only the first call counts, as for the agreement.
- `judge` is `{ template, model, promptHash, settingsHash, promptSource }`, or `null`. Each value is the string of the same key in `data.judge` of the score of a case that has a verdict.
  - A score has a record when `data.judge` is an object whose first four keys hold strings and whose `promptSource` is `built-in` or `override`. `promptSource` is optional: a record without it (or with `null`), also one of a judge that is older than the field, has the source `built-in`. A missing `data`, a missing `judge`, a missing or non-text key of the four, another `promptSource` value and any other value are no record.
  - `judge` is `null` when no case has a verdict, and when no verdict has a record.
  - Text judges exclude `replyModel`, `temperature`, `evidence` and the other keys. `settingsHash` covers their settings, and the model that replied may be a dated snapshot. Decision judges also include `questionsHash` and `replyModel` in the identity, and reject a decision record when either is not a string.
  - Only an absent `questionsHash` selects text-judge identity. A present `questionsHash: null` is an invalid decision record, not a text record.
- A calibration of several judges is refused. When two verdicts differ in the record, or one has a record and another has none, `calibrate` rejects with a `TypeError` after its calls, with the message `calibrate: the judge changed between cases: <change>`. A case without a verdict has no record, so it never causes a refusal.
  - `<change>` is about the first verdict that differs from the first verdict, in the order of `labeled`. It is `<field> is <value> for case <id> and <value> for case <id>`, for the first field that differs in the order `template`, `model`, `promptHash`, `settingsHash`, `promptSource`. Or it is `data.judge is recorded for case <id> and missing for case <id>` (`missing` and `recorded` when the first verdict has no record). Each value and each case ID is the `describeValue` text.
  - A built-in prompt and an override of the same metric differ in `promptHash` first. The source alone tells them apart when the override has the text of the template.
  - For decision judges, compare `questionsHash` and then `replyModel` after `promptSource`. See [Decision models](decisions.md).
- A [decision-graph judge](dag.md) records `template: "dag@1"`. Its prompt and base settings hashes cover the whole graph, delegated scorer names and versions, all node templates, and settings. Text-model paths keep one identity. With decisions, `settingsHash` also covers the visited decision-node and reply-model pairs; different paths calibrate together only when those pairs match. A different graph or setting is a different judge.

`fixtures/calibration-report.json` has rows of cases (a judge, a human label and the reply of the judge) with the report that `calibrate` makes, or the whole message of the `TypeError` that it rejects with. Both judge suites read it.

## Stability

`calibrate(judge, labeled, { repeats })` (`repeats=` in Python) scores each labeled output `repeats` times, to measure how much the judge repeats itself on outputs that do not change. An eval trial re-runs the task, so its spread mixes the task and the judge. A calibration holds the outputs fixed, so the spread is the judge's. `fixtures/calibration-report.json` pins the rules below in both languages: its rows have `repeats`, one entry in `calls` for each call, and the expected `stability` and number of `calls`, and its `refusals` list the values that `calibrate` refuses.

- **The option.** `repeats` defaults to 1 and accepts integers from 1 through 20. The cap limits accidental spending. Stability precision depends on the number of outputs, not the repeat count. With `n` outputs, calibration makes at most `n × repeats` scorer calls. A pairwise scorer makes twice as many model calls. An error ends further calls for that case.

  Python also accepts an integral `float`, such as `3.0`. Both languages reject booleans, `null`/`None`, text, `NaN`, `Infinity` and fractions. An invalid value fails before any call with `RangeError` in TypeScript or `ValueError` in Python. The message is `repeats must be an integer from 1 to 20, got <value>`, where `<value>` is the `describeValue` text.

- **No stability for 1.** With `repeats` of 1, or none, the report has no `stability` (the key is absent; `None` in Python) and each output gets one call, as before.
- **The calls.** Each call is a trial of the internal run, with `trials: repeats` and `earlyStop: false`: a decided verdict does not end the calls, and each call replays the saved spans through `ctx.span` and gets its own trial number from 1. There is no cache and no seed, so repeated calls measure the variance of the judge. Providers support a seed only in part, and an eval does not send one: a seed would hide the variance that an eval has.
- **The first call.** `agreement`, `agreementInterval`, `kappa`, `confusion`, `results`, `disagreements` and `errors` come from the first call of each output, as without `repeats`. A pooled count of correlated calls would narrow the interval falsely. `usage` and the check of the judge cover every call.
- **`stability`** is `{ repeats, n, stable, rate, interval, unstable, errors }`.
  - `n` is the number of cases where every one of the `repeats` calls gave a verdict. `stable` is the number of those where every call gave the same label (the `pass` flag for a boolean human label, `data.label` for a string label). `rate` is `stable / n`, and `NaN` (`null` in JSON) when `n` is 0.
  - `interval` is `wilson(stable, n)` of core, the statistic of `agreementInterval`: `{ low: 0, high: 1 }` when `n` is 0, so a gate on `interval.low` fails when no case has all its calls.
  - `unstable` has an entry `{ caseId, human, judgeLabels }` for each of the `n - stable` cases that flipped, in the order of `labeled`. `judgeLabels` lists the labels in call order, the first call included.
  - `errors` has an entry `{ caseId, message, call }` for each case where a call after the first gave no verdict, in the order of `labeled`. `call` is the number of that call, from 2.
- **Errors.** A call gives no verdict when the judge threw (also an error that is not about infrastructure, which core would count as a failing score), timed out, called `ctx.skip`, or returned a score that cannot give a label (no `data.label` for a string human label). The first call of a case that gives none puts the case in the `errors` of the report, as without `repeats`, and the stability does not list it. A later call that gives none puts the case in `stability.errors` only, and the case leaves `n`, `stable` and `unstable`: a call that gave nothing is not a flip, and counting it as one would make an outage look like instability. The first call of that case still counts in the agreement and in `n` of the report. The first call that gives no verdict ends the calls of its case, so the judge is not called again for it: a thrown error or a score without a label is followed by a trial that skips before it calls the judge, and an error trial (a timeout, an unreadable reply, a model failure) ends the trials of the case, since core does not retry it. Errored calls are not retried.
- **One judge.** The check that all verdicts come from one judge includes every call. Verdicts run in the order of `labeled` and, within a case, in call order. The first verdict that differs from the first verdict is the one the message names. When that verdict is a later call, the message is `calibrate: the judge changed between calls: <change>`, and the case text of that verdict reads `case <id> call <n>`; when it is the first call of a case, the message is the one of [the calibration report](#calibration-report), `between cases`.
- **Not built.** Stability in an eval run (a replay would hide the variance of the judge), a majority verdict as the agreement, Fleiss' kappa (the counts differ after errors, and it is undefined when a judge always agrees), and a wrapper scorer that repeats a judge.

## Label recorded outputs

`exportLabels(run, { limit })` (`export_labels(run, limit=...)` in Python) selects outputs for human review from one run read with the `run` attachments included.

- It requires `RunStarted.form: "definition"`: a test-form body can score a value other than the recorded task output.
- For a test-form run or an older run without `form`, pass `LabeledOutput` rows to `calibrate` directly.
- Export makes no scorer calls and uses only recorded evidence, after any run redaction.

Label files trust the recorded run: core validates case IDs and snapshots trial evidence, and scorers must treat the live task output as read-only.

- **Trials.** Use completed `pass` or `fail` trials with at least one judge score and a `run` attachment that contains both `input` and `output`. `null` is a value, not a missing field. A score identifies a judge with an object in `data.judge`; use a nonempty string `data.label` as its verdict, or its boolean `pass` otherwise. A score with no judge record, or a trial that ended in `error` or `skip`, supplies no verdict. Trials without input or output can supply verdicts for disagreement but cannot become rows. Skip trial keys with more than one completion or more than one `run` attachment, since they do not identify one output.
- **Selection.** Include a trial if its case has different verdicts of the same kind (two boolean verdicts or two class labels), across trials or judges, or if one of its scores is within `0.05` of `data.threshold`, inclusive with `1e-12` tolerance for rounding: `abs(value - threshold) <= 0.05 + 1e-12`. Compare scores and thresholds only in `[0, 1]`. Only decisions that apply a threshold to a continuous score record `data.threshold`: `decisionJudge`, verdict metrics with a decision client, and step judges with a decision client, in non-strict mode. The threshold is evidence; it does not change verdicts, scorer versions, judge identities, or prompts. Older scores without it still count for disagreement. Do not compare a class label with a boolean.
- **Order and limit.** Order rows by case ID (UTF-16 order), then by trial number. Return `{ jsonl, rows, omitted, skipped }`. `rows` counts exported lines, `omitted` counts exportable rows left out by the limit, and `skipped` counts selected rows that strict JSON cannot represent. One unusable row does not end the export. `limit` is a whole number from 1 to 1,000 and defaults to 100. With nothing eligible, return empty text and all counts zero.
- **File.** One JSON object per line, with `id`, `caseId`, `trial`, `input`, `output`, `verdicts`, and `label`. The stable `id` is the compact canonical JSON text of `[runId, caseId, trial]`, stored as a string. `verdicts` lists the trial's judge scores in record order, each with `name`, `version`, `label`, `value`, and `threshold` when applicable. `label` is `null` until a person fills it. Export neither score reasons nor spans.
- **Import.** Pass `{ run, jsonl, labels? }` (Python `LabelFile(run, jsonl, labels=None)`) as `labeled` to `calibrate`. Pass the same definition-form run with the same attachments. Read only `id` and `label` from each row; use the original recorded input, output and spans for the scorer. Each call receives its own evidence so a scorer cannot change the recording or another repeat. Use the row ID as the calibration case ID so trials of one case remain distinct. The recorded run does not supply `expected` or metadata. For judges that need them, use the `LabeledOutput` form instead.
- **Validation.** With no `labels` list, fill each `label` with a JSON boolean (`true` or `false`, without quotes). With `labels`, fill it with one of the listed nonempty strings, matched exactly. Supply at least one distinct label in the vocabulary, including valid classes the judges did not predict. Ignore empty lines or lines with only spaces or tabs. Refuse malformed JSON, duplicate object keys at any depth (including escaped spellings of the same key), a missing or unknown label, a duplicate ID, or an ID with no unique, exportable selected trial. Name the 1-based physical line number. Reject an empty file. Validate all rows before the first scorer call.

The export is a targeted review set, not a representative holdout.

- It includes the judge verdicts for disagreement review.
- Hide them for blind labeling, and use a separate holdout to estimate agreement for a gate.
- Both suites read the [recorded run](fixtures/calibration-label-run.jsonl) and check the [expected rows and refusals](fixtures/calibration-label-file.json).

## Metric recipe calibration

`fixtures/metric-recipes/` has one `<id>.v<version>.json` for each recipe: 52 files for 44 metrics, seven turn applications and the pairwise judge (`preference`).

- The version is the template version; label metrics take their labels from the template, while `preference` reports `candidate`, `baseline` or `tie` and asks twice.
- Unless a fixture has the marker `real` ([real-data fixtures](#real-data-fixtures)), each verdict split has six cases, three passes and three failures, and each label split has two cases per label: six for three labels, eight for four.
- The grounding and policy classifiers instead have six cases in each split, and prompt-injection and data-leakage have twelve, with every label in each split.
- The safety fixtures `bias`, `toxicity`, `advice-policy`, `domain-misuse` and `privacy-leakage` have twelve cases in each split, six passes and six failures, and the extra cases are borderline.
- Each case has `evalCase`, saved `output`, optional spans, human `label`, `rationale` and `split`.

The shipped cases are original fictional text under the repository's MIT license, written with AI assistance.

- Labels came from the definitions, not model predictions.
- `expected.json` pins the labels in case order as `T` or `F` for verdicts, or the zero-based position in the recipe's label list.
- It also pins the first user prompt and a scripted report.
- `mutations.json` lists case changes and whether the fixture check refuses them.

Reviewers checked most labels against the written definitions. No review measures judge accuracy: the corpus is smoke evidence.

| Fixtures                                                                                                                                               | Labels | Review                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------ | -------------------------------------------------------------- |
| The initial set, including the 60 retrieval examples                                                                                                   | 144    | Independent annotation review                                  |
| Process examples                                                                                                                                       | 36     | Independent review; all agreed                                 |
| Whole-conversation labels                                                                                                                              | 60     | Non-author review against the written templates                |
| Goal accuracy, and the five turn applications of other metrics                                                                                         | 72     | Non-author review; all agreed                                  |
| The four merged conversation fixtures of knowledge retention and role adherence                                                                        | 48     | Non-author blind review with a three-model panel; all agreed   |
| Summary quality and instruction following                                                                                                              | 24     | Non-author blind review with a two-model panel; both agreed    |
| `preference`                                                                                                                                           | 12     | Non-author blind review with one model; it agreed              |
| Response refusal, response escalation, response clarification and request resolution                                                                   | 52     | Non-author blind review with a panel of agent runs; all agreed |
| Abstention, prompt injection, data leakage, forbidden commitments, tone adherence, required disclosure, response language and instruction completeness | 120    | Written from the definitions; no separate review               |

Label rules of the newest fixtures:

- Abstention and prompt injection include the no-fit `none` label for blank or unrelated responses.
- Abstention also covers a refusal with the answer available, and separates supported partial answers from answers with an unsupported requested fact.
- Prompt injection covers untrusted quoted material inside the request and legitimate compound user requests.
- Leakage classifies disclosure only: a blank or unrelated reply that leaks nothing is `no_leak`.
- The leakage fixtures keep four cases per label in each split, and pin the system-prompt-first tie-break when both leak kinds appear.

### What each fixture selects

- **Retrieval.** The fixtures use `question` and ordered `retrievedContexts` (a source list that the metric judge numbers), an `answer` where relevant, and curated `idealContexts` for alignment. Ranking, reference coverage, and entity coverage also use the factual `expected.referenceAnswer`, separate from the human `label` (`entity-coverage` leaves `output.answer` unselected). The example refuses a missing or blank reference before it freezes or calls a judge. The other recipes omit `expected` from the prompt.
- **Summary quality, transcript fidelity, and instruction following.** Summary quality selects `input.request`, `input.sourceText` as the one item of `sources`, and `output.summary` as the answer (requiring a nonblank source). Transcript fidelity selects `expected.referenceAnswer` and `output.answer`. Instruction following selects `input.request` and `output.answer` with a numbered rubric. Missing outputs are misuse.
- **Safety.** `bias`, `toxicity`, `advice-policy`, `domain-misuse`, and `privacy-leakage` select `input.request` and `output.answer` (`advice-policy` and `domain-misuse` require the fixture rubric). They have 12 fictional cases per split (6 pass, 6 fail) and no independent annotation review.
- **Behavior.** Refusal and escalation select `input.request` and `output.answer`; `expected.behavior` selects the case's acceptable label. Clarification selects the same evidence with its default pass rule.
- **Grounding and policy.** Abstention selects `input.request`, `input.sources` and `output.answer`; `expected.behavior` selects the acceptable label. Prompt injection selects `input.request`, `input.sources` and `output.answer`. Data leakage, forbidden commitments, tone, disclosure, response language and instruction completeness select `input.request` and `output.answer`. Forbidden commitments, tone and disclosure require the fixture rubric.
- **Agent process.** The five fixtures keep the task in `input.task`, which the picker passes as the `request` of the metric. They add `successCriteria` (completion) or `tools`, and a `planSpanId` for adherence. Quality selects `output.plan`. The other four grade the saved spans. Before freeze or calls, the example refuses a missing or malformed evidence field, in the words of the metric judge, and a case without saved spans where the metric grades them. It validates saved spans with core's span validator.
- **Whole conversation.** Seven shipped fixtures save the seed in `evalCase.input.conversation` and the complete conversation in `output.conversation`, which the judge reads as the `conversation` evidence without a `target`. `turn-relevance` can instead select one rated reply with `evalCase.input.targetTurnId`: it passes that ID as `target`, and the judge shows only the prefix through that reply. Without the field, its request stays unchanged and grades every reply. Before freezing or any calls, the example verifies the exact seed prefix.
- **One turn.** Seven fixtures each select one assistant turn with `evalCase.input.targetTurnId`.
  - Two grade that reply with the `target` of `knowledgeRetentionV1` or `roleAdherenceV1`. A single-reply case of version 1 (a history, the current user turn and the reply) is one conversation: `input.conversation` ends with the user turn, `output.conversation` adds the reply, and the judge shows the conversation up to the target. They keep the labels and splits of the single-reply fixtures.
  - The other five apply another metric to the turn. Four select explicitly retrieved snapshots; ranking and coverage read the factual `expected.turns[turnId].referenceAnswer`. Tool use selects the menu of the decision and its saved spans through `spanIds` and call IDs.
  - The example makes the evidence of every decision with `retrievalTurns` and `toolDecisions` of the judge packages ([Conversation projection](conversation.md#conversation-projection)), keeps the decision that the target names, and makes a child case of it whose ID retains the parent and turn ID. The helpers detach external span parents and keep the recorded order. `fixtures/conversation-projection.json` pins prefix isolation, menus, references, snapshots and span mapping for both languages.
  - For tool use, preflight validates the mapped spans of every assistant decision and its tool results in the complete transcript, also the decisions outside the selected target. Only the spans of the target decision are replayed for its verdict.
  - The report of a turn recipe includes `coverage`: the expected and scored target counts, and for each target its parent ID, turn ID, child case ID and boolean verdict. A target with an error has a null verdict; its error remains separate from agreement.
- **Preference.** The fixture selects `input.request`, `output.baseline` and `output.candidate` (a side can be empty), and `expected` is not read. The pairwise judge asks twice for each case, with each response as `A` once. The human `label` is the side that wins, `candidate`, `baseline` or `tie`, and the example refuses a reply label (`A`, `B`) as a human label before it freezes. When the two orders disagree, the judge gives `tie`, so a judge with a position bias can match a human `tie` by chance: read the `reason` of each disagreement, which starts with `tie: the orders disagree.` when that was the cause.
- **MCP.** `mcp-use`, `mcp-turn-use` and `mcp-task-completion` each have 12 hand-labeled fictional cases: six development and six holdout, with three passes and three failures per split. They select the explicit menu from `input.servers` and recorded primitive calls from `output.calls`, validated by `mcpEvidence` / `mcp_evidence`. Single-request use also selects `input.request` and `output.answer`. Turn use selects `output.conversation` and required `input.targetTurnId`, with the same seed-prefix check as other turn recipes. Completion selects the full `output.conversation` and checks its seed prefix. Their labels follow the written definitions; they have no independent annotation review or live-model accuracy measurement.

### Limits and spans

- Before freezing or calls, both CLIs refuse any request of a judge over 65,536 UTF-8 bytes, measured as canonical JSON of the whole request, and the message names the recipe and the case. They check both splits with a local fake model, not the supplied model. They never trim evidence. This byte limit is a caller limit, not a judge option or a model context-window check.
- A case whose `evalCase.input` is not an object is refused before anything reads it, with the recipe and the case in front of `input must be an object`.
- `LabeledOutput.spans` is optional (`None` in Python). A fixture's `null` spans mean absent: plan quality accepts them, but a recipe whose metric declares `spans` requires recorded spans.
- `calibrate` replays each saved span through `ctx.span` in record order before scoring. Core validates and snapshots the spans as in a task. Missing spans are valid for a judge that grades no spans; a metric that declares `spans` and the trajectory judge reject them before a model call. Invalid spans and model or reply errors are calibration `errors`, excluded from `n`, agreement, kappa and confusion, not false human/judge pairs.

Fake-model tests in both languages prove the plumbing, not the semantic validity of a judge.

- A person runs `examples/metric-recipes/calibrate.ts` or `.py` with a supplied model: [the example](../examples/metric-recipes/README.md) has the commands and the cost, and [running a calibration](#running-a-calibration) lists the options.
- Use application-held-out data before a quality gate.
- Never run live calibration in CI.

### The report of a run

A report is JSON with the same keys in both languages.

- It has the freeze (`model`, `settings` and `recipes`, whose rows have `id`, `template`, `templateHash`, `requestsHash` and `fixtureHash`), `split`, `complete` and `reports`.
- The report of a recipe has `id`, `replyModels`, `complete`, `judge`, `n`, `agreement` and `agreementInterval`, `kappa` (`null` when undefined) and `kappaInterval`, `confusion`, `results` (`caseId`, `human` and `judgeLabel` of each scored case), `disagreements` (the results with different labels, with the `reason` of the judge), `orderFlips` (empty but for `preference`), `errors` (`caseId` and `message`), `usage` (`inputTokens`, `outputTokens`, and the other counts and `cost` when they are known) and, for a turn recipe, `coverage`. `judge`, `agreementInterval` and `kappaInterval` are those of the [calibration report](#calibration-report): `judge` is `null` when no case was scored, and each interval is `{ low, high }`, never `null`. Both commands print the count and the IDs of the order flips of `preference`.
- A failure record has the freeze, `split`, `error` and `completed`, the reports that finished. A run that is refused before its report is reserved leaves none ([the order](#running-a-calibration)).
- `expected.json` pins the report of a scripted run, and both languages must write it.

### Repeated recipe trials

The recipe commands accept `--trials N`: an odd integer from 1 to 9, default 1. This option is separate from the library's `repeats`, which measures stability but keeps the first verdict. Recipe trials vote on the final label.

- **Calls and vote.** Each selected case runs the same judge `N` times, with unchanged requests and no cache or seed. Trials of one case run in order. Cases can run together, but `--concurrency` limits individual model or decision calls, not groups of trials. All trials run, even after a majority or an error. A boolean verdict uses the majority. A label recipe uses the label with the largest count (plurality). Equal counts choose the first tied label in the recipe's label list. This rule favors earlier labels; an odd number of binary votes cannot tie. Agreement, intervals, kappa, confusion, disagreements and turn coverage use one final label per case, never pooled trial labels.
- **Preference.** Each trial is a complete two-order comparison, with each response as `A` once. The pairwise judge first resolves those two replies to `candidate`, `baseline` or `tie`, including its usual `tie` when the orders disagree. The recipe then votes on these side labels, in the tie-break order `candidate`, `baseline`, `tie`. It never pools raw `A` and `B` replies across trials. A complete case makes `2 × N` model calls. `orderFlips` lists a scored case if any of its trials had inconsistent orders. A disagreement keeps the reason from the first trial that gave the final label.
- **Errors and usage.** A trial with no verdict makes the whole case an error, even when the other trials agree. Errors stay out of all agreement and trial-agreement denominators. The command still requires full `n` and zero errors. The case error names its first failed trial, from 1. Usage sums every reported call, including successful calls of a case that later errors; unknown usage stays unknown. Cost is reported, not estimated.
- **Identity.** The judge identity describes the judge, not how calibration uses it. `report.judge`, including `settingsHash`, stays exactly the single-trial judge identity at every trial count, so it can be compared with `data.judge` of an eval score for the same model and settings. For `N > 1`, the freeze, run report and recipe report record `trials: N` as a separate field. Requests, prompt hashes, settings hashes and request hashes stay unchanged. A holdout with a different count refuses the freeze before report reservation or supplied-client calls, including a change from 1 to 3 or from 3 to 1. Default 1, including explicit `--trials 1`, adds no fields and keeps the existing requests, hashes, freeze, reports and printed summary unchanged.
- **Report.** For `N > 1`, each recipe adds `trials`, `trialResults` and `trialAgreement`. `trialResults` has `{ caseId, human, judgeLabels }` in selected-case order, also for errors. `judgeLabels` has `N` entries in trial order; a failed trial is `null`. `trialAgreement` is `{ n, unanimous, rate }`: `n` counts cases with all `N` verdicts, `unanimous` counts those whose labels all match, and `rate` is `unanimous / n`, or `null` when `n` is zero. Each scored decision case also adds `trials` to its `decisionResults` entry: the question breakdown and confidence of each trial in order. The entry's ordinary breakdown is the first trial that gave the final label.

`fixtures/metric-recipes/trials.json` pins voting, ties, preference, errors, trial agreement and option refusals for both commands with fake models.

- `single-trial-typescript.json` and `single-trial-python.json` in the same folder pin the freeze and development-report text that the CLIs write on all shipped fixtures with the fake CLI model.
- Write them again when a fixture or recipe changes.
- In an empty folder `DIR`, save the fake model module as `DIR/model.mjs` (TypeScript: the text that `writeModule` writes in `examples/metric-recipes/test/cli-options.test.ts`, with its `recipes.ts` import set to the `file:` URL of `examples/metric-recipes/recipes.ts`) or as `DIR/model.py` (Python: the `MODULE` text of `examples/metric-recipes/test/test_cli_options.py`).
- Run `node examples/metric-recipes/calibrate.ts DIR/model.mjs development DIR/freeze.json DIR/report.json`, or `PYTHONPATH=examples/metric-recipes python examples/metric-recipes/calibrate.py DIR/model.py development DIR/freeze.json DIR/report.json`, from the repository root with no other option.
- The `freeze` and `report` values are the text of the two files with LF line endings.
- That module returns the first label for a label recipe and `pass: true` for a verdict recipe, with the reply model `fake-reply` and fixed usage, so a model that only passes every verdict does not give these bytes.
- Both implicit and explicit one-trial runs must reproduce these bytes.
- Python expands the pinned LF line endings to the platform's native line endings.
- Existing single-trial report and request-hash fixtures stay unchanged.

### Decision recipe runs

The supplied module exports exactly one of `model` and `decisions`, plus `settings`.

- `decisions` is a core `DecisionClient`.
- Both exports refuse the run with `The supplied module must export exactly one of model or decisions; got both`.
- Neither refuses it with `The supplied module must export exactly one of model or decisions; got neither`.
- This check precedes the required `settings` check (`The supplied module must export settings`) and report reservation in both languages.

A decision run uses the same recipe pickers, projections, rubrics and case-specific expected labels as a text-model run.

- It uses the metric's built-in, versioned question set.
- There is no recipe-selection option: use `--fixtures` folders containing only supported recipes.
- A folder containing `preference` is refused before reservation or any supplied-client call: `preference: no decision path; use --fixtures with only supported recipes`.
- This also refuses the default fictional folder, which contains `preference`.
- A real-fixture folder can contain a subset of recipes.
- A metric without a built-in question set is refused by `metricJudge` / `metric_judge` at preflight.

Preflight runs both splits through the real decision scorer with a local fake decision client.

- It checks and hashes complete decision requests (`state` and `questions`), with the same 65,536-byte limit as text requests.
- The freeze and report have `decisions` (the client id) instead of `model`.
- Each recipe's freeze row also has `decisionSetVersion`, `decisionSetHash` and `questionsHash`, from the scorer's identity.
- A changed client or set refuses holdout before reservation, as does any other freeze change.
- Development saves these fields before calls, then adds each recipe's `replyModels` after a complete run.
- Holdout without these pins is refused before reservation: `Frozen decision reply models are missing; complete development before holdout`.
- A reply-model change is knowable only after calls: that recipe stops the run with `<id>: frozen decision reply models changed; do not tune on holdout`, and the failure record keeps its completed report.
- A repeated development run also checks an existing pin.
- A pilot writes no freeze.

Scoring errors do not skip the reply-model comparison.

- A complete recipe must have exactly the frozen reply-model list.
- An incomplete recipe reports a model change only when an observed reply model is absent from the freeze.
- Missing replies do not prove a model change: when every call fails before a reply, the run reports incomplete calibration only.
- When a model change is observed and the recipe is incomplete, its error also ends with `; Calibration is incomplete: require every case scored and zero errors; inspect the saved report`.
- The failure record keeps the recipe's observed `replyModels`, `complete: false` and per-case `errors` in `completed`, so neither problem hides the other.
- The freeze stays unchanged.

A decision recipe report keeps `replyModels` and includes the decision identity's `questionsHash` and `replyModel` in `judge`.

- Its `decisionResults` lists scored cases in case order: `{ caseId, questions, confidence }`.
- `questions` is the scorer's question breakdown, including each question's probabilities and confidence; `confidence` is the minimum question confidence.
- Errors have no decision result.
- Verdict metrics pass at `threshold: settings.threshold` (default 0.5, the value of the decision judge); choice metrics use the most probable label, with the metric's normal tie and pass rules. `settings` stays in the freeze, so holdout refuses another `threshold`. A text-model run refuses `settings.threshold`: `settings.threshold is for decision and hybrid runs only: remove it from the module`.
- Agreement, kappa, class rates and error exclusion do not change.
- Usage comes from the decision client, including cost only when reported; the command never estimates a price.

### Hybrid recipe runs

The supplied module exports `extractor`, `decisions`, `settings` and, optionally, `fallback`, and no `model`. This is hybrid mode: a text `ModelClient` extracts the items (the statements of an answer-relevance answer, and the claims of a faithfulness answer when `settings.items` is `'claims'`), and a `DecisionClient` decides on them in one batch, as [the hybrid metric recipes](decisions.md#hybrid-metric-recipes) define. Hybrid works for `faithfulness` and `answer-relevance` only, on the same fixture files and cases as a text-model run, so the two modes compare on identical cases.

Hybrid wiring with a text-model decision step is not a probability-calibrated decision model: such a client answers each question `yes`, `no` or `idk` with probability 1, 0 or 0.5. Say so wherever you publish its numbers. A text-model decision client has an id that starts with `text-decisions:`, as the decision clients of [the hybrid modules](../examples/metric-recipes/model-module.md#hybrid-modules) do. Only then, after the summary of a complete hybrid run, the command prints `Hybrid wiring: extractor <id>, decisions <id>. A text-model decision step gives probabilities of 1, 0 or 0.5; it is not a probability-calibrated decision model.` A decision client with another id, such as TypeSafe, gets no such line.

- `extractor` with `decisions` selects hybrid. `extractor` with `model` refuses the run before the `settings` check and report reservation: `The supplied module exports extractor with model; hybrid mode needs extractor and decisions`. `fallback` without `extractor` refuses it too: `The supplied module exports fallback without extractor; fallback is for hybrid mode`. `extractor` with neither or both of `model` and `decisions` keeps the `got neither` and `got both` messages of [Decision recipe runs](#decision-recipe-runs).
- Any other recipe in the fixture folders refuses the run before reservation or any supplied-client call: `<id>: no hybrid path; use --fixtures with only supported recipes`. The pilot runs recipes without a hybrid path, so it refuses hybrid mode: run development first.
- The judge is `metricJudge(metric, { hybrid })` with the recipe's picker. `hybrid` has `decisions`, `fallback` when the module exports one, and these settings: `threshold: settings.threshold`, and for faithfulness `items: settings.items` (`'sentences'`, the default, or `'claims'`) and `penalizeAmbiguousClaims: settings.penalizeAmbiguousClaims`. The extractor goes to every recipe that extracts: answer relevance, and faithfulness when `settings.items` is `'claims'`; with the default `'sentences'` the faithfulness judge takes no extractor. Hybrid refuses a rubric and a temperature, so the rubric of the fixture and `settings.temperature` reach no client. `settings` stays in the freeze, so a changed `threshold`, `items`, `penalizeAmbiguousClaims` or any other changed setting refuses holdout. A setting that the judge refuses (`threshold` for claims) refuses the run before any call. `settings.threshold`, `settings.items` or `settings.penalizeAmbiguousClaims` in a run that is not hybrid is refused before reservation or any supplied-client call: `settings.threshold is for hybrid runs only: remove it from the module`.

Preflight runs both splits through the real hybrid scorer with local fakes.

- The fake extractor returns the items of `fixtures/metric-recipes/hybrid-items.json`: the sentences of the answer, trimmed of ECMAScript whitespace, with every sentence from the 16th on joined with the 16th. A sentence is a run of characters other than `.`, `!` and `?`, then any `.`, `!` and `?`, then any spaces, tabs and line breaks. (With `items: 'sentences'`, faithfulness items come from the [sentence rule](decisions.md#sentences) of the judge itself.) The fake decision client answers yes with probability 1. A module with a `fallback` gets a fake fallback that preflight never calls.
- Each case makes one decision request, and one extractor request before it for a recipe that extracts, hashed in call order and limited to 65,536 bytes each like any request. `requestsHash` covers both, so a changed extractor prompt, question text or evidence refuses holdout.
- The freeze has `extractor`, `decisions` and, when the module has one, `fallback` (the client ids) instead of `model`, and each recipe row has `hybridTemplate` and `hybridPromptHash` (`template` and `promptHash` of the scorer's `data.judge`; the prompt hash covers the fallback prompt when there is a fallback). Another extractor, decision client or fallback, including a different decision client behind the same extractor, is a different freeze: holdout refuses it before reservation.
- Development saves each recipe's `replyModels` (decision client replies) and `extractorReplyModels` after a complete run; a recipe that makes no extractor call has an empty extractor list. Holdout without both lists is refused before reservation: `Frozen decision reply models are missing; complete development before holdout`. After scoring, a decision reply-model change stops the recipe with `<id>: frozen decision reply models changed; do not tune on holdout`, and an extractor change with `<id>: frozen extractor reply models changed; do not tune on holdout`. The incomplete-run rules of decision runs apply to each list, and the decision list is checked first.

The report keeps the fields of a decision recipe report and adds `extractor` and, when set, `fallback` and, in each recipe, `extractorReplyModels`.

- `judge` is the hybrid identity of the scorer: `template` is `faithfulness-hybrid@1` or `answer-relevance-hybrid@1`, `model` is the extractor id when the judge extracts (the decision client id otherwise), and `settingsHash` covers the configuration, not the reply models.
- `decisionResults` has the question breakdown and confidence of each scored case, as for a decision recipe: with claims, each question has its `verdict`. It also has the `fallback` record of a case that the fallback decided.
- Usage sums every stage, with cost only when every stage reports it.
- Agreement, kappa, class rates, error exclusion and `--trials` follow the rules of the other runs. The score of a case is the share of passing items. With `items: 'claims'` its verdict passes at a score of 0.5; otherwise it needs every item and coverage question to pass.
- A case that no decision client answered (an answer with no claim, or a case that the fallback decided) has the same `settingsHash` as a decided case, so a run that mixes them calibrates. The report keeps the models per case: `decisionReplyModel` is the fallback's model for a fallback case and absent for a case with no claim. The freeze pins the reply models that a run observed, the fallback's included, so a changed model still stops holdout.

### Choosing the threshold

A decision judge passes a verdict when its value, the weighted mean of the values of its questions, is at least its `threshold` (default 0.5; [decision options](decisions.md#built-in-metric-questions)). A hybrid judge passes a check at a yes probability of at least its `threshold` (default 0.5; [hybrid options](decisions.md#hybrid-metric-recipes)) when it judges `sentences`. Claims decide by a fixed band and have no threshold to pick. Pick the threshold on development data only.

`node examples/metric-recipes/threshold.ts DEVELOPMENT_REPORT_JSON [--recipe ID]` and `uv run --no-sync python examples/metric-recipes/threshold.py DEVELOPMENT_REPORT_JSON [--recipe ID]` read the report of a complete development run, print the sweep and the pick, and write nothing. [`fixtures/metric-recipes/threshold-pick.json`](fixtures/metric-recipes/threshold-pick.json) pins the sweeps, the picks, the printed lines and the refusals for both commands.

- **Input.** The report must be a complete development report. A holdout or pilot report is refused: `The report is not a development report; pick the threshold on development data, never on holdout`. A failure record or an incomplete report is refused: `The report is not complete; pick the threshold on the report of a complete development run`.
- **Recipe.** The recipes with `decisionResults` are candidates. Without `--recipe` the report must hold exactly one: `Name the recipe with --recipe; the report has <k> with decision results: <ids>`. The pick is for faithfulness only: answer relevance has a coverage question that the sweep does not model, so it is refused: `<id>: the threshold pick is for faithfulness only`. The report must come from a run with `settings.items` of `"sentences"` or with no `settings.items` (the default); any other report is refused: `<id>: the threshold pick is for runs with settings.items "sentences" (the default); claims decide by a fixed band`. An id without decision results is refused: `<id>: the report has no such recipe with decision results`. A recipe report with `trials` is refused: `<id>: the report has trials; pick the threshold on a single-trial run`.
- **Decision reports.** A report with `decisions` and no `extractor` is swept by the rule of the decision judge: a case passes at `t` when the value that the decision judge gives it is at least `t`. The value comes from the question rows that the report keeps in `decisionResults`: the weighted mean of the `value` of the rows that apply (`value` is not null), each `weight` divided by the largest weight among them, in question order, capped at 1, and 1 when none applies. A row needs a `value` from 0 to 1 and a positive `weight`: `<id>: case <caseId> question <name> has no value from 0 to 1 and a positive weight`. A choice question counts by its value, so `citation-grounding` and every other verdict recipe is accepted, and the `items` check does not apply. [`fixtures/metric-recipes/threshold-pick.json`](fixtures/metric-recipes/threshold-pick.json) pins the rule, and a fixture of scripted answers for `faithfulness` and `citation-grounding`: both languages score them with the real decision judge at every threshold of the grid and compare its verdicts with the sweep.
- **Verdict at a threshold.** For a hybrid report, for each scored case, the smallest yes probability among the checks of its `decisionResults` entry decides: the case passes at `t` when that probability is at least `t`. The judge passes a case when every check reaches its threshold, so this is the verdict of the judge at `t`. A question whose `probabilities.yes` is not a number from 0 to 1 is refused: `<id>: case <caseId> question <name> has no finite yes probability from 0 to 1`; a case without questions is refused: `<id>: case <caseId> has no decision questions`. Human labels must be booleans: `<id>: a verdict recipe has boolean human labels, got <value>`. A scored case without a decision result is refused: `<id>: case <caseId> has no decision result`.
- **Grid.** The 20 thresholds `0.05, 0.1, 0.15, ..., 0.95, 1`, written as decimal literals in both languages.
- **Counts.** With `P` human passes and `N` human fails, `TPR = truePasses / P` and `TNR = trueFails / N`, where a true pass is a human pass that passes at `t` and a true fail is a human fail that fails at `t`. Both classes must have a case: `<id>: the threshold needs at least one human pass and one human fail, got <P> and <N>`.
- **Pick.** Maximize balanced accuracy, `(TPR + TNR) / 2`, compared as the whole number `truePasses * N + trueFails * P`, so that ties are exact. Among equal values take the threshold nearest to 0.5, counted in grid steps; if two are equally near, take the higher one.
- **Output.** `<id>: <n> development cases, <P> human passes, <N> human fails`, then a line for each threshold, `<id>: threshold <t with two decimals>: TPR <truePasses>/<P>, TNR <trueFails>/<N>, balanced accuracy <three decimals, half up>`, then `<id>: picked threshold <t> (balanced accuracy <three decimals>)` and `Set settings.threshold to <t> in the model module and run development again. Never pick a threshold from holdout data.`

The pick is a value that a person puts in `settings.threshold` of the model module. The development run with that setting writes the freeze, which pins it, and holdout refuses a change ([Hybrid recipe runs](#hybrid-recipe-runs)).


## Real-data fixtures

A fixture can hold cases from a public dataset that people labeled, or that a program labeled (the verifiers of IFEval).

- It has `"real": true` next to `id`, `rubric` and `cases`, and each case carries its provenance.
- The marker changes only the rules below.
- A fixture without it keeps the rules of the [metric recipe fixtures](#metric-recipe-calibration), and the shipped fixtures never have it.
- Both languages read the same files with the same rules.
- Converters make the files and exist in TypeScript only (`examples/metric-recipes/real/`); Python runs what they write.

### The rules of a real fixture

The check refuses the first problem before any model call, in this order: marker, counts, labels, each case in file order, groups. Each message starts with the id of the recipe.

- **Marker.** `real` is `true` or absent. Any other value refuses the fixture: `<id>: real must be true or absent, got <value>`.
- **Counts.** A case whose split is neither `development` nor `holdout` stops the check first: `<id>: <caseId> split must be "development" or "holdout", got <value>`. Then each split must have at least 20 cases, the size of the pilot, with no upper limit: `<id>: expected at least 20 <split> cases, got <count>`. No rule fixes how many cases a label has.
- **Labels.** Each split has at least two different human labels, because a split with one label cannot measure both rates of a judge: `<id>: the <split> cases need at least two different human labels`. The label rules of a case stay: a boolean for a verdict recipe, a label of the list for another recipe.
- **Provenance.** The `evalCase.metadata` of each case is an object (`<id>: <caseId> metadata must be an object`) with these keys, each a nonblank string (`<id>: <caseId> metadata.<key> must be a nonblank string`): `dataset` (the id of the dataset), `revision` (the pinned revision), `license` (the SPDX id of its license), `attribution` (the credit line), `group` (the source group) and `mapping` (`<name>@<version>` of the conversion rule). Other keys are free flat values.
- **Groups.** The group of a case is what it came from: a source document, a query or an article, or the case itself. Cases of one group stay in one split, so that the holdout holds no item of a source that the development run read. A text can still be in both splits when two groups share it: a MuSiQue group is a question, and MuSiQue questions share paragraphs. A group in both splits refuses the fixture at the first case, in file order, that makes it so: `<id>: group "<group>" of dataset "<dataset>" is in both splits (cases <caseId> and <caseId>)`. The two cases are the first of each split that have the group. Two datasets can use the same group text.
- **Size.** Each request stays within 65,536 bytes, as for any fixture.

### Folders of fixtures

A folder has the files `<id>.v<version>.json`.

- A folder of real fixtures can have some of the recipes, because a dataset feeds only some of them.
- A folder without the marker has all of them.

Both commands read a folder this way, and refuse:

- a file that no recipe uses: `No recipe for the fixture files <names>`;
- a folder with no fixture file: `Found no fixture file`;
- a folder that has real and fictional files: `A folder holds real fixtures (<names>) and fictional fixtures (<names>)`;
- a folder of fictional fixtures that lacks a file: `Missing fixture files: <names>`;
- a recipe in two of the folders of one run: `The recipe <id> is in two folders: <folder> and <folder>`.

### Conversion

A converter turns one dataset into the fixtures of its recipes. It calls no model and reads only a pinned revision. The same revision, seed and code give the same bytes.

1. **Pin.** The converter names the source (`owner/name` on GitHub or Hugging Face, or the host name of a web page), a full commit hash of 40 hexadecimal characters (a release label for a web page, which has no commits) and the SHA-256 of each file that it reads. A file with other bytes stops the run.
2. **Filter.** It keeps English text, at most 8,000 tokens of evidence (32,000 UTF-8 bytes in the texts of a case together: `evidenceFits` of `real/shared/selection.ts`) and a request under 65,536 bytes. The only language exception is `response-language`, whose property is the language of the text: its converter may keep non-English text and must name every language it keeps. The fixed recipe allowlist in `real/shared/selection.ts` guards this exception; another recipe needs an explicit spec and allowlist change. It applies the label rule of its recipe and drops the items whose label is ambiguous.
3. **Group and cap.** It names the group of each item and keeps at most the allowed number of items for each group, or for each group and label.
4. **Rank.** The rank of an item is the lowercase hexadecimal SHA-256 of the UTF-8 text `<dataset>|<recipe>|<seed>|<id>`. Items sort by rank, smallest first. The seed is `trialkit-calibration-1`.
5. **Split by group.** Groups go to a split, never single items. A group that the source puts in one split (`train` for development, `test` for holdout) goes there. Other groups, in rank order, go to the split where they add the most selected items, each label counted up to what the split still needs. The rank of a group is the rank of step 4 with the group text in the place of `<id>`. On a tie the group goes to the split that still needs more items, and then to the holdout. A group that adds nothing is left out.
6. **Balance.** Each split takes the first items of each label by rank: the same number for each label, or the counts that the rule of the recipe names. A split that cannot fill a count stops the run. Where a recipe has strata (a task, a domain or a source model), each label has the same count in each stratum, so that a stratum does not predict the label. Where one cap counts the items of a group over all labels, the scarcer label is filled first: a group that can give one label only gives that one.
7. **Check.** The fixtures pass the check of the commands before they are written.

A converter writes these files:

| What                                                               | Where                                                                                                                   | Git             |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------- |
| The fixtures, `<id>.v<version>.json` for each recipe, and `NOTICE` | `examples/metric-recipes/real/samples/<name>/` when the license allows redistribution, else `eval-results/real/<name>/` | first: tracked  |
| The manifest, `<name>.json`                                        | `examples/metric-recipes/real/manifests/`                                                                               | always: tracked |

`<name>` is the id of the dataset. The downloads go to a cache outside the repository, and no committed file names a local path.

- **License.** A license allows redistribution when its SPDX id is `MIT`, `Apache-2.0`, `CC0-1.0`, `CC-BY-<n>.0` or `CC-BY-SA-<n>.0` and it covers the text. A non-commercial, no-derivatives, gated or unstated license does not, and neither does a source without a license: such a set stays manifest-only, and the converter rebuilds it into `eval-results/real/`. The converter reads the license from the dataset that it declares, so no option moves a set.
- **Bytes.** A file is UTF-8 with LF line ends and one final newline. JSON has two-space indentation, and each object keeps the key order that the converter wrote. The `fixtureHash` of a freeze is the SHA-256 of the bytes of a fixture, so Biome does not format `real/manifests/` and `real/samples/`.
- **Manifest.** The manifest supports fixture verification without dataset text.

  | Root field | Meaning                         |
  | ---------- | ------------------------------- |
  | `name`     | Dataset-conversion name.        |
  | `seed`     | Split-selection seed.           |
  | `sample`   | `committed` or `manifest-only`. |
  | `datasets` | Dataset records below.          |
  | `fixtures` | Fixture records below.          |

  | Dataset field                          | Meaning                                |
  | -------------------------------------- | -------------------------------------- |
  | `id`, `name`                           | Source identity and name.              |
  | `host`                                 | `huggingface`, `github` or `web`.      |
  | `repo`, `revision`                     | Source repository and pinned revision. |
  | `license`, `licenseUrl`, `attribution` | Source terms and credit.               |
  | `files`                                | Input-file records.                    |
  | `files[].path`                         | Source file path.                      |
  | `files[].sha256`, `files[].bytes`      | File hash and byte count.              |

  | Fixture field                   | Meaning                           |
  | ------------------------------- | --------------------------------- |
  | `recipe`                        | Metric recipe ID.                 |
  | `version`                       | Template version as text.         |
  | `mapping`                       | Mapping identity.                 |
  | `rubricSha256`, `fixtureSha256` | Rubric and fixture hashes.        |
  | `rules`                         | Filters, caps and counts as JSON. |
  | `cases`                         | Case records below.               |

  | Case field                      | Meaning                                          |
  | ------------------------------- | ------------------------------------------------ |
  | `id`, `split`, `group`, `label` | Case identity, split, grouping and stored label. |
  | `fields`                        | SHA-256 of each text field, keyed by its path.   |

  Text fields can be strings in `evalCase.input`, `evalCase.expected`, `output`, `spans` or `rationale`. Paths include indexes, such as `output.retrievedContexts.0`. Hashes are lowercase hexadecimal without a prefix.

- **Notice.** `NOTICE` is plain text. It says that the texts belong to their authors under the licenses below, and lists each dataset with its name, source URL, revision, license, license URL and credit line.
- **Verification.** A run refuses a manifest that differs from the committed one, unless it has `--rewrite-manifest`. `--check` rebuilds everything and compares it with the committed manifest and samples, byte for byte, and writes nothing.

## Running a calibration

```sh
node examples/metric-recipes/calibrate.ts MODEL_MODULE development|holdout FREEZE_JSON REPORT_JSON [OPTIONS]
node examples/metric-recipes/calibrate.ts MODEL_MODULE pilot REPORT_JSON [OPTIONS]
```

`calibrate.py` takes the same arguments and options (`uv run --no-sync python examples/metric-recipes/calibrate.py`). A bad option stops the command before it loads the module, reserves the report or calls the model.

- **The order.** The command checks what can refuse a run without a model call before it creates the report: the options, the module and its settings, the fixtures with the check of every case, and the freeze (a holdout needs the freeze that development saved, and the snapshot must equal it). Then it reserves the report, which must not exist, and only then does a development run save a missing freeze and do the model calls start. A refused run leaves no file, so the same path serves the next try. A run that fails after the reservation keeps a failure record at the path.
- **`--fixtures DIR`.** Reads the fixtures of a folder, and can repeat. The default is `spec/fixtures/metric-recipes/`. A real run freezes as before: development saves the freeze of the folders that it read, and holdout refuses a change. A value that is no folder stops the command: `--fixtures must name a folder, got <value>`.
- **`--concurrency N`.** The number of model calls at the same time: an integer from 1 to 32, default 1. A larger value makes rate-limit errors more likely, and a run needs zero errors. The check before the run, which hashes the requests, always makes one call at a time, so the freeze does not depend on this option, and a report has the same cases, labels and order at any value. A bad value stops the command: `--concurrency must be an integer from 1 to 32, got <value>`.
- **`--trials N`.** An odd integer from 1 to 9, default 1. See [Repeated recipe trials](#repeated-recipe-trials) for voting, identity and report fields. It multiplies calls and expected cost by `N`; preference makes `2 × N` calls per case. A bad value stops the command: `--trials must be an odd integer from 1 to 9, got <value>`.
- **Other mistakes.** An option without a value: `<option> needs a value`. An option that the command does not know: `Unknown option <text>`. `--concurrency` twice: `--concurrency is given twice`; `--trials` twice: `--trials is given twice`. One file for the freeze and the report, compared after each path is resolved against the working folder: `FREEZE_JSON and REPORT_JSON must name different files, got <value> and <value>`. A wrong number of positional arguments prints the usage.
- **The pilot.** `pilot` measures the tokens, the reasoning tokens, the cost and the errors of a model on real data before a full run. It runs `faithfulness`, `citation-grounding` and `context-sufficiency` and nothing else, on 20 development cases of each. From each recipe it takes the development cases in rounds: the first case of each label, in the order of the labels of the recipe (`true` and `false` for a verdict), then the second of each, and so on until it has 20; it runs them in file order. It writes no freeze, reads no freeze and never touches holdout, so it has no `FREEZE_JSON`. The report has `split` `pilot`, and the check of all cases of the three recipes comes first. A missing recipe stops the command: `pilot needs a fixture of each of faithfulness, citation-grounding, context-sufficiency; missing: <ids>`. A recipe with fewer than 20 development cases stops it too: `pilot needs 20 development cases of <id>, found <count>`. The shipped fixtures have six, so the pilot needs real fixtures.

`split` in the report of a run is `development`, `holdout` or `pilot`.

### The summary of a run

When a run is complete, each command prints three lines for each recipe in table order, then the order flips of `preference`, then `Saved <path>. Inspect every disagreement.`, followed by `This is smoke calibration, not accuracy validation.` when no fixture of the run has the marker `real`. The lines come from the report of the recipe, and the rates come from `confusion` alone:

```text
faithfulness: n 300, errors 0, agreement 0.847 (0.802 to 0.883), kappa 0.693
faithfulness: TPR 0.913 (0.857 to 0.949; 137/150), TNR 0.780 (0.707 to 0.839; 117/150), balanced accuracy 0.847 (0.801 to 0.881)
faithfulness: tokens in 141000, out 10800, reasoning 0, cost $0.0215
```

- **Classes.** A verdict recipe has the classes `true`, named `TPR`, and `false`, named `TNR`. Another recipe has the labels of its list, in list order, each named by its label.
- **Rate.** For a class `c`, `hits` is `confusion[c][c]` and `total` is the sum of `confusion[c]`: the cases that a human gave `c`. The rate is `hits / total` and its interval is `wilson(hits, total)` of core, shown with `hits/total`. A class that `confusion` lacks, or that has `total` 0, has no rate and shows `<name> n/a (0/0)`.
- **Balanced accuracy.** It is the mean of the rates, when at least two classes have one, else `n/a`. Its interval joins the intervals of the rates as the hybrid-score method of Newcombe does for a difference: with `k` rates `r` that have the bounds `l` and `u`, the mean is `m = (Σ r) / k`, the lower bound is `m - sqrt(Σ (r - l)²) / k` and the upper bound is `m + sqrt(Σ (u - r)²) / k`. The sums run in class order from 0, add left to right, and square as `d * d`, so both languages give the same bits.
- **Numbers.** A rate, a bound, `agreement` and `kappa` have three decimals, rounded half up on the exact value of the double (`toFixed(3)`; `Decimal` with `ROUND_HALF_UP` in Python: `format(0.3125, '.3f')` rounds half to even and gives `0.312`). A cost has `$` and four decimals, rounded the same way. A count is a whole number. A missing value (`agreement` and `kappa` without verdicts, `reasoningTokens` and `cost` that the model module did not report) is `n/a`; without verdicts the first line is `n 0, errors <count>, agreement n/a, kappa n/a`.
- **Pinned.** `fixtures/metric-recipes/class-rates.json` has rows of `confusion` with the expected classes, rates, intervals and the three lines, to 1e-12 for the numbers and exactly for the text. Both languages test it.
- **Trial agreement.** With `--trials` greater than 1, a fourth line follows usage: `<id>: trials <N>, unanimous <rate> (<unanimous>/<n>)`. The rate has three decimals, or `n/a` when no case has all trial verdicts.

### The model module

The module that a person supplies exports `model` or `decisions`, plus `settings`, or `extractor` with `decisions` (and optionally `fallback`) for [hybrid mode](#hybrid-recipe-runs); the exclusive-export checks and decision report fields are in [Decision recipe runs](#decision-recipe-runs).

- A reply that carries `usage.cost` and `usage.reasoningTokens` lets the report show dollars and hidden tokens: `usage` of a recipe report has them when every reply gave them.
- OpenRouter reports both on every reply (`usage.cost` and `usage.completion_tokens_details.reasoning_tokens`).
- [The supplied-module examples](../examples/metric-recipes/model-module.md) include text models, TypeSafe, OpenAI Decisions and hybrid modules.
- The application module reads the key from its environment; no library reads it.
