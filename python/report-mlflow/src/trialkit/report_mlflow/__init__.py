"""A reporter and an uploader for MLflow, over the MLflow REST API and the standard library.

`mlflow_reporter` sends each run of an eval to an MLflow tracking server (open-source MLflow or
Databricks): one MLflow run with tags, params and metrics, and feedback assessments on the traces of
the trials. `upload_jsonl` sends finished JSON Lines files in the same way. This is the Python twin
of `@trialkit/report-mlflow`: the files in `spec/fixtures/mlflow` pin what both send.
"""

from ._http import HttpRequest, HttpResponse, Transport
from ._reporter import mlflow_reporter
from ._upload import Skipped, UploadedRun, UploadResult, upload_jsonl

__all__ = [
    "HttpRequest",
    "HttpResponse",
    "Skipped",
    "Transport",
    "UploadResult",
    "UploadedRun",
    "mlflow_reporter",
    "upload_jsonl",
]
