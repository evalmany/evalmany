# trialkit-report-mlflow

Send trialkit runs to an MLflow tracking server or Databricks, or load a prompt from the MLflow Prompt Registry. Live reporting and JSON Lines upload use the same mapping as [`@trialkit/report-mlflow`](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md).

## Install

```sh
pip install trialkit-report-mlflow
```

Requires Python 3.11 or later and `trialkit-core`. HTTP uses the standard library; the `mlflow` package is not needed.

## Example

Start a tracking server with `mlflow server`, then give the reporter to `run_eval`:

```python
import asyncio

from trialkit.core import run_eval
from trialkit.report_mlflow import mlflow_reporter

from triage_eval import definition  # your EvalDefinition

reporter = mlflow_reporter(host="http://localhost:5000", experiment_name="triage-evals")
result = asyncio.run(
    run_eval(
        definition,
        labels={"model": "openrouter:z-ai/glm-5.3-flash", "prompt": "triage@3"},
        reporters=[reporter],
    )
)
```

- Add `jsonl_file(dir="eval-results")` to the reporters to keep the canonical JSON Lines record. Check `result.reporter_errors`: a reporter error does not change the verdict.
- One eval run becomes one MLflow run. The reporter creates no traces, uploads no JSON Lines file as an artifact, logs no datasets and retries no request.
- In Python, `transport` replaces `fetch`, and `upload_jsonl` and `load_prompt` are coroutine functions of the same module (TypeScript has `uploadJsonl` in `@trialkit/report-mlflow/node`).

## Options

`mlflow_reporter(*, ...)` and `await upload_jsonl(paths, *, ...)` take these keyword options. `None` selects the default where there is one.

| Option               | Default  | Meaning                                                                                                                       |
| -------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `host`               | Required | HTTP(S) URL of the tracking server or Databricks workspace; no user name, password, query or fragment, optional path.         |
| `experiment_id`      | `None`   | Id of an existing experiment. Give exactly one of this and `experiment_name`.                                                 |
| `experiment_name`    | `None`   | Look up this experiment, or create it.                                                                                        |
| `token`              | `None`   | A nonblank bearer token, or a plain or async function that returns one. The reporter calls the function before every request. |
| `run_name`           | `None`   | Name of each MLflow run. Default: `<eval name> <RunStarted time>`.                                                            |
| `request_timeout_ms` | `30_000` | Budget for one request, including token lookup: 1 to 2,147,483,647 ms. An integral float is accepted.                         |
| `transport`          | `None`   | A custom [`Transport`](#transport). Default: `urllib.request`.                                                                |

The options are checked when you call the function. One reporter can serve concurrent runs. A stopped eval can still be `FINISHED`: read the `trialkit.ok` and `trialkit.stopped_by` tags.

The client waits within one request budget, including token lookup, time in the executor queue, and transport. It reports a timeout as an infrastructure error. The [connection contract](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#connection-and-cancellation) explains what happens to work past the deadline.

Synchronous token providers and transports run on an executor thread. The client awaits any awaitable they return. If the transport returns a reply before the deadline, the client uses it even if the event loop receives it later. The Python executor cannot stop a blocked thread.

An exception from a token provider or transport, including its own cancellation, becomes an infrastructure error with fixed text. The client does not include the original message or exception.

See [connection and cancellation](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#connection-and-cancellation) for host validation, anonymous requests, redaction, deadline enforcement and Python's handling of truncated response bodies.

## Transport

`Transport` accepts an `HttpRequest` and returns an `HttpResponse` or an awaitable that produces one. A custom transport must honor `HttpRequest.timeout`.

Cancellation leaves the current request alone. The reporter starts no further ordinary request and waits at most the request timeout plus the cleanup timeout. For a known run that has not acknowledged `FINISHED`, it attempts one short `FAILED` update once its current exchange settles, using the configured token provider if any. If the reporter stops waiting while the exchange is still in flight, it skips the `FAILED` update. In that case, or if the update is not acknowledged, it warns that the run may remain `RUNNING`. Work abandoned at its timeout may still overlap a `FAILED` update.

- `HttpRequest(method, url, headers, body, timeout)`: `method` is `GET` or `POST`, header names are lowercase, `body` is UTF-8 JSON bytes or `None`, and `timeout` is the remaining budget in seconds. Its `repr` hides the headers. The client removes the bearer header when the request ends; do not retain or log it.
- `HttpResponse(status, body=b"")`: return the complete response for any HTTP status. Raise if there is no response.

The default transport follows `urllib` proxy settings, makes one connection per request, and follows no redirect. Its socket timeout applies per operation, including while reading headers. The client's wait for the reply is bounded separately. Supply a transport for retries, another proxy policy, a session or client certificates.

## What it sends

The [TypeScript mapping](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md#mlflow-mapping) lists the tags, params, metrics, names and assessments. The same events give the same requests. See [keys and metrics](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#keys-and-metrics) for label order, truncation, value limits and which cases and trials count.

Stored keys for sanitized or shortened labels and judges have changed. Ordinary safe names and case-tag grouping are unchanged.

Under multi-trial early stopping, `trialkit.trials.sampling` and `trialkit.trials.interval` warn that trial Wilson bounds, including tag-group bounds, are inappropriate for adaptive-sampling inference. Use fixed trials (`early_stop=False`) for trial-based inference.

Keep JSON Lines for run config, trial metrics and trial log attachments; the reporter does not send them or expected values. Keep the versioned dataset for expected values: the run file records its id, hash and size, not the cases.

## Traces

The application creates and exports its own MLflow trace. Set `ctx.trace_id` to its string id, and the reporter sends one assessment for each score after the run ends; the reason of a scorer is the rationale. Flush the tracing exporter before the task returns, or upload the JSON Lines file after the trace arrives. A trial without a trace id still counts in the metrics and has no assessment. An error trial gets an error assessment, not a failing score. Unity Catalog trace ids (`trace:/…`) are not supported.

See [assessment ordering, failures and timestamps](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#assessments).

## `upload_jsonl(paths, ...)`

`await upload_jsonl(paths, *, host, token=None, experiment_id=None, experiment_name=None, run_name=None, request_timeout_ms=30_000, transport=None)` sends completed runs with the mapping of the reporter. `paths` is a list or tuple of files and directories (strings or path-like objects). [`read_runs`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#reading-json-lines-files) searches directories recursively for `.jsonl` files, sorts the paths and reads each file once. A given `run_name` names every uploaded run.

`UploadResult.runs` is a tuple of `UploadedRun(run_id, mlflow_run_id)`, and `UploadResult.skipped` is a tuple of `Skipped(file, reason)`. The upload skips incomplete runs, empty or unusable files, and a whole file that has a bad line. Uploading the same file twice makes two MLflow runs.

Omitted or `null` usage measurements emit no metrics; reported zeros do.

Summary count maps must use only outcome names. A run with only skipped cases has no case or trial pass rate.

A completed history can declare cases still open at `finish()`. Their already recorded trials remain available for trace assessments; only completed cases contribute to pass rates.

Check `UploadResult.runs` before retrying a damaged history. If the run was not uploaded, upload the restored file alone. See [upload validation, recovery and batch limits](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#run-upload).

## `load_prompt(...)`

`await load_prompt(*, host, name, alias=None, version=None, token=None, request_timeout_ms=30_000, transport=None)` reads a prompt from an open-source MLflow Prompt Registry. Put the returned `Prompt` in the `config` of a run to record what you tested.

- `host` and `name` are required: the tracking server URL and the registered prompt name. `token`, `request_timeout_ms` and `transport` are the options above.
- Give exactly one of `alias` and `version`. `version` is an integer from 1 to 2^53−1. An alias, such as `production`, resolves to a version at call time; MLflow reserves `latest` for the highest version.

`Prompt` is a dict with `template` (text, or a list of chat messages), `version` (int) and `uri` (`prompts:/<name>/<version>`); placeholders are not filled. An identity mismatch or malformed HTTP JSON raises `InfrastructureError`; a malformed or unrecordable template raises `RuntimeError`. See [prompt lookup](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#prompt-lookup) for registry, number and config rules.

## Databricks

Use the workspace URL as `host`, without a UI path or an `?o=` query. Authenticate with a personal access token or a service-principal OAuth token. Give an experiment id, or a workspace path such as `/Shared/trialkit-evals` as `experiment_name`; its folder must exist. A short-lived OAuth token needs a token function that caches and refreshes it, because the reporter calls the function for every request. `load_prompt` reads the open-source registry, not Unity Catalog prompts.

## Errors

- A wrong option raises `TypeError` (a wrong type, or a missing or doubled `experiment_id` and `experiment_name`, or `alias` and `version`) or `ValueError` (a `request_timeout_ms` or `version` that is not an integer in range), before any request.
- Request failures, non-2xx replies and unreadable required responses raise `InfrastructureError`. The message shows the start of the reply with credentials redacted. Nothing is retried, and no redirect is followed: a 3xx reply is an error, so give the final URL as `host`.
- A failed live reporter is recorded in `RunResult.reporter_errors` and gets no more events of that run. The reporter tries failed experiment lookups again on the next run. If a named experiment is deleted, it raises `RuntimeError`: restore the experiment or use another name.
- An aggregate assessment `InfrastructureError` has the `ExceptionGroup` of failures as its `__cause__`.
- `upload_jsonl` raises `FileNotFoundError` for a missing path. A failed request raises `RuntimeError` (`upload_jsonl: <file>: …`) with the `InfrastructureError` as its `__cause__`; earlier uploads stay in MLflow.
- `load_prompt` raises `RuntimeError` for a registered model that is not a prompt, and for a missing or invalid template.
