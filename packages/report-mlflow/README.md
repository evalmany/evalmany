# @trialkit/report-mlflow

Send an eval run to MLflow as one run with tags, params, metrics, and trace assessments. The same mapping uploads completed JSON Lines files. `loadPrompt` reads a versioned MLflow Prompt Registry prompt for a run's [core config](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#the-config-of-a-run).

## Install

```sh
npm install --save-dev @trialkit/report-mlflow @trialkit/core
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. `@trialkit/core` is a peer. The root entry uses web APIs (`fetch`, `URL`, `Date`); `@trialkit/report-mlflow/node` also uses files.

## Tested MLflow versions

Live checks on 2026-12-24 covered open-source MLflow 2.22.0, 3.2.0, and 3.19.0. MLflow 3.1.0 (chat), 3.3.0 (`latest`), and 3.4.0 (OTLP) were feature probes only, not full checks.

| Feature                                   | Earliest version verified |
| ----------------------------------------- | ------------------------- |
| Runs, JSON Lines upload, and text prompts | 2.22.0 (oldest tested)    |
| Chat prompt templates as message arrays   | 3.1.0                     |
| Trace assessments                         | 3.2.0                     |
| Prompt lookup with `latest`               | 3.3.0                     |

On 2.22.0, a chat prompt comes back as text. Limits and failure checks ran on 3.19.0 only. Databricks: not tested.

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
| `@trialkit/report-mlflow/node` | `uploadJsonl`, `UploadOptions`, `UploadResult`                                         |

`mlflowReporter(options)` and `uploadJsonl(paths, options)` share `MlflowReporterOptions`. `uploadJsonl` also takes `skipExisting` ([below](#upload-json-lines)).

| Option             | Default                           | Meaning                                                                                                                 |
| ------------------ | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `host`             | Required                          | HTTP(S) tracking-server or Databricks workspace URL in ASCII; no user name, password, query or fragment, optional path. |
| `experimentId`     | Required without `experimentName` | Existing experiment id; give exactly one experiment selector.                                                           |
| `experimentName`   | Required without `experimentId`   | Existing experiment name, or a name to create.                                                                          |
| `token`            | No `Authorization` header         | Nonblank bearer token, or a function returning one for each request.                                                    |
| `runName`          | `<eval name> <RunStarted time>`   | Name of each MLflow run.                                                                                                |
| `requestTimeoutMs` | `30000`                           | Per-request integer milliseconds from 1 through 2147483647: token function, `fetch` and reply body.                     |
| `fetch`            | Global `fetch`                    | Fetch implementation for retries, proxying, or custom headers.                                                          |

- **Validation:** Construction checks options. Experiment selectors and `runName` must be non-empty strings without a lone surrogate. Invalid options throw `TypeError` or `RangeError`.
- **Unknown keys:** The reporter, uploader, and prompt loader reject undeclared option keys before sending any request.
- **Concurrency:** One reporter serves concurrent runs. It looks up a named experiment once, retrying lookup if another process creates it first.
- **Deadlines:** The client must observe the complete reply body before `requestTimeoutMs`. Parsing and reporter delivery can finish later.
- **Cancellation:** Abandoning delivery lets the active request finish and starts no new ordinary request.
- **Failure cleanup:** For a known run without an acknowledged `FINISHED` status, the reporter attempts one short `FAILED` update using `token`. It stops waiting after the request and cleanup budgets. If `FAILED` is not acknowledged, it warns with the MLflow run ID that may stay `RUNNING`.

See [connection and cancellation](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#connection-and-cancellation) for host validation, anonymous requests, redaction, and when a run gets a `FAILED` attempt.

### Basic auth

Open-source MLflow started with `--app-name basic-auth` expects HTTP Basic auth, not the Bearer header that `token` sends. In Node.js, omit `token` and pass `fetch: basicFetch(username, password)` to the reporter, uploader, or prompt loader. Read the credentials from your app's secret store. Use HTTPS outside localhost.

```ts
import { Buffer } from 'node:buffer';
import type { MlflowReporterOptions } from '@trialkit/report-mlflow';

function basicFetch(
  username: string,
  password: string,
): NonNullable<MlflowReporterOptions['fetch']> {
  const authorization = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
  return (url, init) => fetch(url, { ...init, headers: { ...init.headers, authorization } });
}
```

## MLflow mapping

On `RunStarted`, the reporter creates the MLflow run and logs initial params. On `RunCompleted`, it logs final tags, metrics, judge params, marks the run `FINISHED`, then sends trace assessments. A reporter failure stops reporting that core run, records a reporter error, and never changes its eval outcome.
An initial entry too large for a batch is refused before the reporter creates a run.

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
| Judge params  | For each scorer, take the first `data.judge` with a text `model`, `template` or `promptHash` and log the available fields.                    |

See [keys and metrics](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#keys-and-metrics) for label order, truncation, value limits and which cases and trials count.

All metrics use step 0 and the `RunCompleted` time.

| Metric                                                                       | Value                                                             |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `cases.<outcome>`                                                            | Counts for `pass`, `fail`, `error`, `skip`, `xfail`, and `xpass`. |
| `checks.<outcome>`                                                           | Counts for `pass`, `fail`, `error`, and `skip`.                   |
| `tokens.input`, `tokens.output`, `tokens.cached`, `tokens.reasoning`, `cost` | Recorded run totals when present; cost is USD.                    |
| `cases.pass_rate`, `trials.pass_rate`                                        | Pass rates and `.low` / `.high` 95% Wilson bounds.                |
| `tag.<tag>.cases.pass_rate`, `tag.<tag>.trials.pass_rate`                    | The same rates and bounds per distinct case tag.                  |

- **Adaptive-sampling bounds:** Under multi-trial early stopping, `trialkit.trials.sampling` and `trialkit.trials.interval` mark trial Wilson bounds (including tag-group bounds) as inappropriate for inference. Use fixed trials (`earlyStop: false`) for trial-based inference.
- **Sanitized keys:** A key keeps only ASCII letters, digits, `_`, `-`, `.` and spaces, so a name with a `/`, a `:` or a letter that is not ASCII changes. A label or judge name that changes, is too long, or already ends in `_h` plus 64 lowercase hex digits, gets a safe prefix and ends in `_h` plus the SHA-256 of the name's JSON string (with quotes). Other safe names stay unchanged.
- **Case tag rates:** `a:b` and `a/b` have separate rate groups. A tag that changes on sanitization gets a hashed metric name and stops adding points to its old series.
- **Omitted data:** Keep JSON Lines for run config and trial metrics; the reporter omits them, JSONL artifacts, datasets, and expected values. Keep your versioned dataset for expected values (the run file records its id, hash, and size only).
- **Trace assessments:** A trial with `traceId` sends one assessment per score. It records scorer name, source (`LLM_JUDGE` or `CODE`), `<name>@<version>`, value, rationale, and time. Metadata adds `mlflow.assessment.sourceRunId`, core run id, case id, trial number, and pass.
- **Error trials with traces:** Error trials with a trace send `trialkit_error` (`CODE` source, no value), plus error name, message, and up to 1000 stack characters.
- **Trace IDs:** Create traces in your app, then set `ctx.traceId` to the `tr-…` ID MLflow returns. For a trace sent over OTLP (MLflow 3.4.0 or later for HTTP/protobuf), prefix its 32-hex ID with `tr-`. A bare hex ID returns 404. Trials without `traceId` still count in metrics.

See [assessment ordering, failures and timestamps](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#assessments).

## Upload JSON Lines

```ts
import { uploadJsonl } from '@trialkit/report-mlflow/node';

const result = await uploadJsonl(['eval-results'], {
  host: 'http://localhost:5000',
  experimentName: 'triage-evals',
  skipExisting: true, // a second upload of the same files adds nothing
});
```

- **Input paths:** `uploadJsonl(paths, options)` takes an array of non-empty strings. It recursively reads files and directories with core `readRuns`.
- **Ordering and duplicates:** It sends files and runs in order and reads each named file once. By default it does not check MLflow for earlier uploads: sending a file twice makes two MLflow runs.
- **`skipExisting`:** Default `false`. With `skipExisting: true`, the uploader skips a run when an active run with the same `trialkit.run_id` tag already exists in the experiment at search time. Two uploads that run at the same time can both create the run. Before it creates a run, the uploader searches the experiment (`POST /api/2.0/mlflow/runs/search`). A match goes into `UploadResult.skipped` as `run <id> is already in MLflow as run <mlflowRunId> (skipExisting)`, and the uploader logs that line with `console.info`; an unsafe server id shows as `a run with an unprintable ID`. **This needs the permission to search runs in the experiment**, in addition to the permissions of an upload. A failed search rejects the upload and never skips a run. A reply that contradicts the search (another experiment or tag value, no tags, not an object) rejects too. A deleted run does not count. A run id with a quote, a backslash or a control character cannot go into the filter, so it rejects the upload. If two runs share an id, the earliest one is reported. See [skip existing runs](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#skip-existing-runs).
- **Return value:** `UploadResult.runs` lists `{ runId, mlflowRunId }`. `UploadResult.skipped` lists `{ file, reason }`.
- **Skipped items:** The uploader skips incomplete runs, duplicate run IDs in later files, empty or unreadable files, and files with any invalid event line.
- **Rejections:** Missing paths, invalid options, and failed requests reject. Successful uploads before a later failure remain in MLflow.
- **Usage and counts:** Omitted or `null` usage measurements emit no metrics; reported zeros emit `0`. Summary count maps accept outcome names only. Runs with only skipped cases have no pass rates.
- **Open cases:** A completed history can declare cases open at `finish()`. Recorded trials remain available for assessments, while only completed cases count in pass rates.
- **Recovery:** Check `UploadResult.runs` before retrying a damaged history. If a run was not uploaded, upload the restored file alone. See [upload validation and recovery](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#run-upload).

## loadPrompt(options)

```ts
import { loadPrompt } from '@trialkit/report-mlflow';

const prompt = await loadPrompt({
  host: 'http://localhost:5000',
  name: 'triage',
  alias: 'production',
});
```

`loadPrompt` returns `Prompt` (`{ template, version, uri }`) from an open-source MLflow Prompt Registry. Put that plain JSON result in core `config`; loading by alias records the resolved immutable version.

| Option                                       | Default                    | Meaning                                                                                               |
| -------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `name`                                       | Required                   | Non-empty prompt name.                                                                                |
| `alias`                                      | Required without `version` | Non-empty alias, such as `production`. `latest` selects the highest version on MLflow 3.3.0 or later. |
| `version`                                    | Required without `alias`   | Safe integer from 1.                                                                                  |
| `host`, `token`, `requestTimeoutMs`, `fetch` | As above                   | Shared connection options.                                                                            |

- **Selector rule:** Give exactly one of `alias` and `version`. The returned URI is `prompts:/<name>/<version>`.
- **Older servers:** Use a version or a named alias before MLflow 3.3.0. The loader does not retry a refused `latest` lookup.
- **Template formats:** Text templates stay strings; chat templates are arrays of message objects. `{{variables}}` stay unfilled.
- **Validation and errors:** Invalid options reject before any request. Request failures or identity mismatches throw an infrastructure error; non-prompts, missing templates, or invalid/unrecordable templates throw `Error`.
- **Limits:** The loader never retries or caches. Databricks Unity Catalog prompts are not supported. See [prompt lookup](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#prompt-lookup) for registry and config rules.

## Errors and limits

- **Infrastructure errors:** Non-2xx responses, failed `fetch`, timeouts, malformed JSON, and missing server fields throw an infrastructure error with method and path. Token callback errors propagate directly.
- **No retries or redirects:** Requests never retry or follow redirects. Use the final URL as `host`.
- **Timer behavior:** The ref'd request timer stops waiting when a custom `fetch` or token callback ignores cancellation; it cannot stop the callback itself.
- **Deleted experiments:** MLflow refuses a named experiment marked as deleted with an `Error`. Restore it or use another name.
- See [request batch limits](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#run-upload) for `runs/create` and `runs/log-batch`.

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
