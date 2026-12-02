"""Each entry is encoded once, including entries that cross a request boundary."""

from __future__ import annotations

from typing import Any, cast

from mlflow_fake import FakeMlflow
from mlflow_support import HOST, asynctest, only_run

from trialkit.report_mlflow._api import EntryCursor, MlflowApi, batches
from trialkit.report_mlflow._mapping import Entry, Metric


@asynctest
async def test_serializes_metrics_once_before_sending_the_request_body() -> None:
    fake = FakeMlflow(experiments=[("7", "once")])
    api = MlflowApi(HOST, None, fake.transport, 1000)
    run_id, _ = await api.create_run(
        experiment_id="7", name="once", start_time=0, tags=EntryCursor([])
    )
    counts: dict[str, int] = {}

    class Counted(dict[str, Any]):
        def items(self) -> Any:
            counts[self["key"]] = counts.get(self["key"], 0) + 1
            return super().items()

    metrics = [
        cast("Metric", Counted(key=f"metric{i}", value=i, timestamp=0, step=0)) for i in range(2500)
    ]
    for body in batches(metrics=EntryCursor(metrics), run_id=run_id):
        await api.log_batch(body)
    assert len(counts) == 2500
    assert set(counts.values()) == {1}
    assert len(only_run(fake).metrics) == 2500


@asynctest
async def test_serializes_tags_once_across_create_overflow_and_log_boundaries() -> None:
    fake = FakeMlflow(experiments=[("7", "once")], truncate_long_values=False)
    api = MlflowApi(HOST, None, fake.transport, 1000)
    counts: dict[str, int] = {}

    class Counted(dict[str, Any]):
        def items(self) -> Any:
            counts[self["key"]] = counts.get(self["key"], 0) + 1
            return super().items()

    tags = [cast("Entry", Counted(key=f"tag{i}", value='"' * 8000)) for i in range(150)]
    cursor = EntryCursor(tags)
    run_id, _ = await api.create_run(experiment_id="7", name="once", start_time=0, tags=cursor)
    for body in batches(tags=cursor, run_id=run_id):
        await api.log_batch(body)
    assert len(counts) == 150
    assert set(counts.values()) == {1}
    assert len(only_run(fake).tags) == 150
