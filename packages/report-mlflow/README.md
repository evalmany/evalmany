# @trialkit/report-mlflow

A reporter and an uploader for MLflow. The reporter sends each run of an eval to an MLflow tracking server: one MLflow run with tags, params and metrics, and feedback assessments on the traces of the trials. The uploader sends finished JSON Lines files in the same way. Both work with an open-source tracking server and with Databricks-managed MLflow. `loadPrompt` reads a prompt from the MLflow Prompt Registry, for the `config` of a run.

Pre-release: nothing is published yet.

- No runtime dependencies. It calls the MLflow REST API with `fetch`. It does not use the `mlflow` package or the MLflow tracing SDK. It never starts a trace and never registers a tracer provider.
- The root entry is runtime-neutral: it uses only ECMAScript and web APIs (`fetch`, `URL`, `Date`). The `@trialkit/report-mlflow/node` subpath uses the file system.
- ESM and CommonJS builds, each with its own type declarations.
- Design: [docs/design.md](https://github.com/lzehrung/trialkit/blob/main/docs/design.md), section 11.

## Install

```sh
npm install --save-dev @trialkit/report-mlflow @trialkit/core
```

- `@trialkit/core` is a peer dependency.
- Node.js 22.12 or later (`engines.node` is `>=22.12`). The root entry needs only a runtime that has `fetch`.

## Example

Start a tracking server with `mlflow server`. Then give the reporter to `runEval`:

```ts
import { runEval } from '@trialkit/core';
import { mlflowReporter } from '@trialkit/report-mlflow';
import { triageEval } from './triage.eval';

const result = await runEval(triageEval, {
  labels: { model: 'openai:gpt-5-mini', prompt: 'triage@3' },
  reporters: [mlflowReporter({ host: 'http://localhost:5000', experimentName: 'triage-evals' })],
});
```

The reporter makes one MLflow run in the experiment `triage-evals`. It creates the experiment when no experiment has this name. In the MLflow UI, each run of the eval is one row. Each label is a tag, and each pass rate is a metric.

The Vitest adapter takes the same reporter. The `reporters` option replaces the default JSON Lines file of the suite, so keep `jsonlFile` in the list: it is the canonical record.

```ts
import { jsonlFile } from '@trialkit/core/node';
import { mlflowReporter } from '@trialkit/report-mlflow';
import { evalSuite } from '@trialkit/vitest';
import { triageEval } from './triage.eval';

evalSuite(triageEval, {
  labels: { model: 'openai:gpt-5-mini' },
  reporters: [
    jsonlFile({ dir: 'eval-results' }),
    mlflowReporter({ host: 'http://localhost:5000', experimentName: 'triage-evals' }),
  ],
});
```

To find the runs of one eval in the MLflow UI, filter by tag. A name with a dot needs backticks:

```text
tags.`trialkit.eval` = 'triage' and metrics.`cases.pass_rate` > 0.9
```

## Options

`mlflowReporter(options)` and `uploadJsonl(paths, options)` take the same options. The type is `MlflowReporterOptions`.

| Option             | Meaning                                                                                                                                                                                                      | Default                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `host`             | The URL of the tracking server or of the Databricks workspace, for example `http://localhost:5000` or `https://dbc-a1b2345c-d6e7.cloud.databricks.com`. It has no query and no fragment. It can have a path. | required                                                                  |
| `experimentId`     | The id of an existing experiment. Give this option or `experimentName`, not both.                                                                                                                            | required when `experimentName` is not set                                 |
| `experimentName`   | The name of the experiment. The reporter uses the experiment that has this name, and creates it when there is none. On Databricks the name is a workspace path, such as `/Shared/trialkit-evals`.            | required when `experimentId` is not set                                   |
| `token`            | A string, or a function that returns a string or a promise of a string. It is sent as `Authorization: Bearer <token>`. The reporter calls a function before each request and does not keep what it returns.  | no `Authorization` header                                                 |
| `runName`          | The name of each MLflow run.                                                                                                                                                                                 | `<eval name> <time>`, with the time of the `RunStarted` event in ISO 8601 |
| `requestTimeoutMs` | The time that one request may take, in milliseconds: an integer from 1 to 2147483647. It covers the call of `fetch` and the reading of the reply body. See [Errors](#errors).                                | 30000                                                                     |
| `fetch`            | A `fetch` function. Use it to add retries, a proxy or another header, for example basic authentication. It gets the `signal` that the time limit aborts.                                                     | the global `fetch`                                                        |

The reporter checks the options when you call it. A wrong option throws a `TypeError` that names the option and the value, and a `requestTimeoutMs` that is not an integer from 1 to 2147483647 throws a `RangeError`. The type refuses an object that has both `experimentId` and `experimentName`, and an object that has neither. The check at run time does the same, for JavaScript.

The reporter reads the global `fetch` when it sends a request. A `fetch` that your app replaces later therefore gets the requests.

## `mlflowReporter(options)`

Returns a `Reporter` for the `reporters` option of `runEval`, `startRun` and the runner adapters. The reporter keeps its state per run. One reporter can serve several runs, also at the same time. It looks up the experiment once for all of them.

The reporter keeps what it needs while a run goes on, and sends it when the run completes. These are the requests, in order:

| When                                 | Request                                              | What it does                                                           |
| ------------------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------- |
| The first run, with `experimentName` | `GET /api/2.0/mlflow/experiments/get-by-name`        | Finds the experiment.                                                  |
|                                      | `POST /api/2.0/mlflow/experiments/create`            | Creates it, when there is none.                                        |
| `RunStarted`                         | `POST /api/2.0/mlflow/runs/create`                   | Makes the MLflow run, with its tags.                                   |
|                                      | `POST /api/2.0/mlflow/runs/log-batch`                | Logs the params.                                                       |
| `RunCompleted`                       | `POST /api/2.0/mlflow/runs/log-batch`                | Logs the metrics, the tags of the end, and the params of the judges.   |
|                                      | `POST /api/2.0/mlflow/runs/update`                   | Sets the status `FINISHED` and the end time.                           |
|                                      | `POST /api/3.0/mlflow/traces/{trace_id}/assessments` | Adds the assessments of each trial that has a trace, one request each. |

If another process creates the experiment between the lookup and the create, the create fails with `RESOURCE_ALREADY_EXISTS` (or `ALREADY_EXISTS`). The reporter then looks the experiment up again. An experiment that was deleted is an error, because MLflow cannot make a run in it.

## What it sends

A _run_ is one run of an eval. An _MLflow run_ is the record that the reporter makes for it.

### The MLflow run

| MLflow field | Value                                                                                                                                                          |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Experiment   | The `experimentId`, or the experiment that has the `experimentName`.                                                                                           |
| Name         | The `runName` option, or `<eval name> <time>`.                                                                                                                 |
| Start time   | The time of the `RunStarted` event.                                                                                                                            |
| End time     | The time of the `RunCompleted` event.                                                                                                                          |
| Status       | `RUNNING` when the run starts, and `FINISHED` when it completes. `FAILED` when an error stops the reporter before the run is complete (see [Errors](#errors)). |

A run that stopped early (see the tag `trialkit.stopped_by` below) is still `FINISHED`. The run did what it could, and its metrics are complete. MLflow documents `KILLED` as "Run killed by user", and a stop by the token budget is not that. Read `trialkit.ok` and `trialkit.stopped_by` to tell a complete run from a stopped one.

### Tags

| Tag                     | Value                                                                                                                                                                                        | Set when       |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `trialkit.eval`         | The eval name.                                                                                                                                                                               | the run starts |
| `trialkit.run_id`       | The run id: the same id as in the JSON Lines file.                                                                                                                                           | the run starts |
| `trialkit.dataset.hash` | The dataset hash.                                                                                                                                                                            | the run starts |
| `trialkit.label.<key>`  | The value of each run label (the `labels` option of `runEval`).                                                                                                                              | the run starts |
| `trialkit.ok`           | `true` or `false`: the `ok` of the run summary.                                                                                                                                              | the run ends   |
| `trialkit.stopped_by`   | The `summary.stoppedBy` value: `tokenBudget` (the token budget), `signal` (the run signal) or `error` (a callback such as `filter` threw). The tag is there only when the run stopped early. | the run ends   |

### Params

| Param                                                                          | Value                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dataset.id`                                                                   | The dataset id.                                                                                                                                                                                                                                                                                       |
| `policy.trials`, `policy.earlyStop`, `policy.errorRetries`                     | The trial policy of the run.                                                                                                                                                                                                                                                                          |
| `policy.verdict`                                                               | `all`, `majority` or `atLeast:<n>`.                                                                                                                                                                                                                                                                   |
| `library.name`, `library.version`                                              | The library that ran the eval, for example `@trialkit/core` and its version.                                                                                                                                                                                                                          |
| `judge.<scorer>.model`, `judge.<scorer>.template`, `judge.<scorer>.promptHash` | The model, the template and the prompt hash of a judge. They come from `data.judge` of the first score of each scorer that has an object `data.judge`. The reporter logs them when the run completes. `replyModel` is not logged. The scorer name is made safe and kept unique (see [Names](#names)). |

A param never changes in MLflow. Runs with another judge template, prompt hash or model therefore show it in the params, and you can see why their verdicts differ.

### Metrics

All metrics have the step 0 and the time of the `RunCompleted` event.

| Metric                                                    | Value                                                                                                                      |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `cases.<outcome>`                                         | The number of cases for each outcome: `pass`, `fail`, `error`, `skip`, `xfail` and `xpass`.                                |
| `checks.<outcome>`                                        | The number of set checks for each outcome: `pass`, `fail`, `error` and `skip`.                                             |
| `tokens.input`, `tokens.output`                           | The tokens of all trials of the run.                                                                                       |
| `cases.pass_rate`                                         | The cases that passed, divided by the cases that ended in `pass` or `fail`.                                                |
| `trials.pass_rate`                                        | The trials that passed, divided by the trials that passed or failed, in the same cases. Trials in `error` are not counted. |
| `cases.pass_rate.low`, `cases.pass_rate.high`             | The bounds of the 95% Wilson interval of the case pass rate.                                                               |
| `trials.pass_rate.low`, `trials.pass_rate.high`           | The bounds of the 95% Wilson interval of the trial pass rate.                                                              |
| `tag.<tag>.cases.pass_rate`, `tag.<tag>.trials.pass_rate` | The same rates for the cases that have the tag. Each has `.low` and `.high`.                                               |

The rates count the cases and trials in the way that `rate()` of `@trialkit/core` counts them: `error`, `skip`, `xfail` and `xpass` cases are not in a rate. The interval comes from `wilson()` of `@trialkit/core`. A rate over no case or no trial is not logged.

### Names

MLflow accepts only some characters in the key of a metric, a param and a tag. The reporter makes these keys from your labels, case tags and scorer names. In each part that comes from you, it replaces every character other than a letter, a digit, `_`, `-`, `.` or a space with `_`. This includes `/` and `:`. A letter or digit of any script is kept. For example, the case tag `c++/edge case` gives the metric `tag.c___edge case.cases.pass_rate`.

Two tags that become the same key share one set of metrics, and a case counts once in it.

MLflow refuses a key of more than 250 characters ([`mlflow/utils/validation.py`](https://github.com/mlflow/mlflow/blob/master/mlflow/utils/validation.py)). The real server also refuses a batch that has one param key twice (`_validate_param_keys_unique` in `SqlAlchemyStore.log_batch`). The reporter keeps both rules:

- The part of a key that comes from you (a label key, a scorer name, a case tag) is shortened when the whole key would be longer than 250 characters.
- When two label keys, or two scorer names, give the same safe key, the first keeps it, and the others get `_` and 8 hexadecimal digits at the end. A shortened name ends in the same `_` and 8 digits.
- The digits are a hash of the original name, so the same name gives the same key in every run. For example, the scorers `helpful/v1` and `helpful:v1` give the params `judge.helpful_v1.model` and `judge.helpful_v1_<hash>.model`.

### Assessments

The reporter adds one feedback assessment for each score of each trial that has a trace id. `POST /api/3.0/mlflow/traces/{trace_id}/assessments` takes the assessment. The trace id is `traceId` of the trial.

| Field                             | Value                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `assessment_name`                 | The scorer name, as it is. MLflow has no rule against a dot or another character in the name of an assessment: its client (`Assessment.__post_init__` in `mlflow/entities/assessment.py`) and its server (`_create_assessment` in `mlflow/server/handlers.py`, `SqlAlchemyStore.create_assessment`) check only that a name is there. |
| `source.source_type`              | `LLM_JUDGE` when `data.judge` of the score is an object, for example the score of a judge of `@trialkit/judge`. Otherwise `CODE`.                                                                                                                                                                                                    |
| `source.source_id`                | `<scorer name>@<scorer version>`.                                                                                                                                                                                                                                                                                                    |
| `feedback.value`                  | The score value, from 0 to 1.                                                                                                                                                                                                                                                                                                        |
| `rationale`                       | The reason of the score. There is no `rationale` when the score has no reason.                                                                                                                                                                                                                                                       |
| `metadata`                        | `mlflow.assessment.sourceRunId` (the MLflow run id: the key that MLflow uses for an assessment that an eval run made), `trialkit.run_id`, `trialkit.case_id`, `trialkit.trial` and `trialkit.pass` (`true` or `false`).                                                                                                              |
| `create_time`, `last_update_time` | The time of the `TrialCompleted` event.                                                                                                                                                                                                                                                                                              |

A trial that ended in `error` has no scores. When it has a trace id, it gets one assessment instead:

| Field             | Value                                                                                                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assessment_name` | `trialkit_error`.                                                                                                                                                                 |
| `source`          | `CODE`, with the id `<library name>@<library version>`.                                                                                                                           |
| `feedback`        | No value. It has an `error`: `error_code` is the error name, `error_message` is the message, and `stack_trace` is the first 1000 characters of the stack, as MLflow documents it. |
| `metadata`        | The same as above, without `trialkit.pass`: an error is not a fail.                                                                                                               |

A trial without a trace id counts in the metrics. It gets no assessment.

## Traces

The reporter never makes a trace. Your app makes the traces with MLflow tracing. The task puts the trace id on the trial context:

```ts
task: async (input, ctx) => {
  // answerWithTrace is your code. It calls the app and returns the id of the MLflow trace.
  const { answer, traceId } = await answerWithTrace(input);
  ctx.traceId = traceId;
  return answer;
},
```

The reporter sends the assessments after the run is finished, so that your tracing has had the whole run to send its traces. The trace must exist on the server when the reporter sends its assessment. Tracing exporters often work in the background. Flush the exporter before the task returns, or upload the JSON Lines file after the run.

When the server answers an assessment with an error, for example `404` for a trace that it does not know, the reporter sends the other assessments anyway. At the end it throws one error: `mlflow: 11 of 13 assessments were not sent. The first error: ...`. The `cause` of that error is an `AggregateError` with each failure.

When there is no answer at all (the server is not reachable, or the request timed out), the reporter stops after the first such failure, because every other request would wait as long. The error then counts the assessments that it did not try as not sent. In both cases the MLflow run stays `FINISHED`, and its metrics are complete.

The endpoint is the one of MLflow 3 for a trace in an experiment (`/api/3.0/...`, a trace id such as `tr-4482fede...`). Databricks can also store traces in a Unity Catalog schema. The id of such a trace starts with `trace:/`, and MLflow uses another endpoint (`/api/4.0/...`) for it. The reporter does not support these traces.

## `uploadJsonl(paths, options)`

From `@trialkit/report-mlflow/node`. It sends the runs in finished JSON Lines files, for example the files that `jsonlFile` of `@trialkit/core/node` wrote. It reads them with `readRuns` of `@trialkit/core/node`, and it sends them with the code of the reporter, so a run from a file gives the same MLflow run as a live run.

```ts
import { uploadJsonl } from '@trialkit/report-mlflow/node';

const { runs, skipped } = await uploadJsonl(['eval-results'], {
  host: 'http://localhost:5000',
  experimentName: 'triage-evals',
});
for (const { file, reason } of skipped) console.warn(`skipped ${file}: ${reason}`);
```

`paths` is an array of files and directories. For a directory, the upload reads the `.jsonl` files under it, at any depth. It sends the files in the order of their paths, and the runs of a file in the order of the file. A file that you name twice is read once.

It resolves to:

- `runs`: `{ runId, mlflowRunId }` for each run that it sent. `runId` is the run id of the file. `mlflowRunId` is the id of the MLflow run.
- `skipped`: `{ file, reason }` for each file, and each run in a file, that it did not send.

| Reason                                                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run <id> did not finish: it has no RunCompleted event` | The run stopped before its end, for example when the process crashed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `run <id> has no RunStarted event`                      | The file does not have the start of the run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `run <id> is also in <file>`                            | An earlier file has the same run, for example a copy.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `the file is empty`                                     | The file has no line with content.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `cannot read the file (<message>)`                      | The file system refuses the file, for example with `EACCES`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `line <n>: <reason>`                                    | The file has a line that the reader cannot use. The upload skips the whole file, because a run could miss that line. The reasons are the ones of `readRuns` (see the core README): `invalid JSON` (at the last line of a file, `invalid JSON (the line is cut off, or the file is not JSON Lines)`), `invalid JSON: nested deeper than 500 levels`, `not a trialkit event`, `schemaVersion <v> is not supported`, `no run id`, `an event after RunCompleted of run <id>` (a file that holds its run twice) and `RunStarted is not the first event of run <id>`. |

A path that does not exist, a wrong option and a failed request reject. The message of a failed request starts with `uploadJsonl: <file>:`. The runs that the upload sent before the error stay in MLflow.

The upload does not check whether MLflow already has a run. If you send a file twice, MLflow has two runs. The `runName` option applies to every run that the upload sends, so leave it out when you send more than one run.

## `loadPrompt(options)`

Reads one version of a prompt from the MLflow Prompt Registry, and resolves to `{ template, version, uri }`. Put the result in the `config` of a run, and the run records which prompt it ran. An alias such as `production` can move to another version. A version never changes, so `version` and `uri` say what the call loaded.

```ts
import { runEval } from '@trialkit/core';
import { loadPrompt, mlflowReporter } from '@trialkit/report-mlflow';
import { triageEval } from './triage.eval';

const host = 'http://localhost:5000';
const prompt = await loadPrompt({ host, name: 'triage', alias: 'production' });
// { template: 'Classify {{ticket}}.', version: 2, uri: 'prompts:/triage/2' }

const result = await runEval(triageEval, {
  config: { prompt },
  reporters: [mlflowReporter({ host, experimentName: 'triage-evals' })],
});
```

`loadPrompt` is in the root entry, and it uses only `fetch`, like the reporter. It reads the registry of an open-source tracking server. It does not read the prompts that Databricks keeps in Unity Catalog (see [What it does not do](#what-it-does-not-do)).

| Option                                       | Meaning                                                                                                                                      | Default                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `name`                                       | The name of the prompt in the registry.                                                                                                      | required                           |
| `alias`                                      | The alias of a version, for example `production`. MLflow reserves `latest` for the highest version. Give this option or `version`, not both. | required when `version` is not set |
| `version`                                    | The version number: an integer from 1.                                                                                                       | required when `alias` is not set   |
| `host`, `token`, `requestTimeoutMs`, `fetch` | The same as the options of `mlflowReporter` (see [Options](#options)).                                                                       | as there                           |

The type `LoadPromptOptions` refuses an object that has both `alias` and `version`, and an object that has neither. The check at run time does the same, for JavaScript. `loadPrompt` checks every option before it sends a request.

The result has the type `Prompt`. It is plain JSON, so it goes in `config` as it is:

| Field      | Value                                                                                                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `template` | The text of a text prompt. For a chat prompt, the list of its messages: objects with a `role` and a `content`. The `{{variable}}` placeholders stay in it: `loadPrompt` fills none. |
| `version`  | The version number. With `alias`, it is the version that the alias pointed to when the call ran.                                                                                    |
| `uri`      | `prompts:/<name>/<version>`: the URI that MLflow gives this version.                                                                                                                |

MLflow keeps a prompt as a registered model, and its REST API has no endpoints that are only for prompts. So `loadPrompt` reads a model version:

| You give  | Request                                                                          |
| --------- | -------------------------------------------------------------------------------- |
| `version` | `GET /api/2.0/mlflow/model-versions/get`, with the query `name` and `version`    |
| `alias`   | `GET /api/2.0/mlflow/registered-models/alias`, with the query `name` and `alias` |

A model version is a version of a prompt when it has the tag `mlflow.prompt.is_prompt` with the value `true`. The tag `mlflow.prompt.text` holds the template. A chat prompt also has the tag `_mlflow_prompt_type` with the value `chat`, and its template is the JSON text of the list of messages. A version without the tag `_mlflow_prompt_type` is a text prompt.

### Errors of `loadPrompt`

`loadPrompt` rejects, and it never retries.

| Case                                                                                                                                                          | It rejects with                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A wrong option                                                                                                                                                | A `TypeError` that names the option and the value, before any request. A `version` or a `requestTimeoutMs` that is not an integer in its range gives a `RangeError`.                                            |
| A request that fails: a status that is not 2xx, a `fetch` that throws, a request that takes too long, a reply that is not JSON or has no valid version number | An `InfrastructureError`, as for the reporter (see [Errors](#errors)). A version that does not exist gives 404, and so does a prompt that does not exist. MLflow answers an alias that does not exist with 400. |
| A name that is a registered model and not a prompt                                                                                                            | An `Error`: `mlflow: "my-model" is registered as a model, not as a prompt`.                                                                                                                                     |
| A version that has no template, and a chat prompt whose template is not a list of messages                                                                    | An `Error`.                                                                                                                                                                                                     |

The last two cases are no infrastructure errors: the name or the registry is wrong.

## Databricks

The same code works with Databricks-managed MLflow. You give the workspace URL and the authentication.

1. **Host.** Use the workspace URL, for example `https://dbc-a1b2345c-d6e7.cloud.databricks.com`. Do not copy the URL of a page of the UI: `host` has no path and no `?o=` part. See [workspace URL](https://docs.databricks.com/aws/en/workspace/workspace-details).
2. **Token.** Use a personal access token, or an OAuth token of a service principal. The reporter sends it as a bearer token. See [personal access tokens](https://docs.databricks.com/aws/en/dev-tools/auth/pat).
3. **Experiment.** Use `experimentName` with a workspace path, such as `/Shared/trialkit-evals` or `/Users/<you>/trialkit-evals`. The reporter creates the experiment when there is none, and the folder of the path must exist. Or use `experimentId` for an experiment that you made in the UI. See [experiments](https://docs.databricks.com/aws/en/mlflow/experiments).

With a personal access token:

```ts
import { mlflowReporter } from '@trialkit/report-mlflow';

const token = process.env.DATABRICKS_TOKEN;
if (!token) throw new Error('Set DATABRICKS_TOKEN');

const reporter = mlflowReporter({
  host: 'https://dbc-a1b2345c-d6e7.cloud.databricks.com',
  token,
  experimentName: '/Shared/trialkit-evals',
});
```

An OAuth token of a service principal lasts one hour. Give `token` a function. The reporter calls it before each request and does not keep the result, so the function must keep the token until it expires. This function does that. The request is the one that the [OAuth M2M documentation](https://docs.databricks.com/aws/en/dev-tools/auth/oauth-m2m) describes:

```ts
import { mlflowReporter } from '@trialkit/report-mlflow';

const host = 'https://dbc-a1b2345c-d6e7.cloud.databricks.com';
const clientId = process.env.DATABRICKS_CLIENT_ID;
const clientSecret = process.env.DATABRICKS_CLIENT_SECRET;
if (!clientId || !clientSecret)
  throw new Error('Set DATABRICKS_CLIENT_ID and DATABRICKS_CLIENT_SECRET');

let cached: { value: string; expiresAt: number } | undefined;

async function token(): Promise<string> {
  if (cached && cached.expiresAt - Date.now() > 60_000) return cached.value;
  const response = await fetch(`${host}/oidc/v1/token`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${btoa(`${clientId}:${clientSecret}`)}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=all-apis',
  });
  if (!response.ok) throw new Error(`Databricks token request failed: ${response.status}`);
  const reply = (await response.json()) as { access_token: string; expires_in: number };
  cached = { value: reply.access_token, expiresAt: Date.now() + reply.expires_in * 1000 };
  return reply.access_token;
}

const reporter = mlflowReporter({ host, token, experimentName: '/Shared/trialkit-evals' });
```

A token function that throws makes the reporter fail with that error. A function that returns an empty string makes it fail with a `TypeError`.

## Errors

The reporter throws on an infrastructure problem. Core records the error in `RunResult.reporterErrors`, gives the reporter no more events of that run, and never changes an outcome. With `@trialkit/vitest`, the closing hook fails the suite.

A request that fails throws an `InfrastructureError` (see `isInfrastructureError` in `@trialkit/core`):

- The server answers with a status that is not 2xx: `mlflow: POST /api/2.0/mlflow/runs/log-batch returned 500: {"error_code":"INTERNAL_ERROR", ...}`. The message has the method, the path, the status and the first 300 characters of the body. It never has the token.
- `fetch` throws, for example when the server is not reachable: `mlflow: POST /api/2.0/mlflow/runs/create failed: fetch failed`. The original error is the `cause`.
- The reply is not JSON, for example the login page of a proxy, or the reply has no run id.

What the MLflow run shows after an error:

| The error happens                                            | The MLflow run                                                             |
| ------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Before the MLflow run exists (the experiment, `runs/create`) | There is none.                                                             |
| After the MLflow run exists, before its metrics are logged   | `FAILED`, with an end time. The params stay. There are no metrics.         |
| While the assessments are sent                               | `FINISHED`, with all its metrics. The assessments that failed are missing. |

The reporter does not retry a request. Give the `fetch` option a function that does, if your server needs it. A lookup of the experiment that failed is not kept: the next run tries again.

Each request has a time limit, the option `requestTimeoutMs` (default 30 seconds). The runner adapters close the reporters in a hook that has no time limit, so without it a server that never answers would hang the end of every eval run. The limit starts when the reporter calls `fetch`, and it ends when the reply body is read. When it passes, the reporter aborts the `signal` that it gave to `fetch`, and the request fails with `mlflow: <method> <path> failed: no reply within <n> ms`, like any other failed request. The limit holds also for a `fetch` that ignores the signal. The timer is an ordinary `setTimeout`, so it keeps the process alive until the request ends or times out.

## Limits

`runs/log-batch` takes at most 1000 metrics, 100 params and 100 tags in one request, and at most 1000 of all three together. The reporter splits what it logs into requests that stay inside these limits, and keeps the order. `runs/create` gets the first 100 tags, and the others go in `log-batch`. A request is far below the 1 MB limit of MLflow, unless a label value is very long.

MLflow limits a key to 250 characters. A key that comes from your data and is longer is shortened (see [Names](#names)). MLflow documents 250 characters as the limit of a param value and a tag value. The open-source server accepts more, but another server may not.

## What it does not do

- It does not make traces. The assessments need traces that your app made.
- It does not upload the JSON Lines file as an artifact of the MLflow run, and it does not log datasets. The JSON Lines file stays the canonical record.
- It does not log the expected value of a case. The events do not have it.
- It does not retry (see [Errors](#errors)).
- It does not check whether a run is already in MLflow (see `uploadJsonl`).
- It does not read the prompts that Databricks keeps in Unity Catalog. MLflow reads them through other endpoints (`/api/2.0/mlflow/unity-catalog/prompts/...`) that its API definition marks as undocumented, and the legacy Databricks workspace registry has no prompts.
- `loadPrompt` does not return the commit message, the tags, the response format or the model config of a version.
- `loadPrompt` does not cache. Each call sends one request.

## Status

The tests of this package run against an in-memory fake of the REST API. The fake refuses what the real server refuses: a call over a limit of `log-batch`, a key with a bad character or more than 250 characters, a changed param, a param key twice in one batch, a request to a trace that does not exist. No test calls a real server.

The reporter and the uploader also ran by hand against the open-source MLflow server 3.17.2 (`mlflow server`), with real traces from `mlflow.start_span`. The server accepted every request, and it showed the metrics, params, tags and assessments as this README describes. Nobody has run them against Databricks yet: that check needs a workspace and a token.

`loadPrompt` also ran by hand against the open-source server MLflow 3.17.2, with prompts that `mlflow.genai.register_prompt` made: a text prompt, a chat prompt, two aliases, and a model that is no prompt. By version, by alias and by `latest`, the ESM build and the CommonJS build gave the same templates as `mlflow.genai.load_prompt`. The fake follows that server: the shape of a version, and the status 400 for an alias that does not exist. Nobody has run `loadPrompt` against Databricks.

## Sources

The endpoints and the bodies follow these documents.

| Call                            | MLflow                                                                                                                                                                                                                                                                                                                                   | Databricks                                                                                                            |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `experiments/get-by-name`       | [REST API: Get Experiment By Name](https://mlflow.org/docs/latest/api_reference/rest-api.html#get-experiment-by-name)                                                                                                                                                                                                                    | [Get an experiment by name](https://docs.databricks.com/api/experiments/v1/get-experiment-by-name)                    |
| `experiments/create`            | [REST API: Create Experiment](https://mlflow.org/docs/latest/api_reference/rest-api.html#create-experiment)                                                                                                                                                                                                                              | [Create experiment](https://docs.databricks.com/api/experiments/v1/create-experiment)                                 |
| `runs/create`                   | [REST API: Create Run](https://mlflow.org/docs/latest/api_reference/rest-api.html#create-run)                                                                                                                                                                                                                                            | [Create a run](https://docs.databricks.com/api/experiments/v1/create-run)                                             |
| `runs/log-batch` and its limits | [REST API: Log Batch](https://mlflow.org/docs/latest/api_reference/rest-api.html#log-batch)                                                                                                                                                                                                                                              | [Log a batch of metrics/params/tags](https://docs.databricks.com/api/experiments/v1/log-batch)                        |
| `runs/update`                   | [REST API: Update Run](https://mlflow.org/docs/latest/api_reference/rest-api.html#update-run)                                                                                                                                                                                                                                            | [Update a run](https://docs.databricks.com/api/experiments/v1/update-run)                                             |
| `traces/{trace_id}/assessments` | [Data structures: Assessment](https://mlflow.org/docs/latest/api_reference/rest-api.html#assessment), [`assessments.proto`](https://github.com/mlflow/mlflow/blob/master/mlflow/protos/assessments.proto) and [`create_assessment` in `rest_store.py`](https://github.com/mlflow/mlflow/blob/master/mlflow/store/tracking/rest_store.py) | [Create an assessment of a trace](https://docs.databricks.com/api/workspace/mlflowexperimenttrace/createassessmentv3) |
| `model-versions/get`            | [REST API: Get ModelVersion](https://mlflow.org/docs/latest/api_reference/rest-api.html#get-modelversion)                                                                                                                                                                                                                                | -                                                                                                                     |
| `registered-models/alias`       | [REST API: Get Model Version by Alias](https://mlflow.org/docs/latest/api_reference/rest-api.html#get-model-version-by-alias)                                                                                                                                                                                                            | -                                                                                                                     |

The REST API page of MLflow lists the assessment data structures, but not the endpoint. The endpoint and its body come from the source of the MLflow client and server: `RestStore.create_assessment` posts `{"assessment": ...}` to `/api/3.0/mlflow/traces/{trace_id}/assessments`. The key rules for metrics, params and tags are in [`mlflow/utils/validation.py`](https://github.com/mlflow/mlflow/blob/master/mlflow/utils/validation.py).

The REST API page of MLflow has no section for prompts. The tags that make a model version a prompt come from the source of MLflow: [`mlflow/prompt/constants.py`](https://github.com/mlflow/mlflow/blob/master/mlflow/prompt/constants.py) and `create_prompt_version` in [`abstract_store.py`](https://github.com/mlflow/mlflow/blob/master/mlflow/store/model_registry/abstract_store.py). The alias `latest` is in [Manage prompt lifecycles](https://mlflow.org/docs/latest/genai/prompt-registry/manage-prompt-lifecycles-with-aliases/), and the prompt URI `prompts:/<name>/<version>` is in the [Prompt Registry guide](https://mlflow.org/docs/latest/genai/prompt-registry/).
