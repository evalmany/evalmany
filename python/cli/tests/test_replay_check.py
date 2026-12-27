"""Pytest exit evidence must not hide an incomplete replay."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main
from evalmany.cli._history.read import read_history
from evalmany.cli._init.eval_template import eval_template

FIXTURES = Path(__file__).resolve().parents[3] / "spec/fixtures/cli/replay-reports"


def test_missing_and_truncated_reports(tmp_path: Path) -> None:
    report = tmp_path / "report"
    for content in [None, "<testsuites><testsuite", '<report errors="0" failures="1" />']:
        if content is not None:
            report.write_text(content, encoding="utf-8")
        output = tmp_path / "comparison.md"
        assert (
            main(
                [
                    "_check-replay",
                    "pytest",
                    "1",
                    str(report),
                    str(FIXTURES / "failed.jsonl"),
                    "base",
                    str(output),
                ]
            )
            == 1
        )
        assert "Runner failure" in output.read_text(encoding="utf-8")


_JUNIT_FAILURE = '<testcase name="eval"><failure /></testcase>'
_JUNIT_PASS = '<testcase name="ordinary" />'


@pytest.mark.parametrize(
    ("history", "warning", "code"),
    [
        ("failed.jsonl", "", 0),
        ("dropped-case.jsonl", "; skipped", 1),
        ("duplicate-case.jsonl", "duplicate case result", 1),
        ("optional-spans.jsonl", "; spans omitted", 0),
    ],
)
def test_pytest_history_must_not_drop_records(
    history: str, warning: str, code: int, tmp_path: Path
) -> None:
    path = str(FIXTURES / history)
    result = read_history([path])
    if history == "duplicate-case.jsonl":
        assert result["runs"] == []
    else:
        assert len(result["runs"]) == 1
        assert result["runs"][0]["completed"]
        assert [case["caseId"] for case in result["runs"][0]["cases"]] == ["A"]
    if warning:
        assert warning in "\n".join(result["warnings"])
    else:
        assert not result["warnings"]
    report = tmp_path / "replay.xml"
    report.write_text(
        f'<testsuite tests="1" errors="0" failures="1">{_JUNIT_FAILURE}</testsuite>',
        encoding="utf-8",
    )
    output = tmp_path / "comparison.md"
    output.write_text("Comparison first.\n", encoding="utf-8")
    assert main(["_check-replay", "pytest", "1", str(report), path, "base", str(output)]) == code
    text = output.read_text(encoding="utf-8")
    assert text.startswith("Comparison first.\n")
    assert ("Runner failure" in text) == bool(code)


@pytest.mark.parametrize(
    ("status", "totals", "cases", "accepted"),
    [
        pytest.param(0, 'tests="1" errors="0" failures="0"', _JUNIT_PASS, True, id="pass"),
        pytest.param(0, 'tests="0" errors="0" failures="0"', "", False, id="zero-tests"),
        pytest.param(0, 'errors="0" failures="0"', "", False, id="missing-test-count"),
        pytest.param(1, 'tests="1" errors="0" failures="0"', _JUNIT_PASS, False, id="no-failure"),
        pytest.param(1, 'tests="1" errors="0" failures="1"', _JUNIT_FAILURE, True, id="failure"),
        pytest.param(
            1, 'tests="0" errors="0" failures="1"', _JUNIT_FAILURE, True, id="zero-tests-exit-one"
        ),
        pytest.param(1, 'errors="0" failures="1"', _JUNIT_FAILURE, True, id="no-tests-exit-one"),
        pytest.param(
            1,
            'tests="2" errors="0" failures="2"',
            _JUNIT_FAILURE + '<testcase name="ordinary"><failure /></testcase>',
            True,
            id="with-ordinary-failure",
        ),
        pytest.param(1, 'tests="1" errors="1" failures="1"', _JUNIT_FAILURE, False, id="error"),
        pytest.param(
            1, 'tests="2" errors="0" failures="2"', _JUNIT_FAILURE, True, id="subtest-totals"
        ),
        pytest.param(1, 'tests="1" failures="1"', _JUNIT_FAILURE, False, id="missing-error-count"),
        pytest.param(
            1, 'tests="1" errors="0" failures="0"', _JUNIT_FAILURE, False, id="zero-failures"
        ),
        pytest.param(
            1, 'tests="1" errors="0" failures="-1"', _JUNIT_FAILURE, False, id="negative-failures"
        ),
        *[
            (status, 'tests="1" errors="0" failures="1"', _JUNIT_FAILURE, False)
            for status in range(2, 6)
        ],
    ],
)
def test_pytest_exit_status(
    status: int, totals: str, cases: str, tmp_path: Path, *, accepted: bool
) -> None:
    report = tmp_path / "replay.xml"
    report.write_text(
        f"<testsuites><testsuite {totals}>{cases}</testsuite></testsuites>", encoding="utf-8"
    )
    history = "passed.jsonl" if status == 0 else "failed.jsonl"
    assert main(
        [
            "_check-replay",
            "pytest",
            str(status),
            str(report),
            str(FIXTURES / history),
            "base",
            str(tmp_path / "comparison.md"),
        ]
    ) == (0 if accepted else 1)
    if not accepted:
        assert "Runner failure" in (tmp_path / "comparison.md").read_text(encoding="utf-8")


def test_pytest_exit_zero_requires_a_recorded_case(tmp_path: Path) -> None:
    report = tmp_path / "replay.xml"
    report.write_text(
        f'<testsuite tests="1" errors="0" failures="0">{_JUNIT_PASS}</testsuite>',
        encoding="utf-8",
    )
    assert (
        main(
            [
                "_check-replay",
                "pytest",
                "0",
                str(report),
                str(FIXTURES / "no-cases.jsonl"),
                "base",
                str(tmp_path / "comparison.md"),
            ]
        )
        == 1
    )


@pytest.mark.parametrize("runner", ["vitest", "jest", "node-test"])
def test_the_python_cli_only_checks_pytest(
    runner: str, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    notes = tmp_path / "notes.md"
    assert main(["_check-replay", runner, "1", "report", "history", "head", str(notes)]) == 2
    assert "TypeScript CLI" in capsys.readouterr().err
    assert not notes.exists()


@pytest.mark.parametrize("quality_failure", [False, True])
@pytest.mark.parametrize("lifecycle_error", ["", "teardown", "collection"])
def test_real_pytest_quality_failure_and_lifecycle_errors_are_separate(
    tmp_path: Path, *, quality_failure: bool, lifecycle_error: str
) -> None:
    source = eval_template("fake", replay=True)
    if quality_failure:
        source = source.replace('== "billing"', '== "bug"')
    if lifecycle_error == "teardown":
        source += "\n\ndef teardown_module() -> None:\n    raise RuntimeError('cleanup failed')\n"
    (tmp_path / "test_eval.py").write_text(source, encoding="utf-8")
    (tmp_path / "test_ordinary.py").write_text(
        'def test_ordinary(record_property):\n    record_property("trials", "ordinary metadata")\n',
        encoding="utf-8",
    )
    tests = ["test_eval.py", "test_ordinary.py"]
    if lifecycle_error == "collection":
        (tmp_path / "test_broken.py").write_text(
            "raise RuntimeError('collection failed')\n", encoding="utf-8"
        )
        tests += ["test_broken.py", "--continue-on-collection-errors"]
    report = tmp_path / "replay.xml"
    replay = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            *tests,
            "-q",
            "-p",
            "no:xdist",
            "-p",
            "no:asyncio",
            f"--junitxml={report}",
        ],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    assert replay.returncode == int(bool(quality_failure or lifecycle_error)), (
        replay.stdout + replay.stderr
    )
    assert 'name="trials" value="ordinary metadata"' in report.read_text(encoding="utf-8")
    histories = list((tmp_path / "eval-results").glob("*.jsonl"))
    assert len(histories) == 1
    completed = [
        json.loads(line)
        for line in histories[0].read_text(encoding="utf-8").splitlines()
        if json.loads(line)["type"] == "RunCompleted"
    ]
    assert completed[0]["summary"]["ok"] is not quality_failure
    output = tmp_path / "comparison.md"
    output.write_text("Comparison remains diagnostic.\n", encoding="utf-8")
    assert main(
        [
            "_check-replay",
            "pytest",
            str(replay.returncode),
            str(report),
            str(tmp_path / "eval-results"),
            "base",
            str(output),
        ]
    ) == int(bool(lifecycle_error))
    assert ("Runner failure" in output.read_text(encoding="utf-8")) == bool(lifecycle_error)


@pytest.mark.parametrize(
    "row", json.loads((FIXTURES / "quality-exits.json").read_text(encoding="utf-8"))
)
def test_replay_checks_terminal_outcomes_not_attempts(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    history = read_history([str(FIXTURES / row["history"])])
    assert history["warnings"] == []
    assert len(history["runs"]) == 1
    if row["history"] == "infrastructure-base.jsonl":
        assert [item["outcome"] for item in history["runs"][0]["cases"]] == ["error", "pass"]
        assert history["runs"][0]["cases"][0]["error"]["errorClass"] == "infrastructure"
    report = tmp_path / "report"
    testcases = _JUNIT_FAILURE * row["failed"] + _JUNIT_PASS * (row["tests"] - row["failed"])
    report.write_text(
        f'<testsuites><testsuite errors="0" failures="{row["failed"]}" tests="{row["tests"]}">'
        f"{testcases}</testsuite></testsuites>",
        encoding="utf-8",
    )
    output = tmp_path / "comparison.md"
    assert main(
        [
            "_check-replay",
            "pytest",
            "1" if row["failed"] else "0",
            str(report),
            str(FIXTURES / row["history"]),
            "base",
            str(output),
        ]
    ) == (0 if row["accepted"] else 1)
    if not row["accepted"]:
        notice = output.read_text(encoding="utf-8")
        assert "Runner failure: the base replay" in notice
        kind = "set check" if row["history"] == "mixed-check-error.jsonl" else "eval case"
        cause = f"Cause: a recorded {kind} ended in error."
        assert cause in notice
        assert cause in capsys.readouterr().err
