"""Tests of `junit_file`. They mirror `packages/core/test/junit*.test.ts`.

The events and the XML of `spec/fixtures/junit/` are shared with the TypeScript tests: both
reporters write the same bytes for the same events.
"""

from __future__ import annotations

import asyncio
import builtins
import json
import os
import re
import xml.etree.ElementTree as ElementTree
from collections.abc import Callable
from functools import cache
from pathlib import Path
from typing import Any

import pytest

from python.core.tests.support import SPEC, asynctest, scripted_eval
from trialkit.core import junit_file, rate, run_eval
from trialkit.core._junit import _identity

FIXTURES = SPEC / "fixtures" / "junit"
INVENTORY = FIXTURES.parent / "reporter-fixtures.json"
NAMES: list[str] = json.loads(INVENTORY.read_text("utf-8"))["junit"]
Render = Callable[[str], bytes]


def events_of(name: str) -> list[dict[str, Any]]:
    text = (FIXTURES / f"{name}.events.jsonl").read_text("utf-8")
    return [json.loads(line) for line in text.split("\n") if line]


def written(path: Path, events: list[dict[str, Any]]) -> bytes:
    """What the reporter writes to `path` for the events: the reporter gets them in order."""
    reporter = junit_file(path=path)
    for event in events:
        reporter.on_event(event)  # type: ignore[arg-type]
    return path.read_bytes()


@pytest.fixture(scope="module")
def rendered(tmp_path_factory: pytest.TempPathFactory) -> Render:
    folder = tmp_path_factory.mktemp("junit-fixtures")

    @cache
    def render(name: str) -> bytes:
        return written(folder / f"{name}.xml", events_of(name))

    return render


def suite(xml: bytes) -> ElementTree.Element:
    """The one test suite of a document, which must be well formed."""
    root = ElementTree.fromstring(xml)
    assert root.tag == "testsuites"
    (suite_element,) = list(root)
    return suite_element


@pytest.mark.parametrize("suffix", [".events.jsonl", ".xml"])
def test_fixture_files_match_the_inventory(suffix: str) -> None:
    assert sorted(path.name.removesuffix(suffix) for path in FIXTURES.glob(f"*{suffix}")) == NAMES


@pytest.mark.parametrize("name", NAMES)
def test_writes_the_shared_well_formed_xml(rendered: Render, name: str) -> None:
    xml = rendered(name)
    assert xml == (FIXTURES / f"{name}.xml").read_bytes()

    element = suite(xml)
    identities = [
        (case.attrib["classname"], case.attrib["name"]) for case in element.iter("testcase")
    ]
    assert len(set(identities)) == len(identities)
    assert xml.startswith(b'<?xml version="1.0" encoding="UTF-8"?>\n<testsuites>\n')
    assert xml.endswith(b"</testsuites>\n")
    assert b"\r" not in xml
    assert not xml.startswith(b"\xef\xbb\xbf")


def test_keeps_a_case_and_check_with_the_same_display_name_separate(rendered: Render) -> None:
    element = suite(rendered("identities"))
    case, check = list(element.iter("testcase"))
    assert case.attrib["name"] == check.attrib["name"] == "set checks > quality"
    assert case.find("failure") is None
    assert check.find("failure") is not None


def test_keeps_forbidden_identity_characters_and_literal_encodings_distinct(
    rendered: Render,
) -> None:
    element = suite(rendered("identity-characters"))
    cases = list(element.iter("testcase"))
    assert [case.attrib["name"] for case in cases] == [
        "a",
        "a_x0001_",
        "a_x005f_x0001_",
        "_x0001_x0002_",
        "_x005f_x0001_x0002_",
        "_x005f_xAbCd_x0002_",
    ]
    assert [case.find("failure") is not None for case in cases] == [
        False,
        True,
        False,
        False,
        True,
        False,
    ]
    failure = cases[1].find("failure")
    assert failure is not None
    assert failure.attrib["message"] == "wrong\u2028answer"
    marked_failure = cases[4].find("failure")
    assert marked_failure is not None
    assert marked_failure.attrib["message"] == "literal prefix failed"


@pytest.mark.parametrize(
    "value", ["\x01\x02", "_x0001_x0002_", "_xAbCd", "_xAbCd_\x02", "ordinary _X0001_ text"]
)
def test_identity_round_trips_with_one_decode_pass(value: str) -> None:
    decoded = re.sub(r"_x([0-9a-fA-F]{4})_", lambda match: chr(int(match[1], 16)), _identity(value))
    assert decoded == value


class TestTheEvents:
    def test_counts_each_kind_and_names_each_case_and_each_set_check(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("mixed"))

        assert element.attrib["name"] == 'suite <&> "x"'
        assert {key: element.attrib[key] for key in ("tests", "failures", "errors", "skipped")} == {
            "tests": "8",
            "failures": "2",
            "errors": "1",
            "skipped": "2",
        }
        assert [case.attrib["name"] for case in element.iter("testcase")] == [
            "pass-case",
            "fail-case",
            'error <&> "case"',
            "skip-case",
            "xfail-case",
            "xpass-case",
            "set checks > passing",
            "set checks > failing",
        ]

    def test_gives_the_failing_score_the_reason_and_the_details_of_each_failing_trial(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("causes"))

        mixed = next(
            case for case in element.iter("testcase") if case.attrib["name"] == "mixed-trials"
        )
        failure = mixed.find("failure")
        assert failure is not None
        assert failure.attrib["message"] == "1 of 2 trials passed, needs 2"
        assert failure.text == "trial 2: fail\n  tone: value 0.25, too curt\n  plain: value 0"

    def test_writes_the_cause_chain_and_then_the_stacks_from_the_innermost(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("causes"))

        chain = next(case for case in element.iter("testcase") if case.attrib["name"] == "chain")
        error = chain.find("error")
        assert error is not None
        assert error.text == (
            "trial 1: error\n"
            "InfrastructureError: judge returned 503\n"
            "  caused by HttpError: HTTP 503\n"
            "  caused by SocketError: closed\n"
            "HttpError: HTTP 503\n"
            "    at fetch (client.ts:20:7)\n"
            "InfrastructureError: judge returned 503\n"
            "    at judge (judge.ts:8:3)"
        )

    def test_writes_the_time_of_a_case_as_the_sum_of_its_trials_and_a_tie_up(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("times"))

        times = {case.attrib["name"]: case.attrib.get("time") for case in element.iter("testcase")}
        # 62.5 ms is 0.0625 s, a tie at three decimals: ECMAScript rounds it up, `format` down.
        # The decimals of `decimals-5` and `decimals-6` are added one by one, as TypeScript adds
        # them: `sum()` of Python 3.12 and later gives 0.356 and 0.447.
        assert times == {
            "sum": "1.500",
            "millisecond": "0.001",
            "long": "61.500",
            "half-up": "0.063",
            "decimals-5": "0.357",
            "decimals-6": "0.446",
            "none": "0.000",
        }
        assert element.attrib["time"] == "62.500"

    def test_gives_a_set_check_no_time(self, rendered: Render) -> None:
        element = suite(rendered("mixed"))

        checks = [
            case
            for case in element.iter("testcase")
            if case.attrib["name"].startswith("set checks")
        ]
        assert [("time" in case.attrib) for case in checks] == [False, False]

    def test_marks_a_stopped_run_as_a_failure_and_keeps_the_run_facts(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("stopped"))

        properties = {
            item.attrib["name"]: item.attrib["value"] for item in element.iter("property")
        }
        assert properties["trialkit.ok"] == "false"
        assert properties["trialkit.stopped_by"] == "tokenBudget"
        assert properties["trialkit.run_id"] == "run-stopped"
        assert properties["trialkit.config_hash"] == "sha256:abc"
        verdict = [
            case
            for case in element.iter("testcase")
            if case.attrib["classname"].endswith("[run verdict]")
        ]
        (failure,) = [case.find("failure") for case in verdict]
        assert failure is not None
        assert failure.attrib["message"] == "run stopped early (tokenBudget)"

    def test_gives_the_run_verdict_a_class_of_its_own_when_a_case_is_named_run(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("stopped"))

        classes = [
            case.attrib["classname"]
            for case in element.iter("testcase")
            if case.attrib["name"] == "run"
        ]
        assert len(classes) == 2
        assert len(set(classes)) == 2

    def test_keeps_the_labels_apart_from_the_properties_of_the_reporter(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("stopped"))

        names = [item.attrib["name"] for item in element.iter("property")]
        assert len(set(names)) == len(names)
        properties = {
            item.attrib["name"]: item.attrib["value"] for item in element.iter("property")
        }
        assert properties["label.trialkit.ok"] == "label-ok"
        assert properties["label.trialkit.run_id"] == "label-id"
        assert properties["label.dataset.hash"] == "label-dataset"

    def test_adds_a_failure_for_a_run_that_did_not_pass_when_no_case_failed(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("verdict"))

        assert element.attrib["failures"] == "1"
        assert [case.attrib["name"] for case in element.iter("testcase")] == ["skipped-all", "run"]

    def test_keeps_a_tab_and_a_line_break_of_an_attribute_as_references(
        self, rendered: Render
    ) -> None:
        xml = rendered("attributes").decode("utf-8")

        assert 'name="it&apos;s&#9;a&#10;b&#13;c"' in xml
        assert 'message="a&#9;b"' in xml
        # The text of an element keeps its line break and writes a carriage return as a reference.
        assert "s: value 0, x&#13;y\nz" in xml
        element = suite(xml.encode("utf-8"))
        (case,) = element.iter("testcase")
        assert case.attrib["name"] == "it's\ta\nb\rc"

    def test_drops_the_characters_that_xml_forbids_and_keeps_a_whole_pair(
        self, rendered: Render
    ) -> None:
        xml = rendered("characters").decode("utf-8")

        assert "\ufffe" not in xml
        assert "\uffff" not in xml
        assert not any("\ud800" <= char <= "\udfff" for char in xml)
        assert xml.count("got high  low  pair 😀 marks  end") == 2

    def test_drops_a_control_character_and_escapes_markup_in_every_text(
        self, rendered: Render
    ) -> None:
        xml = rendered("mixed").decode("utf-8")

        assert "\u0001" not in xml
        assert "<b>" not in xml
        assert xml.count("&lt;b&gt; &amp; &quot;x&quot;") == 1
        assert 'classname="suite &lt;&amp;&gt; &quot;x&quot;"' in xml

    def test_writes_bounded_escaped_logs_to_system_out_for_each_kind_of_case(
        self, rendered: Render
    ) -> None:
        element = suite(rendered("logs"))

        cases = {case.attrib["name"]: case for case in element.iter("testcase")}
        for name in ("pass", "fail", "skip"):
            output = cases[name].find("system-out")
            assert output is not None
            assert output.text is not None
            assert output.text.startswith("trial 1: #1 +2 ms <secret & text> ")
            assert "x" * 400 not in output.text
        assert cases["skip"].find("skipped") is not None
        many = cases["many"].find("system-out")
        assert many is not None
        assert many.text is not None
        lines = many.text.splitlines()
        # 20 entries of the first trial, the entry of the second, and the count of the rest.
        assert [line.split(": ", 1)[0] for line in lines[:2]] == ["trial 1", "trial 1"]
        assert lines[-1] == 'trial 2: #1 +2 ms second trial {"ok":true,"items":[1,2,3]}'
        assert lines[-2] == "trial 1: 4 log(s) omitted; see source JSONL"

    def test_writes_no_file_when_the_run_never_completes(self, tmp_path: Path) -> None:
        events = events_of("mixed")[:5]
        reporter = junit_file(dir=tmp_path)
        for event in events:
            reporter.on_event(event)  # type: ignore[arg-type]

        assert list(tmp_path.iterdir()) == []

    def test_creates_no_file_when_the_xml_cannot_be_built_so_that_the_next_run_can_use_the_path(
        self, tmp_path: Path
    ) -> None:
        path = tmp_path / "report.xml"
        reporter = junit_file(path=path)
        events = events_of("mixed")
        # Core never sends such an event: with no labels, the XML cannot be built.
        broken = [{**events[0], "labels": None}, *events[1:]]
        for event in broken[:-1]:
            reporter.on_event(event)  # type: ignore[arg-type]

        with pytest.raises(AttributeError):
            reporter.on_event(broken[-1])  # type: ignore[arg-type]

        assert not path.exists()
        for event in events:
            reporter.on_event(event)  # type: ignore[arg-type]
        suite(path.read_bytes())

    def test_does_nothing_for_a_run_that_did_not_start_and_for_events_after_the_end(
        self, tmp_path: Path
    ) -> None:
        events = events_of("mixed")
        reporter = junit_file(dir=tmp_path)
        for event in events[1:5]:
            reporter.on_event(event)  # type: ignore[arg-type]
        assert list(tmp_path.iterdir()) == []

        for event in events:
            reporter.on_event(event)  # type: ignore[arg-type]
        (file,) = tmp_path.iterdir()
        before = file.read_bytes()
        # The run has ended: a late event does nothing, and no second file appears.
        for event in events[1:]:
            reporter.on_event(event)  # type: ignore[arg-type]
        assert [item.name for item in tmp_path.iterdir()] == [file.name]
        assert file.read_bytes() == before


class TestRealRuns:
    @asynctest
    async def test_writes_a_file_for_each_run_named_by_the_eval_and_the_run_id(
        self, tmp_path: Path
    ) -> None:
        definition, _ = scripted_eval(
            {"a": ["pass"], "b": ["fail"], "c": ["error"], "d": ["skip"]},
            name="suite <&> x",
            checks=[rate("everything").at_least(1)],
        )

        result = await run_eval(definition, reporters=[junit_file(dir=tmp_path)])

        (file,) = tmp_path.iterdir()
        assert file.name == f"suite-x.{result.run_id}.xml"
        element = suite(file.read_bytes())
        assert element.attrib["name"] == "suite <&> x"
        # The skipped set check is the partial one: case d skipped, so the check saw 3 of 4 cases.
        assert {key: element.attrib[key] for key in ("tests", "failures", "errors", "skipped")} == {
            "tests": "5",
            "failures": "1",
            "errors": "1",
            "skipped": "2",
        }
        assert result.reporter_errors == ()

    @asynctest
    async def test_keeps_two_concurrent_runs_that_share_one_reporter_in_separate_files(
        self, tmp_path: Path
    ) -> None:
        reporter = junit_file(dir=tmp_path)
        one, _ = scripted_eval({"one": ["pass"]}, name="first")
        two, _ = scripted_eval({"two": ["fail"]}, name="second")

        first, second = await asyncio.gather(
            run_eval(one, reporters=[reporter]), run_eval(two, reporters=[reporter])
        )

        assert sorted(file.name for file in tmp_path.iterdir()) == sorted(
            [f"first.{first.run_id}.xml", f"second.{second.run_id}.xml"]
        )
        first_suite = suite((tmp_path / f"first.{first.run_id}.xml").read_bytes())
        second_suite = suite((tmp_path / f"second.{second.run_id}.xml").read_bytes())
        assert [case.attrib["name"] for case in first_suite.iter("testcase")] == ["one"]
        assert first_suite.attrib["failures"] == "0"
        assert [case.attrib["name"] for case in second_suite.iter("testcase")] == ["two"]
        assert second_suite.attrib["failures"] == "1"

    @asynctest
    async def test_writes_exactly_the_path_and_creates_its_folders(self, tmp_path: Path) -> None:
        path = tmp_path / "nested" / "deeper" / "report.xml"
        definition, _ = scripted_eval({"a": ["pass"]})

        result = await run_eval(definition, reporters=[junit_file(path=str(path))])

        assert result.reporter_errors == ()
        element = suite(path.read_bytes())
        assert element.attrib["tests"] == "1"
        assert any(
            item.attrib == {"name": "dataset.hash", "value": result.dataset_hash}
            for item in element.iter("property")
        )

    @asynctest
    async def test_refuses_an_existing_path_and_leaves_the_file_alone(self, tmp_path: Path) -> None:
        path = tmp_path / "report.xml"
        path.write_text("keep me", "utf-8")
        definition, _ = scripted_eval({"a": ["pass"]})

        result = await run_eval(definition, reporters=[junit_file(path=path)])

        assert result.cases[0].outcome == "pass"
        (error,) = result.reporter_errors
        assert error.message == (
            f"junit_file: {path} already exists; delete it, or use dir for one file per run"
        )
        assert path.read_text("utf-8") == "keep me"


class TestOptions:
    @pytest.mark.parametrize(
        ("options", "message"),
        [
            ({}, "junit_file needs exactly one of dir or path"),
            ({"dir": "a", "path": "b"}, "junit_file needs exactly one of dir or path"),
            ({"dir": ""}, "junit_file: dir must be a non-empty string"),
            ({"path": ""}, "junit_file: path must be a non-empty string"),
            ({"dir": 3}, "junit_file: dir must be a non-empty string"),
        ],
    )
    def test_rejects_a_wrong_option_when_it_is_created(
        self, options: dict[str, Any], message: str
    ) -> None:
        with pytest.raises(TypeError) as raised:
            junit_file(**options)

        assert str(raised.value) == message

    def test_treats_a_none_option_as_not_given(self, tmp_path: Path) -> None:
        assert junit_file(dir=tmp_path, path=None) is not None
        assert junit_file(dir=None, path=tmp_path / "a.xml") is not None


@pytest.mark.parametrize("kind", ["write", "close"])
def test_failed_publication_leaves_no_file_and_permits_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    path = tmp_path / "report.xml"
    events = events_of("identities")
    original_open = builtins.open

    class FaultyFile:
        def __init__(self, file: Any) -> None:
            self.file = file

        def __enter__(self) -> FaultyFile:
            return self

        def write(self, text: str) -> int:
            if kind == "write":
                self.file.write(text[:5])
                raise OSError("injected partial write")
            return int(self.file.write(text))

        def __exit__(self, *args: object) -> None:
            self.close()

        def close(self) -> None:
            self.file.close()
            if kind == "close":
                raise OSError("injected close")

    def fault_open(file: Any, mode: str = "r", *args: Any, **kwargs: Any) -> Any:
        handle = original_open(file, mode, *args, **kwargs)
        return FaultyFile(handle) if "x" in mode else handle

    with monkeypatch.context() as patch:
        patch.setattr(builtins, "open", fault_open)
        with pytest.raises(OSError, match="injected"):
            written(path, events)
    assert list(tmp_path.iterdir()) == []
    suite(written(path, events))


def test_publication_preserves_a_concurrent_winner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "report.xml"
    original_link = os.link

    def winning_link(source: str, target: str) -> None:
        path.write_text("concurrent winner", "utf-8")
        original_link(source, target)

    monkeypatch.setattr(os, "link", winning_link)
    with pytest.raises(FileExistsError, match="already exists"):
        written(path, events_of("identities"))
    assert path.read_text("utf-8") == "concurrent winner"
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize("interrupt", [False, True])
def test_publication_reports_an_unremoved_draft_and_preserves_the_first_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, interrupt: bool
) -> None:
    first = (
        KeyboardInterrupt("injected publication") if interrupt else OSError("injected publication")
    )
    drafts: list[str] = []

    def fail_link(source: str, target: str) -> None:
        raise first

    def fail_unlink(path: str) -> None:
        drafts.append(path)
        raise OSError("injected cleanup")

    with monkeypatch.context() as patch:
        patch.setattr(os, "link", fail_link)
        patch.setattr(os, "unlink", fail_unlink)
        with pytest.raises(type(first)) as raised:
            written(tmp_path / "report.xml", events_of("identities"))
    assert len(drafts) == 1
    if interrupt:
        assert raised.value is first
        assert drafts[0] in " ".join(raised.value.__notes__)
    else:
        assert raised.value.__cause__ is first
        assert drafts[0] in str(raised.value)


def test_releases_raw_case_and_check_payloads_before_run_end(tmp_path: Path) -> None:
    from trialkit.core._junit import _JunitFile, _TestCase

    events = events_of("logs")
    reporter = _JunitFile(lambda _: str(tmp_path / "report.xml"))
    for event in events[:3]:
        reporter.on_event(event)  # type: ignore[arg-type]
    raw = [
        {
            **events[3],
            "value": {
                "sequence": index + 1,
                "offsetMs": 2,
                "message": "payload <&> " + "x" * 8000,
            },
        }
        for index in range(30)
    ]
    for event in raw:
        reporter.on_event(event)  # type: ignore[arg-type]
    run = reporter._runs[events[0]["runId"]]
    assert "pass" in run.logs
    for event in events[4:7]:
        reporter.on_event(event)  # type: ignore[arg-type]
    assert "pass" not in run.logs
    assert "pass" not in run.trials
    for event in raw:
        event["value"]["message"] = "mutated after case completion"
    check = {
        "schemaVersion": events[0]["schemaVersion"],
        "runId": events[0]["runId"],
        "time": events[3]["time"],
        "type": "CheckCompleted",
        "name": "bounded",
        "outcome": "fail",
        "reason": "kept check",
        "value": 0,
        "data": {"payload": "check payload " * 8000},
    }
    reporter.on_event(check)  # type: ignore[arg-type]
    assert run.checks == [
        _TestCase(
            name="set checks > bounded",
            set_check=True,
            kind="failure",
            message="kept check",
            body="value 0",
        )
    ]
    check.update(name="mutated check", value=1, reason="mutated reason")
    for event in events[7:]:
        reporter.on_event(event)  # type: ignore[arg-type]
    xml = (tmp_path / "report.xml").read_bytes()
    cases = list(suite(xml).iter("testcase"))
    output = cases[0].findtext("system-out") or ""
    assert "payload <&>" in output
    assert "17 log(s) omitted; see source JSONL" in output
    assert "trial 1: #13" in output
    assert "trial 1: #14" not in output
    assert "mutated after case completion" not in output
    assert "x" * 1000 not in output
    assert [case.attrib["name"] for case in cases] == [
        "pass",
        "fail",
        "skip",
        "many",
        "set checks > bounded",
    ]
    failure = cases[-1].find("failure")
    assert failure is not None
    assert failure.get("message") == "kept check"
    assert failure.text == "value 0"
    assert b"check payload" not in xml
