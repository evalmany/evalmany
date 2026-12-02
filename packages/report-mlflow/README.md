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
| `token`            | No `Authorization` header         | Nonblank bearer token, or a function returning one for each request.                                           |
| `runName`          | `<eval name> <RunStarted time>`   | Name of each MLflow run.                                                                                       |
| `requestTimeoutMs` | `30000`                           | Per-request integer milliseconds from 1 through 2147483647: token function, `fetch` and reply body.            |
| `fetch`            | Global `fetch`                    | Fetch implementation for retries, proxying, or custom headers.                                                 |

The reporter validates options at construction; experiment selectors and `runName` must be non-empty strings when given. Invalid options throw `TypeError` or `RangeError`. One reporter can serve concurrent runs. It looks up a named experiment once; if another process creates it first, it looks it up again.

The reporter, uploader and prompt loader reject option keys they do not declare before any request.

The client must observe the complete reply body before the request deadline. Parsing and reporter delivery can finish later.

Abandoning delivery leaves the current request alone and starts no new ordinary request. The reporter attempts one short `FAILED` update for a known run that has not acknowledged `FINISHED`, using the configured token provider if any. After its request plus cleanup budget, it stops waiting. If `FAILED` was not acknowledged, it warns with the MLflow run ID that may remain `RUNNING`.

See [connection and cancellation](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#connection-and-cancellation) for host validation, anonymous requests, credential redaction and when a run gets a `FAILED` attempt.

## MLflow mapping

On `RunStarted`, the reporter creates the MLflow run and logs initial params. On `RunCompleted`, it logs final tags, metrics, judge params, marks the run `FINISHED`, then sends trace assessments. A reporter failure stops reporting that core run, records a reporter error, and never changes its eval outcome.

The reporter ignores trial log attachments. Keep a JSON Lines reporter to retain them locally.

| MLflow run field | Value                                                                                                                       |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Experiment       | `experimentId`, or the found/created `experimentName`.                                                                      |
| Name             | `runName`, or `<eval name> <RunStarted time>`.                                                                              |
| Start / end      | `RunStarted` / `RunCompleted` time.                                                                                         |
| Status           | `RUNNING`, then `FINISHED` even for a stopped eval. Failure before acknowledgement can cause a best-effort `FAILED` update. |

| Kind          | Keys and values                                                                                                                               |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Tags at start | `trialkit.eval`, `trialkit.run_id`, `trialkit.dataset.hash`, optional `trialkit.config_hash`, and `trialkit.label.<key>` for every run label. |
| Tags at end   | `trialkit.ok`; `trialkit.stopped_by` only when core recorded `stoppedBy`.                                                                     |
| Params        | `dataset.id`, `policy.trials`, `policy.verdict`, `policy.earlyStop`, `policy.errorRetries`, `library.name`, `library.version`.                |
| Judge params  | For the first score of each scorer with `data.judge`: `judge.<scorer>.model`, `.template`, and `.promptHash`.                                 |

See [keys and metrics](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#keys-and-metrics) for label order, truncation, value limits and which cases and trials count.

All metrics use step 0 and the `RunCompleted` time.

| Metric                                                                       | Value                                                             |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `cases.<outcome>`                                                            | Counts for `pass`, `fail`, `error`, `skip`, `xfail`, and `xpass`. |
| `checks.<outcome>`                                                           | Counts for `pass`, `fail`, `error`, and `skip`.                   |
| `tokens.input`, `tokens.output`, `tokens.cached`, `tokens.reasoning`, `cost` | Recorded run totals when present; cost is USD.                    |
| `cases.pass_rate`, `trials.pass_rate`                                        | Pass rates and `.low` / `.high` 95% Wilson bounds.                |
| `tag.<tag>.cases.pass_rate`, `tag.<tag>.trials.pass_rate`                    | The same rates and bounds for each case tag.                      |

Under multi-trial early stopping, `trialkit.trials.sampling` and `trialkit.trials.interval` warn that trial Wilson bounds, including tag-group bounds, are inappropriate for adaptive-sampling inference. Use fixed trials (`earlyStop: false`) for trial-based inference.

Stored keys for sanitized or shortened labels and judges have changed. Ordinary safe names and case-tag grouping are unchanged.

The reporter does not upload a JSON Lines artifact or log datasets, expected values, config contents or trial metrics. Keep JSON Lines for run config and trial metrics. Keep the versioned dataset for expected values: the run file records its id, hash and size, not the cases.

A trial with `traceId` sends an assessment per score: its scorer name, `LLM_JUDGE` source for a judge score or `CODE` otherwise, `<name>@<version>`, value, optional rationale, time, and metadata (`mlflow.assessment.sourceRunId`, core run id, case id, trial number, and pass). An error trial with a trace sends `trialkit_error`, `CODE`, no value, and the error name, message, and up to 1000 stack characters. Trials without a trace still count in metrics. The package never starts or registers tracing; set `ctx.traceId` after your application creates a trace.

See [assessment ordering, failures and timestamps](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#assessments).

## Upload JSON Lines

`uploadJsonl(paths, options)` recursively reads named files and directories with core `readRuns`, then uses the same mapping. `paths` must be an array of non-empty strings. It sends files and their runs in order, reads a named file once, and does not deduplicate against prior uploads in MLflow.

`UploadResult.runs` contains `{ runId, mlflowRunId }`; `skipped` contains `{ file, reason }`. It skips incomplete runs, duplicate run ids in later files, empty or unreadable files, and a whole file with an invalid event line. Missing paths, invalid options, and failed requests reject; successful uploads before a later failure remain in MLflow.

Omitted or `null` usage measurements emit no metrics; reported zeros do.

Summary count maps must use only outcome names. A run with only skipped cases has no case or trial pass rate.

A completed history can declare cases still open at `finish()`. Their already recorded trials remain available for trace assessments; only completed cases contribute to pass rates.

Check `UploadResult.runs` before retrying a damaged history. If the run was not uploaded, upload the restored file alone. See [upload validation and recovery](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#run-upload).

## loadPrompt(options)

`loadPrompt` returns `Prompt` (`{ template, version, uri }`) from an open-source MLflow Prompt Registry. Store that plain JSON result in core `config`; loading by alias records the resolved immutable version. Text templates stay strings; chat templates are arrays of message objects, and `{{variables}}` are not filled.

| Option                                       | Default                    | Meaning                                                                      |
| -------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------- |
| `name`                                       | Required                   | Non-empty prompt name.                                                       |
| `alias`                                      | Required without `version` | Non-empty alias, such as `production`; `latest` is MLflow's highest version. |
| `version`                                    | Required without `alias`   | Safe integer from 1.                                                         |
| `host`, `token`, `requestTimeoutMs`, `fetch` | As above                   | Shared connection options.                                                   |

Give exactly one of `alias` and `version`. The returned URI is `prompts:/<name>/<version>`. Wrong options reject before a request. A request failure or identity mismatch is an infrastructure error; a non-prompt, missing template or invalid or unrecordable template throws a normal `Error`. The loader never retries or caches. Databricks Unity Catalog prompts are not supported. See [prompt lookup](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#prompt-lookup) for registry and config rules.

## Errors and limits

A non-2xx response, failed `fetch`, timeout, malformed JSON response, or missing expected server field is an infrastructure error with method and path. Token callback errors propagate. Requests do not retry or follow redirects; use the final URL as `host`. The ref'd request timer stops waiting when a custom `fetch` or token function ignores cancellation; it cannot stop the function itself.

A named experiment that MLflow reports as deleted is refused with an `Error`: restore it or use another name. A new run cannot go into it.

See [request batch limits](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#run-upload) for `runs/create` and `runs/log-batch`.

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
