"""Tests of `read_runs`. They mirror `packages/core/test/node-read.test.ts`.

The reader follows `readRuns` of `@evalmany/core/node` rule by rule, so these tests name its rules.
They also compare its table of required fields with the event schema.
"""

from __future__ import annotations

import json
import math
import os
import sys
from pathlib import Path
from typing import TYPE_CHECKING, Any, assert_type

import pytest

from evalmany.core import (
    FileRuns,
    ReadEvent,
    ReadProblem,
    ReadRun,
    jsonl_file,
    rate,
    read_runs,
    run_eval,
)
from evalmany.core._jsonl import LINE_TOO_DEEP
from evalmany.core._read import CUT_OFF, REQUIRED_FIELDS
from python.core.tests.support import SPEC, asynctest, nested, read_spec, scripted_eval

SCHEMA = read_spec("schemas/events.schema.json")

# The seven kinds of event that the reader keeps, in the order that a run with one case and one set
# check writes them.
ALL_KINDS = [
    "RunStarted",
    "CaseStarted",
    "TrialStarted",
    "TrialCompleted",
    "CaseCompleted",
    "CheckCompleted",
    "RunCompleted",
]


def event(kind: str, run_id: str = "r1", **fields: Any) -> dict[str, Any]:
    """The smallest event of a kind that the schema accepts, with the common fields."""
    base: dict[str, Any] = {
        "schemaVersion": 1,
        "runId": run_id,
        "time": "2026-01-01T00:00:00.000Z",
        "type": kind,
    }
    required: dict[str, Any] = {
        "RunStarted": {
            "evalName": "e",
            "dataset": {"id": "d", "hash": "sha256:" + "0" * 64, "size": 1},
            "library": {"name": "l", "version": "1"},
            "policy": {"trials": 1, "verdict": "all", "earlyStop": True, "errorRetries": 0},
            "labels": {},
        },
        "CaseStarted": {"caseId": "c", "tags": []},
        "TrialStarted": {"caseId": "c", "trial": 1},
        "TrialCompleted": {
            "caseId": "c",
            "trial": 1,
            "outcome": "pass",
            "scores": [],
            "durationMs": 1,
        },
        "CaseCompleted": {
            "caseId": "c",
            "outcome": "pass",
            "passes": 1,
            "failures": 0,
            "errors": 0,
        },
        "CheckCompleted": {"name": "k", "outcome": "pass"},
        "RunCompleted": {
            "summary": {"cases": {}, "checks": {}, "ok": True, "durationMs": 1},
        },
    }
    return {**base, **required.get(kind, {}), **fields}


def write(path: Path, *lines: Any) -> Path:
    text = "".join(line if isinstance(line, str) else json.dumps(line) for line in lines)
    path.write_text(text, encoding="utf-8")
    return path


def lines(*events: dict[str, Any]) -> list[str]:
    return [json.dumps(item) + "\n" for item in events]


def read(*paths: Path) -> list[FileRuns]:
    return list(read_runs(list(paths)))


def reasons(found: FileRuns) -> list[tuple[int | None, str]]:
    return [(problem.line, problem.reason) for problem in found.problems]


def types_of(found: FileRuns, run: int = 0) -> list[str]:
    return [item["type"] for item in found.runs[run].events]


def first_event(found: FileRuns) -> ReadEvent:
    return found.runs[0].events[0]


if TYPE_CHECKING:

    def _raw_callback(event: ReadEvent) -> str | None:
        if event["type"] == "RunCompleted" and event.get("summary")["ok"]:  # type: ignore[index]
            return "checked"
        return None

    read_runs([], check=_raw_callback)

    def _raw_result(run: ReadRun) -> None:
        for event in run.events:
            if event["type"] == "RunCompleted":
                assert event.get("summary")["ok"]  # type: ignore[index]
                summary = event.get("summary")
                if isinstance(summary, dict) and isinstance(ok := summary.get("ok"), bool):
                    assert_type(ok, bool)
        for attachment in run.attachments:
            trial: int = attachment.get("trial")  # type: ignore[assignment]
            assert trial > 0
            raw_trial = attachment.get("trial")
            if isinstance(raw_trial, int) and not isinstance(raw_trial, bool):
                assert_type(raw_trial, int)


def test_generic_reader_preserves_raw_payloads() -> None:
    path = SPEC / "fixtures" / "read-runs" / "raw-payload.jsonl"
    (file,) = read_runs([path], attachments=["run"])
    (run,) = file.runs
    assert file.problems == []
    assert run.complete
    assert [event["type"] for event in run.events] == ["RunStarted", "FutureEvent", "RunCompleted"]
    assert run.events[-1].get("summary") == 1
    (attachment,) = run.attachments
    assert attachment["name"] == "run"
    assert attachment.get("trial") == "not a number"


def test_attachment_headers_omit_values_unless_requested() -> None:
    paths = [SPEC / "fixtures" / "read-runs" / "raw-payload.jsonl"]
    (file,) = read_runs(paths, attachment_names_for_case="a")
    (missing,) = read_runs(paths, attachment_names_for_case="b")
    (named,) = read_runs(paths, attachment_names_for_case="a", attachments=["run"])
    assert file.problems == missing.problems == named.problems == []
    assert missing.runs[0].attachments == []
    assert file.runs[0].attachments == [
        {
            "type": "AttachmentAdded",
            "schemaVersion": 1,
            "runId": "raw-payload",
            "caseId": "a",
            "name": "run",
            "trial": "not a number",
        }
    ]
    assert named.runs[0].attachments[0].get("value") == {"input": "x", "output": "y"}


@pytest.mark.parametrize(
    "case_id", read_spec("fixtures/read-runs/expected.json")["invalidAttachmentNamesForCase"]
)
def test_attachment_headers_require_a_nonempty_string(case_id: Any) -> None:
    with pytest.raises(TypeError, match="attachment_names_for_case must be a non-empty string"):
        read_runs([], attachment_names_for_case=case_id)


def test_none_attachment_case_id_omits_header_selection() -> None:
    path = SPEC / "fixtures" / "read-runs" / "raw-payload.jsonl"
    (file,) = read_runs([path], attachment_names_for_case=None)
    assert file.runs[0].attachments == []


async def record(directory: Path, name: str = "scripted") -> tuple[str, Path]:
    """Runs a small eval with `jsonl_file`: the file holds the events of one run, one per line.

    Returns the run id and the path of the file.
    """
    definition, _ = scripted_eval({"a": ["pass"]}, name=name, checks=[rate("all pass").at_least(1)])
    result = await run_eval(definition, reporters=[jsonl_file(dir=directory)])
    return result.run_id, directory / f"{name}.{result.run_id}.jsonl"


def file_lines(file: Path) -> list[str]:
    return file.read_text("utf-8").splitlines()


class TestRequiredFields:
    def test_are_the_required_fields_of_the_schema(self) -> None:
        common = set(SCHEMA["required"]) - {"type", "schemaVersion", "runId"}
        schema = {
            name: (common | set(definition["required"])) - {"type"}
            for name, definition in SCHEMA["$defs"].items()
            if "required" in definition and definition["properties"].get("type") is not None
        }
        # The reader skips `Attachment`: it has no entry.
        del schema["AttachmentAdded"]

        assert {name: set(fields) for name, fields in REQUIRED_FIELDS.items()} == schema

    def test_have_each_event_type_of_the_schema_but_attachment(self) -> None:
        kinds = {ref["$ref"].rsplit("/", 1)[1] for ref in SCHEMA["oneOf"]}

        assert set(REQUIRED_FIELDS) == kinds - {"AttachmentAdded"}

    def test_are_the_seven_kinds_that_a_run_with_a_set_check_writes(self) -> None:
        assert list(REQUIRED_FIELDS) == ALL_KINDS


class TestReadRuns:
    @asynctest
    async def test_reads_the_run_that_run_eval_and_jsonl_file_wrote(self, tmp_path: Path) -> None:
        run_id, file = await record(tmp_path)

        (found,) = read(file)

        assert found.file == str(file)
        assert found.problems == []
        assert [(run.run_id, run.complete) for run in found.runs] == [(run_id, True)]
        assert types_of(found) == ALL_KINDS

    def test_groups_the_events_by_run_id_in_file_order(self, tmp_path: Path) -> None:
        first = [event("RunStarted", "a"), event("RunStarted", "b"), event("RunCompleted", "a")]
        file = write(tmp_path / "x.jsonl", *lines(*first))

        (found,) = read(file)

        assert [(run.run_id, run.complete) for run in found.runs] == [("a", True), ("b", False)]
        assert types_of(found) == ["RunStarted", "RunCompleted"]
        assert found.problems == []
        assert found.file == str(file)

    def test_selects_run_ids_before_event_validation(self, tmp_path: Path) -> None:
        mixed = (SPEC / "fixtures" / "trace-mixed.jsonl").read_text(encoding="utf-8")
        excluded = json.dumps({"schemaVersion": 2, "runId": "py-trace", "type": "TrialStarted"})
        selected = json.dumps({"schemaVersion": 1, "runId": "ts-trace", "type": "TrialStarted"})
        file = tmp_path / "selected.jsonl"
        file.write_text(
            f'{mixed}{excluded}\n{selected}\nnot json\n{{"type":"AttachmentAdded"}}\n',
            encoding="utf-8",
        )

        (found,) = read_runs([file], run_ids=["ts-trace"], attachments=["evalmany.log.v1"])
        assert [run.run_id for run in found.runs] == ["ts-trace"]
        assert len(found.runs[0].attachments) == 1
        assert [problem.reason for problem in found.problems] == [
            "TrialStarted has no time, caseId, trial",
            "invalid JSON",
            "schemaVersion undefined is not supported",
        ]
        (none,) = read_runs([file], run_ids=[], attachments=["evalmany.log.v1"])
        assert none.runs == []
        assert [problem.reason for problem in none.problems] == [
            "invalid JSON",
            "schemaVersion undefined is not supported",
        ]

    @asynctest
    async def test_groups_the_events_of_runs_whose_lines_alternate(self, tmp_path: Path) -> None:
        one_id, one = await record(tmp_path, "one")
        two_id, two = await record(tmp_path, "two")
        mixed = tmp_path / "mixed.txt"
        alternating = [
            line for pair in zip(file_lines(one), file_lines(two), strict=True) for line in pair
        ]
        mixed.write_text("\n".join(alternating) + "\n", encoding="utf-8")

        (found,) = read(mixed)

        assert found.problems == []
        assert [run.run_id for run in found.runs] == [one_id, two_id]
        assert [len(run.events) for run in found.runs] == [7, 7]

    @asynctest
    async def test_leaves_out_attachment_events_which_can_be_large(self, tmp_path: Path) -> None:
        async def task(case_id: str, ctx: Any) -> str:
            ctx.attach("raw", {"reply": "x" * 1000})
            return "right"

        definition, _ = scripted_eval({"a": ["pass"]}, task=task)
        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])
        file = tmp_path / f"scripted.{result.run_id}.jsonl"
        assert '"type":"AttachmentAdded"' in file.read_text("utf-8")

        (found,) = read(file)

        assert found.problems == []
        assert "AttachmentAdded" not in types_of(found)
        assert len(found.runs[0].events) == 6

    def test_leaves_an_attachment_out_without_a_check_of_its_fields(self, tmp_path: Path) -> None:
        attachment = {"schemaVersion": 1, "runId": "r1", "type": "AttachmentAdded"}
        file = write(
            tmp_path / "x.jsonl", *lines(event("RunStarted"), attachment, event("RunCompleted"))
        )

        (found,) = read(file)

        assert found.problems == []
        assert types_of(found) == ["RunStarted", "RunCompleted"]

    def test_keeps_an_event_of_a_type_that_it_does_not_know(self, tmp_path: Path) -> None:
        future = {"schemaVersion": 1, "runId": "r1", "type": "Future", "time": "t"}
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted"), future))

        (found,) = read(file)

        assert types_of(found) == ["RunStarted", "Future"]

    @pytest.mark.parametrize("kind", ["constructor", "__class__", "__proto__", "FutureEvent"])
    def test_leaves_alone_a_type_whose_name_is_an_attribute_of_every_object(
        self, tmp_path: Path, kind: str
    ) -> None:
        unknown = {"schemaVersion": 1, "type": kind, "runId": "r", "time": "t"}

        (found,) = read(write(tmp_path / "x.jsonl", *lines(unknown)))

        # No problem for the line: only the run has no start.
        assert reasons(found) == [(None, "run r has no RunStarted event")]

    def test_yields_the_files_one_at_a_time_in_the_order_of_their_paths(
        self, tmp_path: Path
    ) -> None:
        write(tmp_path / "b.jsonl", *lines(event("RunStarted", "b")))
        write(tmp_path / "a.jsonl", *lines(event("RunStarted", "a")))
        (tmp_path / "sub").mkdir()
        write(tmp_path / "sub" / "c.jsonl", *lines(event("RunStarted", "c")))

        found = list(read_runs([tmp_path]))

        assert [Path(item.file).name for item in found] == ["a.jsonl", "b.jsonl", "c.jsonl"]

    @asynctest
    async def test_takes_each_file_that_it_is_given_and_the_jsonl_files_under_a_directory(
        self, tmp_path: Path
    ) -> None:
        direct_id, direct = await record(tmp_path / "direct")
        nested_id, nested = await record(tmp_path / "nested" / "deeper")
        (tmp_path / "nested" / "notes.txt").write_text("not a result", encoding="utf-8")
        (tmp_path / "nested" / "results.json").write_text("{}", encoding="utf-8")
        (tmp_path / "nested" / "folder.jsonl").mkdir()

        found = read(direct, tmp_path / "nested")

        assert [item.file for item in found] == [str(direct), str(nested)]
        assert [run.run_id for item in found for run in item.runs] == [direct_id, nested_id]

    @asynctest
    async def test_reads_a_file_that_is_named_twice_once(self, tmp_path: Path) -> None:
        _, c = await record(tmp_path, "c")
        _, a = await record(tmp_path, "a")
        _, b = await record(tmp_path, "b")

        found = read(c, tmp_path, c)

        assert [item.file for item in found] == [str(a), str(b), str(c)]

    def test_takes_a_path_object_and_gives_the_file_as_text(self, tmp_path: Path) -> None:
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted")))

        (found,) = read(file)

        assert isinstance(found.file, str)
        assert found.file == str(file)

    def test_takes_a_tuple_of_texts(self, tmp_path: Path) -> None:
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted")))

        (found,) = list(read_runs((str(file),)))

        assert found.file == str(file)

    def test_skips_a_directory_whose_name_ends_in_jsonl(self, tmp_path: Path) -> None:
        (tmp_path / "folder.jsonl").mkdir()
        write(tmp_path / "folder.jsonl" / "inner.jsonl", *lines(event("RunStarted")))

        found = list(read_runs([tmp_path]))

        assert [Path(item.file).name for item in found] == ["inner.jsonl"]

    @asynctest
    async def test_reads_a_file_with_a_byte_order_mark_windows_line_ends_and_blank_lines(
        self, tmp_path: Path
    ) -> None:
        _, file = await record(tmp_path)
        windows = tmp_path / "windows.txt"
        text = file.read_text("utf-8").replace("\n", "\r\n\r\n   \r\n")
        windows.write_bytes(b"\xef\xbb\xbf" + text.encode("utf-8"))
        file.unlink()

        (found,) = read(windows)

        assert found.problems == []
        assert len(found.runs[0].events) == 7

    @asynctest
    async def test_says_that_a_run_is_not_complete_when_its_file_stops_before_run_completed(
        self, tmp_path: Path
    ) -> None:
        run_id, file = await record(tmp_path)
        stopped = tmp_path / "stopped.txt"
        # RunStarted, CaseStarted, TrialStarted, the `run` attachment and TrialCompleted. The reader
        # leaves out the attachment.
        stopped.write_text("\n".join(file_lines(file)[:5]) + "\n", encoding="utf-8")
        file.unlink()

        (found,) = read(stopped)

        assert found.problems == []
        assert [(run.run_id, run.complete) for run in found.runs] == [(run_id, False)]
        assert len(found.runs[0].events) == 4

    def test_does_nothing_until_it_is_asked_for_the_first_file(self, tmp_path: Path) -> None:
        iterator = read_runs([tmp_path / "missing"])

        with pytest.raises(FileNotFoundError):
            next(iterator)

    @asynctest
    async def test_reads_one_file_at_a_time_so_that_a_consumer_can_stop_early(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        await record(tmp_path, "a")
        await record(tmp_path, "b")
        opened: list[str] = []
        real_open = open

        def counting_open(file: Any, *args: Any, **kwargs: Any) -> Any:
            opened.append(Path(file).name.split(".")[0])
            return real_open(file, *args, **kwargs)

        monkeypatch.setattr("evalmany.core._jsonl.open", counting_open, raising=False)
        iterator = read_runs([tmp_path])

        first = next(iterator)

        assert Path(first.file).name.startswith("a.")
        assert opened == ["a"]

    def test_yields_nothing_for_no_path_and_for_a_directory_without_jsonl_files(
        self, tmp_path: Path
    ) -> None:
        assert list(read_runs([])) == []
        assert list(read_runs([tmp_path])) == []

    @pytest.mark.parametrize(
        ("paths", "shown"),
        [
            ("results", '"results"'),
            (None, "null"),
            ([""], '[""]'),
            ([3], "[3]"),
            ([b"results"], "[b'results']"),
            ({"results"}, "{'results'}"),
        ],
    )
    def test_rejects_paths_that_are_no_list_of_non_empty_strings_or_paths_when_it_is_called(
        self, paths: Any, shown: str
    ) -> None:
        # The call raises, not the iteration: no `next` here.
        with pytest.raises(TypeError) as raised:
            read_runs(paths)

        assert str(raised.value) == (
            f"read_runs: paths must be a list of non-empty strings or paths, got {shown}"
        )


def link(target: Path, name: Path, *, to_directory: bool = False) -> Path:
    """Make a symlink, or skip a local host that lacks the privilege. CI must exercise links."""
    try:
        name.symlink_to(target, target_is_directory=to_directory)
    except (OSError, NotImplementedError) as error:
        if os.environ.get("CI", "").lower() not in {"", "0", "false"}:
            raise
        pytest.skip(f"this host cannot make a symbolic link: {error}")
    return name


def complete_run(path: Path, run_id: str = "r1") -> Path:
    """A file with one run that started and completed."""
    return write(path, *lines(event("RunStarted", run_id), event("RunCompleted", run_id)))


@pytest.mark.skipif(sys.platform != "win32", reason="Windows case-alias regression")
def test_reads_a_file_once_through_mixed_case_windows_aliases(tmp_path: Path) -> None:
    file = complete_run(tmp_path / "MiXeD.jsonl")
    alias = tmp_path / "mixed.JSONL"
    if not alias.exists():
        pytest.skip("this volume is case-sensitive")
    assert file.samefile(alias), "the mixed-case path must name the same file"

    found = list(read_runs([alias, file]))

    assert [item.file for item in found] == [str(file)]
    assert [run.run_id for run in found[0].runs] == ["r1"]
    assert found[0].problems == []


def test_a_symlink_capability_failure_fails_ci(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    failure = PermissionError("symlink privilege unavailable")

    def denied(self: Path, target: Path, *, target_is_directory: bool = False) -> None:
        raise failure

    monkeypatch.setattr(Path, "symlink_to", denied)
    monkeypatch.setenv("CI", "true")
    with pytest.raises((PermissionError, pytest.skip.Exception)) as raised:
        link(tmp_path / "target", tmp_path / "alias")
    assert raised.value is failure


class TestTheFilesOfAFolder:
    """Which files `read_runs` reads, once each, and in which order: the same as `readRuns`."""

    def test_reads_a_symbolic_link_to_a_file_that_is_outside_the_folder(
        self, tmp_path: Path
    ) -> None:
        (tmp_path / "elsewhere").mkdir()
        (tmp_path / "results").mkdir()
        target = complete_run(tmp_path / "elsewhere" / "run.jsonl")
        latest = link(target, tmp_path / "results" / "latest.jsonl")

        found = list(read_runs([tmp_path / "results"]))

        assert [item.file for item in found] == [str(latest)]
        assert [(run.run_id, run.complete) for run in found[0].runs] == [("r1", True)]
        assert found[0].problems == []

    def test_reads_a_symbolic_link_that_it_is_given_as_the_file(self, tmp_path: Path) -> None:
        latest = link(complete_run(tmp_path / "run.jsonl"), tmp_path / "latest.txt")

        (found,) = read(latest)

        assert found.file == str(latest)
        assert [run.run_id for run in found.runs] == ["r1"]

    @pytest.mark.parametrize(
        ("real", "other", "kept"),
        [
            ("b-real.jsonl", "a-link.jsonl", "a-link.jsonl"),
            ("a-real.jsonl", "b-link.jsonl", "a-real.jsonl"),
        ],
        ids=["the link comes first", "the file comes first"],
    )
    def test_reads_a_file_once_when_a_link_is_another_name_for_it(
        self, tmp_path: Path, real: str, other: str, kept: str
    ) -> None:
        link(complete_run(tmp_path / real), tmp_path / other)

        found = list(read_runs([tmp_path]))

        # The first path in the order of the paths stays, and the repeat is no problem.
        assert [Path(item.file).name for item in found] == [kept]
        assert [reasons(item) for item in found] == [[]]

    def test_keeps_the_first_name_in_the_order_of_the_paths_and_not_in_the_order_given(
        self, tmp_path: Path
    ) -> None:
        real = complete_run(tmp_path / "b-real.jsonl")
        other = link(real, tmp_path / "a-link.jsonl")

        found = read(real, other)

        assert [Path(item.file).name for item in found] == ["a-link.jsonl"]

    def test_does_not_follow_a_symbolic_link_to_a_directory(self, tmp_path: Path) -> None:
        (tmp_path / "other").mkdir()
        (tmp_path / "results").mkdir()
        complete_run(tmp_path / "other" / "x.jsonl", "far")
        link(tmp_path / "other", tmp_path / "results" / "dirlink", to_directory=True)
        complete_run(tmp_path / "results" / "own.jsonl", "near")

        found = list(read_runs([tmp_path / "results"]))

        assert [Path(item.file).name for item in found] == ["own.jsonl"]

    def test_reports_a_symbolic_link_that_points_nowhere_and_goes_on(self, tmp_path: Path) -> None:
        link(tmp_path / "missing.jsonl", tmp_path / "a-broken.jsonl")
        complete_run(tmp_path / "b.jsonl")

        broken, good = list(read_runs([tmp_path]))

        assert Path(broken.file).name == "a-broken.jsonl"
        assert broken.runs == []
        assert [p.reason.startswith("cannot read the file (") for p in broken.problems] == [True]
        assert [run.run_id for run in good.runs] == ["r1"]

    def test_reads_a_file_once_under_two_spellings_of_its_path(self, tmp_path: Path) -> None:
        (tmp_path / "sub").mkdir()
        file = complete_run(tmp_path / "a.jsonl")

        found = read(file, tmp_path / "sub" / ".." / "a.jsonl")

        assert [item.file for item in found] == [str(file)]

    def test_orders_the_files_by_utf16_code_units_as_javascript_does(self, tmp_path: Path) -> None:
        # U+1F600 is the pair U+D83D U+DE00 in UTF-16, so it comes before U+FF01. By code point it
        # would come after it.
        for name in ("\uff01", "😀", "a"):
            complete_run(tmp_path / f"{name}.jsonl", f"run-{name}")

        found = list(read_runs([tmp_path]))

        assert [Path(item.file).name for item in found] == ["a.jsonl", "😀.jsonl", "\uff01.jsonl"]

    def test_takes_a_run_that_two_files_hold_from_the_first_file_in_that_order(
        self, tmp_path: Path
    ) -> None:
        complete_run(tmp_path / "😀.jsonl")
        write(tmp_path / "\uff01.jsonl", *lines(event("RunStarted")))

        first, second = list(read_runs([tmp_path]))

        assert (Path(first.file).name, [run.complete for run in first.runs]) == ("😀.jsonl", [True])
        assert second.runs == []
        assert reasons(second) == [(None, f"run r1 is also in {first.file}")]


def line_with_a_duration(digits: str) -> str:
    """The line of a `TrialCompleted` event whose `durationMs` is the integer of these digits."""
    return json.dumps(event("TrialCompleted", durationMs=0)).replace(
        '"durationMs": 0', f'"durationMs": {digits}'
    )


def duration_read_from(tmp_path: Path, digits: str) -> float:
    """What `read_runs` makes of an integer on a line: the `durationMs` of the event it keeps."""
    text = [json.dumps(event("RunStarted")), line_with_a_duration(digits)]
    text.append(json.dumps(event("RunCompleted")))
    (found,) = read(write(tmp_path / "x.jsonl", "".join(f"{line}\n" for line in text)))
    assert found.problems == []
    assert types_of(found) == ["RunStarted", "TrialCompleted", "RunCompleted"]
    duration = found.runs[0].events[1].get("durationMs")
    assert isinstance(duration, int | float)
    return duration


class TestAnIntegerOnALine:
    """`readRuns` gets every number from `JSON.parse`, which makes a double of it."""

    @pytest.mark.parametrize(
        ("digits", "number"),
        [
            ("1" + "0" * 4300, math.inf),
            ("-1" + "0" * 4300, -math.inf),
            ("9" * 5000, math.inf),
            ("1" + "0" * 400, math.inf),
            ("1" + "0" * 308, int(1e308)),
        ],
        ids=["4301 digits", "negative 4301 digits", "5000 digits", "401 digits", "309 digits"],
    )
    def test_beyond_the_doubles_is_infinity_and_the_event_is_kept(
        self, tmp_path: Path, digits: str, number: float
    ) -> None:
        assert duration_read_from(tmp_path, digits) == number

    @pytest.mark.parametrize(
        ("digits", "number"),
        [
            ("123", 123),
            ("1234567890123456", 1234567890123456),
            ("9007199254740993", 9007199254740992),
            ("-9007199254740993", -9007199254740992),
            ("12345678901234567890", 12345678901234567168),
        ],
    )
    def test_of_16_digits_or_more_is_the_double_that_javascript_reads(
        self, tmp_path: Path, digits: str, number: int
    ) -> None:
        value = duration_read_from(tmp_path, digits)

        assert value == number
        assert isinstance(value, int)

    def test_that_is_a_schema_version_beyond_the_doubles_is_not_supported(
        self, tmp_path: Path
    ) -> None:
        text = json.dumps(event("RunStarted")).replace(
            '"schemaVersion": 1', '"schemaVersion": 1' + "0" * 4300
        )

        (found,) = read(write(tmp_path / "x.jsonl", text + "\n"))

        assert reasons(found) == [(1, "schemaVersion Infinity is not supported")]

    def test_leaves_digits_in_a_string_and_the_digits_of_a_float_as_they_are(
        self, tmp_path: Path
    ) -> None:
        text = json.dumps(event("TrialCompleted", caseId="12345678901234567890", durationMs=0))
        text = text.replace('"durationMs": 0', '"durationMs": 0.30000000000000004')
        lines_of_run = f"{json.dumps(event('RunStarted'))}\n{text}\n"

        (found,) = read(write(tmp_path / "x.jsonl", lines_of_run))

        trial = found.runs[0].events[1]
        assert (trial.get("caseId"), trial.get("durationMs")) == (
            "12345678901234567890",
            0.30000000000000004,
        )


class TestAttachments:
    """`read_runs(paths, attachments=[...])` keeps the requested attachment events."""

    @staticmethod
    def attached(
        name: str, trial: int = 1, value: Any = None, run_id: str = "r1"
    ) -> dict[str, Any]:
        return event("AttachmentAdded", run_id, caseId="c", trial=trial, name=name, value=value)

    def test_keeps_the_attachments_that_it_is_asked_for_as_parsed_and_in_file_order(
        self, tmp_path: Path
    ) -> None:
        raw = self.attached("raw", 1, {"reply": "a"})
        run = self.attached("run", 1, {"input": "x", "output": "y"})
        other = self.attached("other", 2)
        again = self.attached("raw", 2, "b")
        events = [event("RunStarted"), raw, run, other, again, event("RunCompleted")]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        (found,) = list(read_runs([file], attachments=["raw", "run"]))

        assert found.problems == []
        assert found.runs[0].attachments == [raw, run, again]
        assert types_of(found) == ["RunStarted", "RunCompleted"]
        assert found.runs[0].complete is True

    @pytest.mark.parametrize(
        "option", [{}, {"attachments": None}, {"attachments": []}, {"attachments": ()}]
    )
    def test_keeps_no_attachment_unless_it_is_asked_for(
        self, tmp_path: Path, option: dict[str, Any]
    ) -> None:
        events = [event("RunStarted"), self.attached("run"), event("RunCompleted")]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        (found,) = list(read_runs([file], **option))

        assert found.runs[0].attachments == []

    def test_keeps_nothing_for_a_name_that_no_attachment_has(self, tmp_path: Path) -> None:
        events = [event("RunStarted"), self.attached("run"), event("RunCompleted")]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        (found,) = list(read_runs([file], attachments=["Run", "ru", ""]))

        assert found.runs[0].attachments == []

    def test_gives_each_run_its_own_attachments_also_when_the_lines_of_two_runs_alternate(
        self, tmp_path: Path
    ) -> None:
        one, two = self.attached("run", 1, "one", "a"), self.attached("run", 1, "two", "b")
        events = [event("RunStarted", "a"), event("RunStarted", "b"), two, one]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        (found,) = list(read_runs([file], attachments=["run"]))

        assert [(run.run_id, run.attachments) for run in found.runs] == [("a", [one]), ("b", [two])]

    def test_leaves_out_an_attachment_before_the_start_of_its_run_without_a_problem(
        self, tmp_path: Path
    ) -> None:
        events = [self.attached("run"), event("RunStarted"), event("RunCompleted")]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        (found,) = list(read_runs([file], attachments=["run"]))

        assert found.problems == []
        assert found.runs[0].attachments == []

    def test_leaves_out_an_attachment_after_the_end_of_its_run_without_a_problem(
        self, tmp_path: Path
    ) -> None:
        events = [event("RunStarted"), event("RunCompleted"), self.attached("run")]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        (found,) = list(read_runs([file], attachments=["run"]))

        assert found.problems == []
        assert found.runs[0].attachments == []
        assert found.runs[0].complete is True

    def test_never_starts_a_run_from_an_attachment(self, tmp_path: Path) -> None:
        file = write(tmp_path / "x.jsonl", *lines(self.attached("run")))

        (found,) = list(read_runs([file], attachments=["run"]))

        assert found.runs == []
        assert found.problems == []

    def test_never_marks_a_run_complete_from_an_attachment(self, tmp_path: Path) -> None:
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted"), self.attached("run")))

        (found,) = list(read_runs([file], attachments=["run"]))

        assert found.runs[0].complete is False
        assert len(found.runs[0].attachments) == 1

    def test_drops_the_attachments_of_a_run_that_an_earlier_file_has_with_the_run(
        self, tmp_path: Path
    ) -> None:
        events = [event("RunStarted"), self.attached("run"), event("RunCompleted")]
        first = write(tmp_path / "a.jsonl", *lines(*events))
        second = write(tmp_path / "b.jsonl", *lines(*events))

        found_first, found_second = list(read_runs([first, second], attachments=["run"]))

        assert len(found_first.runs[0].attachments) == 1
        assert found_second.runs == []
        assert reasons(found_second) == [(None, f"run r1 is also in {first}")]

    def test_drops_the_attachments_of_a_run_that_has_no_start_with_the_run(
        self, tmp_path: Path
    ) -> None:
        events = [event("CaseStarted"), self.attached("run")]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        (found,) = list(read_runs([file], attachments=["run"]))

        assert found.runs == []
        assert reasons(found) == [(None, "run r1 has no RunStarted event")]

    @pytest.mark.parametrize("fields", [{}, {"name": ["run"]}, {"name": {"run": 1}}, {"name": 1}])
    def test_leaves_out_an_attachment_whose_name_is_not_a_string_without_failing(
        self, tmp_path: Path, fields: dict[str, Any]
    ) -> None:
        odd = {"schemaVersion": 1, "runId": "r1", "type": "AttachmentAdded", **fields}
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted"), odd))

        (found,) = list(read_runs([file], attachments=["run", "1"]))

        assert found.problems == []
        assert found.runs[0].attachments == []

    def test_keeps_an_attachment_without_a_check_of_its_other_fields(self, tmp_path: Path) -> None:
        bare = {"schemaVersion": 1, "runId": "r1", "type": "AttachmentAdded", "name": "run"}
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted"), bare))

        (found,) = list(read_runs([file], attachments=["run"]))

        assert found.problems == []
        assert found.runs[0].attachments == [bare]

    def test_reports_the_same_problems_for_an_attachment_line_with_the_option_and_without(
        self, tmp_path: Path
    ) -> None:
        wrong_version = {**self.attached("run"), "schemaVersion": 2}
        no_run_id = {**self.attached("run"), "runId": ""}
        too_deep = self.attached("run", value=nested(500, "arrays"))
        file = write(
            tmp_path / "x.jsonl",
            *lines(event("RunStarted"), wrong_version, no_run_id, too_deep),
            '{"type": "AttachmentAdded", "name": "run"\n',
            *lines(event("RunCompleted")),
        )

        (without,) = read(file)
        (with_option,) = list(read_runs([file], attachments=["run"]))

        assert reasons(without) == [
            (2, "schemaVersion 2 is not supported"),
            (3, "no run id"),
            (4, LINE_TOO_DEEP),
            (5, "invalid JSON"),
        ]
        assert reasons(with_option) == reasons(without)
        assert with_option.runs[0].attachments == []

    @asynctest
    async def test_keeps_the_attachments_that_a_run_wrote_in_the_order_that_it_wrote_them(
        self, tmp_path: Path
    ) -> None:
        async def task(case_id: str, ctx: Any) -> str:
            ctx.attach("raw", {"reply": "x" * 1000})
            return "right"

        definition, _ = scripted_eval({"a": ["pass"]}, task=task)
        result = await run_eval(definition, reporters=[jsonl_file(dir=tmp_path)])
        file = tmp_path / f"scripted.{result.run_id}.jsonl"

        (found,) = list(read_runs([file], attachments=["run", "raw"]))

        (run,) = found.runs
        assert [
            (item["name"], item.get("caseId"), item.get("trial")) for item in run.attachments
        ] == [
            ("raw", "a", 1),
            ("run", "a", 1),
        ]
        assert run.attachments[0].get("value") == {"reply": "x" * 1000}
        assert run.attachments[1].get("value") == {"input": "a", "output": "right"}
        assert len(run.events) == 6

    @pytest.mark.parametrize(
        ("attachments", "shown"),
        [
            ("run", '"run"'),
            ([1], "[1]"),
            ([None], "[null]"),
            (["run", ["run"]], '["run",["run"]]'),
            ({"run"}, "{'run'}"),
            (5, "5"),
        ],
    )
    def test_rejects_attachments_that_are_no_list_of_strings_when_it_is_called(
        self, tmp_path: Path, attachments: Any, shown: str
    ) -> None:
        # The call raises, not the iteration: no `next` here.
        with pytest.raises(TypeError) as raised:
            read_runs([tmp_path], attachments=attachments)

        assert str(raised.value) == f"read_runs: attachments must be a list of strings, got {shown}"

    @pytest.mark.parametrize("run_ids", ["run", [1], [""], ["run", 5]])
    def test_rejects_invalid_run_ids_when_called(self, tmp_path: Path, run_ids: Any) -> None:
        with pytest.raises(TypeError, match="run_ids must be a list of non-empty strings"):
            read_runs([tmp_path], run_ids=run_ids)


class TestProblems:
    @asynctest
    async def test_lists_each_line_that_is_not_an_event_of_this_schema_version(
        self, tmp_path: Path
    ) -> None:
        run_id, file = await record(tmp_path)
        started, *rest = file_lines(file)
        mixed = tmp_path / "mixed.txt"
        mixed.write_text(
            "\n".join(
                [
                    started,
                    "not json",
                    '{"hello":"world"}',
                    "[1,2]",
                    '{"schemaVersion":2,"type":"RunStarted","runId":"future"}',
                    '{"schemaVersion":"1","type":"RunStarted","runId":"text"}',
                    '{"schemaVersion":1,"type":"RunStarted"}',
                    '{"schemaVersion":1,"type":"RunStarted","runId":""}',
                    *rest,
                ]
            ),
            encoding="utf-8",
        )
        file.unlink()

        (found,) = read(mixed)

        assert reasons(found) == [
            (2, "invalid JSON"),
            (3, "not an evalmany event"),
            (4, "not an evalmany event"),
            (5, "schemaVersion 2 is not supported"),
            (6, 'schemaVersion "1" is not supported'),
            (7, "no run id"),
            (8, "no run id"),
        ]
        assert [(run.run_id, run.complete) for run in found.runs] == [(run_id, True)]
        assert len(found.runs[0].events) == 7

    def test_names_the_required_fields_that_an_event_lacks(self, tmp_path: Path) -> None:
        broken = event("RunStarted")
        del broken["policy"]
        broken["labels"] = None
        file = write(tmp_path / "x.jsonl", *lines(broken))

        (found,) = read(file)

        assert reasons(found) == [(1, "RunStarted has no policy, labels")]
        assert found.runs == []

    @pytest.mark.parametrize(
        ("version", "text"),
        [
            (2, "schemaVersion 2 is not supported"),
            (None, "schemaVersion null is not supported"),
            ("1", 'schemaVersion "1" is not supported'),
            (True, "schemaVersion true is not supported"),
            ([1], "schemaVersion [1] is not supported"),
        ],
    )
    def test_refuses_a_schema_version_that_is_not_1(
        self, tmp_path: Path, version: Any, text: str
    ) -> None:
        file = write(
            tmp_path / "x.jsonl", *lines({**event("RunStarted"), "schemaVersion": version})
        )

        (found,) = read(file)

        assert reasons(found) == [(1, text)]

    def test_says_undefined_for_a_schema_version_that_is_missing_as_typescript_does(
        self, tmp_path: Path
    ) -> None:
        no_version = event("RunStarted")
        del no_version["schemaVersion"]

        (found,) = read(write(tmp_path / "x.jsonl", *lines(no_version)))

        assert reasons(found) == [(1, "schemaVersion undefined is not supported")]

    def test_takes_a_schema_version_that_is_the_float_1_as_javascript_does(
        self, tmp_path: Path
    ) -> None:
        text = json.dumps(event("RunStarted")).replace('"schemaVersion": 1', '"schemaVersion": 1.0')

        (found,) = read(write(tmp_path / "x.jsonl", text + "\n"))

        assert found.problems == []
        assert len(found.runs) == 1

    @pytest.mark.parametrize("constant", ["NaN", "Infinity", "-Infinity"])
    def test_refuses_the_constants_that_json_has_not(self, tmp_path: Path, constant: str) -> None:
        text = json.dumps(event("RunStarted")).replace('"size": 1', f'"size": {constant}')

        (found,) = read(write(tmp_path / "x.jsonl", text + "\n"))

        assert reasons(found) == [(1, CUT_OFF)]

    @asynctest
    async def test_says_that_the_last_line_may_be_cut_off_and_says_it_for_the_last_line_only(
        self, tmp_path: Path
    ) -> None:
        run_id, file = await record(tmp_path)
        all_lines = file_lines(file)
        cut = tmp_path / "cut.txt"
        # Line 3 is cut off too, but it is not the last line.
        cut.write_text(
            "\n".join(
                [*all_lines[:2], all_lines[2][:20], *all_lines[3:6], all_lines[6][:25], "", " "]
            )
            + "\n",
            encoding="utf-8",
        )
        file.unlink()

        (found,) = read(cut)

        assert reasons(found) == [(3, "invalid JSON"), (7, CUT_OFF)]
        assert [(run.run_id, run.complete) for run in found.runs] == [(run_id, False)]

    def test_gives_the_hint_about_a_cut_line_only_to_the_last_line(self, tmp_path: Path) -> None:
        file = write(tmp_path / "x.jsonl", "garbage\n", *lines(event("RunStarted")), "{\n")

        (found,) = read(file)

        assert reasons(found) == [(1, "invalid JSON"), (3, CUT_OFF)]

    def test_does_not_give_the_hint_when_the_last_line_has_another_problem(
        self, tmp_path: Path
    ) -> None:
        file = write(tmp_path / "x.jsonl", "[]\n")

        (found,) = read(file)

        assert reasons(found) == [(1, "not an evalmany event")]

    def test_leaves_out_a_second_run_started_and_every_event_after_run_completed(
        self, tmp_path: Path
    ) -> None:
        file = write(
            tmp_path / "x.jsonl",
            *lines(
                event("RunStarted"),
                event("RunStarted"),
                event("RunCompleted"),
                event("CaseStarted"),
            ),
        )

        (found,) = read(file)

        assert reasons(found) == [
            (2, "RunStarted is not the first event of run r1"),
            (4, "an event after RunCompleted of run r1"),
        ]
        assert types_of(found) == ["RunStarted", "RunCompleted"]

    @asynctest
    async def test_leaves_out_the_events_after_run_completed_as_in_a_file_that_holds_its_run_twice(
        self, tmp_path: Path
    ) -> None:
        run_id, file = await record(tmp_path)
        first = file_lines(file)
        file.write_text(file.read_text("utf-8") * 2, encoding="utf-8")

        (found,) = read(file)

        # Every line of the second copy is a problem, except the attachment: the reader leaves
        # attachments out.
        second = range(len(first) + 1, 2 * len(first) + 1)
        assert reasons(found) == [
            (line, f"an event after RunCompleted of run {run_id}")
            for line in second
            if '"type":"AttachmentAdded"' not in first[line - len(first) - 1]
        ]
        assert [(run.run_id, run.complete) for run in found.runs] == [(run_id, True)]
        assert len(found.runs[0].events) == 7

    def test_numbers_the_lines_with_the_blank_lines_in_them(self, tmp_path: Path) -> None:
        file = write(tmp_path / "x.jsonl", "\n\n", "nope\n", "   \n", *lines(event("RunStarted")))

        (found,) = read(file)

        assert reasons(found) == [(3, "invalid JSON")]

    def test_reads_a_line_separator_inside_a_string_as_part_of_the_line(
        self, tmp_path: Path
    ) -> None:
        # U+2028 and U+2029 are line ends for `str.splitlines`, not for JSON Lines.
        text = json.dumps(event("RunStarted", evalName="a\u2028b\u2029c"), ensure_ascii=False)

        (found,) = read(write(tmp_path / "x.jsonl", text + "\n"))

        assert found.problems == []
        assert first_event(found).get("evalName") == "a\u2028b\u2029c"

    def test_replaces_a_byte_that_is_not_utf_8_and_goes_on(self, tmp_path: Path) -> None:
        raw = json.dumps(event("RunStarted", evalName="x")).encode().replace(b'"x"', b'"a\xffb"')
        file = tmp_path / "x.jsonl"
        file.write_bytes(raw + b"\n")

        (found,) = read(file)

        assert found.problems == []
        assert first_event(found).get("evalName") == "a\ufffdb"

    def test_reports_a_file_that_the_file_system_refuses_and_goes_on(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        refused = write(tmp_path / "a.jsonl", *lines(event("RunStarted", "a")))
        fine = write(tmp_path / "b.jsonl", *lines(event("RunStarted", "b")))
        real_open = open

        def refusing_open(file: Any, *args: Any, **kwargs: Any) -> Any:
            if str(file) == str(refused):
                raise PermissionError(13, "Permission denied", str(file))
            return real_open(file, *args, **kwargs)

        monkeypatch.setattr("evalmany.core._jsonl.open", refusing_open, raising=False)

        first, second = read(refused, fine)

        assert first.runs == []
        assert first.problems == [ReadProblem(reason=first.problems[0].reason)]
        assert first.problems[0].reason.startswith("cannot read the file (")
        assert "Permission denied" in first.problems[0].reason
        assert [run.run_id for run in second.runs] == ["b"]

    def test_reports_an_empty_file_and_a_file_with_blank_lines_only(self, tmp_path: Path) -> None:
        write(tmp_path / "a.jsonl", "")
        write(tmp_path / "b.jsonl", "\n  \r\n\n")

        found = read_runs([tmp_path])

        assert [(Path(item.file).name, item.runs, item.problems) for item in found] == [
            ("a.jsonl", [], [ReadProblem("the file is empty")]),
            ("b.jsonl", [], [ReadProblem("the file is empty")]),
        ]

    @asynctest
    async def test_takes_a_run_from_the_first_file_that_has_it(self, tmp_path: Path) -> None:
        run_id, file = await record(tmp_path / "x", "a")
        copy = tmp_path / "y" / "b.jsonl"
        copy.parent.mkdir()
        copy.write_bytes(file.read_bytes())

        first, second = read(tmp_path)

        assert [run.run_id for run in first.runs] == [run_id]
        assert second == FileRuns(str(copy), [], [ReadProblem(f"run {run_id} is also in {file}")])

    @asynctest
    async def test_keeps_the_runs_of_a_file_that_a_copy_only_partly_repeats(
        self, tmp_path: Path
    ) -> None:
        one_id, one = await record(tmp_path, "a")
        two_id, two = await record(tmp_path, "b")
        mixed = tmp_path / "c.jsonl"
        mixed.write_text("\n".join([*file_lines(one), *file_lines(two)]) + "\n", encoding="utf-8")
        two.unlink()

        _, found = read(tmp_path)

        assert [run.run_id for run in found.runs] == [two_id]
        assert found.problems == [ReadProblem(f"run {one_id} is also in {one}")]

    def test_reports_a_run_that_does_not_start_with_run_started(self, tmp_path: Path) -> None:
        file = write(tmp_path / "x.jsonl", *lines(event("CaseStarted"), event("RunCompleted")))

        (found,) = read(file)

        assert found.runs == []
        assert reasons(found) == [(None, "run r1 has no RunStarted event")]

    @asynctest
    async def test_leaves_out_a_run_that_has_no_run_started_and_keeps_the_others_of_the_file(
        self, tmp_path: Path
    ) -> None:
        orphan_id, orphan = await record(tmp_path, "orphan")
        whole_id, whole = await record(tmp_path, "whole")
        mixed = tmp_path / "mixed.txt"
        mixed.write_text(
            "\n".join([*file_lines(orphan)[1:], *file_lines(whole)]) + "\n", encoding="utf-8"
        )
        orphan.unlink()
        whole.unlink()

        (found,) = read(mixed)

        assert reasons(found) == [(None, f"run {orphan_id} has no RunStarted event")]
        assert [run.run_id for run in found.runs] == [whole_id]


class TestTheDepthOfALine:
    """The reader counts the levels of a line before it parses it, as `readRuns` does."""

    def test_takes_a_line_with_500_levels_and_reports_a_line_with_501(self, tmp_path: Path) -> None:
        # The event is the first level, so `data` has 499 levels in the line that fits.
        fits = event("CheckCompleted", data=nested(499, "arrays"))
        too_deep = event("CheckCompleted", data=nested(500, "objects"))
        file = write(
            tmp_path / "x.jsonl",
            *lines(event("RunStarted"), fits, too_deep, event("RunCompleted")),
        )

        (found,) = read(file)

        assert reasons(found) == [(3, LINE_TOO_DEEP)]
        assert types_of(found) == ["RunStarted", "CheckCompleted", "RunCompleted"]

    def test_says_nested_deeper_than_500_levels(self) -> None:
        assert LINE_TOO_DEEP == "invalid JSON: nested deeper than 500 levels"

    def test_does_not_parse_a_line_that_is_too_deep(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        # The `json` module of Python 3.11 fails at about 1000 levels, and the answer must not
        # depend on it: not even valid JSON, 100 000 levels.
        def refuse(*arguments: Any, **keywords: Any) -> Any:
            raise AssertionError("the reader parsed a line that is too deep")

        file = write(tmp_path / "x.jsonl", "[" * 100_000 + "\n")
        monkeypatch.setattr(json, "loads", refuse)

        (found,) = read(file)

        assert reasons(found) == [(1, LINE_TOO_DEEP)]

    def test_does_not_give_the_hint_about_a_cut_line_to_a_line_that_is_too_deep(
        self, tmp_path: Path
    ) -> None:
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted")), "[" * 600 + "\n")

        (found,) = read(file)

        assert reasons(found) == [(2, LINE_TOO_DEEP)]

    def test_does_not_count_a_bracket_or_a_brace_in_a_string(self, tmp_path: Path) -> None:
        note = 'say "' + "[{" * 1000 + '" now'
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted", labels={"note": note})))

        (found,) = read(file)

        assert found.problems == []
        assert types_of(found) == ["RunStarted"]


class TestRequiredFieldsOfARun:
    @asynctest
    async def test_reports_each_line_that_lacks_a_field_that_the_schema_requires(
        self, tmp_path: Path
    ) -> None:
        _, file = await record(tmp_path)
        written = [json.loads(text) for text in file_lines(file)]
        # The reader leaves attachments out, so the file of this test has none.
        events = [item for item in written if item["type"] != "AttachmentAdded"]
        assert [item["type"] for item in events] == ALL_KINDS
        checked = 0

        for index, item in enumerate(events):
            for field in REQUIRED_FIELDS[item["type"]]:
                broken = {key: value for key, value in item.items() if key != field}
                path = tmp_path / f"{item['type']}-{field}.txt"
                changed = [broken if i == index else other for i, other in enumerate(events)]
                write(path, *lines(*changed))

                (found,) = read(path)

                assert (index + 1, f"{item['type']} has no {field}") in reasons(found), (
                    f"{item['type']} without {field}"
                )
                checked += 1

        assert checked == sum(len(fields) for fields in REQUIRED_FIELDS.values())

    @asynctest
    async def test_leaves_out_the_run_when_its_run_started_lacks_a_field(
        self, tmp_path: Path
    ) -> None:
        run_id, file = await record(tmp_path)
        started, *rest = [json.loads(text) for text in file_lines(file)]
        del started["labels"]
        write(file, *lines(started, *rest))

        (found,) = read(file)

        assert found.runs == []
        assert reasons(found)[:2] == [
            (1, "RunStarted has no labels"),
            (None, f"run {run_id} has no RunStarted event"),
        ]

    def test_counts_null_as_lacking_and_lists_every_field_that_is_lacking(
        self, tmp_path: Path
    ) -> None:
        partial = event("RunStarted", labels=None)
        del partial["policy"]

        (found,) = read(write(tmp_path / "x.jsonl", *lines(partial)))

        assert reasons(found)[0] == (1, "RunStarted has no policy, labels")

    def test_keeps_a_field_whose_value_is_false_zero_or_empty(self, tmp_path: Path) -> None:
        started = event("RunStarted", labels={})
        completed = event("RunCompleted", summary={})

        (found,) = read(write(tmp_path / "x.jsonl", *lines(started, completed)))

        assert found.problems == []
        assert [(run.run_id, run.complete) for run in found.runs] == [("r1", True)]


class TestCheck:
    """`check` is the option of `readRuns` that lets the caller refuse an event."""

    def test_leaves_out_an_event_that_it_rejects_and_reports_its_reason_with_its_line(
        self, tmp_path: Path
    ) -> None:
        events = [
            event("RunStarted"),
            event("CaseCompleted", caseId="bad"),
            event("CaseCompleted", caseId="good"),
            event("RunCompleted"),
        ]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        def check(item: Any) -> str | None:
            return "case is bad" if item.get("caseId") == "bad" else None

        (found,) = read_runs([file], check=check)

        assert reasons(found) == [(2, "case is bad")]
        assert [item.get("caseId") for item in found.runs[0].events] == [None, "good", None]

    def test_gets_each_event_but_attachments_after_the_checks_of_the_reader(
        self, tmp_path: Path
    ) -> None:
        kept = event("TrialStarted")
        attachment = {**event("TrialStarted"), "type": "AttachmentAdded", "name": "n", "value": 1}
        lacking = {**event("TrialStarted"), "caseId": None}
        file = write(
            tmp_path / "x.jsonl",
            *lines(event("RunStarted"), attachment, lacking, kept, event("RunStarted", "other")),
            "not json\n",
        )
        seen: list[str] = []

        def check(item: Any) -> None:
            seen.append(f"{item['runId']}:{item['type']}")

        next(read_runs([file], run_ids=["r1"], check=check))

        assert seen == ["r1:RunStarted", "r1:TrialStarted"]

    def test_makes_a_run_that_lost_its_run_started_a_run_without_a_start(
        self, tmp_path: Path
    ) -> None:
        events = [event("RunStarted"), event("TrialStarted"), event("RunCompleted")]
        file = write(tmp_path / "x.jsonl", *lines(*events))

        def check(item: Any) -> str | None:
            return "no start" if item["type"] == "RunStarted" else None

        (found,) = read_runs([file], check=check)

        assert found.runs == []
        assert reasons(found) == [
            (1, "no start"),
            (None, "run r1 has no RunStarted event"),
        ]

    def test_keeps_the_events_when_check_returns_none(self, tmp_path: Path) -> None:
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted"), event("RunCompleted")))

        (found,) = read_runs([file], check=lambda _: None)

        assert found.problems == []
        assert [run.complete for run in found.runs] == [True]

    @pytest.mark.parametrize("reason", [False, True, 0, 1, {}])
    def test_refuses_a_reason_that_is_not_a_string_or_none(
        self, tmp_path: Path, reason: Any
    ) -> None:
        file = write(tmp_path / "x.jsonl", *lines(event("RunStarted"), event("RunCompleted")))

        with pytest.raises(TypeError, match="check must return a reason string or None"):
            list(read_runs([file], check=lambda _: reason))

    @pytest.mark.parametrize("check", ["no", 1, [], {}])
    def test_rejects_a_check_that_is_no_function_when_it_is_called(
        self, tmp_path: Path, check: Any
    ) -> None:
        with pytest.raises(TypeError, match=r"read_runs: check must be a function, got "):
            read_runs([tmp_path], check=check)


class TestTheSample:
    def test_reads_the_sample_that_both_languages_share_without_a_problem(self) -> None:
        sample = SPEC / "fixtures" / "python-run.jsonl"

        (found,) = list(read_runs([sample]))

        assert found.problems == []
        (run,) = found.runs
        assert run.complete
        # The sample has an `AttachmentAdded` event, and the reader leaves it out.
        assert "AttachmentAdded" in sample.read_text("utf-8")
        assert "AttachmentAdded" not in {item["type"] for item in run.events}
        assert run.events[0]["type"] == "RunStarted"
        assert run.events[-1]["type"] == "RunCompleted"
