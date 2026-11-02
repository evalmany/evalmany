"""A reporter, an uploader and a prompt reader for MLflow, over the MLflow REST API and the standard
library.

`mlflow_reporter` sends each run of an eval to an MLflow tracking server (open-source MLflow or
Databricks): one MLflow run with tags, params and metrics, and feedback assessments on the traces of
the trials. `upload_jsonl` sends finished JSON Lines files in the same way. `load_prompt` reads a
version of a prompt from the MLflow Prompt Registry, for the `config` of a run. This is the Python
twin of `@trialkit/report-mlflow`: the files in `spec/fixtures/mlflow` and
`spec/fixtures/mlflow-prompts.json` pin what both send and read.
"""

from ._http import HttpRequest, HttpResponse, Transport
from ._prompt import Prompt, load_prompt
from ._reporter import mlflow_reporter
from ._upload import Skipped, UploadedRun, UploadResult, upload_jsonl

__all__ = [
    "HttpRequest",
    "HttpResponse",
    "Prompt",
    "Skipped",
    "Transport",
    "UploadResult",
    "UploadedRun",
    "load_prompt",
    "mlflow_reporter",
    "upload_jsonl",
]
