"""Tests of the reporters. They mirror `reporters.test.ts` and `node-files.test.ts`."""

from __future__ import annotations

import asyncio
import builtins
import io
import json
import math
import os
import re
import sys
import threading
from dataclasses import replace
from datetime import UTC, datetime
from pathlib import Path
from typing import IO, Any

import pytest

from evalmany.core import (
    Dataset,
    TrialContext,
    console_reporter,
    jsonl_file,
    rate,
    run_eval,
)
from evalmany.core import _events as events_module
from evalmany.core import _reporters as reporters_module
from evalmany.core.adapter import start_run
from python.core.tests.support import (
    MemoryReporter,
    assert_valid_event,
    asynctest,
    events_of_the_task,
    read_spec,
    scripted_eval,
    single_case_eval,
)

RIGHT = "right"


def read_events(path: Path) -> list[dict[str, Any]]:
    return [json.loads(line) for line in path.read_text("utf-8").splitlines()]


class WatchedFile:
    """A file that counts its calls of `close`, and leaves the rest to the real file."""

    def __init__(self, file: IO[str]) -> None:
        self._file = file
        self.closes = 0

    @property
    def closed(self) -> bool:
        return self._file.closed

    def write(self, text: str) -> int:
        return self._file.write(text)

    def flush(self) -> None:
        self._file.flush()

    def close(self) -> None:
        self.closes += 1
        self._file.close()


@asynctest
async def test_event_time_ignores_frozen_datetime(monkeypatch: pytest.MonkeyPatch) -> None:
    frozen = datetime(2000, 1, 1, tzinfo=UTC)

    class FrozenDate(datetime):
        @classmethod
        def now(cls, tz: Any = None) -> FrozenDate:
            return cls.fromtimestamp(frozen.timestamp(), tz)

    monkeypatch.setattr(events_module, "datetime", FrozenDate)
    reporter = MemoryReporter()
    definition, _ = scripted_eval({"a": ["pass"]})
    await run_eval(definition, reporters=[reporter])
    frozen = datetime(1990, 1, 1, tzinfo=UTC)
    await run_eval(definition, reporters=[reporter])
    times = [event["time"] for event in reporter.events]
    assert all(not time.startswith(("2000-", "1990-")) for time in times)
    assert times == sorted(times)


class TestJsonlFile:
    @asynctest
    async def test_writes_one_schema_valid_event_per_line(self, tmp_path: Path) -> None:
        definition, _ = scripted_eval({"a": ["pass"], "b": ["fail"]})
        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])
        (file,) = tmp_path.iterdir()
        assert file.name == f"scripted.{result.run_id}.jsonl"
        raw = file.read_bytes()
        assert raw.endswith(b"\n")
        assert b"\r" not in raw, "lines end with \\n on every system"
        events = read_events(file)
        for event in events:
            assert_valid_event(event)
        assert [events[0]["type"], events[-1]["type"]] == ["RunStarted", "RunCompleted"]
        assert {event["runId"] for event in events} == {result.run_id}

    @asynctest
    async def test_writes_compact_json_with_the_keys_of_the_schema(self, tmp_path: Path) -> None:
        definition, _ = scripted_eval({"a": ["pass"]})
        await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])
        first = next(tmp_path.iterdir()).read_text("utf-8").splitlines()[0]
        assert first.startswith('{"schemaVersion":1,"runId":"')
        assert '"type":"RunStarted"' in first
        assert ", " not in first.split('"labels"')[0]

    @asynctest
    async def test_writes_name_run_id_and_jsonl_keeping_non_ascii_names(
        self, tmp_path: Path
    ) -> None:
        definition, _ = scripted_eval({"a": ["pass"]}, name="оценка café/v2")
        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path / "nested")])
        names = [file.name for file in (tmp_path / "nested").iterdir()]
        assert names == [f"оценка-café-v2.{result.run_id}.jsonl"]
        assert read_events(tmp_path / "nested" / names[0])[-1]["type"] == "RunCompleted"

    @pytest.mark.parametrize(
        ("name", "slug"),
        [
            ("plain", "plain"),
            ("a b  c", "a-b-c"),
            ("a/b\\c:d", "a-b-c-d"),
            ("keep_this.and-this", "keep_this.and-this"),
            ("  edges  ", "-edges-"),
            ("日本語 テスト", "日本語-テスト"),
            ("v2²", "v2²"),
            ("a?*<>|b", "a-b"),
        ],
    )
    @asynctest
    async def test_the_file_name_keeps_letters_and_digits_of_any_script(
        self, tmp_path: Path, name: str, slug: str
    ) -> None:
        definition, _ = scripted_eval({"a": ["pass"]}, name=name)
        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])
        assert [file.name for file in tmp_path.iterdir()] == [f"{slug}.{result.run_id}.jsonl"]

    @pytest.mark.parametrize("row", read_spec("fixtures/run-file-slugs.json"))
    @asynctest
    async def test_slug_respects_utf8_and_character_limits(
        self, tmp_path: Path, row: dict[str, Any]
    ) -> None:
        definition, _ = scripted_eval({"a": ["pass"]}, name=row["char"] * row["length"])
        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])
        assert result.reporter_errors == ()
        (file,) = tmp_path.iterdir()
        suffix = f".{result.run_id}.jsonl"
        assert file.name == row["char"] * row["pythonLength"] + suffix
        assert len(file.name.encode("utf-8")) <= 200 + len(suffix)

    @asynctest
    async def test_writes_non_ascii_text_as_utf8(self, tmp_path: Path) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("text", "café 日本")
            return RIGHT

        await run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)])
        raw = next(tmp_path.iterdir()).read_bytes()
        assert "café 日本".encode() in raw

    @asynctest
    async def test_keeps_two_concurrent_runs_that_share_one_reporter_in_separate_files(
        self, tmp_path: Path
    ) -> None:
        reporter = jsonl_file(dir=tmp_path)
        one, _ = scripted_eval({"a": ["pass"]}, name="one")
        two, _ = scripted_eval({"b": ["fail"]}, name="two")
        first, second = await asyncio.gather(
            run_eval(one, reporters=[reporter]), run_eval(two, reporters=[reporter])
        )
        for result in (first, second):
            events = read_events(tmp_path / f"{result.eval_name}.{result.run_id}.jsonl")
            assert {event["runId"] for event in events} == {result.run_id}
            assert [events[0]["type"], events[-1]["type"]] == ["RunStarted", "RunCompleted"]
        assert first.reporter_errors == second.reporter_errors == ()

    @asynctest
    async def test_the_same_reporter_serves_a_second_run_in_a_second_file(
        self, tmp_path: Path
    ) -> None:
        reporter = jsonl_file(dir=tmp_path)
        definition, _ = scripted_eval({"a": ["pass"]})
        await run_eval(definition, reporters=[reporter])
        await run_eval(definition, reporters=[reporter])
        assert len(list(tmp_path.iterdir())) == 2

    @asynctest
    async def test_refuses_an_existing_path_without_changing_the_outcomes(
        self, tmp_path: Path
    ) -> None:
        path = tmp_path / "run.jsonl"
        path.write_text("old\n", "utf-8")
        definition, _ = scripted_eval({"a": ["pass"]})
        result = await run_eval(definition, reporters=[jsonl_file(path=path)])
        assert result.cases[0].outcome == "pass"
        (error,) = result.reporter_errors
        assert error.message == (
            f"jsonl_file: {path} already exists; delete it, or use dir for one file per run"
        )
        assert error.name == "FileExistsError"
        # The system error is the cause of the message, as for an unreadable case file.
        assert error.cause is not None
        assert error.cause.name == "FileExistsError"
        assert path.read_text("utf-8") == "old\n"

    @asynctest
    async def test_writes_exactly_the_path_and_creates_its_parent_folders(
        self, tmp_path: Path
    ) -> None:
        path = tmp_path / "nested" / "deeper" / "one.jsonl"
        definition, _ = scripted_eval({"a": ["pass"]})
        result = await run_eval(definition, reporters=[jsonl_file(path=str(path))])
        assert result.reporter_errors == ()
        # RunStarted, CaseStarted, TrialStarted, the `run` attachment, TrialCompleted, CaseCompleted
        # and RunCompleted.
        assert len(read_events(path)) == 7

    @asynctest
    async def test_a_path_cannot_serve_two_runs(self, tmp_path: Path) -> None:
        reporter = jsonl_file(path=tmp_path / "one.jsonl")
        definition, _ = scripted_eval({"a": ["pass"]})
        first = await run_eval(definition, reporters=[reporter])
        second = await run_eval(definition, reporters=[reporter])
        assert first.reporter_errors == ()
        assert "already exists" in second.reporter_errors[0].message
        assert len(read_events(tmp_path / "one.jsonl")) == 7

    @asynctest
    async def test_a_write_that_fails_ends_the_reporter_for_that_run_only(
        self, tmp_path: Path
    ) -> None:
        # No run makes an event that JSON cannot write: `ctx.attach` and the data of a score refuse
        # such a value first. A caller that sends events of its own can, so the reporter must still
        # give the file back, and keep the other runs going.
        reporter = jsonl_file(dir=tmp_path)
        start: Any = {"type": "RunStarted", "runId": "bad", "evalName": "bad"}
        broken: Any = {"type": "AttachmentAdded", "runId": "bad", "value": math.nan}
        reporter.on_event(start)
        with pytest.raises(ValueError):  # noqa: PT011 - the text is the one of the json module
            reporter.on_event(broken)
        good, _ = scripted_eval({"a": ["pass"]}, name="good")
        fine = await run_eval(good, reporters=[reporter])
        (bad_file,) = tmp_path.glob("bad.*.jsonl")
        # The reporter closed the file at the error, so that it can go.
        os.remove(bad_file)
        assert fine.reporter_errors == ()
        assert read_events(tmp_path / f"good.{fine.run_id}.jsonl")[-1]["type"] == "RunCompleted"

    @staticmethod
    def watch_the_files(monkeypatch: pytest.MonkeyPatch) -> list[WatchedFile]:
        """Makes `jsonl_file` open its files through a wrapper that counts the calls of `close`."""
        files: list[WatchedFile] = []
        real_open = builtins.open

        def watching(*args: Any, **kwargs: Any) -> WatchedFile:
            file = WatchedFile(real_open(*args, **kwargs))
            files.append(file)
            return file

        # `open` of the module shadows the built-in one, for the code of the reporter only.
        monkeypatch.setattr(reporters_module, "open", watching, raising=False)
        return files

    @asynctest
    async def test_closes_the_file_once_when_the_run_completes(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        files = self.watch_the_files(monkeypatch)
        definition, _ = scripted_eval({"a": ["pass"], "b": ["fail"]})

        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])

        assert result.reporter_errors == ()
        assert [(file.closed, file.closes) for file in files] == [(True, 1)]

    @asynctest
    async def test_closes_the_file_of_each_run_that_shares_the_reporter_once(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        files = self.watch_the_files(monkeypatch)
        reporter = jsonl_file(dir=tmp_path)
        one, _ = scripted_eval({"a": ["pass"]}, name="one")
        two, _ = scripted_eval({"b": ["fail"]}, name="two")

        await asyncio.gather(
            run_eval(one, reporters=[reporter]), run_eval(two, reporters=[reporter])
        )
        await run_eval(one, reporters=[reporter])

        assert [(file.closed, file.closes) for file in files] == [(True, 1)] * 3

    @asynctest
    async def test_closes_the_file_of_a_run_at_once_when_a_write_fails(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        files = self.watch_the_files(monkeypatch)
        reporter = jsonl_file(dir=tmp_path)
        start: Any = {"type": "RunStarted", "runId": "bad", "evalName": "bad"}
        broken: Any = {"type": "AttachmentAdded", "runId": "bad", "value": math.nan}
        reporter.on_event(start)
        assert [file.closed for file in files] == [False]

        with pytest.raises(ValueError):  # noqa: PT011 - the text is the one of the json module
            reporter.on_event(broken)

        # The file is closed before the error leaves the reporter, and only once: a later event of
        # that run finds no file.
        assert [(file.closed, file.closes) for file in files] == [(True, 1)]
        completed: Any = {"type": "RunCompleted", "runId": "bad"}
        reporter.on_event(completed)
        assert [file.closes for file in files] == [1]

    @pytest.mark.parametrize(
        ("stage", "issued"),
        [
            ("open", []),
            ("write RunStarted", ["write RunStarted"]),
            ("flush RunStarted", ["write RunStarted", "flush RunStarted"]),
            (
                "flush RunCompleted",
                [
                    "write RunStarted",
                    "flush RunStarted",
                    "write RunCompleted",
                    "flush RunCompleted",
                ],
            ),
        ],
    )
    @asynctest
    async def test_abandonment_closes_after_issued_io_without_starting_more(
        self, stage: str, issued: list[str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        loop = asyncio.get_running_loop()
        entered, closed = asyncio.Event(), asyncio.Event()
        release = threading.Event()
        recorded: list[str] = []

        def hold(step: str) -> None:
            if step == stage:
                loop.call_soon_threadsafe(entered.set)
                if not release.wait(5):
                    raise TimeoutError("test did not release the file")

        class HeldFile:
            def write(self, line: str) -> None:
                self.event = json.loads(line)["type"]
                step = f"write {self.event}"
                recorded.append(step)
                hold(step)

            def flush(self) -> None:
                step = f"flush {self.event}"
                recorded.append(step)
                hold(step)

            def close(self) -> None:
                recorded.append("close")
                loop.call_soon_threadsafe(closed.set)

        def open_file(*_args: Any, **_kwargs: Any) -> HeldFile:
            hold("open")
            return HeldFile()

        monkeypatch.setattr(reporters_module, "open", open_file, raising=False)
        reporter = jsonl_file(dir=tmp_path)
        bus = events_module.EventBus("held", [reporter])
        bus.emit({"type": "RunStarted", "evalName": "held"})
        bus.emit({"type": "RunCompleted"})
        try:
            await asyncio.wait_for(entered.wait(), 2)
            (error,) = await bus.close(timeout_ms=5)
            assert error.message == "reporter did not settle within 5 ms"
            assert "close" not in recorded
        finally:
            release.set()
        await asyncio.wait_for(closed.wait(), 2)
        assert recorded == [*issued, "close"]

        recorded.clear()
        second = events_module.EventBus("next", [reporter])
        second.emit({"type": "RunStarted", "evalName": "next"})
        second.emit({"type": "RunCompleted"})
        assert await second.close() == ()
        assert recorded == [
            "write RunStarted",
            "flush RunStarted",
            "write RunCompleted",
            "flush RunCompleted",
            "close",
        ]

    @pytest.mark.parametrize("fail_write", [False, True])
    @asynctest
    async def test_keeps_write_failure_when_close_also_fails(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, fail_write: bool
    ) -> None:
        class BrokenFile:
            def write(self, _line: str) -> None:
                if fail_write:
                    raise OSError("write failed")

            def flush(self) -> None:
                pass

            def close(self) -> None:
                raise ValueError("close failed")

        monkeypatch.setattr(
            reporters_module, "open", lambda *_a, **_kw: BrokenFile(), raising=False
        )
        definition, _ = scripted_eval({"a": ["pass"]})
        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])
        (error,) = result.reporter_errors
        assert error.message == ("write failed" if fail_write else "close failed")

    @pytest.mark.parametrize(
        ("options", "message"),
        [
            ({}, "jsonl_file needs exactly one of dir or path"),
            ({"dir": "a", "path": "b"}, "jsonl_file needs exactly one of dir or path"),
            ({"dir": None, "path": None}, "jsonl_file needs exactly one of dir or path"),
            ({"dir": ""}, "jsonl_file: dir must be a non-empty string"),
            ({"path": 3}, "jsonl_file: path must be a non-empty string"),
            ({"dir": None, "path": ""}, "jsonl_file: path must be a non-empty string"),
            ({"dir": b"bytes"}, "jsonl_file: dir must be a non-empty string"),
        ],
    )
    def test_rejects_wrong_options_when_it_is_created_not_when_a_run_starts(
        self, options: dict[str, Any], message: str
    ) -> None:
        with pytest.raises(TypeError, match=re.escape(message)):
            jsonl_file(**options)

    @asynctest
    async def test_treats_a_none_option_as_not_given(self, tmp_path: Path) -> None:
        definition, _ = scripted_eval({"a": ["pass"]})
        first = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path, path=None)])
        second = await run_eval(
            definition, reporters=[jsonl_file(dir=None, path=tmp_path / "x" / "one.jsonl")]
        )
        assert first.reporter_errors == second.reporter_errors == ()
        assert (tmp_path / "x" / "one.jsonl").exists()

    @asynctest
    async def test_a_file_has_every_attachment_the_task_recorded(self, tmp_path: Path) -> None:
        async def task(_: str, ctx: TrialContext) -> str:
            ctx.attach("request", {"prompt": "p", "n": [1, 2.5, None, True]})
            ctx.attach("nothing", None)
            return RIGHT

        await run_eval(single_case_eval(task), reporters=[jsonl_file(dir=tmp_path)])
        attachments = [
            e
            for e in events_of_the_task(read_events(next(tmp_path.iterdir())))
            if e["type"] == "AttachmentAdded"
        ]
        assert [(a["name"], a["value"]) for a in attachments] == [
            ("request", {"prompt": "p", "n": [1, 2.5, None, True]}),
            ("nothing", None),
        ]


class TestConsoleReporter:
    @asynctest
    async def test_prints_totals_the_cases_that_did_not_pass_and_the_checks(self) -> None:
        output: list[str] = []
        definition, _ = scripted_eval(
            {"good": ["pass"], "bad": ["fail"]}, checks=[rate("all").at_least(1)]
        )
        result = await run_eval(definition, reporters=[console_reporter(write=output.append)])
        assert output == [
            "\n".join(
                [
                    f"scripted: 1 pass, 1 fail (run {result.run_id})",
                    "  ✗ bad  fail  0 of 1 trials passed, needs 1; "
                    "equals: expected right, got wrong",
                    '  ✗ check "all"  fail  1/2 cases passed (50.0%, 95% CI 9.5%\u201390.5%); '
                    "needs ≥ 100.0%",
                ]
            )
        ]

    @asynctest
    async def test_lists_the_cases_that_passed_in_verbose_mode(self) -> None:
        output: list[str] = []
        definition, _ = scripted_eval({"good": ["pass"], "known": ["fail"], "later": ["pass"]})
        cases = [
            replace(c, xfail="bug")
            if c.id == "known"
            else replace(c, skip="soon")
            if c.id == "later"
            else c
            for c in definition.dataset.cases
        ]
        await run_eval(
            replace(definition, dataset=Dataset(id="x", cases=cases)),
            reporters=[console_reporter(write=output.append, verbose=True)],
        )
        lines = output[0].splitlines()
        assert lines[1:] == ["  ✓ good  pass", "  · known  xfail  bug", "  - later  skip  soon"]

    @asynctest
    async def test_keeps_the_summaries_of_two_runs_that_share_one_reporter_apart(self) -> None:
        output: list[str] = []
        reporter = console_reporter(write=output.append)
        one, _ = scripted_eval({"a": ["fail"]}, name="one")
        two, _ = scripted_eval({"b": ["pass"]}, name="two")
        await run_eval(one, reporters=[reporter])
        await run_eval(two, reporters=[reporter])
        assert re.fullmatch(r"two: 1 pass \(run [^)]+\)", output[1])

    @asynctest
    async def test_keeps_the_summaries_of_runs_that_run_at_the_same_time_apart(self) -> None:
        output: list[str] = []
        reporter = console_reporter(write=output.append)
        one, _ = scripted_eval({"a": ["fail"]}, name="one")
        two, _ = scripted_eval({"b": ["pass"]}, name="two")
        await asyncio.gather(
            run_eval(one, reporters=[reporter]), run_eval(two, reporters=[reporter])
        )
        by_title = {text.split(":")[0]: text for text in output}
        assert "a  fail" in by_title["one"]
        assert "b  " not in by_title["one"]
        assert by_title["two"].count("\n") == 0

    @asynctest
    async def test_names_each_run_by_its_labels(self) -> None:
        output: list[str] = []
        definition, _ = scripted_eval({"a": ["pass"]})
        await run_eval(
            definition,
            reporters=[console_reporter(write=output.append)],
            labels={"model": "openai:m", "prompt": "p@2"},
        )
        assert re.match(r"^scripted \[model=openai:m, prompt=p@2\]: 1 pass ", output[0])

    @asynctest
    async def test_says_when_no_case_was_recorded(self) -> None:
        output: list[str] = []
        definition, _ = scripted_eval({"a": ["pass"]})
        run = await start_run(definition, reporters=[console_reporter(write=output.append)])
        await run.finish()
        assert output[0].startswith("scripted: no cases (run ")

    @asynctest
    async def test_prints_to_standard_output_by_default(
        self, capsys: pytest.CaptureFixture[str]
    ) -> None:
        definition, _ = scripted_eval({"a": ["pass"]})
        await run_eval(definition, reporters=[console_reporter()])
        assert capsys.readouterr().out.startswith("scripted: 1 pass (run ")

    @asynctest
    async def test_prints_a_question_mark_for_a_mark_that_the_console_cannot_show(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        raw = io.BytesIO()
        monkeypatch.setattr(sys, "stdout", io.TextIOWrapper(raw, encoding="ascii", newline="\n"))
        definition, _ = scripted_eval({"bad": ["fail"]})
        result = await run_eval(definition, reporters=[console_reporter()])
        sys.stdout.flush()
        lines = raw.getvalue().decode("ascii").splitlines()
        assert result.reporter_errors == ()
        assert lines[1].startswith("  ? bad  fail  0 of 1 trials passed")

    @pytest.mark.parametrize(
        ("options", "message"),
        [
            ({"write": 5}, "console_reporter: write must be a function, got 5"),
            ({"write": "print"}, 'console_reporter: write must be a function, got "print"'),
            ({"verbose": "yes"}, 'console_reporter: verbose must be a boolean, got "yes"'),
            ({"verbose": 1}, "console_reporter: verbose must be a boolean, got 1"),
        ],
    )
    def test_rejects_wrong_options_when_it_is_created_not_when_a_run_ends(
        self, options: dict[str, Any], message: str
    ) -> None:
        with pytest.raises(TypeError) as raised:
            console_reporter(**options)

        assert str(raised.value) == message

    @asynctest
    async def test_treats_a_none_option_as_not_given(
        self, capsys: pytest.CaptureFixture[str]
    ) -> None:
        definition, _ = scripted_eval({"good": ["pass"]})

        await run_eval(definition, reporters=[console_reporter(write=None, verbose=None)])

        # Not verbose: the case that passed is not listed. The default is `print`.
        assert capsys.readouterr().out.splitlines()[1:] == []
