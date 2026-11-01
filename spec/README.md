# spec

Language-neutral contracts that the TypeScript and Python packages share. Each implementation tests against these files, so the two languages give the same results.

- `schemas/events.schema.json`: the event stream and the JSON Lines record (design section 11). Its description also gives the order of the events in a run. Core and the contract tests validate every event they produce against it.
- `fixtures/`: inputs and expected outputs that every implementation must reproduce. Tests in `packages/*/test` and `python/*/tests` read them.
  - `wilson.json`: 95% Wilson intervals, to 1e-12.
  - `rate-difference.json`: Newcombe's published examples for the difference of two rates, to 1e-4.
  - `numbers.json`: canonical JSON number formatting (ECMAScript `Number::toString`).
  - `canonical-json.json`: canonical JSON of strings and objects (escapes, key order by UTF-16 code units), the values that must be rejected with the reason for each (a lone surrogate, a number that JSON cannot write, a value nested deeper than the limit), and the limit. See [Values that are not JSON](#values-that-are-not-json).
  - `dataset-hash.json`: a dataset, its canonical JSON and its `sha256:` hash. A field that has no value is left out of the hash: an `expected` that is `null`, and `tags` or `metadata` that are empty. Every implementation reads the dataset and gives the same canonical JSON and hash. The `testForm` block is the dataset of an eval of the test form: each declared test is a case with its id and its marks, and no input or `expected`, because a test gets its input through `run`.
  - `scenarios/`: scripted runs that pin the behavior of the runner: outcomes, trial policies, early stop, error retries, skip and filter, the tokens of a trial that skips, partial set checks and the token budget. Each `.json` file has a dataset whose cases carry a `script`, a policy, options, set checks and the expected result. See [Scenario files](#scenario-files).
  - `python-run.jsonl`: a run that the Python implementation wrote with `jsonl_file`, without stack traces. The TypeScript test `scenarios.test.ts` reads it with `readRuns` and checks each line against the schema. The Python test `test_read.py` reads it with `read_runs` and expects no problem. A Python test writes the run again and compares it, except for the run id, the times and the durations.
  - `mlflow/`: runs for the MLflow reporter, one `.json` file each: `description`, `options` (`experimentId` or `experimentName`, and optional `runName`), `experiments` (the `{ id, name }` that the fake server has), `events` (one run, in order) and `requests` (what the reporter sends, in order: `method`, `path` as sent, the decoded `query` of a `GET`, and the JSON `body`). A test gives the events to the reporter, with a fake server that follows MLflow and refuses what MLflow refuses, and compares the requests. `{{mlflowRunId}}` and `{{experimentId}}` stand for the ids that the fake server gave to the MLflow run and to its experiment. A metric `value` matches to 1e-12. `packages/report-mlflow/test/parity.test.ts` and `python/report-mlflow/tests/test_fixtures.py` read these files.
  - `describe-value.json`: the text of a value in a message: `describeValue` in TypeScript and `describe_value` in Python. It is the JSON text of the value, with the numbers as ECMAScript writes them (`NaN` and `Infinity` too, also inside a value), clipped to 200 characters. Each case has `why`, `value` and `text`. See [Values in fixtures](#values-in-fixtures).
  - `validation.json`: what `startRun`, `createSuite` and `runEval` refuse and accept: one group for each place and the values that it refuses, with the kind of the error and its message. See [Validation groups](#validation-groups).
  - `adapter-reports.json`: what a runner adapter does with the results of a run: the report of the test of a case, the report of the test of the set checks, and the lines that `close()` raises for a suite. A case row also has `needs` (the passes that the policy needs) and `trials` (the trial counts that its test shows), and the message of a failed or errored case starts with them. See [Adapter reports](#adapter-reports).
  - `input-hash.json`: the input hash of a case, `CaseCompleted.inputHash`: `sha256:` and the SHA-256 of the canonical JSON of the input. Unlike the dataset hash, it leaves nothing out: an empty object, an empty array, an empty string, `false` and `null` are inputs. The definition form hashes the input of the case, and the test form hashes the input of the first `run` call of the case. Each row has `why`, `input`, `canonical` and `inputHash`. `trialkit compare` leaves out a case whose hash differs between the two runs, and lists it as `input changed`.
  - `trial-counts.json`: the trial counts that the test of a case shows: `<passes>/<passes + failures> trials passed`, then `, 1 error` or `, <n> errors` when trials ended in `error`. The message of a failed or errored case adds the verdict, `, needs <k>`. Each row has `passes`, `failures`, `errors`, an optional `needs` and `text`.
  - `run-attachment.json`: the attachment named `run` that each call of the task records, in both forms: `{ input, output }`, or `{ input }` when the task threw. The output is as it is when an event can hold it as JSON, else its `describeValue` text. A task that calls `ctx.skip` records none. Each row has `why`, `input`, `output`, `throws` and `value`. `ctx.attach` refuses the name `run` (`event-values.json`).
  - `trial-outcomes.json`: the outcome of a trial of the test form from what its body did, the implicit score `assert`, the case and the test of the case. See [Trial outcomes of the test form](#trial-outcomes-of-the-test-form).
  - `event-values.json`: what a value in an event may be: the value of `ctx.attach` and the `data` of a score, and the error for a value that is not JSON. See [Values in events](#values-in-events).
  - `read-runs/`: odd JSON Lines files (a lone `\r`, a byte order mark in the middle of a file, a byte that is not UTF-8, `NaN`, lines nested deeper than 500 levels, schema versions in many forms, a second copy of a run, cut lines, and more), and `expected.json`, the runs and the problems that `readRuns` and `read_runs` find in each file. A `.gitattributes` file keeps the bytes of the files. See [The corpus of odd files](#the-corpus-of-odd-files).
- `judge-templates/`: judge prompts as versioned data (design section 8).
  - `README.md`: the contract that every implementation follows: the file format, the placeholders, how to render a prompt, how to read a reply, and what a judge records.
  - `rubric.v1.json`: grades one output against a rubric. The reply is `{ "reason", "pass" }`.
  - `classifier.v1.json`: picks one label from a list. The reply is `{ "reason", "label" }`.
  - The TypeScript package `@trialkit/judge` ships a copy of these files (`src/templates.ts`, made with `pnpm --filter @trialkit/judge generate`), and a test fails when the copy differs. The Python judge package (planned) will read the same files.

Change a contract here first, then update each implementation in the same commit.

## Scenario files

A scenario file in `fixtures/scenarios/` is one JSON object. Both implementations build an eval from it, run it, and compare what they observe with the `expected` block. `packages/core/test/scenarios.test.ts` and `python/core/tests/test_scenarios.py` do this. The expected values came from the TypeScript implementation, once, and were checked by hand.

- `description`: what the scenario pins.
- `dataset`: `cases`, and `id`, which is optional. A dataset with no `id` takes the name of the eval as its id: the harness gives it no id, and the name of the eval is the file name. A case has `id`, `input`, `expected`, and optional `tags`, `skip` and `xfail`, as in the dataset hash, and a `script`. The `script` is not part of the case: the harness removes it before it builds the dataset. A case may give `expected: null`, `tags: []` or `metadata: {}`: the dataset hash leaves them out. Use `expected: null` only in a case that cannot fail, because the reason of a failed `equals` score prints `null` in TypeScript and `None` in Python.
- `policy` (optional): `attempts`, `verdict` (`"all"`, `"majority"` or `{ "atLeast": n }`), `earlyStop` and `errorRetries`. A missing field takes its default.
- `options` (optional): `tokenBudget`, `partialChecks` (`"skip"` or `"fail"`) and `filterTag` (only the cases with this tag run; the others are filtered out).
- `checks` (optional): each one is `rate(name, where=tag(where.tag), over).atLeast(atLeast)`. `where` and `over` (`"cases"` or `"trials"`) are optional.
- `expected`: `datasetId` (the dataset id that the `RunStarted` event and the result record; when `expected` has none, it is the `id` of the `dataset`), `policy` (the policy of the `RunStarted` event, after the defaults), `datasetHash`, `cases` (`caseId`, `outcome`, `reason`, `passes`, `failures`, `errors` and `trials`, the number of recorded trials), `checks` (`name`, `outcome`, `value`, `reason`), `summary` (`cases`, `checks`, `ok`, `stoppedBy`, `usage`) and `events`. A field that the result does not have (`reason`, `value`, `stoppedBy`) is not in the file. `events` lists the event types in order, as strings of words, for example one string for each case. The words of all strings together are the events.

The harness follows these rules, so that the two languages build the same run:

- The eval name is the file name without `.json`. The one scorer is `equals`, version `1`. It passes when the output equals `expected`, and its reason is `expected <expected>, got <output>`. Cases run one at a time.
- Trial _n_ of a case takes step _n_ of its `script`. A step is a word (`pass`, `fail`, `error`, `skip`) or an object with `step` and, optionally, `reason` and `usage` (`inputTokens`, `outputTokens`). The task adds the usage first, then acts on the step.
- `pass` returns `right`, and `fail` returns `wrong`. `error` raises an error named `ScriptedError` with the message `scripted error in <case id> trial <n>`. `skip` calls `ctx.skip` with the `reason`, default `scripted skip`.
- A trial that has no step is a mistake in the scenario. The harness fails the test.

## Values in fixtures

A value in a fixture is JSON, except for three tags. An object with the single key `$number` stands for a number that JSON cannot write: `{ "$number": "NaN" }`, `"Infinity"` or `"-Infinity"`. An object with the single key `$function` stands for a function that does nothing. An object with the single key `$nested` stands for a value with many levels: `{ "$nested": { "levels": 501, "of": "arrays" } }` is an array in an array, 501 levels deep, and the innermost array is empty. `"of": "objects"` gives an object in an object instead, each under the key `k`, and the innermost object is empty. The tests turn the tags into values before they use them. A lone surrogate is a JSON escape: `"\ud83d"`.

## Validation groups

`fixtures/validation.json` has `base`, `vocabulary` and `groups`.

- `base`: a valid definition: `name`, `task`, `scorers` (one scorer with `name`, `version` and `score`) and `dataset` (`id` and `cases`). A test builds the arguments of each call from it. A dataset with no `id`, or with `"id": null`, has the name of the eval as its id, so the messages of such a group name the dataset `valid`.
- `groups`: each group has a `title` and these fields:
  - `calls`: the calls that must give the result: `startRun`, `createSuite` and `runEval`. Default: `startRun` and `createSuite`.
  - `definition`: an object whose keys replace the keys of `base`.
  - `options`: the options of the call.
  - `put` and `values`: a path (`options.labels.a`, `definition.scorers.0.name`; a number is an index) and the values that the test sets there, one call for each value. A group without `put` is one call. The path `definition` replaces the whole definition.
  - `error`: `kind` and `message`. `range` is a `RangeError` in TypeScript and a `ValueError` in Python. `type` is a `TypeError`. In `message`, `{value}` is the text of the value that the test set, as `describe-value.json` gives it.
  - `accepted`: `true` when the call must not throw. A group has `error` or `accepted`, not both.
- `vocabulary`: the messages are in the words of TypeScript. A Python test replaces each `typescript` text with its `python` text, in the order of the list, before it compares.

`createSuite` throws when it is called, and `startRun` and `runEval` reject. `createSuite` checks all that `startRun` checks, so that a test file fails when its suite is declared, and then it checks the name of the suite and that no case has the id of the test of the set checks. The first error wins, so each group changes one thing. TypeScript refuses `null` at a path that starts with `options` (only `undefined` means not given), and Python takes `None` there as not given, so a Python test skips such a value.

## Adapter reports

`fixtures/adapter-reports.json` has three lists.

- `cases`: `title`, `result` (a `CaseResult` as JSON: `caseId`, `outcome`, `reason`, `trials` with `attempt`, `outcome`, `scores` and `error`, `passes`, `failures` and `errors`) and the answer of the test of the case: `report`, or `error`. A `report` is `{ "status": "pass", "warning"? }` or `{ "status": "skip", "message" }`. An `error` is a test that fails: `kind` is `failure` (an `Error` in TypeScript, an `AssertionError` in Python) or `infrastructure` (an `InfrastructureError`), and `message` is its whole message.
- `checks`: `title`, `checks` (the `CheckResult` of each set check) and the answer of the test of the set checks, as above.
- `close`: `title`, `summary` (`cases` with the counts that are not zero, `ok`, and `stoppedBy` when it is set), `reporterErrors` (`name` and `message`) and `lines`. The lines are what `close()` raises for the suite, one line each, in this order: `reporter error: <name>: <message>`, `run stopped early by <cause>: not every case ran to a verdict`, and `no case ran to a verdict`. The last line is there when the run is `ok`, at least one case has an outcome, and no case has the outcome `pass`, `fail`, `xfail` or `xpass`. A run in which no case ran has no such line: a name filter chose the test of the set checks alone.

## Trial outcomes of the test form

`fixtures/trial-outcomes.json` has `cases`. Each row is an eval with one case: `policy` (default: one attempt), `marks` (for example `{ "xfail": "bug 7" }`) and `trials`, the steps of the body. Trial _n_ runs entry _n_ of `trials`, and the last entry repeats. The task returns its input, except for an input `{ "throw": m }` (an error named `ScriptedError` with the message `m`) and an input `{ "assertion": m }` (an assertion error with the message `m`: an error named `AssertionError` in TypeScript, an `AssertionError` in Python). A step is one of these:

- `{ "run": x }` awaits `run(x)` and keeps the output. With `"catch": true`, the body catches what `run` throws and goes on.
- `{ "assert": m }` throws an assertion error with the message `m`. `{ "throw": m }` throws a `ScriptedError`. `{ "skip": r }` calls `ctx.skip(r)`.
- `{ "score": s }` awaits `score(scorer, output)`. The scorer is named `s.name`, has version `1`, and returns `{ value: s.value, pass: s.pass, reason: s.reason }` (`reason` only when `s` has one). Or it throws: a `ScriptedError` with the message `s.throw`, or an assertion error with the message `s.assertion`. With `"catch": true`, the body catches what `score` throws. With `"await": false`, the body does not await the call, and the scorer settles only when the signal of the trial aborts.

A scorer that throws ends the trial in `error`, also an assertion error and also when the body catches it: only a score that does not pass fails the trial. `expected` has `trials` (each trial that has a `TrialCompleted` event: `outcome`, `scores`, and `error` as `Name: message`), `case` (`outcome`, `reason`, `passes`, `failures`, `errors`), `inputHash` when the case has one, `counts` (see `trial-counts.json`), and what the test of the case does: `report`, or `error` with `kind` and the whole `message`, as in `adapter-reports.json`. The TypeScript test is `packages/core/test/spec-fixtures.test.ts`, and the Python test is `python/core/tests/test_spec_test_form.py`.

## The corpus of odd files

The `.jsonl` files in `fixtures/read-runs/` are what a folder of results can hold. `readRuns` in TypeScript and `read_runs` in Python read the folder, and for each file they must give the runs and the problems that `expected.json` lists under the name of the file. A run has `runId`, `complete` and `events`: the types of its events in order, as words. A problem has `reason`, and `line` when it is about one line. These rules hold in both languages:

- A line ends with `\n`, `\r\n` or `\r`. U+2028, U+2029 and U+0085 do not end a line: JSON allows them in a string.
- A line is blank when it holds only spaces and tabs. Any other line that is not a JSON event of this schema version is a problem, also a line with only a no-break space or a byte order mark.
- A byte order mark at the start of the file is not part of the first line. A byte that is not UTF-8 becomes U+FFFD.
- An `Attachment` event is left out, and it is not a problem.
- The JSON must be valid: `NaN` and `Infinity` are not.
- A line nests arrays and objects at most 500 levels deep, and the event itself is the first level. A line with more levels is a problem, with the reason `invalid JSON: nested deeper than 500 levels`. It is a problem also for an `Attachment` line, and for a line that is not valid JSON but opens more than 500 levels. The parser does not decide this: the Python `json` module raises a `RecursionError` at about 1000 levels in Python 3.11 (later versions go deeper, and the stack of the caller counts), and JavaScript reads far more. A bracket or a brace in a string is no level. See [Values that are not JSON](#values-that-are-not-json).

## Values that are not JSON

The reasons are the same in both languages, and `canonical-json.json` pins them: `NaN is not valid JSON` (also `Infinity is not valid JSON` and `-Infinity is not valid JSON`), `a string has a lone surrogate` and `nested deeper than 500 levels`. `canonicalJson` and `canonical_json` throw a `TypeError` whose message is the name of the function, a colon, a space and the reason. The dataset hash gives the reason after the place of the value: `dataset.cases[2].input must be a JSON value: <reason>`. Any other value has the reason `a <kind> is not a JSON value`. The kind is the class of the value, so it is not the same in the two languages (`a Map` and `a set`), and no fixture pins it. TypeScript takes an object with `toJSON`, such as a `Date`. Python has no such hook, so a `datetime` is not JSON.

Core reads and writes JSON in many places. The Python `json` module raises a `RecursionError` at a depth that depends on the version and on the stack of the caller (about 1000 levels of arrays and objects in Python 3.11), and JavaScript parses far more. One limit, the same in both languages, keeps the two readers and the two writers equal: **a JSON text has at most 500 levels of arrays and objects.** A scalar has no level, `[]` has one level, and `[[]]` has two.

- A reader counts the levels of a line before it parses the line. It counts the brackets and the braces that are outside of strings, so the answer does not depend on the parser, and a line that is not valid JSON gets the same answer. See [The corpus of odd files](#the-corpus-of-odd-files).
- A writer refuses a value with more levels. It throws a `TypeError` with the reason `nested deeper than 500 levels`: `canonicalJson` and `canonical_json`, the dataset hash, `ctx.attach`, and the `data` of a score. A value that holds itself has more levels than any limit, so it gets the same reason.
- A value that a user gives sits in a line that a reporter writes, and a reader counts the whole line. So a writer counts the levels of the text around the value, and each line that a reporter writes is a line that the readers read. The `Attachment` event holds the value of `ctx.attach`: it takes one level, so the value has at most 499 levels. The `TrialCompleted` event holds the `data` of a scorer in its `scores` array: the event, the array and the score take three levels, so `data` has at most 497. The `CheckCompleted` event holds the `data` of a set check: at most 499. The text of the dataset hash is a list of cases: the list and the case take two levels around each field, so a field has at most 498. `validation.json`, `event-values.json` and the tests of each implementation pin each of these limits.

## Values in events

`fixtures/event-values.json` says what a value in an event may be. Core checks such a value where the user gives it, so that no reporter meets a value that it cannot write. The rules are the ones of canonical JSON, with one difference: a lone surrogate is fine, because the writer of an event writes it as an escape (`"\ud83d"`), as `JSON.stringify` does. The file has two lists.

- `attach`: `why`, `name` (default `reply`), `value` and, when the call must fail, `error`. A test runs a task that calls `ctx.attach(name, value)`. When the row has an `error`, the call throws a `TypeError` with this message, the trial ends in `error`, and the reason of the case is `TypeError: ` and the message. A row without `error` is a call that works, and the trial records the attachment. The `name` must be a string, and the call checks it first: `ctx.attach: name must be a string, got <value>`. The message shows the name as `describeValue` does, so a name with a quote or a new line shows as JSON text.
- `data`: `why`, `data` and, when the score is not valid, `problem`. A test runs an eval with a scorer named `rich` that returns the score `{ value: 1, pass: true, data }`, and a second eval with a set check named `rich` that returns the same score. A row without `problem` is a score that works. With a `problem`, the trial of the scorer ends in `error`, and the reason of the case is `TypeError: scorer "rich" returned <problem>`. The set check ends in `error`, and its reason is `check "rich" returned <problem>`. The `problem` starts with the data as `describeValue` shows it, and ends with `it must be JSON: <reason>`. No row has data that is nested deep, because `describeValue` writes such a value in another way in each language. Each implementation tests the depth of `data` in its own tests.
