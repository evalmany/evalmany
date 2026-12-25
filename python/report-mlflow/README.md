# trialkit-report-mlflow

Send trialkit runs to an MLflow tracking server or Databricks, or load a prompt from the MLflow Prompt Registry. Live reporting and JSON Lines upload use the same mapping as [`@trialkit/report-mlflow`](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md).

## Install

```sh
pip install trialkit-report-mlflow
```

Requires Python 3.11 or later and `trialkit-core`. HTTP uses the standard library; the `mlflow` package is not needed.

## Tested MLflow versions

Tested with open-source MLflow 2.22.0 to 3.19.0; some features need a newer server (see the [version table](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md#tested-mlflow-versions)). Databricks: not tested.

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

`mlflow_reporter(*, ...)` and `await upload_jsonl(paths, *, ...)` share these keyword options. For the options below, `None` selects the default where there is one. The uploader also takes [`skip_existing`](#upload_jsonlpaths-), which accepts only `True` or `False`.

| Option               | Default  | Meaning                                                                                                                        |
| -------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `host`               | Required | HTTP(S) URL of the tracking server or Databricks workspace in ASCII; no user name, password, query or fragment, optional path. |
| `experiment_id`      | `None`   | Id of an existing experiment. Give exactly one of this and `experiment_name`.                                                  |
| `experiment_name`    | `None`   | Look up this experiment, or create it.                                                                                         |
| `token`              | `None`   | A nonblank bearer token, or a plain or async function that returns one. The reporter calls the function before every request.  |
| `run_name`           | `None`   | Name of each MLflow run. Default: `<eval name> <RunStarted time>`.                                                             |
| `request_timeout_ms` | `30_000` | Budget for one request, including token lookup: 1 to 2,147,483,647 ms. An integral float is accepted.                          |
| `transport`          | `None`   | A custom [`Transport`](#transport). Default: `urllib.request`.                                                                 |

- **Validation and concurrency:** Calling the function checks options. Experiment selectors and `run_name` must be non-empty strings without a lone surrogate. One reporter serves concurrent runs. A stopped eval can still report `FINISHED`; read `trialkit.ok` and `trialkit.stopped_by`.
- **Request budget:** `request_timeout_ms` covers token lookup, executor queue time, and transport. Timeouts raise `InfrastructureError`.
- **Threads and async:** Sync token providers and transports run on an executor thread, and the client awaits any returned awaitable. The client accepts replies returned before the deadline even if the event loop receives them later. The Python executor cannot stop a blocked thread.
- **Provider errors:** Exceptions from a token provider or transport (including its own cancellation) become `InfrastructureError` with fixed text. The client omits the original message and exception.

See [connection and cancellation](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#connection-and-cancellation) for host validation, anonymous requests, redaction, deadline enforcement, and truncated response bodies.

## Transport

- **Protocol:** `Transport` takes an `HttpRequest` and returns an `HttpResponse` or an awaitable of one. Custom transports must honor `HttpRequest.timeout`.
- `HttpRequest(method, url, headers, body, timeout)`: `method` is `GET` or `POST`, header names are lowercase, `body` is UTF-8 JSON bytes or `None`, and `timeout` is remaining seconds. Its `repr` hides headers. The client clears the bearer header when the request ends; do not retain or log it.
- `HttpResponse(status, body=b"")`: return the complete response for any HTTP status. Raise if there is no response.
- **Default transport:** Uses `urllib` proxy settings, makes one connection per request, and follows no redirects. Its socket timeout applies per operation, while the client bounds total reply wait separately. Supply a custom transport for retries, custom proxies, sessions, or client certificates.
- **Cancellation:** Leaves the active request alone, starts no new ordinary request, and waits at most request timeout plus cleanup timeout. Once the exchange settles, it sends one short `FAILED` update (using `token`) if `FINISHED` was not acknowledged. If the wait expires first or `FAILED` is not acknowledged, it skips or warns that the run may remain `RUNNING`. Timed-out work may still overlap a `FAILED` update.

### Basic auth

Open-source MLflow started with `--app-name basic-auth` expects HTTP Basic auth, not the Bearer header that `token` sends. Omit `token` and pass `transport=basic_transport(username, password)` to the reporter, uploader, or prompt loader. This example uses `httpx`. Read the credentials from your app's secret store. Use HTTPS outside localhost.

```python
from base64 import b64encode

import httpx
from trialkit.report_mlflow import HttpRequest, HttpResponse, Transport


def basic_transport(username: str, password: str) -> Transport:
    authorization = "Basic " + b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")

    def send(req: HttpRequest) -> HttpResponse:
        headers = {**req.headers, "Authorization": authorization}
        with httpx.Client(headers=headers, timeout=req.timeout) as client:
            res = client.request(req.method, req.url, content=req.body)
        return HttpResponse(res.status_code, res.content)

    return send
```

## What it sends

- The [TypeScript mapping](https://github.com/lzehrung/trialkit/blob/main/packages/report-mlflow/README.md#mlflow-mapping) lists all tags, params, metrics, names, and assessments. Identical events produce identical requests.
- **Case tag rates:** `a:b` and `a/b` have separate rate groups. A tag that changes on sanitization gets a hashed metric name and stops adding points to its old series.
- **Adaptive-sampling bounds:** Under multi-trial early stopping, `trialkit.trials.sampling` and `trialkit.trials.interval` mark trial Wilson bounds inappropriate for adaptive-sampling inference (including tag groups). Use fixed trials (`early_stop=False`) for trial-based inference.
- **Omitted data:** Keep JSON Lines for run config, trial metrics, and trial log attachments; the reporter omits them and expected values. Keep the versioned dataset for expected values (the run file records its id, hash, and size only).
- The reporter refuses initial entries that cannot fit in a batch before it creates a run. Judge params use the first `data.judge` with a text `model`, `template` or `promptHash` for each scorer.

See [keys and metrics](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#keys-and-metrics) for label order, truncation, value limits, and which cases and trials count.

## Traces

- Create and export your own trace, then set `ctx.trace_id` to the `tr-…` ID MLflow returns. For a trace sent over OTLP (MLflow 3.4.0 or later for HTTP/protobuf), prefix its 32-hex ID with `tr-`. A bare hex ID returns 404.
- The reporter sends one assessment per score after the run ends, using the scorer's reason as rationale.
- Flush the tracing exporter before the task returns, or upload the JSON Lines file after the trace arrives.
- Trials without `trace_id` still count in metrics without assessments. Error trials get an error assessment, not a failing score.
- Unity Catalog trace IDs (`trace:/…`) are not supported.

See [assessment ordering, failures and timestamps](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#assessments).

## `upload_jsonl(paths, ...)`

```python
import asyncio

from trialkit.report_mlflow import upload_jsonl

result = asyncio.run(
    upload_jsonl(
        ["eval-results"],
        host="http://localhost:5000",
        experiment_name="triage-evals",
        skip_existing=True,  # a second upload of the same files adds nothing
    )
)
```

- **Signature:** `await upload_jsonl(paths, *, host, token=None, experiment_id=None, experiment_name=None, run_name=None, request_timeout_ms=30_000, transport=None, skip_existing=False)`.
- **Input paths:** `paths` is a list or tuple of strings or path-like objects. [`read_runs`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#reading-json-lines-files) searches directories recursively for `.jsonl` files, sorts paths, and reads each file once.
- **Naming and duplicates:** Passing `run_name` names every uploaded run. By default, uploading the same file twice creates two MLflow runs.
- **`skip_existing`:** Default `False`. With `skip_existing=True`, the upload skips a run when an active run with the same `trialkit.run_id` tag already exists in the experiment at search time. Two uploads that run at the same time can both create the run. Before it creates a run, the upload searches the experiment (`POST /api/2.0/mlflow/runs/search`). A match goes into `UploadResult.skipped` as `run <id> is already in MLflow as run <mlflow_run_id> (skip_existing)`, and the upload logs that line at `INFO`; an unsafe server id shows as `a run with an unprintable ID`. **This needs the permission to search runs in the experiment**, in addition to the permissions of an upload. A failed search raises `RuntimeError` like any failed request and never skips a run. A reply that contradicts the search (another experiment or tag value, no tags, not an object) raises too. A deleted run does not count. A run id with a quote, a backslash or a control character cannot go into the filter, so it raises. If two runs share an id, the earliest one is reported. A non-bool value raises `TypeError`. See [skip existing runs](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#skip-existing-runs).
- **Return value:** `UploadResult.runs` is a tuple of `UploadedRun(run_id, mlflow_run_id)`. `UploadResult.skipped` is a tuple of `Skipped(file, reason)`.
- **Skipped items:** The uploader skips incomplete runs, empty or unusable files, and files with any invalid line.
- **Usage and counts:** Omitted or `null` usage measurements emit no metrics; reported zeros emit `0`. Summary count maps accept outcome names only. Runs with only skipped cases have no pass rates.
- **Open cases:** A completed history can declare cases open at `finish()`. Recorded trials remain available for assessments; only completed cases count in pass rates.
- **Recovery:** Check `UploadResult.runs` before retrying a damaged history. If the run was missing, upload the restored file alone. See [upload validation, recovery and batch limits](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#run-upload).

## `load_prompt(...)`

```python
import asyncio

from trialkit.report_mlflow import load_prompt

prompt = asyncio.run(load_prompt(host="http://localhost:5000", name="triage", alias="production"))
```

- **Signature:** `await load_prompt(*, host, name, alias=None, version=None, token=None, request_timeout_ms=30_000, transport=None)`. Put the returned `Prompt` in a run's `config` to record what you tested.
- **Required options:** `host` and `name` are required. `token`, `request_timeout_ms`, and `transport` work as above.
- **Selector rule:** Give exactly one of `alias` and `version`. `version` is an integer from 1 to $2^{53}-1$. An alias resolves to a version at call time. `latest` selects the highest version on MLflow 3.3.0 or later. Use a version or a named alias on older servers; the loader does not retry a refused `latest` lookup.
- **Return value:** `Prompt` is a `dict` with `template` (text or list of chat messages), `version` (`int`), and `uri` (`prompts:/<name>/<version>`). Placeholders stay unfilled.
- **Errors:** Identity mismatches or malformed HTTP JSON raise `InfrastructureError`; malformed or unrecordable templates raise `RuntimeError`. See [prompt lookup](https://github.com/lzehrung/trialkit/blob/main/spec/mlflow.md#prompt-lookup) for registry, number, and config rules.

## Databricks

- Set `host` to the workspace URL without a UI path or `?o=` query.
- Authenticate with a personal access token or a service-principal OAuth token. Use a caching token function for short-lived OAuth tokens, because the reporter calls it before every request.
- Give `experiment_id`, or pass a workspace path such as `/Shared/trialkit-evals` as `experiment_name`; its parent folder must exist.
- `load_prompt` reads the open-source registry only, not Unity Catalog prompts.

## Errors

- **Option errors:** The client rejects invalid options before any request. An invalid type or value for `request_timeout_ms` or `version` raises `ValueError`. Other invalid options, including missing or conflicting selectors, raise `TypeError`.
- **Request errors:** Failed requests, non-2xx replies, and unreadable required responses raise `InfrastructureError` with redacted response prefixes. Requests never retry or follow 3xx redirects; pass the final URL as `host`.
- **Live reporter failures:** Failures record in `RunResult.reporter_errors` and stop events for that run. Failed experiment lookups retry on the next run. Deleted named experiments raise `RuntimeError`: restore or rename.
- **Assessment errors:** An aggregate assessment `InfrastructureError` attaches the `ExceptionGroup` of failures as `__cause__`.
- **`upload_jsonl` errors:** Missing paths raise `FileNotFoundError`. Failed requests raise `RuntimeError` (`upload_jsonl: <file>: …`) with `InfrastructureError` as `__cause__`; earlier uploads stay in MLflow.
- **`load_prompt` errors:** Non-prompt registered models and missing or invalid templates raise `RuntimeError`.
