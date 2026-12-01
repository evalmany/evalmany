"""Tests of the split of what a run logs into calls that stay inside the limits of MLflow.

They mirror `batching.test.ts`. The fake server refuses a call that is over a limit of the real one.
"""

from __future__ import annotations

import json
from collections.abc import Sequence
from typing import Any

from mlflow_fake import FakeMlflow, latest_metrics
from mlflow_support import (
    HOST,
    LOG,
    asynctest,
    body_of,
    calls_to,
    only_run,
    passing,
    run_with,
)

from trialkit.core import Dataset, EvalCase, EvalDefinition, ScoreValue, TrialContext, scorer
from trialkit.report_mlflow import mlflow_reporter
from trialkit.report_mlflow._api import (
    MAX_METRICS,
    MAX_PARAMS,
    MAX_TAGS,
    MAX_TOTAL,
    EntryCursor,
    batches,
)
from trialkit.report_mlflow._mapping import Entry, Metric


def metric(i: int) -> Metric:
    return {"key": f"m{i}", "value": i, "timestamp": 1, "step": 0}


def entry(kind: str, i: int) -> Entry:
    return {"key": f"{kind}{i}", "value": str(i)}


def many(count: int, make: Any) -> list[Any]:
    return [make(i) for i in range(count)]


def split_batches(
    metrics: Sequence[Metric] = (),
    params: Sequence[Entry] = (),
    tags: Sequence[Entry] = (),
    *,
    run_id: str,
) -> list[dict[str, list[Any]]]:
    parts: list[dict[str, list[Any]]] = []
    for body in batches(
        EntryCursor(metrics), EntryCursor(params), EntryCursor(tags), run_id=run_id
    ):
        part = json.loads(body)
        del part["run_id"]
        parts.append(part)
    return parts


class TestBatches:
    def test_has_no_call_for_nothing_to_log(self) -> None:
        assert split_batches(run_id="run-id") == []

    def test_keeps_what_fits_in_one_call(self) -> None:
        metrics = many(800, metric)
        params = many(100, lambda i: entry("p", i))
        tags = many(100, lambda i: entry("t", i))

        assert split_batches(metrics, params, tags, run_id="run-id") == [
            {"metrics": metrics, "params": params, "tags": tags}
        ]

    def test_leaves_out_the_empty_kinds(self) -> None:
        assert split_batches(tags=[entry("t", 0)], run_id="run-id") == [{"tags": [entry("t", 0)]}]

    def test_splits_1001_metrics_after_1000(self) -> None:
        parts = split_batches(many(1001, metric), run_id="run-id")

        assert [len(part["metrics"]) for part in parts] == [1000, 1]

    def test_counts_params_and_tags_in_the_total_of_1000_entries(self) -> None:
        parts = split_batches(
            many(801, metric),
            many(100, lambda i: entry("p", i)),
            many(100, lambda i: entry("t", i)),
            run_id="run-id",
        )

        assert [len(part.get("metrics", [])) for part in parts] == [800, 1]
        assert [len(part.get("params", [])) for part in parts] == [100, 0]

    def test_splits_more_than_the_limits_into_calls_that_stay_inside_them_and_keeps_the_order(
        self,
    ) -> None:
        metrics = many(2500, metric)
        params = many(250, lambda i: entry("p", i))
        tags = many(250, lambda i: entry("t", i))

        parts = split_batches(metrics, params, tags, run_id="run-id")

        assert len(parts) == 3
        for part in parts:
            assert len(part.get("metrics", [])) <= MAX_METRICS
            assert len(part.get("params", [])) <= MAX_PARAMS
            assert len(part.get("tags", [])) <= MAX_TAGS
            assert sum(len(items) for items in part.values()) <= MAX_TOTAL
        assert [m for part in parts for m in part.get("metrics", [])] == metrics
        assert [p for part in parts for p in part.get("params", [])] == params
        assert [t for part in parts for t in part.get("tags", [])] == tags

    def test_does_not_change_what_it_was_given(self) -> None:
        metrics = many(1500, metric)

        split_batches(metrics, run_id="run-id")

        assert len(metrics) == 1500

    def test_takes_a_tuple(self) -> None:
        assert split_batches(tuple(many(3, metric)), run_id="run-id") == [
            {"metrics": many(3, metric)}
        ]


class TestARunWithMoreToLogThanOneCallTakes:
    @asynctest
    async def test_logs_1200_metrics_for_200_tags_in_more_than_one_call_and_loses_none(
        self,
    ) -> None:
        fake = FakeMlflow(experiments=[("7", "evals")])
        reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=fake.transport)
        wide = passing("wide", [(f"c{i}", [f"t{i}"], False) for i in range(200)])

        # The fake refuses a call that is over a limit of the real server.
        _, result = await run_with(reporter, wide)

        assert result.reporter_errors == ()
        run = only_run(fake)
        # 12 counts and tokens, 6 overall rate metrics, and 6 for each of the 200 tags.
        assert len(latest_metrics(run)) == 12 + 6 + 6 * 200
        assert len(run.metrics) == 12 + 6 + 6 * 200
        with_metrics = [call for call in calls_to(fake, "POST", LOG) if "metrics" in body_of(call)]
        assert len(with_metrics) > 1
        assert run.status == "FINISHED"
        assert run.tags["trialkit.ok"] == "true"

    @asynctest
    async def test_logs_120_judge_params_in_more_than_one_call(self) -> None:
        fake = FakeMlflow(experiments=[("7", "evals")])
        reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=fake.transport)

        def judge(i: int) -> Any:
            @scorer(name=f"judge-{i}", version="rubric@1")
            def score(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
                judge_data = {
                    "model": "fake:judge",
                    "template": "rubric@1",
                    "promptHash": "sha256:abc",
                }
                return ScoreValue(1.0, passed=True, reason="polite", data={"judge": judge_data})

            return score

        judged = EvalDefinition(
            name="judged",
            dataset=Dataset(id="j", cases=[EvalCase("a", "x", "x")]),
            task=lambda text, ctx: text,
            scorers=[judge(i) for i in range(40)],
        )

        _, result = await run_with(reporter, judged)

        assert result.reporter_errors == ()
        run = only_run(fake)
        # 7 params of the run, and 3 for each of the 40 judges.
        assert len(run.params) == 7 + 120
        assert run.params["judge.judge-39.promptHash"] == "sha256:abc"
        assert run.status == "FINISHED"

    @asynctest
    async def test_logs_the_first_100_tags_with_the_run_and_the_others_with_the_params(
        self,
    ) -> None:
        fake = FakeMlflow(experiments=[("7", "evals")])
        reporter = mlflow_reporter(host=HOST, experiment_id="7", transport=fake.transport)
        labels = {f"l{i:03}": f"v{i}" for i in range(120)}

        _, result = await run_with(reporter, passing("p", [("a", [], False)]), labels=labels)

        assert result.reporter_errors == ()
        (create,) = [call for call in fake.calls if call.path.endswith("/runs/create")]
        assert len(create.body["tags"]) == 100
        first_log = calls_to(fake, "POST", LOG)[0]
        # The 3 fixed tags and 120 labels: 123, of which 100 went with the run.
        assert len(body_of(first_log)["tags"]) == 23
        assert len(body_of(first_log)["params"]) == 7
        assert len(only_run(fake).tags) == 124
