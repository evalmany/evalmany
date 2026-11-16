# Calibration

`calibrate` compares a scorer, usually a judge, with human labels.

## Calibration report

`calibrate(judge, labeled)` takes any scorer. Besides `n`, `agreement`, `kappa`, `confusion`, `results`, `disagreements`, `errors` and `usage`, its report has two fields that `fixtures/calibration-report.json` pins in both languages: `judge` and `agreementInterval`. Python names them `judge` (a `JudgeIdentity` with `prompt_hash`, `settings_hash` and `prompt_source`) and `agreement_interval`. The JSON of a report uses camelCase.

- `agreementInterval` is `{ low, high }`: `wilson(T, n)` of core, where `n` is the number of cases that have a verdict and `T` the number where judge and human agree. A case in `errors` is in neither. With no verdict `n` is 0 and the interval is `{ low: 0, high: 1 }`, the rule of core for `n = 0`, while `agreement` and `kappa` are `NaN` (`null` in JSON). A gate on `low` therefore fails when every case errored.
- `judge` is `{ template, model, promptHash, settingsHash, promptSource }`, or `null`. Each value is the string of the same key in `data.judge` of the score of a case that has a verdict.
  - A score has a record when `data.judge` is an object whose first four keys hold strings and whose `promptSource` is `built-in` or `override`. `promptSource` is optional: a record without it (or with `null`), also one of a judge that is older than the field, has the source `built-in`. A missing `data`, a missing `judge`, a missing or non-text key of the four, another `promptSource` value and any other value are no record.
  - `judge` is `null` when no case has a verdict, and when no verdict has a record.
  - `replyModel`, `temperature`, `evidence` and the other keys are not part of it. `settingsHash` covers the settings (for an override also `userTemplateHash`, the hash of its `user` text; not the prompt source, which is its own field), and the model that replied may be a dated snapshot.
- A calibration of several judges is refused. When two verdicts differ in the record, or one has a record and another has none, `calibrate` rejects with a `TypeError` after its calls, with the message `calibrate: the judge changed between cases: <change>`. A case without a verdict has no record, so it never causes a refusal.
  - `<change>` is about the first verdict that differs from the first verdict, in the order of `labeled`. It is `<field> is <value> for case <id> and <value> for case <id>`, for the first field that differs in the order `template`, `model`, `promptHash`, `settingsHash`, `promptSource`. Or it is `data.judge is recorded for case <id> and missing for case <id>` (`missing` and `recorded` when the first verdict has no record). Each value and each case ID is the `describeValue` text.
  - A built-in prompt and an override of the same metric differ in `promptHash` first. The source alone tells them apart when the override has the text of the template.

`fixtures/calibration-report.json` has rows of cases (a judge, a human label and the reply of the judge) with the report that `calibrate` makes, or the whole message of the `TypeError` that it rejects with. Both judge suites read it.

## Metric recipe calibration

`fixtures/metric-recipes/` has one `<id>.v<version>.json` file for each recipe of the `RECIPES` list in `examples/metric-recipes/recipes.ts` and `recipes.py`: 28 files, 21 metrics and 7 turn applications. The version is the one of the template of the recipe, and a classifier recipe takes its labels from that template. A recipe fixture has `id`, an application `rubric` and `cases`: twelve original fictional examples, six in the `development` split and six in the `holdout` split. Each boolean split has three passes and three failures; each classifier split has two of each label. Each case has `evalCase`, saved `output`, optional recorded `spans`, boolean or string `label`, `rationale`, and `split`.

The files have no provenance block: all of it is original fictional text of this repository under its MIT license, written by trialkit contributors with AI assistance. Labels came from the written metric definitions, not from model predictions. `expected.json` pins the labels of each fixture (one letter for each case in file order: `T` or `F`, or the first letter of a class label in capitals), the user prompt of the first case of each recipe, and the report of a scripted run. `mutations.json` lists changes of one case and says whether the check of the fixture refuses it.

The labels and rationales had these reviews. None establishes judge accuracy: the corpus is smoke evidence.

- An independent annotation review covered the initial 144 labels, including the 60 retrieval examples. It corrected an ambiguous clarification question before approval.
- An independent review checked all 36 process examples and agreed with their labels.
- A non-author reviewed the 60 whole-conversation labels against the written templates. The completeness cancellation and stop sentences were added before freeze.
- A non-author reviewed the 72 labels of goal accuracy and the five turn applications of other metrics. All labels agreed. The goal-accuracy refusal sentence and the tool-use rubric were clarified before freeze.
- Knowledge retention and role adherence merge a single-reply and a whole-conversation definition. The reviews above covered the version 1 definitions and the labels of the four fixtures that the merge touches, and none of those labels changed. A non-author re-checked all 48 labels of the four merged conversation fixtures against the version 2 templates, blind, with a three-model panel. All agreed.
- A non-author reviewed the 24 summary-quality and instruction-following labels with a blind two-model panel. Both models agreed with all labels.

### What each fixture selects

- **Retrieval.** The fixtures use `question` and ordered `retrievedContexts` (a source list that the metric judge numbers), an `answer` where relevant, and curated `idealContexts` for alignment. Ranking and reference coverage also use the factual `expected.referenceAnswer`, separate from the human `label`. The example refuses a missing or blank reference before it freezes or calls a judge. The other recipes omit `expected` from the prompt.
- **Summary quality and instruction following.** Summary quality selects `input.request`, `input.sourceText` as the one item of `sources` and `output.summary` as the answer. The example requires a nonblank source. Instruction following selects `input.request` and `output.answer`; its rubric contains numbered trusted instructions and explicit precedence. Missing outputs are misuse. Both omit `expected`.
- **Agent process.** The five fixtures keep the task in `input.task`, which the picker passes as the `request` of the metric. They add `successCriteria` (completion) or `tools`, and a `planSpanId` for adherence. Quality selects `output.plan`. The other four grade the saved spans. Before freeze or calls, the example refuses a missing or malformed evidence field, in the words of the metric judge, and a case without saved spans where the metric grades them. It validates saved spans with core's span validator.
- **Whole conversation.** The six fixtures save the seed in `evalCase.input.conversation` and the complete conversation in `output.conversation`, which the judge reads as the `conversation` evidence without a `target`. Before freezing or any calls, the example verifies the exact seed prefix.
- **One turn.** Seven fixtures each select one assistant turn with `evalCase.input.targetTurnId`.
  - Two grade that reply with the `target` of `knowledgeRetentionV2` or `roleAdherenceV2`. A single-reply case of version 1 (a history, the current user turn and the reply) is one conversation: `input.conversation` ends with the user turn, `output.conversation` adds the reply, and the judge shows the conversation up to the target. They keep the labels and splits of the single-reply fixtures.
  - The other five apply another metric to the turn. Four select explicitly retrieved snapshots; ranking and coverage read the factual `expected.turns[turnId].referenceAnswer`. Tool use selects the menu of the decision and its saved spans through `spanIds` and call IDs.
  - The example makes the evidence of every decision with `retrievalTurns` and `toolDecisions` of the judge packages ([Conversation projection](conversation.md#conversation-projection)), keeps the decision that the target names, and makes a child case of it whose ID retains the parent and turn ID. The helpers detach external span parents and keep the recorded order. `fixtures/conversation-projection.json` pins prefix isolation, menus, references, snapshots and span mapping for both languages.
  - For tool use, preflight validates the mapped spans of every assistant decision and its tool results in the complete transcript, also the decisions outside the selected target. Only the spans of the target decision are replayed for its verdict.
  - The report of a turn recipe includes `coverage`: the expected and scored target counts, and for each target its parent ID, turn ID, child case ID and boolean verdict. A target with an error has a null verdict; its error remains separate from agreement.

### Limits and spans

- Before freezing or calls, both CLIs refuse any request of a judge over 65,536 UTF-8 bytes, measured as canonical JSON of the whole request, and the message names the recipe and the case. They check both splits with a local fake model, not the supplied model. They never trim evidence. This byte limit is a caller limit, not a judge option or a model context-window check.
- A case whose `evalCase.input` is not an object is refused before anything reads it, with the recipe and the case in front of `input must be an object`.
- `LabeledOutput.spans` is optional (`None` in Python). A fixture's `null` spans mean absent: plan quality accepts them, but a recipe whose metric declares `spans` requires recorded spans.
- `calibrate` replays each saved span through `ctx.span` in record order before scoring. Core validates and snapshots the spans as in a task. Missing spans are valid for a judge that grades no spans; a metric that declares `spans` and the trajectory judge reject them before a model call. Invalid spans and model or reply errors are calibration `errors`, excluded from `n`, agreement, kappa and confusion, not false human/judge pairs.

Fake-model tests in both languages prove the plumbing, not the semantic validity of a judge. A person runs `examples/metric-recipes/calibrate.ts` or `.py` with a supplied model: [the example](../examples/metric-recipes/README.md) has the commands and the cost. Use application-held-out data before a quality gate. Never run live calibration in CI.

### The report of a run

A report is JSON with the same keys in both languages.

- It has the freeze (`model`, `settings` and `recipes`, whose rows have `id`, `template`, `templateHash`, `requestsHash` and `fixtureHash`), `split`, `complete` and `reports`.
- The report of a recipe has `id`, `replyModels`, `complete`, `judge`, `n`, `agreement` and `agreementInterval`, `kappa` (`null` when undefined), `confusion`, `results` (`caseId`, `human` and `judge` of each scored case), `disagreements` (the results with different labels, with the `reason` of the judge), `errors` (`caseId` and `message`), `usage` (`inputTokens`, `outputTokens`, and the other counts and `cost` when they are known) and, for a turn recipe, `coverage`. `judge` and `agreementInterval` are those of the [calibration report](#calibration-report): `judge` is `null` when no case was scored, and the interval is `{ low, high }`, never `null`.
- A failure record has the freeze when it exists, `split`, `error` and `completed`, the reports that finished.
- `expected.json` pins the report of a scripted run, and both languages must write it.
