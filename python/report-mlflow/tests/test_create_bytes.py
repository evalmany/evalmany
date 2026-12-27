"""The create request shares the byte ceiling and spills tags into guarded startup batches."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import HOST, asynctest, only_run, run_with

from evalmany.report_mlflow import HttpRequest, HttpResponse, mlflow_reporter
from evalmany.report_mlflow._api import EntryCursor, MlflowApi

ROWS = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/mlflow-batch-bytes.json").read_text(
        encoding="utf-8"
    )
)


@asynctest
@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
async def test_keeps_creation_and_delivery_under_one_mb_without_losing_tags(
    row: dict[str, Any],
) -> None:
    fake = FakeMlflow(experiments=[("7", "bytes")], truncate_long_values=False)
    sizes: list[tuple[str, int]] = []

    def transport(request: HttpRequest) -> HttpResponse:
        sizes.append((request.url, len(request.body or b"")))
        return fake.transport(request)

    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=transport)
    labels = {f"label{i}": row["text"] * row["repeat"] for i in range(100)}
    _, result = await run_with(reporter, labels=labels)
    assert result.reporter_errors == ()
    assert next(size for path, size in sizes if path.endswith("/runs/create")) <= 1_000_000
    assert all(size <= 1_000_000 for _, size in sizes)
    run = only_run(fake)
    for name, value in labels.items():
        assert run.tags[f"evalmany.label.{name}"] == value
    assert run.status == "FINISHED"


@asynctest
async def test_refuses_an_oversized_creation_envelope_before_transport_access() -> None:
    fake = FakeMlflow(experiments=[("7", "bytes")])
    api = MlflowApi(HOST, None, fake.transport, 1000)
    with pytest.raises(ValueError, match=r"runs/create.*1000000.*shorten"):
        await api.create_run(
            experiment_id="7", name='"' * 500_000, start_time=0, tags=EntryCursor([])
        )
    assert fake.calls == []


@asynctest
async def test_refuses_an_oversized_initial_tag_after_the_creation_prefix() -> None:
    fake = FakeMlflow(experiments=[("7", "bytes")])
    reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=fake.transport)
    labels = {f"label{i}": "short" for i in range(100)}
    labels["label100"] = ROWS[0]["text"] * 500_001
    _, result = await run_with(reporter, labels=labels)
    assert "log-batch entry" in result.reporter_errors[0].message
    assert [call.path for call in fake.calls] == []
