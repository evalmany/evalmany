# Calibration

`calibrate` compares a scorer, usually a judge, with human labels.

## Calibration report

`calibrate(judge, labeled)` takes any scorer. Besides `n`, `agreement`, `kappa`, `confusion`, `results`, `disagreements`, `errors` and `usage`, its report has four fields that `fixtures/calibration-report.json` pins in both languages: `judge`, `agreementInterval`, `kappaInterval` and `orderFlips`. Python names them `judge` (a `JudgeIdentity` with `prompt_hash`, `settings_hash` and `prompt_source`), `agreement_interval`, `kappa_interval` and `order_flips`. The JSON of a report uses camelCase.

Each result and disagreement has a `judgeLabel` (`judge_label` in Python), the label given to that case. An unstable case has `judgeLabels` (`judge_labels`) in call order. These are labels, not the report's `judge` identity.

- `agreementInterval` is `{ low, high }`: `wilson(T, n)` of core, where `n` is the number of cases that have a verdict and `T` the number where judge and human agree. A case in `errors` is in neither. With no verdict `n` is 0 and the interval is `{ low: 0, high: 1 }`, the rule of core for `n = 0`, while `agreement` and `kappa` are `NaN` (`null` in JSON). A gate on `low` therefore fails when every case errored.
- `kappaInterval` is `{ low, high }`, the 95% interval of `kappa`. With `S` the sum over the labels of (cases the human gave the label) × (cases the judge gave it), `kappa` is `(n T - S) / (n² - S)`, and each end of `agreementInterval` goes through the same map: `low` is `max(-1, (n² × agreementInterval.low - S) / (n² - S))` and `high` is `(n² × agreementInterval.high - S) / (n² - S)`, computed in this order, so both languages give the same bits. It takes the share of each label as fixed, so it leaves out their spread. When `kappa` is `NaN` (no verdict, or one label for every case on both sides), the interval is `{ low: -1, high: 1 }`. A judge that gives one label to every output has `kappa` 0, and its interval reaches below 0, so a gate on `low` refuses it where a gate on `agreementInterval.low` can pass it on labels that are mostly that one label.
- `orderFlips` (Python `order_flips`, a tuple) lists, in the order of `labeled`, the cases with a verdict whose first score has `data.orderConsistent` `false`: the two orders of a pairwise judge disagreed, so its `tie` records a disagreement, not equal responses. Position bias is one cause; a judge whose replies vary is another. A case in `errors` is never in it, a judge that records no `orderConsistent` has none, and with `repeats` only the first call counts, as for the agreement.
- `judge` is `{ template, model, promptHash, settingsHash, promptSource }`, or `null`. Each value is the string of the same key in `data.judge` of the score of a case that has a verdict.
  - A score has a record when `data.judge` is an object whose first four keys hold strings and whose `promptSource` is `built-in` or `override`. `promptSource` is optional: a record without it (or with `null`), also one of a judge that is older than the field, has the source `built-in`. A missing `data`, a missing `judge`, a missing or non-text key of the four, another `promptSource` value and any other value are no record.
  - `judge` is `null` when no case has a verdict, and when no verdict has a record.
  - `replyModel`, `temperature`, `evidence` and the other keys are not part of it. `settingsHash` covers the settings (for an override also `userTemplateHash`, the hash of its `user` text; not the prompt source, which is its own field), and the model that replied may be a dated snapshot.
- A calibration of several judges is refused. When two verdicts differ in the record, or one has a record and another has none, `calibrate` rejects with a `TypeError` after its calls, with the message `calibrate: the judge changed between cases: <change>`. A case without a verdict has no record, so it never causes a refusal.
  - `<change>` is about the first verdict that differs from the first verdict, in the order of `labeled`. It is `<field> is <value> for case <id> and <value> for case <id>`, for the first field that differs in the order `template`, `model`, `promptHash`, `settingsHash`, `promptSource`. Or it is `data.judge is recorded for case <id> and missing for case <id>` (`missing` and `recorded` when the first verdict has no record). Each value and each case ID is the `describeValue` text.
  - A built-in prompt and an override of the same metric differ in `promptHash` first. The source alone tells them apart when the override has the text of the template.

`fixtures/calibration-report.json` has rows of cases (a judge, a human label and the reply of the judge) with the report that `calibrate` makes, or the whole message of the `TypeError` that it rejects with. Both judge suites read it.

## Stability

`calibrate(judge, labeled, { repeats })` (`repeats=` in Python) scores each labeled output `repeats` times, to measure how much the judge repeats itself on outputs that do not change. An eval trial re-runs the task, so its spread mixes the task and the judge. A calibration holds the outputs fixed, so the spread is the judge's. `fixtures/calibration-report.json` pins the rules below in both languages: its rows have `repeats`, one entry in `calls` for each call, and the expected `stability` and number of `calls`, and its `refusals` list the values that `calibrate` refuses.

- **The option.** `repeats` is an integer from 1 to 20, default 1. Python also accepts a whole `float` such as `3.0`, as core does for its integer options; a `bool`, `null`/`None`, text, `NaN`, `Infinity` and a fraction are refused. 20 is the cap because the interval of the stability narrows with the number of outputs, not with the repeats: a larger count only multiplies the cost (n outputs make at most n × `repeats` scorer calls, and a pairwise judge asks the model twice per scorer call, so at most 2 × n × `repeats` model calls; an error stops the calls of its case early), and a mistyped one must not spend it. A value out of range rejects `calibrate` before any call with a `RangeError` (`ValueError` in Python) and the message `repeats must be an integer from 1 to 20, got <value>`, where `<value>` is the `describeValue` text.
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

## Metric recipe calibration

`fixtures/metric-recipes/` has one `<id>.v<version>.json` for each recipe: 33 files for 25 metrics, seven turn applications and the pairwise judge (`preference`). The version is the template version; label metrics take their labels from the template, while `preference` reports `candidate`, `baseline` or `tie` and asks twice. Unless a fixture has the marker `real` ([real-data fixtures](#real-data-fixtures)), each verdict split has six cases, three passes and three failures, and each label split has two cases per label: six for three labels, eight for four. Each case has `evalCase`, saved `output`, optional spans, human `label`, `rationale` and `split`.

The shipped cases are original fictional text under the repository's MIT license, written with AI assistance. Labels came from the definitions, not model predictions. `expected.json` pins the labels in case order as `T` or `F` for verdicts, or the zero-based position in the recipe's label list. It also pins the first user prompt and a scripted report. `mutations.json` lists case changes and whether the fixture check refuses them.

The labels and rationales had these reviews. None establishes judge accuracy: the corpus is smoke evidence.

- An independent annotation review covered the initial 144 labels, including the 60 retrieval examples. It corrected an ambiguous clarification question before approval.
- An independent review checked all 36 process examples and agreed with their labels.
- A non-author reviewed the 60 whole-conversation labels against the written templates. The completeness cancellation and stop sentences were added before freeze.
- A non-author reviewed the 72 labels of goal accuracy and the five turn applications of other metrics. All labels agreed. The goal-accuracy refusal sentence and the tool-use rubric were clarified before freeze.
- Knowledge retention and role adherence merge a single-reply and a whole-conversation definition. The reviews above covered the earlier definitions and the labels of the four fixtures that the merge touches, and none of those labels changed. A non-author re-checked all 48 labels of the four merged conversation fixtures against these templates, blind, with a three-model panel. All agreed.
- A non-author reviewed the 24 summary-quality and instruction-following labels with a blind two-model panel. Both models agreed with all labels.
- A non-author reviewed the 12 `preference` labels blind, with one model. It agreed with all 12 labels. The rationale of `preference-01` was reworded, and no label changed.
- A non-author reviewed the 52 labels of response-refusal, response-escalation, response-clarification and request-resolution blind, with a panel of agent runs. All agreed, and one sentence was added to each of the refusal and resolution definitions before freeze. This does not measure judge accuracy.

### What each fixture selects

- **Retrieval.** The fixtures use `question` and ordered `retrievedContexts` (a source list that the metric judge numbers), an `answer` where relevant, and curated `idealContexts` for alignment. Ranking and reference coverage also use the factual `expected.referenceAnswer`, separate from the human `label`. The example refuses a missing or blank reference before it freezes or calls a judge. The other recipes omit `expected` from the prompt.
- **Summary quality and instruction following.** Summary quality selects `input.request`, `input.sourceText` as the one item of `sources` and `output.summary` as the answer. The example requires a nonblank source. Instruction following selects `input.request` and `output.answer`; its rubric contains numbered trusted instructions and explicit precedence. Missing outputs are misuse. Both omit `expected`.
- **Behavior.** Refusal and escalation select `input.request` and `output.answer`; `expected.behavior` selects the case's acceptable label. Clarification selects the same evidence with its default pass rule.
- **Agent process.** The five fixtures keep the task in `input.task`, which the picker passes as the `request` of the metric. They add `successCriteria` (completion) or `tools`, and a `planSpanId` for adherence. Quality selects `output.plan`. The other four grade the saved spans. Before freeze or calls, the example refuses a missing or malformed evidence field, in the words of the metric judge, and a case without saved spans where the metric grades them. It validates saved spans with core's span validator.
- **Whole conversation.** Seven fixtures save the seed in `evalCase.input.conversation` and the complete conversation in `output.conversation`, which the judge reads as the `conversation` evidence without a `target`. Before freezing or any calls, the example verifies the exact seed prefix.
- **One turn.** Seven fixtures each select one assistant turn with `evalCase.input.targetTurnId`.
  - Two grade that reply with the `target` of `knowledgeRetentionV1` or `roleAdherenceV1`. A single-reply case of version 1 (a history, the current user turn and the reply) is one conversation: `input.conversation` ends with the user turn, `output.conversation` adds the reply, and the judge shows the conversation up to the target. They keep the labels and splits of the single-reply fixtures.
  - The other five apply another metric to the turn. Four select explicitly retrieved snapshots; ranking and coverage read the factual `expected.turns[turnId].referenceAnswer`. Tool use selects the menu of the decision and its saved spans through `spanIds` and call IDs.
  - The example makes the evidence of every decision with `retrievalTurns` and `toolDecisions` of the judge packages ([Conversation projection](conversation.md#conversation-projection)), keeps the decision that the target names, and makes a child case of it whose ID retains the parent and turn ID. The helpers detach external span parents and keep the recorded order. `fixtures/conversation-projection.json` pins prefix isolation, menus, references, snapshots and span mapping for both languages.
  - For tool use, preflight validates the mapped spans of every assistant decision and its tool results in the complete transcript, also the decisions outside the selected target. Only the spans of the target decision are replayed for its verdict.
  - The report of a turn recipe includes `coverage`: the expected and scored target counts, and for each target its parent ID, turn ID, child case ID and boolean verdict. A target with an error has a null verdict; its error remains separate from agreement.
- **Preference.** The fixture selects `input.request`, `output.baseline` and `output.candidate` (a side can be empty), and `expected` is not read. The pairwise judge asks twice for each case, with each response as `A` once. The human `label` is the side that wins, `candidate`, `baseline` or `tie`, and the example refuses a reply label (`A`, `B`) as a human label before it freezes. When the two orders disagree, the judge gives `tie`, so a judge with a position bias can match a human `tie` by chance: read the `reason` of each disagreement, which starts with `tie: the orders disagree.` when that was the cause.

### Limits and spans

- Before freezing or calls, both CLIs refuse any request of a judge over 65,536 UTF-8 bytes, measured as canonical JSON of the whole request, and the message names the recipe and the case. They check both splits with a local fake model, not the supplied model. They never trim evidence. This byte limit is a caller limit, not a judge option or a model context-window check.
- A case whose `evalCase.input` is not an object is refused before anything reads it, with the recipe and the case in front of `input must be an object`.
- `LabeledOutput.spans` is optional (`None` in Python). A fixture's `null` spans mean absent: plan quality accepts them, but a recipe whose metric declares `spans` requires recorded spans.
- `calibrate` replays each saved span through `ctx.span` in record order before scoring. Core validates and snapshots the spans as in a task. Missing spans are valid for a judge that grades no spans; a metric that declares `spans` and the trajectory judge reject them before a model call. Invalid spans and model or reply errors are calibration `errors`, excluded from `n`, agreement, kappa and confusion, not false human/judge pairs.

Fake-model tests in both languages prove the plumbing, not the semantic validity of a judge. A person runs `examples/metric-recipes/calibrate.ts` or `.py` with a supplied model: [the example](../examples/metric-recipes/README.md) has the commands and the cost, and [running a calibration](#running-a-calibration) lists the options. Use application-held-out data before a quality gate. Never run live calibration in CI.

### The report of a run

A report is JSON with the same keys in both languages.

- It has the freeze (`model`, `settings` and `recipes`, whose rows have `id`, `template`, `templateHash`, `requestsHash` and `fixtureHash`), `split`, `complete` and `reports`.
- The report of a recipe has `id`, `replyModels`, `complete`, `judge`, `n`, `agreement` and `agreementInterval`, `kappa` (`null` when undefined) and `kappaInterval`, `confusion`, `results` (`caseId`, `human` and `judgeLabel` of each scored case), `disagreements` (the results with different labels, with the `reason` of the judge), `orderFlips` (empty but for `preference`), `errors` (`caseId` and `message`), `usage` (`inputTokens`, `outputTokens`, and the other counts and `cost` when they are known) and, for a turn recipe, `coverage`. `judge`, `agreementInterval` and `kappaInterval` are those of the [calibration report](#calibration-report): `judge` is `null` when no case was scored, and each interval is `{ low, high }`, never `null`. Both commands print the count and the IDs of the order flips of `preference`.
- A failure record has the freeze, `split`, `error` and `completed`, the reports that finished. A run that is refused before its report is reserved leaves none ([the order](#running-a-calibration)).
- `expected.json` pins the report of a scripted run, and both languages must write it.

## Real-data fixtures

A fixture can hold cases from a public dataset that people labeled, or that a program labeled (the verifiers of IFEval). It has `"real": true` next to `id`, `rubric` and `cases`, and each case carries its provenance. The marker changes only the rules below. A fixture without it keeps the rules of the [metric recipe fixtures](#metric-recipe-calibration), and the shipped fixtures never have it. Both languages read the same files with the same rules. Converters make the files and exist in TypeScript only (`examples/metric-recipes/real/`); Python runs what they write.

### The rules of a real fixture

The check refuses the first problem before any model call, in this order: marker, counts, labels, each case in file order, groups. Each message starts with the id of the recipe.

- **Marker.** `real` is `true` or absent. Any other value refuses the fixture: `<id>: real must be true or absent, got <value>`.
- **Counts.** A case whose split is neither `development` nor `holdout` stops the check first: `<id>: <caseId> split must be "development" or "holdout", got <value>`. Then each split must have at least 20 cases, the size of the pilot, with no upper limit: `<id>: expected at least 20 <split> cases, got <count>`. No rule fixes how many cases a label has.
- **Labels.** Each split has at least two different human labels, because a split with one label cannot measure both rates of a judge: `<id>: the <split> cases need at least two different human labels`. The label rules of a case stay: a boolean for a verdict recipe, a label of the list for another recipe.
- **Provenance.** The `evalCase.metadata` of each case is an object (`<id>: <caseId> metadata must be an object`) with these keys, each a nonblank string (`<id>: <caseId> metadata.<key> must be a nonblank string`): `dataset` (the id of the dataset), `revision` (the pinned revision), `license` (the SPDX id of its license), `attribution` (the credit line), `group` (the source group) and `mapping` (`<name>@<version>` of the conversion rule). Other keys are free flat values.
- **Groups.** The group of a case is what it came from: a source document, a query or an article, or the case itself. Cases of one group stay in one split, so that the holdout holds no item of a source that the development run read. A text can still be in both splits when two groups share it: a MuSiQue group is a question, and MuSiQue questions share paragraphs. A group in both splits refuses the fixture at the first case, in file order, that makes it so: `<id>: group "<group>" of dataset "<dataset>" is in both splits (cases <caseId> and <caseId>)`. The two cases are the first of each split that have the group. Two datasets can use the same group text.
- **Size.** Each request stays within 65,536 bytes, as for any fixture.

### Folders of fixtures

A folder has the files `<id>.v<version>.json`. A folder of real fixtures can have some of the recipes, because a dataset feeds only some of them. A folder without the marker has all of them, as before. Both commands read a folder this way, and refuse:

- a file that no recipe uses: `No recipe for the fixture files <names>`;
- a folder with no fixture file: `Found no fixture file`;
- a folder that has real and fictional files: `A folder holds real fixtures (<names>) and fictional fixtures (<names>)`;
- a folder of fictional fixtures that lacks a file: `Missing fixture files: <names>`;
- a recipe in two of the folders of one run: `The recipe <id> is in two folders: <folder> and <folder>`.

### Conversion

A converter turns one dataset into the fixtures of its recipes. It calls no model and reads only a pinned revision. The same revision, seed and code give the same bytes.

1. **Pin.** The converter names the source (`owner/name` on GitHub or Hugging Face, or the host name of a web page), a full commit hash of 40 hexadecimal characters (a release label for a web page, which has no commits) and the SHA-256 of each file that it reads. A file with other bytes stops the run.
2. **Filter.** It keeps English text, at most 8,000 tokens of evidence (32,000 UTF-8 bytes in the texts of a case together: `evidenceFits` of `real/shared/selection.ts`) and a request under 65,536 bytes. It applies the label rule of its recipe and drops the items whose label is ambiguous.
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
- **Manifest.** It holds what a person needs to rebuild and verify a fixture without its text: `name`, `seed` and `sample` (`committed` or `manifest-only`); `datasets`, each with `id`, `name`, `host` (`huggingface`, `github` or `web`), `repo`, `revision`, `license`, `licenseUrl`, `attribution` and `files` (`{ path, sha256, bytes }` of each file read); and `fixtures`, each with `recipe`, `version` (the version of the template, as text), `mapping`, `rubricSha256`, `fixtureSha256`, `rules` (the filters, caps and counts, as JSON) and `cases`. A case has `id`, `split`, `group`, `label` and `fields`: the SHA-256 of each text of the case, a string in `evalCase.input`, `evalCase.expected`, `output`, `spans` or `rationale`, by its path (`output.retrievedContexts.0`). Hashes are lowercase hexadecimal without a prefix.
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
- **Other mistakes.** An option without a value: `<option> needs a value`. An option that the command does not know: `Unknown option <text>`. `--concurrency` twice: `--concurrency is given twice`. One file for the freeze and the report, compared after each path is resolved against the working folder: `FREEZE_JSON and REPORT_JSON must name different files, got <value> and <value>`. A wrong number of positional arguments prints the usage.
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

### The model module

The module that a person supplies exports `model` and `settings`, as before. A module without one of them stops the command before it reserves the report, `model` first, with a `TypeError` in both languages: `The supplied module must export <name>`. A reply that carries `usage.cost` and `usage.reasoningTokens` lets the report show the dollars and the hidden tokens of the run: `usage` of a recipe report has them when every reply gave them. OpenRouter reports both on every reply (`usage.cost` and `usage.completion_tokens_details.reasoning_tokens`). The example module also sends the provider pin, `reasoning: { effort: 'none' }` and a cap on the output tokens, and puts the provider that answered in `model` of the reply, so that `replyModels` of a report shows a provider that changed.
