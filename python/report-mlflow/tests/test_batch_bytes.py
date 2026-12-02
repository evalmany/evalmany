"""Byte limits include the actual request encoder and envelope, not only entry counts."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from mlflow_fake import FakeMlflow
from mlflow_support import asynctest

from trialkit.report_mlflow import HttpRequest, HttpResponse, _api
from trialkit.report_mlflow._api import EntryCursor, MlflowApi, batches
from trialkit.report_mlflow._mapping import Entry

FIXTURES = json.loads(
    (Path(__file__).parents[3] / "spec/fixtures/mlflow-batch-bytes.json").read_text(
        encoding="utf-8"
    )
)


@asynctest
@pytest.mark.parametrize("row", FIXTURES, ids=lambda row: row["name"])
async def test_delivers_every_field_within_encoded_byte_limits(row: dict[str, Any]) -> None:
    fake = FakeMlflow(experiments=[("1", "bytes")], truncate_long_values=False)
    sizes: list[int] = []

    def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith("/runs/log-batch"):
            assert request.body is not None
            sizes.append(len(request.body))
        return fake.transport(request)

    api = MlflowApi("http://mlflow.test", None, transport, 1000)
    run_id, _ = await api.create_run(
        experiment_id="1", name="bytes", start_time=0, tags=EntryCursor([])
    )
    tags: list[Entry] = [
        {"key": f"tag{i}", "value": row["text"] * row["repeat"]} for i in range(row["tags"])
    ]
    params: list[Entry] = [
        {"key": f"param{i}", "value": row["text"] * min(row["repeat"], 6000)}
        for i in range(row["params"])
    ]
    for body in batches(tags=EntryCursor(tags), params=EntryCursor(params), run_id=run_id):
        await api.log_batch(body)
    assert len(sizes) > 1
    assert all(size <= 1_000_000 for size in sizes)
    assert list(fake.runs[0].tags.items()) == [(item["key"], item["value"]) for item in tags]
    assert list(fake.runs[0].params.items()) == [(item["key"], item["value"]) for item in params]


def test_counts_bounded_work_instead_of_copying_each_remaining_suffix(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    copied = 0

    class CountedList(list[Any]):
        def __getitem__(self, index: Any) -> Any:
            nonlocal copied
            result = super().__getitem__(index)
            if isinstance(index, slice):
                copied += len(result)
                return CountedList(result)
            return result

    monkeypatch.setattr(_api, "list", CountedList, raising=False)
    metrics: Any = [{"key": f"m{i}", "value": i, "timestamp": 0, "step": 0} for i in range(8000)]
    list(batches(EntryCursor(metrics), run_id="run-id"))
    assert copied <= 2 * len(metrics)


@asynctest
async def test_fits_exactly_one_mb_including_run_id_and_splits_the_next_byte() -> None:
    fake = FakeMlflow(experiments=[("1", "bytes")])
    sizes: list[int] = []

    def transport(request: HttpRequest) -> HttpResponse:
        if request.url.endswith("/runs/log-batch"):
            assert request.body is not None
            sizes.append(len(request.body))
        return fake.transport(request)

    api = MlflowApi("http://mlflow.test", None, transport, 1000)
    run_id, _ = await api.create_run(
        experiment_id="1", name="bytes", start_time=0, tags=EntryCursor([])
    )
    tags: list[Entry] = [{"key": f"t{i}", "value": '"' * 8000} for i in range(62)]
    tags.append({"key": "boundary", "value": ""})
    room = 1_000_000 - len(json.dumps({"run_id": run_id, "tags": tags}, separators=(",", ":")))
    assert 0 < room <= 8000
    tags[62]["value"] = "x" * room
    tags.append({"key": "next", "value": "x"})
    for body in batches(tags=EntryCursor(tags), run_id=run_id):
        await api.log_batch(body)
    assert sizes[0] == 1_000_000
    assert len(sizes) == 2
    assert len(fake.runs[0].tags) == len(tags)


def test_includes_run_id_bytes_and_refuses_an_entry_that_cannot_fit() -> None:
    tags: list[Entry] = [{"key": "large", "value": '"' * 500_000}]
    with pytest.raises(ValueError, match=r"log-batch entry requires \d+ bytes.*shorten"):
        list(batches(tags=EntryCursor(tags), run_id="漢" * 100))
