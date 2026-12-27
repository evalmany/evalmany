"""Runs the files in `spec/fixtures/mlflow`, which the TypeScript tests run as well.

Each file has the events of one run and the requests that the reporter sends for them. The Python
reporter must send the same requests as the TypeScript reporter, also when it reads the events from
a JSON Lines file. See `spec/mlflow.md` for the format.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

import pytest
from google.protobuf.timestamp_pb2 import Timestamp  # type: ignore[import-untyped]
from mlflow_fake import FakeMlflow
from mlflow_support import HOST, asynctest, deliver, only_run

from evalmany.report_mlflow import mlflow_reporter, upload_jsonl

SPEC = Path(__file__).resolve().parents[3] / "spec"
FILES = sorted((SPEC / "fixtures" / "mlflow").glob("*.json"))
IDS = [file.stem for file in FILES]

# The names of the options in the files are those of the events, and of TypeScript.
OPTIONS = {
    "experimentId": "experiment_id",
    "experimentName": "experiment_name",
    "runName": "run_name",
}


def read(file: Path) -> dict[str, Any]:
    fixture: dict[str, Any] = json.loads(file.read_text("utf-8"))
    return fixture


def options_of(fixture: dict[str, Any]) -> dict[str, Any]:
    return {OPTIONS[name]: value for name, value in fixture["options"].items()}


def fill(value: Any, ids: dict[str, str]) -> Any:
    """Replaces each string that is a placeholder, such as `{{mlflowRunId}}`, with the id."""
    if isinstance(value, str):
        return ids.get(value, value)
    if isinstance(value, list):
        return [fill(item, ids) for item in value]
    if isinstance(value, dict):
        return {key: fill(item, ids) for key, item in value.items()}
    return value


def differences(actual: Any, expected: Any, path: str = "$") -> list[str]:
    """What differs between two JSON values, as texts. A float matches to 1e-12."""
    if isinstance(expected, dict) and isinstance(actual, dict):
        found = []
        for key in sorted(set(actual) | set(expected)):
            if key not in actual:
                found.append(f"{path}.{key}: missing, expected {expected[key]!r}")
            elif key not in expected:
                found.append(f"{path}.{key}: unexpected {actual[key]!r}")
            else:
                found.extend(differences(actual[key], expected[key], f"{path}.{key}"))
        return found
    if isinstance(expected, list) and isinstance(actual, list):
        if len(actual) != len(expected):
            return [f"{path}: {len(actual)} items, expected {len(expected)}"]
        return [
            difference
            for index, (a, e) in enumerate(zip(actual, expected, strict=True))
            for difference in differences(a, e, f"{path}[{index}]")
        ]
    # `True` is not `1`.
    if isinstance(actual, bool) or isinstance(expected, bool):
        same = actual is expected
    elif isinstance(actual, int | float) and isinstance(expected, int | float):
        same = actual == expected or (
            (isinstance(actual, float) or isinstance(expected, float))
            and math.isclose(actual, expected, rel_tol=0, abs_tol=1e-12)
        )
    else:
        same = type(actual) is type(expected) and actual == expected
    return [] if same else [f"{path}: {actual!r}, expected {expected!r}"]


def sent_by(fake: FakeMlflow) -> list[dict[str, Any]]:
    return [
        {
            "method": call.method,
            "path": call.path,
            **({"query": call.query} if call.query else {}),
            **({"body": call.body} if call.body is not None else {}),
        }
        for call in fake.calls
    ]


def expected_requests(fixture: dict[str, Any], fake: FakeMlflow) -> list[dict[str, Any]]:
    run = only_run(fake)
    ids = {"{{mlflowRunId}}": run.id}
    # The experiment id is in the options, or the reply of the server gives it.
    if "experimentId" not in fixture["options"]:
        ids["{{experimentId}}"] = run.experiment_id
    requests: list[dict[str, Any]] = fill(fixture["requests"], ids)
    return requests


def assert_same(actual: list[dict[str, Any]], expected: list[dict[str, Any]]) -> None:
    found = differences(actual, expected)
    assert not found, "\n".join(found[:10])
    # A placeholder that the fake did not fill would stay in the requests.
    assert "{{" not in json.dumps(expected)


def test_the_fixtures_are_there() -> None:
    # A folder without files would pass every test below.
    assert len(FILES) >= 9


@pytest.mark.parametrize("file", FILES, ids=IDS)
class TestFixture:
    @asynctest
    async def test_the_reporter_sends_the_requests_of_the_file(self, file: Path) -> None:
        fixture = read(file)
        fake = FakeMlflow(experiments=[(e["id"], e["name"]) for e in fixture["experiments"]])
        reporter = mlflow_reporter(host=HOST, transport=fake.transport, **options_of(fixture))

        for event in fixture["events"]:
            await deliver(reporter, event)

        if file.stem == "traced-trials":
            precision = {
                "tr-refund-1": (1768469405, 873123456),
                "tr-refund-2": (1768469406, 373000001),
            }
            seen: set[str] = set()
            for call in fake.calls:
                if not call.path.endswith("/assessments"):
                    continue
                assessment = call.body["assessment"]
                trace = assessment["trace_id"]
                if trace in precision:
                    seen.add(trace)
                    for field in ("create_time", "last_update_time"):
                        stamp = Timestamp()
                        stamp.FromJsonString(assessment[field])
                        assert (stamp.seconds, stamp.nanos) == precision[trace]
            assert seen == precision.keys()

        assert_same(sent_by(fake), expected_requests(fixture, fake))

    @asynctest
    async def test_the_uploader_sends_the_same_requests_for_the_events_in_a_file(
        self, file: Path, tmp_path: Path
    ) -> None:
        fixture = read(file)
        fake = FakeMlflow(experiments=[(e["id"], e["name"]) for e in fixture["experiments"]])
        lines = [json.dumps(event, ensure_ascii=False) for event in fixture["events"]]
        (tmp_path / "run.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

        result = await upload_jsonl(
            [tmp_path], host=HOST, transport=fake.transport, **options_of(fixture)
        )

        assert result.skipped == ()
        assert [run.run_id for run in result.runs] == [fixture["events"][0]["runId"]]
        assert_same(sent_by(fake), expected_requests(fixture, fake))

    def test_the_file_has_the_fields_of_the_format_and_nothing_else(self, file: Path) -> None:
        fixture = read(file)
        assert list(fixture) == ["description", "options", "experiments", "events", "requests"]
        assert fixture["description"]
        assert fixture["events"][0]["type"] == "RunStarted"
        assert fixture["events"][-1]["type"] == "RunCompleted"

    def test_the_file_has_a_placeholder_for_each_id_that_the_fake_gives(self, file: Path) -> None:
        fixture = read(file)
        text = json.dumps(fixture["requests"])
        assert "{{mlflowRunId}}" in text
        assert ("{{experimentId}}" in text) == ("experimentId" not in fixture["options"])


class TestDifferences:
    """The comparison of the test: it must see what it is meant to see."""

    def test_sees_a_changed_text_a_missing_key_and_an_extra_key(self) -> None:
        assert differences({"a": "x"}, {"a": "y"}) == ["$.a: 'x', expected 'y'"]
        assert differences({}, {"a": 1}) == ["$.a: missing, expected 1"]
        assert differences({"a": 1}, {}) == ["$.a: unexpected 1"]

    def test_sees_a_list_of_another_length_and_a_changed_item(self) -> None:
        assert differences([1], [1, 2]) == ["$: 1 items, expected 2"]
        assert differences([1, 3], [1, 2]) == ["$[1]: 3, expected 2"]

    def test_matches_a_float_to_1e_12_and_an_integer_exactly(self) -> None:
        assert differences(0.5 + 1e-13, 0.5) == []
        assert differences(0.5 + 1e-11, 0.5) != []
        assert differences(1.0, 1) == []
        assert differences(1768469405124, 1768469405123) != []
        assert differences(1768469405123.0, 1768469405123) == []

    def test_does_not_take_true_for_one(self) -> None:
        assert differences(actual=True, expected=1) != []
        assert differences(actual=1, expected=True) != []
        assert differences(actual=True, expected=True) == []
        assert differences("1", 1) != []
