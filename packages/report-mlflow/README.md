# @trialkit/report-mlflow

Send an eval run to MLflow as one run with tags, params, metrics, and trace assessments. The same mapping uploads completed JSON Lines files. `loadPrompt` reads a versioned MLflow Prompt Registry prompt for a run's [core config](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#the-config-of-a-run).

## Install

```sh
npm install --save-dev @trialkit/report-mlflow @trialkit/core
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. `@trialkit/core` is a peer. The root entry uses web APIs (`fetch`, `URL`, `Date`); `@trialkit/report-mlflow/node` also uses files.

## Example

```ts
import { runEval } from '@trialkit/core';
import { mlflowReporter } from '@trialkit/report-mlflow';
import { triageEval } from './triage.eval';

await runEval(triageEval, {
  labels: { model: 'openrouter:z-ai/glm-5.3-flash', prompt: 'triage@3' },
  reporters: [mlflowReporter({ host: 'http://localhost:5000', experimentName: 'triage-evals' })],
});
```

- One core run becomes one MLflow run; `experimentName` is found or created.
- Keep [`jsonlFile`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#node-files) alongside this reporter when the JSON Lines file is the canonical record.
- A dotted key needs backticks in an MLflow filter: `metrics.\`cases.pass_rate\` > 0.9`.

## API and options

| Entry                          | Exports                                                                                |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `@trialkit/report-mlflow`      | `mlflowReporter`, `loadPrompt`, `MlflowReporterOptions`, `LoadPromptOptions`, `Prompt` |
| `@trialkit/report-mlflow/node` | `uploadJsonl`, `UploadResult`                                                          |

`mlflowReporter(options)` and `uploadJsonl(paths, options)` share `MlflowReporterOptions`.

| Option             | Default                           | Meaning                                                                                                        |
| ------------------ | --------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `host`             | Required                          | HTTP(S) tracking-server or Databricks workspace URL; no user name, password, query or fragment, optional path. |
| `experimentId`     | Required without `experimentName` | Existing experiment id; give exactly one experiment selector.                                                  |
| `experimentName`   | Required without `experimentId`   | Existing experiment name, or a name to create.                                                                 |
| `token`            | No `Authorization` header         | Non-empty bearer token, or a function returning one for each request.                                          |
| `runName`          | `<eval name> <RunStarted time>`   | Name of each MLflow run.                                                                                       |
| `requestTimeoutMs` | `30000`                           | Per-request integer milliseconds from 1 through 2147483647: token function, `fetch` and reply body.            |
| `fetch`            | Global `fetch`                    | Fetch implementation for retries, proxying, or custom headers.                                                 |

The reporter validates options at construction; `host`, experiment selector, `runName`, and literal tokens must be non-empty, and invalid types throw `TypeError` or `RangeError`. An error about `host` or `token` says what kind of value it got, never the value: it can be a secret. It keeps state per core run, so one reporter can serve concurrent runs. It looks up a named experiment once; if another process creates it first, it looks it up again.

The reporter, uploader and prompt loader reject option keys they do not declare before any request.

Omit `token` for anonymous requests. A token callback that returns `undefined` instead of a non-empty string fails before any request; it does not select anonymous access.

`host` also rejects bare query and fragment delimiters (`?` and `#`). Use `%3F` or `%23` when that character is part of a legitimate proxy path.

## MLflow mapping

On `RunStarted`, the reporter creates the MLflow run and logs initial params. On `RunCompleted`, it logs final tags, metrics, judge params, marks the run `FINISHED`, then sends trace assessments. A reporter failure stops reporting that core run, records a reporter error, and never changes its eval outcome.

Python task cancellation and TypeScript reporter-drain expiry remove local run state and attempt a bounded, best-effort `FAILED` update (250 ms or the shorter request timeout). Late successful requests do not resume the abandoned run. Other runs sharing the reporter stay active. An unavailable server can still leave the remote run open.

The reporter ignores trial log attachments. Keep a JSON Lines reporter to retain them locally.

| MLflow run field | Value                                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------- |
| Experiment       | `experimentId`, or the found/created `experimentName`.                                                               |
| Name             | `runName`, or `<eval name> <RunStarted time>`.                                                                       |
| Start / end      | `RunStarted` / `RunCompleted` time.                                                                                  |
| Status           | `RUNNING`, then `FINISHED`; `FAILED` when reporting fails before completion. A stopped core run is still `FINISHED`. |

| Kind          | Keys and values                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Tags at start | `trialkit.eval`, `trialkit.run_id`, `trialkit.dataset.hash`, optional `trialkit.config_hash`, and `trialkit.label.<key>` for every run label. |
| Tags at end   | `trialkit.ok`; `trialkit.stopped_by` only when core recorded `stoppedBy`.                                                                     |
| Params        | `dataset.id`, `policy.trials`, `policy.verdict`, `policy.earlyStop`, `policy.errorRetries`, `library.name`, `library.version`.                |
| Judge params  | For the first score of each scorer with `data.judge`: `judge.<scorer>.model`, `.template`, and `.promptHash`.                                 |

Run-label tags use JavaScript property order in both languages: array-index keys sort numerically, then other keys keep insertion order (`01` and `4294967295` are not array indices).

All metrics use step 0 and the `RunCompleted` time.

| Metric                                                                       | Value                                                             |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `cases.<outcome>`                                                            | Counts for `pass`, `fail`, `error`, `skip`, `xfail`, and `xpass`. |
| `checks.<outcome>`                                                           | Counts for `pass`, `fail`, `error`, and `skip`.                   |
| `tokens.input`, `tokens.output`, `tokens.cached`, `tokens.reasoning`, `cost` | Recorded run totals when present; cost is USD.                    |
| `cases.pass_rate`, `trials.pass_rate`                                        | Pass rates and `.low` / `.high` 95% Wilson bounds.                |
| `tag.<tag>.cases.pass_rate`, `tag.<tag>.trials.pass_rate`                    | The same rates and bounds for each case tag.                      |

Trial rates are descriptive fractions of observed trials, not equally sampled case rates. With `earlyStop: true` and more than one trial, start tags include `trialkit.trials.sampling=adaptive` and `trialkit.trials.interval=inappropriate for adaptive sampling; descriptive observed-trial fraction only`. The nominal trial Wilson bounds (also within tag groups) are inappropriate for inference under that adaptive schedule. Case metrics remain unchanged. Use fixed trials (`earlyStop: false`) for trial-based inference.

Rates omit `error`, `skip`, `xfail`, and `xpass`; a zero-denominator rate is not logged. User-derived key segments replace every character except Unicode letters or digits, `_`, `-`, `.`, and space with `_` (including `/` and `:`). Keys are at most 250 characters. Label and judge keys are independent of observation order and sibling names: sanitized, shortened and reserved `_h<64 hex digits>` names use a safe prefix plus `_h` and the SHA-256 of the original name's JSON string. Safe ordinary names stay unchanged. This changes previously stored sanitized or shortened label and judge keys. Colliding sanitized case-tag names still share one metric group.

The reporter sends values unchanged. MLflow limits param values to 6,000 characters and tag values to 8,000; depending on server settings and version, it truncates a longer value or rejects the whole batch. Not built: config contents and trial metrics. Keep JSONL for these facts.

A trial with `traceId` sends an assessment per score: its scorer name, `LLM_JUDGE` source for a judge score or `CODE` otherwise, `<name>@<version>`, value, optional rationale, time, and metadata (`mlflow.assessment.sourceRunId`, core run id, case id, trial number, and pass). An error trial with a trace sends `trialkit_error`, `CODE`, no value, and the error name, message, and up to 1000 stack characters. Trials without a trace still count in metrics. The package never starts or registers tracing; set `ctx.traceId` after your application creates a trace.

Assessment HTTP-status failures do not stop later assessments; a no-reply failure stops the remainder and reports one aggregate infrastructure error. The MLflow run remains `FINISHED` after assessment failures.

Assessment times normalize lowercase `t` and `z` to protobuf's uppercase separators. Numeric timezone offsets and every fractional digit stay unchanged.

## Upload JSON Lines

`uploadJsonl(paths, options)` recursively reads named files and directories with core `readRuns`, then uses the same mapping. `paths` must be an array of non-empty strings. It sends files and their runs in order, reads a named file once, and does not deduplicate against prior uploads in MLflow.

`UploadResult.runs` contains `{ runId, mlflowRunId }`; `skipped` contains `{ file, reason }`. It skips incomplete runs, duplicate run ids in later files, empty or unreadable files, and a whole file with an invalid event line. Missing paths, invalid options, and failed requests reject; successful uploads before a later failure remain in MLflow.

Before any request for a completed run, the uploader checks mapped field types, matches summary case and check counts to distinct completion events, and matches every case's pass/fail/error counts to its observed trial completions. Every case with an observed `TrialCompleted` needs `CaseCompleted`, even if the summary omits it. Each case needs `CaseStarted` unless skipped before starting with no observed trials. Skipped trials may have no completion event. An inconsistent run is skipped with its file and event diagnostic. Early-stopped histories and unknown optional fields remain accepted.

The uploader validates JSONL structure (event order, uniqueness, counts and presence), not verdict policies: it rejects trials after case completion, duplicate completed trial numbers within a case, and pass/fail cases with no counted trial verdict, without recomputing case outcomes.

## loadPrompt(options)

`loadPrompt` returns `Prompt` (`{ template, version, uri }`) from an open-source MLflow Prompt Registry. Store that plain JSON result in core `config`; loading by alias records the resolved immutable version. Text templates stay strings; chat templates are arrays of message objects, and `{{variables}}` are not filled.

| Option                                       | Default                    | Meaning                                                                      |
| -------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------- |
| `name`                                       | Required                   | Non-empty prompt name.                                                       |
| `alias`                                      | Required without `version` | Non-empty alias, such as `production`; `latest` is MLflow's highest version. |
| `version`                                    | Required without `alias`   | Safe integer from 1.                                                         |
| `host`, `token`, `requestTimeoutMs`, `fetch` | As above                   | Shared connection options.                                                   |

Give exactly one of `alias` and `version`. The function requests the registry's model-version endpoint or alias endpoint, verifies that it is a prompt, and returns `prompts:/<name>/<version>`. Wrong options reject before a request; request failures are infrastructure errors; a registered model that is not a prompt, a missing template, or an invalid chat-template list is a normal `Error`. It never retries or caches. Databricks Unity Catalog prompts are not supported.

An explicit-version response must match that version. A returned prompt name must match the requested name for both version and alias lookups. A mismatch is an infrastructure error, never a usable prompt. An alias records its resolved version without assuming a number before lookup.

Both JSON parse sites reject `NaN`, `Infinity` and `-Infinity`, including nested values. Malformed HTTP JSON is infrastructure; malformed embedded chat text is a normal prompt error.

## Errors and limits

In Python, an async token callback or transport cannot extend the deadline by suppressing cancellation. The client ignores its late result and preserves caller cancellation.

Python's default HTTP transport rejects a response that ends before its declared body length, even when its prefix is valid JSON. Complete empty, unknown-length and chunked responses retain the same read deadline.

A non-2xx response, failed `fetch`, timeout, malformed JSON response, or missing expected server field is an infrastructure error with method and path. An error message never includes the token: the client replaces it with `[redacted]` in server text and `fetch` errors, and an error about a wrong token says its kind, not its value. Other server text is shown as it is. Token callback errors propagate. Requests do not retry and follow no redirect: a 3xx reply is an error, so give the final URL as `host`. The timeout also covers the token function. It uses a ref'd timer and applies when a custom `fetch` or token function ignores it: the reporter stops waiting, and cannot stop your function.

Redaction includes decoded JSON strings, percent-encoded credentials (either hex case), form-encoded spaces and nested transport causes. It leaves unrelated encoded text unchanged and runs before the displayed response is clipped, including when the response is malformed JSON.

A named experiment that MLflow reports as deleted is refused with an `Error`: restore it or use another name. A new run cannot go into it.

`runs/create` and `runs/log-batch` requests stay within 1,000,000 encoded bytes, including their envelopes. Creation receives the tag prefix that fits, up to 100 tags; remaining tags go with initial params through bounded batches. Each log batch has at most 1000 metrics, 100 params, 100 tags and 1000 total entries. The reporter serializes each entry once and preserves each kind's order without copying the remaining run. An envelope or single entry that cannot fit raises an error; shorten the named fields or value. It does not upload the JSON Lines file as an artifact, log datasets or expected values, create traces, or check whether MLflow already has a run.

## Databricks

Use the workspace URL as `host`, a bearer personal-access or renewable OAuth token as `token`, and `experimentName` as an existing workspace path such as `/Shared/trialkit-evals`, or give `experimentId`. The reporter creates a missing named experiment; its parent folder must exist.

## Sources

| Call                        | MLflow                                                                                                                                                                                          | Databricks                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Experiments and runs        | [REST API](https://mlflow.org/docs/latest/api_reference/rest-api.html)                                                                                                                          | [Experiments API](https://docs.databricks.com/api/experiments/)                                         |
| `runs/log-batch` limits     | [Log Batch](https://mlflow.org/docs/latest/api_reference/rest-api.html#log-batch)                                                                                                               | [Log a batch](https://docs.databricks.com/api/experiments/v1/log-batch)                                 |
| Trace assessments           | [Assessment data](https://mlflow.org/docs/latest/api_reference/rest-api.html#assessment)                                                                                                        | [Create assessment](https://docs.databricks.com/api/workspace/mlflowexperimenttrace/createassessmentv3) |
| Prompt versions and aliases | [Model Version](https://mlflow.org/docs/latest/api_reference/rest-api.html#get-modelversion) and [alias](https://mlflow.org/docs/latest/api_reference/rest-api.html#get-model-version-by-alias) | Not supported                                                                                           |

The assessment endpoint and body follow [`RestStore.create_assessment`](https://github.com/mlflow/mlflow/blob/master/mlflow/store/tracking/rest_store.py); key rules follow [`mlflow/utils/validation.py`](https://github.com/mlflow/mlflow/blob/master/mlflow/utils/validation.py). Prompt tags follow [`mlflow/prompt/constants.py`](https://github.com/mlflow/mlflow/blob/master/mlflow/prompt/constants.py).
