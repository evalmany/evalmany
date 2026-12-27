"""Shared edge behavior of the in-memory MLflow server."""

import json
from pathlib import Path
from typing import Any

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import asynctest, run_with, tiny

from evalmany.report_mlflow import HttpRequest, mlflow_reporter

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/mlflow-fake.json").read_text("utf-8")
)


def post(fake: FakeMlflow, path: str, body: dict[str, Any]) -> int:
    request = HttpRequest(
        method="POST",
        url=f"http://mlflow.test{path}",
        headers={"content-type": "application/json"},
        body=json.dumps(body).encode(),
        timeout=5.0,
    )
    return fake.transport(request).status


def started(*, truncate_long_values: bool = True) -> FakeMlflow:
    fake = FakeMlflow(experiments=[("7", "evals")], truncate_long_values=truncate_long_values)
    assert post(fake, "/api/2.0/mlflow/runs/create", {"experiment_id": "7", "tags": None}) == 200
    return fake


def test_null_fields_and_astral_keys() -> None:
    fake = started()
    assert (
        post(
            fake,
            "/api/2.0/mlflow/runs/log-batch",
            {
                "run_id": "run-1",
                "metrics": None,
                "params": None,
                "tags": None,
            },
        )
        == 200
    )
    assert (
        post(
            fake,
            "/api/3.0/mlflow/traces/t/assessments",
            {
                "assessment": {
                    "assessment_name": "a",
                    "source": {"source_type": "CODE", "source_id": "s"},
                    "feedback": {"value": 1},
                    "create_time": None,
                    "last_update_time": None,
                    "metadata": None,
                    "trace_id": None,
                },
            },
        )
        == 200
    )
    for size, status in [(FIXTURE["keyLimit"], 200), (FIXTURE["keyLimit"] + 1, 400)]:
        assert (
            post(
                fake,
                "/api/2.0/mlflow/runs/log-batch",
                {
                    "run_id": "run-1",
                    "tags": [{"key": FIXTURE["keyCharacter"] * size, "value": "v"}],
                },
            )
            == status
        )


@pytest.mark.parametrize("row", FIXTURE["assessmentTimes"], ids=lambda row: row["time"])
def test_assessment_timestamp_precision(row: dict[str, Any]) -> None:
    status = post(
        started(),
        "/api/3.0/mlflow/traces/t/assessments",
        {
            "assessment": {
                "assessment_name": "a",
                "source": {"source_type": "CODE", "source_id": "s"},
                "feedback": {"value": 1},
                row["field"]: row["time"],
            },
        },
    )
    assert status == row["status"]


@pytest.mark.parametrize("truncate", [True, False])
def test_value_length_rule(*, truncate: bool) -> None:
    fake = started(truncate_long_values=truncate)
    status = post(
        fake,
        "/api/2.0/mlflow/runs/log-batch",
        {
            "run_id": "run-1",
            "params": [
                {"key": "p", "value": FIXTURE["paramCharacter"] * (FIXTURE["paramLimit"] + 1)}
            ],
            "tags": [{"key": "t", "value": FIXTURE["tagCharacter"] * (FIXTURE["tagLimit"] + 1)}],
        },
    )
    assert status == (200 if truncate else 400)
    if truncate:
        assert len(fake.runs[0].params["p"]) == FIXTURE["paramLimit"]
        assert len(fake.runs[0].tags["t"]) == FIXTURE["tagLimit"]
    else:
        assert not fake.runs[0].params
        assert not fake.runs[0].tags


@pytest.mark.parametrize("truncate", [True, False])
@asynctest
async def test_long_reporter_label(*, truncate: bool) -> None:
    fake = FakeMlflow(experiments=[("7", "evals")], truncate_long_values=truncate)
    reporter = mlflow_reporter(
        host="http://mlflow.test", experiment_id="7", transport=fake.transport
    )
    label = FIXTURE["tagCharacter"] * (FIXTURE["tagLimit"] + 1)
    _, result = await run_with(reporter, tiny(), labels={"long": label})
    if truncate:
        assert result.reporter_errors == ()
        assert len(fake.runs[0].tags["evalmany.label.long"]) == FIXTURE["tagLimit"]
    else:
        assert len(result.reporter_errors) == 1
        assert not fake.runs
