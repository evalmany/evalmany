# spec

Language-neutral contracts that the TypeScript and Python packages share. Each implementation tests against these files, so the two languages give the same results.

- `schemas/events.schema.json`: the event stream and the JSON Lines record (design section 11). Its description also gives the order of the events in a run. Core and the contract tests validate every event they produce against it.
- `fixtures/`: inputs and expected outputs that every implementation must reproduce. Tests in `packages/*/test` and `python/*/tests` read them.
  - `wilson.json`: 95% Wilson intervals, to 1e-12.
  - `rate-difference.json`: Newcombe's published examples for the difference of two rates, to 1e-4.
  - `numbers.json`: canonical JSON number formatting (ECMAScript `Number::toString`).
  - `canonical-json.json`: canonical JSON of strings and objects (escapes, key order by UTF-16 code units) and strings that must be rejected (lone surrogates).
  - `dataset-hash.json`: a dataset, its canonical JSON and its `sha256:` hash. A field that has no value is left out of the hash: an `expected` that is `null`, and `tags` or `metadata` that are empty. Every implementation reads the dataset and gives the same canonical JSON and hash.
  - `scenarios/`: scripted runs that pin the behavior of the runner: outcomes, trial policies, early stop, error retries, skip and filter, the tokens of a trial that skips, partial set checks and the token budget. Each `.json` file has a dataset whose cases carry a `script`, a policy, options, set checks and the expected result. See [Scenario files](#scenario-files).
  - `python-run.jsonl`: a run that the Python implementation wrote with `jsonl_file`, without stack traces. The TypeScript test `scenarios.test.ts` reads it with `readRuns` and checks each line against the schema. The Python test `test_read.py` reads it with `read_runs` and expects no problem. A Python test writes the run again and compares it, except for the run id, the times and the durations.
  - `mlflow/`: runs for the MLflow reporter, one `.json` file each: `description`, `options` (`experimentId` or `experimentName`, and optional `runName`), `experiments` (the `{ id, name }` that the fake server has), `events` (one run, in order) and `requests` (what the reporter sends, in order: `method`, `path` as sent, the decoded `query` of a `GET`, and the JSON `body`). A test gives the events to the reporter, with a fake server that follows MLflow and refuses what MLflow refuses, and compares the requests. `{{mlflowRunId}}` and `{{experimentId}}` stand for the ids that the fake server gave to the MLflow run and to its experiment. A metric `value` matches to 1e-12. `packages/report-mlflow/test/parity.test.ts` and `python/report-mlflow/tests/test_fixtures.py` read these files.
- `judge-templates/`: judge prompts as versioned data (design section 8).
  - `README.md`: the contract that every implementation follows: the file format, the placeholders, how to render a prompt, how to read a reply, and what a judge records.
  - `rubric.v1.json`: grades one output against a rubric. The reply is `{ "reason", "pass" }`.
  - `classifier.v1.json`: picks one label from a list. The reply is `{ "reason", "label" }`.
  - The TypeScript package `@trialkit/judge` ships a copy of these files (`src/templates.ts`, made with `pnpm --filter @trialkit/judge generate`), and a test fails when the copy differs. The Python judge package (planned) will read the same files.

Change a contract here first, then update each implementation in the same commit.

## Scenario files

A scenario file in `fixtures/scenarios/` is one JSON object. Both implementations build an eval from it, run it, and compare what they observe with the `expected` block. `packages/core/test/scenarios.test.ts` and `python/core/tests/test_scenarios.py` do this. The expected values came from the TypeScript implementation, once, and were checked by hand.

- `description`: what the scenario pins.
- `dataset`: `id` and `cases`. A case has `id`, `input`, `expected`, and optional `tags`, `skip` and `xfail`, as in the dataset hash, and a `script`. The `script` is not part of the case: the harness removes it before it builds the dataset. A case may give `expected: null`, `tags: []` or `metadata: {}`: the dataset hash leaves them out. Use `expected: null` only in a case that cannot fail, because the reason of a failed `equals` score prints `null` in TypeScript and `None` in Python.
- `policy` (optional): `attempts`, `verdict` (`"all"`, `"majority"` or `{ "atLeast": n }`), `earlyStop` and `errorRetries`. A missing field takes its default.
- `options` (optional): `tokenBudget`, `partialChecks` (`"skip"` or `"fail"`) and `filterTag` (only the cases with this tag run; the others are filtered out).
- `checks` (optional): each one is `rate(name, where=tag(where.tag), over).atLeast(atLeast)`. `where` and `over` (`"cases"` or `"trials"`) are optional.
- `expected`: `policy` (the policy of the `RunStarted` event, after the defaults), `datasetHash`, `cases` (`caseId`, `outcome`, `reason`, `passes`, `failures`, `errors` and `trials`, the number of recorded trials), `checks` (`name`, `outcome`, `value`, `reason`), `summary` (`cases`, `checks`, `ok`, `stoppedBy`, `usage`) and `events`. A field that the result does not have (`reason`, `value`, `stoppedBy`) is not in the file. `events` lists the event types in order, as strings of words, for example one string for each case. The words of all strings together are the events.

The harness follows these rules, so that the two languages build the same run:

- The eval name is the file name without `.json`. The one scorer is `equals`, version `1`. It passes when the output equals `expected`, and its reason is `expected <expected>, got <output>`. Cases run one at a time.
- Trial _n_ of a case takes step _n_ of its `script`. A step is a word (`pass`, `fail`, `error`, `skip`) or an object with `step` and, optionally, `reason` and `usage` (`inputTokens`, `outputTokens`). The subject adds the usage first, then acts on the step.
- `pass` returns `right`, and `fail` returns `wrong`. `error` raises an error named `ScriptedError` with the message `scripted error in <case id> trial <n>`. `skip` calls `ctx.skip` with the `reason`, default `scripted skip`.
- A trial that has no step is a mistake in the scenario. The harness fails the test.
