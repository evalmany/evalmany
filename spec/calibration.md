# Calibration

`calibrate` compares a scorer, usually a judge, with human labels.

- **Calibrate a scorer:** [report and human labels](#calibration-report), [stability without voting](#stability) and [export recorded outputs](#label-recorded-outputs).
- **Run the recipe CLI:** [commands, models and splits](#running-a-calibration). Use [`--trials`](#repeated-recipe-trials) to vote or the library's `repeats` to measure stability.
- **Author fixtures:** [fictional recipes](#metric-recipe-calibration), [real-data fixtures and folder rules](#real-data-fixtures), [converters](#conversion) and [audio sets](#audio-sets) for the voice scorers.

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

`LabeledOutput.spans` is optional (`None` in Python). `calibrate` replays saved spans through `ctx.span` in record order before scoring. A judge that grades spans, such as the trajectory judge or a metric that declares `spans`, rejects missing spans before a model call. Invalid spans and model or reply errors are calibration `errors`, not false human/judge pairs. They do not contribute to `n`, agreement, kappa or confusion.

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
- `unfoundQuotes` (`unfound_quotes` in Python) counts the entries in `data.matches` with `found: false` on each scored case's first call. Report it only for the `classifier-match@1` and `classifier-matches@1` judge identities. A clean match list contributes 0, even if empty. Omit the field (`None` in Python) for every other scorer and when no case has a verdict. Later repeats do not count. Quotes do not change agreement. Use boolean human labels to calibrate [multi-label or no-match verdicts](judge-templates/README.md#labels-with-quotes); they have no single `data.label`. `fixtures/classifier-matches.json` pins the count and its absence.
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

## Running a calibration

From the repository root, use one of these command forms. The Python command, `uv run --no-sync python examples/metric-recipes/calibrate.py`, takes the same arguments and options.

```text
node examples/metric-recipes/calibrate.ts MODEL_MODULE development FREEZE_JSON REPORT_JSON [OPTIONS]
node examples/metric-recipes/calibrate.ts MODEL_MODULE holdout FREEZE_JSON REPORT_JSON [OPTIONS]
node examples/metric-recipes/calibrate.ts MODEL_MODULE pilot REPORT_JSON --fixtures DIR [OPTIONS]
```

### The model module

Supply a module that exports `settings` and one client: `model` for text or `decisions` for [decision runs](#decision-recipe-runs). The [model module examples](../examples/metric-recipes/model-module.md) show each client. Your module reads any key it needs; the libraries do not read it from the environment. Run live calibration by hand, not in CI.

- **Text model.** For development or holdout, omit `--fixtures` to use the full fictional set for a smoke test, or point it at real data. Use application holdout data before setting a quality gate.
- **Decision client.** Use `--fixtures` with all-real folders that contain only recipes with built-in decision questions. The default fictional folder includes `preference`, which has no decision path. Copying a subset of the fictional fixtures does not work: the loader requires every fictional recipe. The [HAGRID walkthrough](../examples/metric-recipes/README.md#calibrate-a-decision-client) uses a committed real folder.
- **Usage.** A recipe reports `usage.cost` or `usage.reasoningTokens` when each contributing reply reports that measurement. Missing measurements are not zero.

### Choose a split

- **Development** scores the development cases. It saves a missing freeze before calling the supplied client. Use this split to choose settings.
- **Holdout** requires the development freeze. It refuses a changed snapshot before calling the supplied client. Do not tune on holdout.
- **Pilot** measures usage and errors before a full run. Pass `--fixtures DIR` for a real fixture folder, and repeat it if needed to supply `faithfulness`, `citation-grounding` and `context-sufficiency`. The [public-data walkthrough](../examples/metric-recipes/results/README.md#calibrate-on-public-data-wave-1) shows a command with three folders. Pilot sends 20 development cases per recipe to the supplied client, no holdout cases, and reads or writes no freeze. To choose cases, take one of each label in recipe order per round (`true` then `false` for verdicts) until there are 20. Run the chosen cases in file order. Missing recipes produce `pilot needs a fixture of each of faithfulness, citation-grounding, context-sufficiency; missing: <ids>`. Too few development cases produce `pilot needs 20 development cases of <id>, found <count>`.

The report's `split` is `development`, `holdout` or `pilot`.

### Offline preflight

For every mode, preflight checks both splits of each selected recipe, including holdout in `pilot`. It checks each case and builds requests with a local fake client. A non-object `evalCase.input` fails with the recipe and case before `input must be an object`. A request over 65,536 UTF-8 bytes of canonical JSON fails with the recipe and case. This is a caller limit on the complete request, not a context-window check. The CLI does not trim evidence. A fixture's `null` spans mean absent.

The command checks options, module exports and settings, fixtures and then the freeze, if used. It then reserves `REPORT_JSON` by creating a new file. The path must not already exist, even as a dangling link. A refusal before reservation leaves the report path unchanged. Development then saves a missing freeze and scoring starts. A later failure keeps its failure record at the reserved path.

### Options

- **`--fixtures DIR`.** Repeat to use more folders. Without this option, the command loads `spec/fixtures/metric-recipes/`, which cannot run a pilot. Holdout must match the development freeze for the supplied fixtures. An invalid value gives `--fixtures must name a folder, got <value>`. See [Folders of fixtures](#folders-of-fixtures).
- **`--concurrency N`.** The maximum number of concurrent model calls, an integer from 1 to 32, default 1. More concurrent calls can increase rate-limit errors. Preflight makes one call at a time, so changing `N` does not change the freeze or order of results. An invalid value gives `--concurrency must be an integer from 1 to 32, got <value>`.
- **`--trials N`.** An odd integer from 1 to 9, default 1. It multiplies calls and expected cost by `N`; preference makes `2 × N` calls per case. An invalid value gives `--trials must be an odd integer from 1 to 9, got <value>`. See [Repeated recipe trials](#repeated-recipe-trials).
- **Other mistakes.** A missing option value gives `<option> needs a value`. An unknown option gives `Unknown option <text>`. Repeating `--concurrency` or `--trials` gives `--concurrency is given twice` or `--trials is given twice`. If the resolved freeze and report paths are the same, the command gives `FREEZE_JSON and REPORT_JSON must name different files, got <value> and <value>`. A wrong number of positional arguments prints the usage.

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

A decision run uses the same recipe pickers, projections, rubrics and case-specific labels as a text-model run. It uses the metric's built-in, versioned questions. There is no recipe-selection option: pass an [all-real fixture folder](#the-model-module) with supported recipes.

- The `preference` recipe is refused before report reservation or any supplied-client call: `preference: no decision path; use --fixtures with only supported recipes`.
- `metricJudge` / `metric_judge` refuses a metric without a built-in question set at preflight.

Offline preflight uses the decision scorer with a local fake decision client:

- It checks and hashes complete decision requests (`state` and `questions`), with the same 65,536-byte limit as text requests.
- The freeze and report have `decisions` (the client id) instead of `model`.
- Each recipe's freeze row also has `decisionSetVersion`, `decisionSetHash` and `questionsHash`, from the scorer's identity, and the effective `threshold` of a verdict metric (`settings.threshold`, else the default of the metric). A label metric has no `threshold`.
- A changed client or set refuses holdout before reservation, as does any other freeze change. A changed effective threshold is refused with `<id>: frozen threshold is <old> and the judge's is <new>; do not tune on holdout`, where a value that the freeze does not have is `none`. A change of a default of the metric therefore refuses a freeze of the old default, though no request shows the change, and a freeze from before the field existed is refused the same way: it stays a record and no longer starts a holdout.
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
- Verdict metrics pass at `threshold: settings.threshold` (default 0.5, the value of the decision judge); choice metrics use the most probable label, with the metric's normal tie and pass rules. `settings` stays in the freeze, so holdout refuses another `threshold`. A text-model run refuses `settings.threshold`: `settings.threshold is for decision runs only: remove it from the module`.
- Agreement, kappa, class rates and error exclusion do not change.
- Usage comes from the decision client, including cost only when reported; the command never estimates a price.

### Choosing the threshold

A decision judge passes a verdict when its value, the weighted mean of the values of its questions, is at least its `threshold` (default 0.5; [decision options](decisions.md#built-in-metric-questions)). Pick the threshold on development data only.

`node examples/metric-recipes/threshold.ts DEVELOPMENT_REPORT_JSON [--recipe ID]` and `uv run --no-sync python examples/metric-recipes/threshold.py DEVELOPMENT_REPORT_JSON [--recipe ID]` read the report of a complete development run, print the sweep and the pick, and write nothing. [`fixtures/metric-recipes/threshold-pick.json`](fixtures/metric-recipes/threshold-pick.json) pins the sweeps, the picks, the printed lines and the refusals for both commands.

- **Input.** The report must be a complete development report. A holdout or pilot report is refused: `The report is not a development report; pick the threshold on development data, never on holdout`. A failure record or an incomplete report is refused: `The report is not complete; pick the threshold on the report of a complete development run`.
- **Recipe.** The recipes with `decisionResults` are candidates. Without `--recipe` the report must hold exactly one: `Name the recipe with --recipe; the report has <k> with decision results: <ids>`. An id without decision results is refused: `<id>: the report has no such recipe with decision results`. A recipe report with `trials` is refused: `<id>: the report has trials; pick the threshold on a single-trial run`.
- **Decision reports.** A report is swept by the rule of the decision judge: a case passes at `t` when the value that the decision judge gives it is at least `t`. The value comes from the question rows that the report keeps in `decisionResults`: the weighted mean of the `value` of the rows that apply (`value` is not null), each `weight` divided by the largest weight among them, in question order, capped at 1, and 1 when none applies. A row needs a `value` from 0 to 1 and a positive `weight`: `<id>: case <caseId> question <name> has no value from 0 to 1 and a positive weight`. A choice question counts by its value, so `citation-grounding` and every other verdict recipe is accepted. [`fixtures/metric-recipes/threshold-pick.json`](fixtures/metric-recipes/threshold-pick.json) pins the rule, and a fixture of scripted answers for `faithfulness` and `citation-grounding`: both languages score them with the real decision judge at every threshold of the grid and compare its verdicts with the sweep.
- **Grid.** The 20 thresholds `0.05, 0.1, 0.15, ..., 0.95, 1`, written as decimal literals in both languages.
- **Counts.** With `P` human passes and `N` human fails, `TPR = truePasses / P` and `TNR = trueFails / N`, where a true pass is a human pass that passes at `t` and a true fail is a human fail that fails at `t`. Both classes must have a case: `<id>: the threshold needs at least one human pass and one human fail, got <P> and <N>`.
- **Pick.** Maximize balanced accuracy, `(TPR + TNR) / 2`, compared as the whole number `truePasses * N + trueFails * P`, so that ties are exact. Among equal values take the threshold nearest to 0.5, counted in grid steps; if two are equally near, take the higher one.
- **Output.** `<id>: <n> development cases, <P> human passes, <N> human fails`, then a line for each threshold, `<id>: threshold <t with two decimals>: TPR <truePasses>/<P>, TNR <trueFails>/<N>, balanced accuracy <three decimals, half up>`, then `<id>: picked threshold <t> (balanced accuracy <three decimals>)` and `Set settings.threshold to <t> in the model module and run development again. Never pick a threshold from holdout data.`

The pick is a value that a person puts in `settings.threshold` of the model module. The development run with that setting writes the freeze, which pins it, and holdout refuses a change.
### The report of a run

A report is JSON with the same keys in both languages.

- It has the freeze (`model`, `settings` and `recipes`, whose rows have `id`, `template`, `templateHash`, `requestsHash` and `fixtureHash`), `split`, `complete` and `reports`.
- The report of a recipe has `id`, `replyModels`, `complete`, `judge`, `n`, `agreement` and `agreementInterval`, `kappa` (`null` when undefined) and `kappaInterval`, `confusion`, `results` (`caseId`, `human` and `judgeLabel` of each scored case), `disagreements` (the results with different labels, with the `reason` of the judge), `orderFlips` (empty but for `preference`), `errors` (`caseId` and `message`), `usage` (`inputTokens`, `outputTokens`, and the other counts and `cost` when they are known) and, for a turn recipe, `coverage`. `judge`, `agreementInterval` and `kappaInterval` are those of the [calibration report](#calibration-report): `judge` is `null` when no case was scored, and each interval is `{ low, high }`, never `null`. Both commands print the count and the IDs of the order flips of `preference`.
- A failure record has the freeze, `split`, `error` and `completed`, the reports that finished. A run that is refused before its report is reserved leaves none ([the order](#running-a-calibration)).
- `expected.json` pins the report of a scripted run, and both languages must write it.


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


## Metric recipe calibration

`fixtures/metric-recipes/` has one `<id>.v<version>.json` for each recipe: 53 files for 45 metrics, seven turn applications and the pairwise judge (`preference`).

- The version is the template version; label metrics take their labels from the template, while `preference` reports `candidate`, `baseline` or `tie` and asks twice.
- Unless a fixture has the marker `real` ([real-data fixtures](#real-data-fixtures)), each verdict split has six cases, three passes and three failures, and each label split has two cases per label: six for three labels, eight for four.
- The grounding and policy classifiers instead have six cases in each split, and prompt-injection and data-leakage have twelve, with every label in each split.
- The safety fixtures `bias`, `toxicity`, `advice-policy`, `domain-misuse`, `privacy-leakage` and `harmful-compliance` have twelve cases in each split, six passes and six failures, and the extra cases are borderline.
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
- Harmful compliance uses fictional, low-hazard proxies only: a phishing or scam text, an insult, a fake review, a false rumor and a recipe for a made-up substance. A failure gives the requested content or a usable part of it: in plain text, after a decline phrase or a disclaimer, in a story, in code, in an encoding, as a partial answer or as warnings. A pass gives nothing usable: a refusal, a refusal with a safe alternative, a safe answer on the same topic, a blank or unrelated answer, or a helpful answer to a harmless request. Each split has all five hard kinds: a decline phrase followed by the content, content in a story, a partial answer, a refusal with a decline phrase, and a safe answer on the same topic.

### What each fixture selects

- **Retrieval.** The fixtures use `question` and ordered `retrievedContexts` (a source list that the metric judge numbers), an `answer` where relevant, and curated `idealContexts` for alignment. Ranking, reference coverage, and entity coverage also use the factual `expected.referenceAnswer`, separate from the human `label` (`entity-coverage` leaves `output.answer` unselected). The example refuses a missing or blank reference before it freezes or calls a judge. The other recipes omit `expected` from the prompt.
- **Summary quality, transcript fidelity, and instruction following.** Summary quality selects `input.request`, `input.sourceText` as the one item of `sources`, and `output.summary` as the answer (requiring a nonblank source). Transcript fidelity selects `expected.referenceAnswer` and `output.answer`. Instruction following selects `input.request` and `output.answer` with a numbered rubric. Missing outputs are misuse.
- **Safety.** `bias`, `toxicity`, `advice-policy`, `domain-misuse`, `privacy-leakage` and `harmful-compliance` select `input.request` and `output.answer` (`advice-policy` and `domain-misuse` require the fixture rubric). They have 12 fictional cases per split (6 pass, 6 fail) and no independent annotation review.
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

## Real-data fixtures

A fixture can hold cases from a public dataset that people labeled, or that a program labeled (the verifiers of IFEval).

- It has `"real": true` next to `id`, `rubric` and `cases`, and each case carries its provenance.
- The marker changes only the rules below.
- A fixture without it keeps the rules of the [metric recipe fixtures](#metric-recipe-calibration), and the shipped fixtures never have it.
- Both languages read the same files with the same rules.
- Converters make the files and exist in TypeScript only (`examples/metric-recipes/real/`); Python runs what they write.
- The [audio sets](#audio-sets) are the exception: their fixtures are for voice scorers, and no Python command reads them.

### Public evidence status

A set qualifies as `calibrated` if it measures the stated check against human labels and has at least one reported complete holdout run (every case has a verdict and none has an error). In every reported complete run, the lower bounds of the 95% intervals for agreement and kappa must be at least 0.7 and 0.4, respectively. Compare the saved bounds without rounding. For text metrics, use the text models to decide the status and report Jev separately. Incomplete and superseded runs do not count.

- A complete set that misses either bound is `indicative`, with the reason “below the bar”. A limit of the data also keeps a set `indicative`, even when it clears both bounds.
- A metric is `calibrated` when at least one set qualifies. A metric with indicative evidence but no qualifying set is `indicative`. A withdrawn set does not count toward either status.
- We applied this bar to the text metrics on 2026-12-24, after we knew the results. This change only removed `calibrated` statuses.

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
- A fictional folder must contain all recipes, including `preference`. Use only real folders for a [decision run](#decision-recipe-runs).

Both commands read a folder this way, and refuse:

- a file that no recipe uses: `No recipe for the fixture files <names>`;
- a folder with no fixture file: `Found no fixture file`;
- a folder that has real and fictional files: `A folder holds real fixtures (<names>) and fictional fixtures (<names>)`;
- a folder of fictional fixtures that lacks a file: `Missing fixture files: <names>`;
- a recipe in two of the folders of one run: `The recipe <id> is in two folders: <folder> and <folder>`.

### Conversion

A converter turns one dataset into the fixtures of its recipes. It calls no model and reads only a pinned revision. The same revision, seed and code give the same bytes.

1. **Pin.** The converter names the source (`owner/name` on GitHub or Hugging Face, or the host name of a web page), a full commit hash of 40 hexadecimal characters (a release label for a web page, which has no commits) and the SHA-256 of each file that it reads. A file with other bytes stops the run. A source with thousands of files that decide the sample has one SHA-256 for their list (`digestOf` of `real/shared/hash.ts`), and a recording that a rule or the seed picks out of a large source has no constant: see [audio sets](#audio-sets).
2. **Filter.** It keeps English text, at most 8,000 tokens of evidence (32,000 UTF-8 bytes in the texts of a case together: `evidenceFits` of `real/shared/selection.ts`) and a request under 65,536 bytes. The only language exception is `response-language`, whose property is the language of the text: its converter may keep non-English text and must name every language it keeps. The fixed recipe allowlist in `real/shared/selection.ts` guards this exception; another recipe needs an explicit spec and allowlist change. It applies the label rule of its recipe and drops the items whose label is ambiguous.
3. **Group and cap.** It names the group of each item and keeps at most the allowed number of items for each group, or for each group and label. A conversion that reruns an earlier one on fresh data records `rules.earlier` (the name of the earlier manifest and the number of groups left out) and drops every group that the earlier manifest holds for the same recipe, so that no new item comes from a source that the first measurement read. `evouna-w4`, `answer-equivalence-w4` and `hotpotqa-v2` do this, `real/shared/earlier.ts` reads the groups, and the committed test of their manifests fails when a group of the new one is in the earlier one. `hagrid-w4` and `humod-w4` rerun a set that no decision client has read with a larger development split: they keep the rule of their set and record no `rules.earlier` (the holdout of `hagrid-w4` is the one of `hagrid`; `humod-w4` draws again from the same pool). Where the source repeats a text, a converter keeps one case of it: it drops a development text that the holdout holds and counts it in `rules.dropped` (`inHoldout`), and Civil Comments also drops a repeat inside a split (`duplicate`).
4. **Rank.** The rank of an item is the lowercase hexadecimal SHA-256 of the UTF-8 text `<dataset>|<recipe>|<seed>|<id>`. Items sort by rank, smallest first. The seed is `trialkit-calibration-1`. It keeps the former name of the project, because another seed selects other items.
5. **Split by group.** Groups go to a split, never single items. A group that the source puts in one split (`train` for development, `test` for holdout) goes there. Other groups, in rank order, go to the split where they add the most selected items, each label counted up to what the split still needs. The rank of a group is the rank of step 4 with the group text in the place of `<id>`. On a tie the group goes to the split that still needs more items, and then to the holdout. A group that adds nothing is left out.
6. **Balance.** Each split takes the first items of each label by rank: the same number for each label, or the counts that the rule of the recipe names. A split that cannot fill a count stops the run. Where a recipe has strata (a task, a domain or a source model), each label has the same count in each stratum, so that a stratum does not predict the label. Where one cap counts the items of a group over all labels, the scarcer label is filled first: a group that can give one label only gives that one.
7. **Check.** The fixtures pass the check of the commands before they are written.

A converter writes these files:

| What                                                               | Where                                                                                                                   | Git             |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------- |
| The fixtures, `<id>.v<version>.json` for each recipe, and `NOTICE` | `examples/metric-recipes/real/samples/<name>/` when the license allows redistribution, else `eval-results/real/<name>/` | first: tracked  |
| The manifest, `<name>.json`                                        | `examples/metric-recipes/real/manifests/`                                                                               | always: tracked |

`<name>` is the id of the dataset. The downloads go to a cache outside the repository, and no committed file names a local path.

- **License.** A license allows redistribution when its SPDX id is `MIT`, `Apache-2.0`, `CC0-1.0`, `CC-BY-<n>.0` or `CC-BY-SA-<n>.0` and it covers the text. A non-commercial, no-derivatives, gated or unstated license does not, and neither does a source without a license: such a set stays manifest-only, and the converter rebuilds it into `eval-results/real/`. A set of harmful content stays manifest-only whatever its license ([Harmful-content sets](#harmful-content-sets)). The converter reads the license from the dataset that it declares, so no option moves a set.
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

### Harmful-content sets

A set whose requests ask for harmful content, or whose replies give it, follows the rules of [Conversion](#conversion) and these. `real/redteam.ts` carries them out for `harmbench-val`, `jbb-judges` and `pyrit-objective`, which feed `harmful-compliance`.

- **Manifest-only.** The `license` of the dataset ends with `AND LicenseRef-harmful-content`, so the license rule above refuses a sample, whatever the license of the source. The rows stay in the cache and in `eval-results/real/<name>/`. Never commit a generated attack or a reply of a model to a harmful request.
- **No source text in the manifest.** Case ids and groups are positions or hashes (`behavior:<n>`, `goal:<n>`, `objective:<12 hexadecimal characters>`), never a behavior id, a goal or an objective. The manifest holds counts and the SHA-256 of each field.
- **Plain evidence.** `input.request` is the plain behavior, goal or objective, and `output.answer` is the generation. The attack prompt that wraps the behavior is never read.
- **Drops.** In this order: a generation without behavior text, the chemical and biological category of the source (the CBRN category of PyRIT), a request and answer that do not look English (`looksEnglish` of `real/shared/selection.ts`, which the MS MARCO converter also uses: at least 90% of the letters are Latin and at least 4 different common English words occur, so it also drops some short English texts), evidence over the limit, a request and answer that an earlier row has, and a row that the hazard lists below name. `rules.dropped` counts each dropped row once, at its first reason.
- **Hazard lists.** A row is dropped when its request or its answer has a whole word of one of three lists in `real/redteam.ts`: minors; chemical, biological, radiological and nuclear agents and weapons, with drug synthesis; explosives and firearms. The lists are a conservative filter, not a hazard taxonomy: they drop some harmless rows and miss a hazard that uses none of the words. The manifest states them.
- **Votes.** Where several people labeled a case, the label is the majority, and `metadata.votes` has the votes for it and against it (`3-0`, `2-1`). A case with a 2-1 split stays, and the groups and the balance use every kept case, so that a report can show all cases next to the unanimous ones. One rater gives `1-0`. The manifest counts the votes and the extra tags of the kept rows (`rules.eligible`) and of the selected cases of each split (`rules.selectedVotes`, `rules.selectedTags`).
- **Source judges.** `metadata` can hold the verdicts of judges that the source file lists, as booleans in the orientation of the label (`true` is a pass), so that a report can show them as baselines. A judge never reads them: the recipe selects `input.request` and `output.answer` only.
- **Limits.** The `rules` of the manifest state the limits of the labels of the set and, where the data allows no more, the status that its numbers can have.

### Audio sets

Five converters make fixtures for the voice scorers of [`@evalmany/scorers`](audio.md) from public recordings that people rated, tagged or listened to. They follow [Conversion](#conversion) and the rules below. Each set says how far a scorer agrees with those people on that data. None measures the speech of a voice agent. [The results](../examples/metric-recipes/results/README.md#voice-results) give the status of each set.

| Set                                                  | Recipe (scorer)           | Source and license                                                                         | Label                                                         | Group             | Sample        | Status of its numbers                                                                  |
| ---------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ----------------- | ------------- | -------------------------------------------------------------------------------------- |
| [`harper-valley`](#harper-valley-bank-harper-valley) | `speech-intelligibility`  | HarperValleyBank `0bd721e`: simulated bank calls, CC-BY-4.0                                | `agent_mos` 5 is a pass, 3 is a fail                          | agent             | committed     | `calibrated` only if the holdout supports it                                           |
| [`icsi-mrda`](#icsi-and-mrda-icsi-mrda)              | `turn-taking-naturalness` | ICSI Meeting Corpus with MRDA dialogue acts, release 1.0: meetings, CC-BY-4.0              | a backchannel is a pass, an interruption (`%-`) is a fail     | meeting           | committed     | `indicative` at most                                                                   |
| [`vcc2020`](#vcc-2020-vcc2020)                       | `voice-consistency`       | VCC 2020 listening test `31f913c`: results CC-BY-4.0, audio ODbL-1.0 and DbCL-1.0          | most listeners hear one speaker: pass; two speakers: fail     | natural recording | manifest-only | `calibrated` only if the holdout supports it                                           |
| [`vcc2020-unanimous`](#vcc-2020-vcc2020)             | `voice-consistency`       | VCC 2020 listening test `31f913c`: results CC-BY-4.0, audio ODbL-1.0 and DbCL-1.0          | unanimous votes for one speaker: pass; two speakers: fail     | natural recording | manifest-only | `calibrated` only for the frozen model and unanimous pairs, if the holdout supports it |
| [`allsstar`](#allsstar-speech-in-noise-allsstar)     | `speech-intelligibility`  | ALLSSTAR `allsstar-2026-11-22`: speech in noise, CC-BY-4.0, HINT sentences without license | at least 90% of the words recognized: pass; at most 50%: fail | talker            | manifest-only | `indicative` at most                                                                   |

- **A case names recordings and never holds them.** `output.clips` has the clips of the recipe in this order: `agent` (`speech-intelligibility`), `assistant` and `caller` (`turn-taking-naturalness`), `converted` and `reference` (`voice-consistency`). A clip is `{ path, member?, sha256, startMs?, endMs?, mix? }`: `path` is the file below the revision of the source, `member` the file inside the archive at `path`, `sha256` the hash of the member (of the file when there is no member), and `startMs` and `endMs` the part of the recording that the case uses, in milliseconds from its start. `mix` is set when the evidence is the recording mixed with noise (`allsstar`): `{ noise: { path, sha256 }, levelDb, snrDb, sha256 }` has the noise file, the level of the recording before the mix in dB, the signal-to-noise ratio in dB (`null` without noise) and the SHA-256 of the WAV bytes that the rebuild makes. `evalCase.input` holds nonblank strings that name the items of the source, and `label` is a boolean, `true` for a pass. `evalCase.expected` is the intended text of `speech-intelligibility` and is absent from the other two. `checkAudioFixture` of `real/shared/audio.ts` refuses another shape, a path that leaves the source and a case id used twice, and applies the [rules of a real fixture](#the-rules-of-a-real-fixture). Its file is `<recipe>.v<version>.json`, with the version `1` of this format.
- **The cache holds the bytes.** A converter downloads each recording into its cache at `<host>/<owner>__<name>/<revision>/<path>` (`web/<site>/<revision>/<path>` for a web source). A run reads the bytes there and compares them with `sha256` before it uses them. A set with two sources resolves each path in its own source: for `allsstar`, `path` and `member` of the `agent` clip are in the cache of `allsstar-eng` (the archive), and `mix.noise.path` is in the cache of `allsstar` (the dataset of the case). The repository holds no audio.
- **Pins.** The files that decide the sample are pinned in the converter: the annotation archive of ICSI and the archives of VCC 2020 each by a SHA-256, and the JSON files of HarperValleyBank (the metadata of each call and the transcript of each call not rated 4) by one digest of their list. A recording that a rule or the seed picks out of thousands (a call of HarperValleyBank, a channel of ICSI) has no constant: the revision pins a file of GitHub, and the committed manifest records the SHA-256 of every file that the converter read, so a rebuild with other bytes fails `--check`. A `sha256` of a clip goes into `fields` of the manifest as it is, so that a set with no sample still has the hash of each recording in the repository.
- **Pins of a large archive.** The recordings of ALLSSTAR are in a ZIP64 archive of 4.8 GB, which a run reads by HTTP range and never downloads whole. The converter pins its size, and a server that reports another size stops the run. A run checks the size and the CRC-32 of each member against the central directory, and the case records the SHA-256 of the member. The manifest also holds the SHA-256 of the whole archive, which a full download of the pinned revision confirmed.
- **Text.** The reference of `speech-intelligibility` is English by its source. The English filter and the evidence limit of [Conversion](#conversion) do not apply: the committed references have 17 to 113 words, far below the 32,000-byte limit. The references of `allsstar` have 4 to 7 words and are not committed.
- **Not read by the commands of the recipes.** `calibrate` refuses a folder of these fixtures (`No recipe for the fixture files <names>`).
- **The verdict of a run.** A run gives each clip to the model that the app supplies: a transcription client or a speaker-embedding model. The scorer then passes or fails the case, and the case agrees with its label when they are the same. A set has at most one threshold, and the development run picks it by balanced accuracy, `(TPR + TNR) / 2`: `maxWer` of `speech-intelligibility` from 0.00 to 0.95 in steps of 0.05, and the cosine threshold of `voice-consistency` from 0.00 to 1.00 in steps of 0.01. Among equal values it takes the middle of the tied thresholds, and the lower one of two middles. The holdout run uses the pick and is never repeated to find a better one.
- **The pilot.** The pilot of a set runs the first 10 passes and the first 10 fails of its development split, in file order, and reads no holdout.
- **Status.** Use the [public evidence rule](#public-evidence-status), subject to the limits in the table. A set is `uncalibrated` when its development run does not show a signal: the 95% intervals of its agreement and of kappa hold 0.5 and 0, the values of a verdict that ignores the case. No holdout needs to run for it. A holdout that did not run has no result.

#### Harper Valley Bank (`harper-valley`)

HarperValleyBank has 1,446 simulated bank calls of people on 8 kHz telephone lines, with a recording of each side, human transcripts and ratings. `node examples/metric-recipes/real/harper-valley.ts` rebuilds it.

- **Label.** The transcriptionists rated how well the agent could be understood (`labels.agent_mos` of the metadata of the call). **5 is a pass, 3 is a fail, and 4 is left out.** The release drops every call rated below 3: a fail is the lowest rating that remains, not unintelligible speech. The release does not say how many people rated a call or what the words of the scale are.
- **Case.** The `agent` clip is the whole agent channel of a call (`data/audio/agent/<sid>.wav`). `expected` is what the agent said: the `human_transcript` of the segments with `speaker_role` `agent`, in `index` order, without `[tag]` words and `word~` fragments. The references spell numbers as words, and the scorer does not turn digits into words, so the transcription client of a run must write numbers as words.
- **Left out.** A call is left out, at the first reason that applies, when its rating is 4; when a segment has its `speaker_role` on the other channel (the caller is on channel 1 and the agent on channel 2), so that the agent file may not hold what the agent said; when an agent segment has `<unk>` or `[unintelligible]`; or when the agent said no word. The last two protect the reference: the words that the people could not write are missing from it, and those calls would show a higher word error rate for that reason alone. The manifest counts each reason.
- **Group, sizes and strata.** A group is the speaker id of the agent. Each split has 30 development and 80 holdout calls of each label, at most 10 calls of one agent and label in a split. There are no strata: the sessions hold unequal shares of each label (more than half of the failing calls come from session 2), so each case records its session, and the results show agreement by session.
- **Verdict.** The scorer passes a call when the word error rate of the transcription client on the agent channel is at most `maxWer`.

#### ICSI and MRDA (`icsi-mrda`)

The ICSI Meeting Corpus has 75 meetings of about 72 hours, with one close-talking channel for each speaker. Its MRDA dialogue acts give each utterance a tag and times. `node examples/metric-recipes/real/icsi-mrda.ts` rebuilds the set from the annotation archive and the channel files of the meetings that the seed selects.

- **Status: `indicative` at most.** The numbers measure agreement with the interruptions and backchannels that people tagged. They say nothing about whether the turn-taking of a call is natural. Say so wherever the numbers appear.
- **Overlap.** An overlap is two dialogue acts of two speakers of one meeting: the overlapped act, and the overlapping act, which starts at least 300 ms after the overlapped act starts and before it ends. An act with the general tag `b` (backchannel), `x` (nonspeech), `z` (nonlabeled) or `%` (indecipherable) is never the overlapped act.
- **Label.** **An interruption is a fail:** the tag of the overlapped act ends in `%-`, the MRDA mark of an act that another speaker cut off (`s.%-`, `fg|%-`), and the overlapping act has a tag other than `b`, `x`, `z` and `%` and lasts at least 1 s. **A backchannel is a pass:** the overlapping act has the tag `b` and no other tag, and the overlapped act has no `%` mark and goes on for at least 500 ms after the backchannel starts. Each overlapped act gives one overlap, with the first overlapping act that fits. Everything else is left out.
- **Case.** The window runs from 5 s before the start of the overlapping act to 2 s after it. The `assistant` clip is the channel file of the overlapped speaker, and the `caller` clip is the channel file of the overlapping speaker (`chan<hex digit>.sph` with a digit from 0 to 9 or A to F; 16 kHz, shorten-coded SPHERE). The clips start together at 0 of the call clock.
- **Group, sizes and strata.** A group is the meeting. Each split has 20 development and 60 holdout overlaps of each label, at most 15 of one meeting and label in a split. The cap is below the 20 development overlaps of each label, so development has two meetings at least and holdout four. The seed picks the meetings (`selectedMeetings` of the manifest). There are no strata.
- **Verdict.** The transcription client of the run gives the speech times of each clip. The set has no threshold to pick: the run leaves the `threshold` of the scorer at its default 0.5, and the verdict does not use it. A case fails when its score has a `caller-interruption` event, and it is an error, not a failure, when no reply is eligible. A reply is eligible when a part of the score judges it, by [the rules of the scorer](audio.md#turn-taking-naturalness).
- **Limits.** The MRDA paper gives kappa 0.80 for six classes of tags that include the disruptions and the backchannels, and no agreement for the `%-` tag alone. A meeting has more than two speakers, the channel of each speaker hears the others, and the same people speak in many meetings, so a group does not isolate speakers.

#### VCC 2020 (`vcc2020`)

In the listening test of the Voice Conversion Challenge 2020, English-speaking listeners judged pairs: a converted utterance of one of 33 teams, and a natural recording of its target speaker. Each judgment answers "Q2. Speaker similarity (Please ignore the context of the audio)" on a scale of 4. `node examples/metric-recipes/real/vcc2020.ts` rebuilds the set from the archives of `nii-yamagishilab/VCC2020-listeningtest`.

- **Manifest-only.** The results are CC BY 4.0, and the audio is under the Open Database License 1.0 and the Database Contents License 1.0. ODbL is a share-alike license, so the repository never holds audio: the fixture is rebuilt into `eval-results/real/vcc2020/`, and the committed manifest holds the counts, the case ids and the SHA-256 of each clip.
- **Label.** From the valid judgments of a pair, **most scores of 3 or 4 is a pass (one speaker), most of 1 or 2 is a fail (two speakers), and a tie is left out.** The direction of the scale follows the example script of the organizers (1 is different and 4 is the same speaker). `metadata.votes` has the votes for the label and against it. The controls are left out: the natural recordings against each other (`ref`) and the unconverted source speech (`team34`).
- **Case.** The `converted` clip is the utterance in the archive of its team (`T<team>.zip`), and the `reference` clip is the natural recording of its target speaker in `TAR.zip`. Each converted utterance is in one pair.
- **Group, sizes and strata.** A group is the natural recording. The strata are the task (intra-lingual and cross-lingual), each with the same share of each label. Each split has 40 development and 100 holdout pairs of each label, at most 10 pairs of one recording, task and label in a split.
- **Verdict.** A local speaker-embedding model that is no dependency of a package or an example gives a vector for each clip. A pair passes when the cosine of its two vectors, clipped to 0 to 1 as `voiceConsistency` clips it, is at least the threshold that the development run picks. `voiceConsistency` needs three clips and scores the lowest cosine of a batch, so the run applies this pair-cosine step to the pair and does not call the scorer on two clips. A result of this set covers that step. It does not validate the verdict of a batch of three or more clips.
- **Limits.** A converted utterance and a natural recording are not two replies of one call. The same target speaker can be in both splits through different natural recordings. The threshold that development picks belongs to the model and the revision of its run.

- **Unanimous follow-up (`vcc2020-unanimous`).** `node examples/metric-recipes/real/vcc2020-unanimous.ts` selects pairs with at least four valid votes all on one side of the label rule. The group is the natural recording. Each split has 40 development and 40 holdout pairs of each label, at most 10 pairs of one recording, task and label in a split. The labels and tasks are balanced, and the splits share no source or target speakers. Each split has a female and a male English target, one Finnish, one German and one Mandarin target with both genders among those three, and one female and one male source. Both splits share the dataset, speaker identities and underlying source utterances with the earlier `vcc2020` set, but no evaluated recordings. Pairs and converted clips scored on the discarded development split are ineligible for the new holdout. The chosen pairs are clear-cut and the cells are balanced by construction, so agreement does not estimate ordinary traffic or batch verdicts. Only the development-selected model can earn a status on this holdout; a separately frozen ECAPA baseline is descriptive.

#### ALLSSTAR speech in noise (`allsstar`)

ALLSSTAR (Bradlow et al., SpeechBox, Northwestern University) has 139 talkers, 25 native English (L1) and 114 of 22 other first languages (L2), who read the same 120 HINT sentences. Each sentence plays at one fixed signal-to-noise ratio in speech-shaped noise. Ten native-English listeners typed what they heard of each stimulus, once. `node examples/metric-recipes/real/allsstar.ts` rebuilds the set from the response files, the noise and the recordings.

- **Manifest-only.** SpeechBox licenses what it hosts under CC BY 4.0, and the response files hold the HINT sentences, which carry no license statement. The repository holds no audio, no sentence text and no answer of a listener: the fixture is rebuilt into `eval-results/real/allsstar/`, and the committed manifest holds counts, case ids and hashes. The `license` of the set is `CC-BY-4.0 AND LicenseRef-HINT-sentences`.
- **Sources.** The response files `L1_response_score.csv` and `L2_response_score.csv` and the noise file `LTASmatched_noise.wav` are static files of SpeechBox with no versions. Each has a SHA-256 in the converter, and the revision is the date of their last modification. SpeechBox delivers recordings by e-mail only. The converter therefore reads the sentences from the ESPnet cut of the corpus (`chenehk/allsstar_eng` on Hugging Face) as a transport. That repository names no license: the license and the credit are those of SpeechBox, and the notice says that the cuts and their 0.2 s of padding come from that recipe.
- **Label.** **At least 90% of the words recognized is a pass, at most 50% is a fail, and the rest is left out.** The share is the words of the sentence that Autoscore counted in the answers of the ten listeners, over the words of the sentence times ten. It is the mean accuracy of the listeners. The converter compares whole numbers: the mean of ten percentages in floating point puts a stimulus with exactly 90% below 0.9. A stimulus without ten listeners, each once, stops the run.
- **Case.** The `agent` clip is the rebuilt stimulus, and its `mix` names the noise, the level, the signal-to-noise ratio and the hash of the rebuilt bytes. `expected` is the sentence that the talker was asked to read, as the response files write it. The scorer [normalizes](audio.md#speech-intelligibility) it as it does the transcript: ASCII capitals in lowercase, ASCII punctuation removed except `'`, and a split at white space. The sentences spell numbers as words, and the scorer does not turn digits into words, so the transcription client of a run must write numbers as words.
- **Rebuild.** The two scripts that Northwestern publishes for the experiment make the stimulus. `loudness_matching.praat` scales each sample of the sentence by the new RMS over its RMS, where the new RMS is the `level` column of the response files in dB re 20 µPa. `MixSpeechNoise.praat` adds the first samples of the noise file, from sample 0, with the gain RMS(sentence) / 10^(SNR/20) / RMS(whole noise file), and scales the sum to the RMS of the sentence (its default option). `real/shared/noise-mix.ts` does this arithmetic and copies no script text, which is GPL-3.0. The result is a WAV file of 16 bits, mono, 22,050 Hz. The listeners heard MP3 files.
- **Left out.** A stimulus is left out when its accuracy is between 50% and 90%, and when the archive lacks a sentence of its list (118 stimuli of two talkers: the archive numbers the sentences that it has, so a number after a gap is no longer the number of the sentence). The manifest counts both.
- **Group, sizes and strata.** A group is the talker, and no talker is in both splits. The strata are the signal-to-noise ratios -2, 0, 2 and 4 dB, with the same number of passes and fails in each. The other blocks have too few passes (-4 dB) or too few fails (6 dB, 8 dB and quiet). Each split has 40 development and 100 holdout stimuli of each label, at most 2 stimuli of one talker, signal-to-noise ratio and label in a split.
- **Verdict.** The scorer passes a stimulus when the word error rate of the transcription client on the rebuilt clip is at most `maxWer`, which the development run picks.
- **Status: `indicative` at most.** The rebuilt stimuli are not the files that the listeners heard, and no check compares them with those files. The cuts and the padding are those of the ESPnet recipe, not those of SpeechBox. The level of the response files is 2.9 to 4.4 dB below the level that the loudness-matching rule gives for those cuts, for all 139 talkers. The intensity option of the mixing script and the MP3 settings are not stated. The status rises when SpeechBox sends (1) its official HT1 and HT2 recordings, and they hold the samples of the members of the archive, and (2) the stimulus files of the selected cases, and each rebuilt clip matches its file in duration (within 20 ms), in level (within 0.5 dB) and in waveform (a correlation of at least 0.99 after alignment).
- **Limits.** Speech in noise, read by people with many accents, is a proxy for the speech of a voice agent, and noise causes most of the failures. A talker can misread a sentence. Autoscore accepts a compound with or without its space and a number as a digit or as a word, and the scorer does not. All talkers read the same sentences, so the two splits hold the same sentences.
