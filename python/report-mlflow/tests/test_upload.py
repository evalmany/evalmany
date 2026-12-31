"""Tests of `upload_jsonl`. They mirror `upload.test.ts`.

The files are those that `run_eval` and `jsonl_file` write, so the reader meets the real format.
"""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from mlflow_fake import Call, FakeMlflow, error_reply, latest_metrics
from mlflow_support import (
    HOST,
    LOG,
    Recorder,
    animals,
    asynctest,
    capitals,
    deliver,
    event_of,
    exact,
    only_run,
)

import evalmany.report_mlflow as package
from evalmany.core import (
    EvalDefinition,
    Event,
    InfrastructureError,
    TrialContext,
    jsonl_file,
    run_eval,
)
from evalmany.core.adapter import start_run
from evalmany.report_mlflow import (
    HttpResponse,
    Skipped,
    UploadedRun,
    UploadResult,
    mlflow_reporter,
    upload_jsonl,
)


def server() -> FakeMlflow:
    return FakeMlflow(experiments=[("7", "evals")])


def options(fake: FakeMlflow) -> dict[str, Any]:
    return {"host": HOST, "experiment_id": "7", "transport": fake.transport}


async def record(definition: EvalDefinition[str, str, str], into: Path) -> tuple[list[Event], Path]:
    """Runs the eval with the `jsonl_file` reporter, as an app does, and keeps the events."""
    recorder = Recorder()
    result = await run_eval(
        definition,
        labels={"model": "fake:model"},
        reporters=[recorder, jsonl_file(dir=into)],
    )
    assert result.reporter_errors == ()
    (file,) = [path for path in into.iterdir() if result.run_id in path.name]
    return recorder.events, file


def requests(fake: FakeMlflow) -> list[tuple[str, str, dict[str, str], Any]]:
    """What a request says, without the URL and the headers."""
    return [(call.method, call.path, call.query, call.body) for call in fake.calls]


def lines_of(events: list[Any]) -> str:
    return "".join(f"{json.dumps(event)}\n" for event in events)


async def check_recovery(
    file: Path, intact: str, fake: FakeMlflow, run_id: str, diagnostic: str
) -> None:
    restored = file.with_name("b.jsonl")
    restored.write_text(intact, "utf-8")
    result = await upload_jsonl([file.parent], **options(fake))
    assert result.runs == ()
    first, second = result.skipped
    assert first.file == str(file)
    assert diagnostic in first.reason
    assert second == Skipped(str(restored), f"run {run_id} is also in {file}")
    assert fake.calls == []
    assert await upload_jsonl([restored], **options(fake)) == UploadResult(
        runs=(UploadedRun(run_id, "run-1"),), skipped=()
    )
    assert only_run(fake).status == "FINISHED"


def check_history_metrics(fake: FakeMlflow, mutation: dict[str, Any]) -> None:
    assert fake.calls[-1].body["status"] == "FINISHED"
    metrics = latest_metrics(only_run(fake))
    assert metrics.get("trials.pass_rate") == mutation["trialRate"]
    if "caseRate" in mutation:
        assert metrics.get("cases.pass_rate") == mutation["caseRate"]
    if "usageMetrics" in mutation:
        assert {
            key: value
            for key, value in metrics.items()
            if key.startswith("tokens.") or key == "cost"
        } == mutation["usageMetrics"]


class TestUploadJsonl:
    @asynctest
    async def test_sends_the_run_of_a_file_in_the_same_requests_as_the_reporter(
        self, tmp_path: Path
    ) -> None:
        events, _ = await record(capitals(), tmp_path)
        uploaded, live = server(), server()

        result = await upload_jsonl([tmp_path], **options(uploaded))
        reporter = mlflow_reporter(**options(live))
        for event in events:
            await deliver(reporter, event)

        assert result == UploadResult(
            runs=(UploadedRun(event_of(events, "RunStarted")["runId"], "run-1"),), skipped=()
        )
        # create, two calls of log-batch, update, and one call for each of the 13 assessments.
        assert len(uploaded.calls) == 4 + 13
        assert requests(uploaded) == requests(live)
        assert latest_metrics(only_run(uploaded))["cases.pass"] == 3
        assert len(uploaded.assessments) == 13

    @asynctest
    async def test_recovers_core_history_when_finish_cuts_off_an_active_case(
        self, tmp_path: Path
    ) -> None:
        entered, release = asyncio.Event(), asyncio.Event()

        async def task(text: str, ctx: TrialContext) -> str:
            if text == "lion" and ctx.trial == 2:
                entered.set()
                await release.wait()
            ctx.trace_id = f"tr-{text}-{ctx.trial}"
            return "wrong" if text == "cat" else text

        definition = replace(animals(), trials=2, early_stop=False, task=task, scorers=[exact])
        live = server()
        file = tmp_path / "cutoff.jsonl"
        run = await start_run(
            definition, reporters=[jsonl_file(path=file), mlflow_reporter(**options(live))]
        )
        closed, open_case = definition.dataset.cases
        assert (await run.run_case(closed)).outcome == "fail"
        pending = asyncio.create_task(run.run_case(open_case))
        try:
            await entered.wait()
            result = await run.finish()
            assert not result.reporter_errors
            assert [case.case_id for case in result.cases] == ["cat"]
        finally:
            release.set()
            await pending

        uploaded = server()
        assert await upload_jsonl([file], **options(uploaded)) == UploadResult(
            runs=(UploadedRun(run.id, "run-1"),), skipped=()
        )
        assert requests(uploaded) == requests(live)
        assert only_run(uploaded).status == "FINISHED"
        assert len(uploaded.assessments) == 3
        metrics = latest_metrics(only_run(uploaded))
        assert metrics["cases.fail"] == 1
        assert metrics["cases.pass_rate"] == metrics["trials.pass_rate"] == 0
        events = [json.loads(line) for line in file.read_text("utf-8").splitlines()]
        assert events[-1]["type"] == "RunCompleted"
        assert events[-1]["openCaseIds"] == ["lion"]
        assert [
            event["trial"]
            for event in events
            if event["type"] == "TrialCompleted" and event["caseId"] == "lion"
        ] == [1]
        for open_case_ids in ([], ["lion", "lion"]):
            invalid = tmp_path / "invalid.jsonl"
            invalid.write_text(
                lines_of([*events[:-1], {**events[-1], "openCaseIds": open_case_ids}]), "utf-8"
            )
            fake = server()
            rejected = await upload_jsonl([invalid], **options(fake))
            assert "RunCompleted.openCaseIds" in rejected.skipped[0].reason
            assert not fake.calls

    @asynctest
    async def test_sends_each_run_of_several_files_in_the_order_of_the_file_names(
        self, tmp_path: Path
    ) -> None:
        first, _ = await record(animals(), tmp_path)
        second, _ = await record(capitals(), tmp_path)
        fake = server()

        result = await upload_jsonl([tmp_path], **options(fake))

        assert result.skipped == ()
        # animals.<id>.jsonl comes before capitals.<id>.jsonl.
        assert result.runs == (
            UploadedRun(event_of(first, "RunStarted")["runId"], "run-1"),
            UploadedRun(event_of(second, "RunStarted")["runId"], "run-2"),
        )
        assert [run.tags["evalmany.eval"] for run in fake.runs] == ["animals", "capitals"]

    @asynctest
    async def test_takes_the_files_that_it_is_given_and_the_jsonl_files_under_a_directory(
        self, tmp_path: Path
    ) -> None:
        _, direct = await record(animals(), tmp_path / "direct")
        await record(capitals(), tmp_path / "nested" / "deeper")
        (tmp_path / "nested" / "notes.txt").write_text("not a result")
        (tmp_path / "nested" / "results.json").write_text("{}")
        fake = server()

        result = await upload_jsonl([direct, tmp_path / "nested"], **options(fake))

        assert result.skipped == ()
        assert sorted(run.tags["evalmany.eval"] for run in fake.runs) == ["animals", "capitals"]

    @asynctest
    async def test_takes_paths_as_text_or_as_path_objects_in_a_list_or_a_tuple(
        self, tmp_path: Path
    ) -> None:
        _, file = await record(animals(), tmp_path)
        fake = server()

        by_text = await upload_jsonl((str(file),), **options(fake))
        by_path = await upload_jsonl([file], **options(fake))

        assert len(by_text.runs) == 1
        assert len(by_path.runs) == 1

    @asynctest
    async def test_sends_a_file_once_when_it_is_named_twice(self, tmp_path: Path) -> None:
        _, file = await record(animals(), tmp_path)
        fake = server()

        result = await upload_jsonl([file, tmp_path, file], **options(fake))

        assert len(result.runs) == 1
        assert result.skipped == ()

    @asynctest
    async def test_looks_the_experiment_up_once_for_all_the_runs(self, tmp_path: Path) -> None:
        await record(animals(), tmp_path)
        await record(capitals(), tmp_path)
        fake = FakeMlflow()

        result = await upload_jsonl(
            [tmp_path],
            host=HOST,
            experiment_name="nightly",
            transport=fake.transport,
        )

        assert len(result.runs) == 2
        assert len([c for c in fake.calls if c.path.endswith("/experiments/get-by-name")]) == 1
        assert len([c for c in fake.calls if c.path.endswith("/experiments/create")]) == 1

    @asynctest
    async def test_reads_a_file_with_a_byte_order_mark_and_windows_line_endings(
        self, tmp_path: Path
    ) -> None:
        _, file = await record(animals(), tmp_path / "recorded")
        text = file.read_text("utf-8")
        windows = tmp_path / "windows.txt"
        windows.write_bytes(("\ufeff" + text.replace("\n", "\r\n")).encode("utf-8"))
        fake = server()

        result = await upload_jsonl([windows], **options(fake))

        assert len(result.runs) == 1
        assert result.skipped == ()

    @asynctest
    async def test_reads_a_file_with_old_mac_line_endings(self, tmp_path: Path) -> None:
        _, file = await record(animals(), tmp_path / "recorded")
        old = tmp_path / "old.txt"
        old.write_bytes(file.read_bytes().replace(b"\n", b"\r"))
        fake = server()

        result = await upload_jsonl([old], **options(fake))

        assert len(result.runs) == 1
        assert result.skipped == ()

    @asynctest
    async def test_ignores_blank_lines(self, tmp_path: Path) -> None:
        _, file = await record(animals(), tmp_path)
        text = file.read_text("utf-8")
        file.write_text("\n" + text.replace("\n", "\n\n"), encoding="utf-8")
        fake = server()

        result = await upload_jsonl([file], **options(fake))

        assert len(result.runs) == 1

    @asynctest
    async def test_reads_text_that_is_not_ascii_as_utf_8(self, tmp_path: Path) -> None:
        recorder = Recorder()
        await run_eval(
            animals(),
            labels={"model": "日本語 🎉"},
            reporters=[recorder, jsonl_file(dir=tmp_path)],
        )
        fake = server()

        await upload_jsonl([tmp_path], **options(fake))
        assert only_run(fake).tags["evalmany.label.model"] == "日本語 🎉"

    @pytest.mark.parametrize(
        "mutation",
        json.loads(
            (
                Path(__file__).resolve().parents[3] / "spec/fixtures/mlflow-invalid-histories.json"
            ).read_text("utf-8")
        ),
        ids=lambda row: row["name"],
    )
    @asynctest
    async def test_validates_history_before_upload_requests(
        self, tmp_path: Path, mutation: dict[str, Any]
    ) -> None:
        source = mutation.get("source", "mlflow/mixed-outcomes.json")
        fixture = Path(__file__).resolve().parents[3] / "spec/fixtures" / source
        contents = fixture.read_text("utf-8")
        events = (
            [json.loads(line) for line in contents.split("\n") if line]
            if source.endswith(".jsonl")
            else json.loads(contents)["events"]
        )
        intact = lines_of(events) if mutation.get("recover") else None
        if "remove" in mutation:
            events = [
                event
                for event in events
                if event["type"] != mutation.get("removeType", "CaseCompleted")
                or event.get("caseId", event.get("name")) != mutation["remove"]
                or ("trial" in mutation and event.get("trial") != mutation["trial"])
            ]
        if "duplicate" in mutation:
            index = next(
                i
                for i, event in enumerate(events)
                if event["type"] == mutation.get("duplicateType", "CaseCompleted")
                and event.get("caseId", event.get("name")) == mutation["duplicate"]
            )
            events.insert(index, dict(events[index]))
        if "late" in mutation:
            index = next(
                i
                for i, event in enumerate(events)
                if event["type"] == "CaseCompleted" and event["caseId"] == mutation["late"]
            )
            trial = next(
                event
                for event in events
                if event["type"] == mutation["lateType"] and event["caseId"] == mutation["late"]
            )
            events.insert(index + 1, {**trial, "trial": 3, "time": events[index]["time"]})
        if "replaceTrial" in mutation:
            for event in events:
                if (
                    event["type"] == "TrialCompleted"
                    and event["caseId"] == mutation["replaceTrial"]
                ):
                    event["trial"] = 1
        if "voteLess" in mutation:
            events = [
                event
                for event in events
                if event.get("caseId") != mutation["voteLess"]
                or event["type"] not in ("TrialStarted", "TrialCompleted")
            ]
            completed = next(
                event
                for event in events
                if event["type"] == "CaseCompleted" and event["caseId"] == mutation["voteLess"]
            )
            completed["passes"] = 0
        if "field" in mutation:
            field_type = mutation.get("fieldType", "RunCompleted")
            target = next(event for event in events if event["type"] == field_type)
            *keys, last = mutation["field"].split(".")
            for key in keys:
                target = target[key]
            target[last] = mutation["value"]
        file = tmp_path / "a.jsonl"
        file.write_text(lines_of(events), "utf-8")
        fake = server()
        result = await upload_jsonl([file], **options(fake))
        if mutation.get("valid"):
            assert result.skipped == ()
            assert len(result.runs) == 1
            check_history_metrics(fake, mutation)
            return
        assert result.runs == ()
        assert len(result.skipped) == 1
        assert result.skipped[0].file == str(file)
        assert mutation["reason"] in result.skipped[0].reason
        assert fake.calls == []
        if intact is not None:
            await check_recovery(file, intact, fake, events[0]["runId"], mutation["reason"])


class TestUploadJsonlSkips:
    @asynctest
    async def test_a_run_that_did_not_finish_and_sends_nothing_for_it(self, tmp_path: Path) -> None:
        events, _ = await record(capitals(), tmp_path / "recorded")
        partial = tmp_path / "partial.txt"
        kept = [e for e in events if e["type"] not in ("RunCompleted", "CheckCompleted")]
        partial.write_text(lines_of(kept), encoding="utf-8")
        fake = server()

        result = await upload_jsonl([partial], **options(fake))

        run_id = event_of(events, "RunStarted")["runId"]
        assert result.runs == ()
        assert result.skipped == (
            Skipped(str(partial), f"run {run_id} did not finish: it has no RunCompleted event"),
        )
        assert fake.calls == []

    @asynctest
    async def test_does_not_reserve_the_id_of_a_run_without_run_started(
        self, tmp_path: Path
    ) -> None:
        events, _ = await record(animals(), tmp_path / "recorded")
        headless = tmp_path / "headless.txt"
        headless.write_text(lines_of([e for e in events if e["type"] != "RunStarted"]), "utf-8")
        fake = server()

        result = await upload_jsonl([headless], **options(fake))

        run_id = event_of(events, "RunStarted")["runId"]
        assert result.skipped == (Skipped(str(headless), f"run {run_id} has no RunStarted event"),)
        assert fake.calls == []

        restored = tmp_path / "restored.txt"
        restored.write_text(lines_of(events), "utf-8")
        assert await upload_jsonl([restored, headless], **options(fake)) == UploadResult(
            runs=(UploadedRun(run_id, "run-1"),), skipped=result.skipped
        )
        assert only_run(fake).status == "FINISHED"

    @asynctest
    async def test_only_the_runs_that_did_not_finish_and_still_sends_the_others_of_the_same_file(
        self, tmp_path: Path
    ) -> None:
        done, _ = await record(animals(), tmp_path / "one")
        unfinished, _ = await record(capitals(), tmp_path / "two")
        mixed = tmp_path / "mixed.txt"
        cut = [event for event in unfinished if event["type"] != "RunCompleted"]
        mixed.write_text(lines_of([*cut, *done]), encoding="utf-8")
        fake = server()

        result = await upload_jsonl([mixed], **options(fake))

        assert [run.run_id for run in result.runs] == [event_of(done, "RunStarted")["runId"]]
        assert len(result.skipped) == 1
        assert event_of(unfinished, "RunStarted")["runId"] in result.skipped[0].reason

    @asynctest
    async def test_a_file_that_is_cut_off_in_the_middle_of_a_line(self, tmp_path: Path) -> None:
        _, file = await record(animals(), tmp_path / "recorded")
        text = file.read_text("utf-8")
        cut = tmp_path / "cut.txt"
        cut.write_text(text[:-20], encoding="utf-8")
        fake = server()

        result = await upload_jsonl([cut], **options(fake))

        count = len(text.rstrip("\n").split("\n"))
        assert result.skipped == (
            Skipped(
                str(cut),
                f"line {count}: invalid JSON (the line is cut off, or the file is not JSON Lines)",
            ),
        )
        assert fake.calls == []

    @asynctest
    async def test_a_file_that_has_an_invalid_line_inside_a_finished_run(
        self, tmp_path: Path
    ) -> None:
        _, file = await record(animals(), tmp_path / "recorded")
        lines = file.read_text("utf-8").rstrip("\n").split("\n")
        damaged = tmp_path / "damaged.txt"
        damaged.write_text("\n".join([*lines[:2], "garbage", *lines[2:]]), encoding="utf-8")
        fake = server()

        result = await upload_jsonl([damaged], **options(fake))

        # A run could miss the line, so the upload sends none of the file.
        assert result.runs == ()
        assert result.skipped == (Skipped(str(damaged), "line 3: invalid JSON"),)
        assert fake.calls == []

    @asynctest
    async def test_a_file_that_holds_its_run_twice_as_after_cat_run_jsonl_run_jsonl(
        self, tmp_path: Path
    ) -> None:
        events, file = await record(animals(), tmp_path)
        file.write_text(file.read_text("utf-8") * 2, encoding="utf-8")
        fake = server()

        result = await upload_jsonl([file], **options(fake))

        run_id = event_of(events, "RunStarted")["runId"]
        assert result.runs == ()
        assert result.skipped == (
            Skipped(
                str(file),
                f"line {len(events) + 1}: an event after RunCompleted of run {run_id}",
            ),
        )
        assert fake.calls == []

    @asynctest
    async def test_a_file_that_is_not_json_lines_of_events(self, tmp_path: Path) -> None:
        not_json = tmp_path / "a.jsonl"
        not_event = tmp_path / "b.jsonl"
        no_run = tmp_path / "c.jsonl"
        not_json.write_text("hello\n")
        not_event.write_text('{"hello":"world"}\n')
        no_run.write_text('{"type":"RunStarted","schemaVersion":1}\n')
        fake = server()

        result = await upload_jsonl([tmp_path], **options(fake))

        assert result.skipped == (
            Skipped(
                str(not_json),
                "line 1: invalid JSON (the line is cut off, or the file is not JSON Lines)",
            ),
            Skipped(str(not_event), "line 1: not an evalmany event"),
            Skipped(str(no_run), "line 1: no run id"),
        )

    @asynctest
    async def test_a_file_with_another_schema_version(self, tmp_path: Path) -> None:
        events, _ = await record(animals(), tmp_path / "recorded")
        future = tmp_path / "future.txt"
        future.write_text(lines_of([{**event, "schemaVersion": 2} for event in events]), "utf-8")
        fake = server()

        result = await upload_jsonl([future], **options(fake))

        assert result.skipped == (Skipped(str(future), "line 1: schemaVersion 2 is not supported"),)
        assert fake.calls == []

    @asynctest
    async def test_an_empty_file_and_a_file_with_blank_lines_only(self, tmp_path: Path) -> None:
        empty = tmp_path / "empty.jsonl"
        blank = tmp_path / "blank.jsonl"
        empty.write_text("")
        blank.write_text("\n  \n\n")
        fake = server()

        result = await upload_jsonl([tmp_path], **options(fake))

        assert result.skipped == (
            Skipped(str(blank), "the file is empty"),
            Skipped(str(empty), "the file is empty"),
        )

    @asynctest
    async def test_a_run_that_an_earlier_file_has_sent_already_for_example_a_copy(
        self, tmp_path: Path
    ) -> None:
        _, file = await record(animals(), tmp_path)
        copy = tmp_path / "zz-copy.jsonl"
        copy.write_text(file.read_text("utf-8"), encoding="utf-8")
        fake = server()

        result = await upload_jsonl([tmp_path], **options(fake))

        assert len(result.runs) == 1
        assert result.skipped == (
            Skipped(str(copy), f"run {result.runs[0].run_id} is also in {file}"),
        )
        assert len(fake.runs) == 1

    @asynctest
    async def test_nothing_at_all_in_a_directory_that_has_no_jsonl_file(
        self, tmp_path: Path
    ) -> None:
        (tmp_path / "empty").mkdir()
        fake = server()

        assert await upload_jsonl([tmp_path / "empty"], **options(fake)) == UploadResult((), ())
        assert await upload_jsonl([], **options(fake)) == UploadResult((), ())
        assert fake.calls == []


class TestUploadJsonlRejects:
    @asynctest
    async def test_a_path_that_does_not_exist(self, tmp_path: Path) -> None:
        with pytest.raises(FileNotFoundError):
            await upload_jsonl([tmp_path / "missing"], **options(server()))

    @asynctest
    async def test_wrong_options_before_it_reads_a_file(self, tmp_path: Path) -> None:
        # The path does not exist either: the options come first.
        with pytest.raises(TypeError, match=r"^upload_jsonl: host must be"):
            await upload_jsonl([tmp_path / "missing"], host="localhost:5000", experiment_id="7")
        with pytest.raises(TypeError, match=r"^upload_jsonl needs exactly one of"):
            await upload_jsonl([tmp_path / "missing"], host=HOST)
        with pytest.raises(ValueError, match=r"^upload_jsonl: request_timeout_ms must be"):
            await upload_jsonl(
                [tmp_path / "missing"], host=HOST, experiment_id="7", request_timeout_ms=0
            )

    @asynctest
    async def test_takes_none_as_the_default_timeout(self, tmp_path: Path) -> None:
        with pytest.raises(FileNotFoundError):
            await upload_jsonl(
                [tmp_path / "missing"], host=HOST, experiment_id="7", request_timeout_ms=None
            )

    @pytest.mark.parametrize(
        "paths", ["results", b"results", [""], [5], [b"results"], [None], None, {"a": 1}]
    )
    @asynctest
    async def test_paths_that_are_no_list_of_non_empty_strings_or_paths(self, paths: Any) -> None:
        with pytest.raises(TypeError, match="upload_jsonl: paths must be a list of non-empty"):
            await upload_jsonl(paths, **options(server()))

    @asynctest
    async def test_a_request_that_fails_and_names_the_file_and_the_request(
        self, tmp_path: Path
    ) -> None:
        _, file = await record(animals(), tmp_path)

        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            if call.path == "/api/2.0/mlflow/runs/log-batch":
                return error_reply("INTERNAL_ERROR", "database is down")
            return None

        fake = FakeMlflow(experiments=[("7", "evals")], intercept=intercept)

        with pytest.raises(RuntimeError) as raised:
            await upload_jsonl([tmp_path], **options(fake))

        assert str(raised.value).startswith(
            f"upload_jsonl: {file}: mlflow: POST /api/2.0/mlflow/runs/log-batch returned 500"
        )
        cause = raised.value.__cause__
        assert isinstance(cause, InfrastructureError)
        assert "database is down" in str(cause)
        # The run that was started is marked as failed.
        assert [run.status for run in fake.runs] == ["FAILED"]

    @asynctest
    async def test_a_request_that_fails_after_a_run_was_sent_and_keeps_that_run(
        self, tmp_path: Path
    ) -> None:
        await record(animals(), tmp_path)
        await record(capitals(), tmp_path)
        count = 0

        def intercept(call: Call, fake: FakeMlflow) -> HttpResponse | None:
            nonlocal count
            if call.path == LOG:
                count += 1
                if count == 3:
                    return error_reply("INTERNAL_ERROR", "down")
            return None

        fake = FakeMlflow(experiments=[("7", "evals")], intercept=intercept)

        with pytest.raises(RuntimeError, match=r"^upload_jsonl: "):
            await upload_jsonl([tmp_path], **options(fake))

        # The first run (animals) was complete. The second failed in its first call of log-batch.
        assert [run.status for run in fake.runs] == ["FINISHED", "FAILED"]


class TestThePublicApi:
    def test_is_the_reporter_the_uploader_the_prompt_reader_their_types_and_nothing_else(
        self,
    ) -> None:
        assert sorted(package.__all__) == [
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
        assert all(hasattr(package, name) for name in package.__all__)
