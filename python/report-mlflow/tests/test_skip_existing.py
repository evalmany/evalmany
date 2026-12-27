"""Tests of `upload_jsonl(skip_existing=True)`. They mirror `skip-existing.test.ts`.

`spec/fixtures/mlflow-skip-existing.json` gives the cases that both languages share.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

import pytest
from mlflow_fake import Call, FakeMlflow, FakeRun
from mlflow_support import HOST, asynctest

from evalmany.report_mlflow import HttpResponse, Skipped, mlflow_reporter, upload_jsonl

SPEC = Path(__file__).resolve().parents[3] / "spec" / "fixtures"
FIXTURE = json.loads((SPEC / "mlflow-skip-existing.json").read_text("utf-8"))
EVENTS: list[dict[str, Any]] = json.loads((SPEC / FIXTURE["source"]).read_text("utf-8"))["events"]
RUN_ID: str = EVENTS[0]["runId"]
SEARCH = "/api/2.0/mlflow/runs/search"


def fill(value: Any, run_id: str) -> Any:
    text = json.dumps(value).replace("{{runId}}", json.dumps(run_id)[1:-1])
    return json.loads(text.replace("{{skipExisting}}", "skip_existing"))


def seeded(existing: list[dict[str, Any]], reply: dict[str, Any] | None) -> FakeMlflow:
    def intercept(call: Call, _server: FakeMlflow) -> HttpResponse | None:
        if reply is None or call.path != SEARCH:
            return None
        body = reply["text"] if "text" in reply else json.dumps(reply.get("body"))
        return HttpResponse(reply["status"], body.encode("utf-8"))

    server = FakeMlflow(
        experiments=[(e["id"], e["name"]) for e in FIXTURE["experiments"]], intercept=intercept
    )
    server.runs.extend(
        FakeRun(
            id=run["id"],
            experiment_id=run["experimentId"],
            name=None,
            start_time=run["startTime"],
            status="FINISHED",
            tags=dict(run["tags"]),
        )
        for run in existing
    )
    return server


def write(directory: Path, name: str, run_id: str) -> Path:
    file = directory / name
    lines = (json.dumps({**event, "runId": run_id}) for event in EVENTS)
    file.write_text("\n".join(lines) + "\n", "utf-8")
    return file


def options(fake: FakeMlflow, **more: Any) -> dict[str, Any]:
    return {"host": HOST, "experiment_id": "7", "transport": fake.transport, **more}


def existing_run(run_id: str = RUN_ID) -> dict[str, Any]:
    return {
        "id": "existing-1",
        "experimentId": "7",
        "startTime": 1,
        "tags": {"evalmany.run_id": run_id},
    }


def search_calls(fake: FakeMlflow) -> list[Call]:
    return [call for call in fake.calls if call.path == SEARCH]


@pytest.mark.parametrize("case", FIXTURE["cases"], ids=[c["name"] for c in FIXTURE["cases"]])
class TestSharedCases:
    @asynctest
    async def test_the_upload_does_what_the_case_says(
        self, case: dict[str, Any], tmp_path: Path, caplog: pytest.LogCaptureFixture
    ) -> None:
        run_id = case.get("runId", RUN_ID)
        fake = seeded(fill(case["existing"], run_id), fill(case.get("searchReply"), run_id))
        file = write(tmp_path, "a.jsonl", run_id)
        caplog.set_level(logging.INFO, logger="evalmany.report_mlflow")
        attempt = upload_jsonl([file], **options(fake, skip_existing=True, **case["options"]))

        if "error" in case:
            with pytest.raises(RuntimeError) as failure:
                await attempt
            message = str(failure.value)
            assert message.startswith(f"upload_jsonl: {file}: ")
            for text in fill(case["error"]["contains"], run_id):
                assert text in message
            for text in fill(case["error"]["excludes"], run_id):
                assert text not in message
            assert caplog.records == []
        else:
            result = await attempt
            reasons = fill(case["skipped"], run_id)
            assert result.skipped == tuple(Skipped(str(file), reason) for reason in reasons)
            assert len(result.runs) == (1 if case["uploaded"] else 0)
            assert [record.getMessage() for record in caplog.records] == reasons

        expected = fill(case["calls"], run_id)
        assert [
            {
                "method": call.method,
                "path": call.path,
                **({"body": call.body} if "body" in want else {}),
            }
            for call, want in zip(fake.calls, expected, strict=False)
        ] == expected
        if "token" in case["options"]:
            assert fake.calls[0].headers["authorization"] == f"Bearer {case['options']['token']}"
        assert len(fake.runs) == case["runsOnServer"]
        if "error" in case or not case["uploaded"]:
            # A skipped or failed run sends nothing after the search.
            assert len(fake.calls) == len(case["calls"])


class TestSkipExisting:
    @asynctest
    async def test_uploads_the_other_runs_of_the_same_call(self, tmp_path: Path) -> None:
        fake = seeded(
            [
                {
                    "id": "existing-1",
                    "experimentId": "7",
                    "startTime": 1,
                    "tags": {"evalmany.run_id": RUN_ID},
                }
            ],
            None,
        )
        first = write(tmp_path, "a.jsonl", RUN_ID)
        second = write(tmp_path, "b.jsonl", "run-that-is-new")

        result = await upload_jsonl([first, second], **options(fake, skip_existing=True))

        assert [run.run_id for run in result.runs] == ["run-that-is-new"]
        assert len(result.skipped) == 1
        assert len(search_calls(fake)) == 2

    @asynctest
    async def test_finds_the_run_again_after_it_uploaded_it(self, tmp_path: Path) -> None:
        fake = seeded([], None)
        file = write(tmp_path, "a.jsonl", RUN_ID)

        assert len((await upload_jsonl([file], **options(fake, skip_existing=True))).runs) == 1
        again = await upload_jsonl([file], **options(fake, skip_existing=True))

        assert again.runs == ()
        assert again.skipped[0].reason == (
            f"run {RUN_ID} is already in MLflow as run run-1 (skip_existing)"
        )
        assert len(fake.runs) == 1

    @asynctest
    async def test_searches_an_experiment_that_it_finds_by_name(self, tmp_path: Path) -> None:
        fake = seeded([], None)
        file = write(tmp_path, "a.jsonl", RUN_ID)

        await upload_jsonl(
            [file],
            host=HOST,
            experiment_name="other",
            transport=fake.transport,
            skip_existing=True,
        )

        assert fake.calls[1].body["experiment_ids"] == ["8"]

    @asynctest
    async def test_does_not_search_by_default(self, tmp_path: Path) -> None:
        fake = seeded(
            [
                {
                    "id": "existing-1",
                    "experimentId": "7",
                    "startTime": 1,
                    "tags": {"evalmany.run_id": RUN_ID},
                }
            ],
            None,
        )
        file = write(tmp_path, "a.jsonl", RUN_ID)

        result = await upload_jsonl([file], **options(fake))

        assert len(result.runs) == 1
        assert search_calls(fake) == []
        assert len(fake.runs) == 2

    @asynctest
    async def test_refuses_a_value_that_is_not_true_or_false_before_it_reads_a_file(self) -> None:
        with pytest.raises(
            TypeError, match=r"upload_jsonl: skip_existing must be True or False, got \"yes\""
        ):
            await upload_jsonl([], host=HOST, experiment_id="7", skip_existing="yes")  # type: ignore[arg-type]

    def test_is_an_option_of_the_uploader_only(self) -> None:
        with pytest.raises(TypeError, match="skip_existing"):
            mlflow_reporter(host=HOST, experiment_id="7", skip_existing=True)  # type: ignore[call-arg]
