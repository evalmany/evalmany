"""Unusable baseline evidence cannot become an absent or new series."""

from __future__ import annotations

import json
import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from evalmany.cli import main

ROOT = Path(__file__).resolve().parents[3] / "spec/fixtures/cli"
ROWS: list[dict[str, Any]] = json.loads(
    (ROOT / "input-preparation.json").read_text(encoding="utf-8")
)
SEED = [
    event
    for line in (ROOT / "histories/gate/base.jsonl").read_bytes().splitlines()
    if (event := json.loads(line))["runId"] == "a-base"
]


def configured_run(
    run_id: str, cohort: str, *, failure: bool = False, config_hash: str | None = None
) -> bytes:
    lines = []
    for event in SEED:
        row = {**event, "runId": run_id}
        if event["type"] == "RunStarted":
            row["config"] = {"cohort": cohort}
            if config_hash is not None:
                row["configHash"] = config_hash
        if failure and event["type"] == "CaseCompleted":
            row.update(outcome="fail", passes=0, failures=1)
        if event["type"] == "RunCompleted":
            row["summary"] = {"ok": not failure, "usage": {"cost": 0}}
        lines.append(json.dumps(row) + "\n")
    return "".join(lines).encode("utf-8")


def _linked_history(root: Path, symlink: Callable[[Path, Path, str], None]) -> tuple[Path, Path]:
    other = root / "other"
    nested = other / "nested"
    nested.mkdir(parents=True)
    symlink(nested, root / "link", "dir")
    # Win32 normalizes `..` before following the link; use direct traversal there.
    windows = os.name == "nt"
    base = root / ("link/runs.jsonl" if windows else "link/../runs.jsonl")
    head = root / "runs.jsonl"
    ((nested if windows else other) / "runs.jsonl").write_bytes(
        configured_run("resolved-base", "baseline") + configured_run("wrong-head", "candidate")
    )
    head.write_bytes(configured_run("actual-head", "candidate", failure=True))
    return base, head


def _linked_directory(root: Path, symlink: Callable[[Path, Path, str], None]) -> tuple[Path, Path]:
    actual = root / "actual"
    head = actual / "history"
    nested = actual / "nested"
    head.mkdir(parents=True)
    nested.mkdir()
    windows = os.name == "nt"
    symlink(head if windows else nested, root / "link", "dir")
    (head / "runs.jsonl").write_bytes(
        configured_run("resolved-base", "baseline")
        + configured_run("actual-head", "candidate", failure=True)
    )
    wrong = root / "history"
    wrong.mkdir()
    (wrong / "runs.jsonl").write_bytes(
        configured_run("wrong-base", "baseline") + configured_run("wrong-head", "candidate")
    )
    return root / ("link" if windows else "link/../history"), head


def _aliased_file(root: Path, *, usable: bool) -> tuple[Path, Path]:
    base = root / "base.jsonl"
    head = root / "head.jsonl"
    runs = (
        configured_run("resolved-base", "baseline")
        + configured_run("actual-head", "candidate", failure=True)
        if usable
        else b""
    )
    base.write_bytes(b"not JSON\n" + runs)
    os.link(base, head)
    (root / "parent").mkdir()
    return root / "parent/../base.jsonl", head


def _history_paths(
    row: dict[str, Any], tmp_path: Path, symlink: Callable[[Path, Path, str], None]
) -> tuple[Path, Path]:
    if row["base"] == "linked-parent":
        return _linked_history(tmp_path, symlink)
    if row["base"] == "linked-directory":
        return _linked_directory(tmp_path, symlink)
    if row["base"] in ("shared-file", "unusable-alias"):
        return _aliased_file(tmp_path, usable=row["base"] == "shared-file")
    base = tmp_path / ("base.jsonl" if row["base"] == "missing-file" else "base")
    head = ROOT / "histories/gate/head-configured.jsonl"
    if row["base"].startswith("dangling-"):
        base.mkdir()
        link = base / "dangling.jsonl"
        symlink(tmp_path / "missing-target.jsonl", link, "file")
        if row["base"] == "dangling-file":
            base = link
    elif row["base"] == "shared-mixed":
        base.mkdir()
        (base / "bad.jsonl").write_bytes(b'{"type":')
        (base / "good.jsonl").write_bytes(
            configured_run("selected-base", "baseline", config_hash="sha256:a" + "0" * 63)
            + configured_run("selected-head", "candidate", config_hash="sha256:a" + "1" * 63)
        )
        head = base
    elif row["base"] == "clean":
        base.write_bytes(configured_run("clean-base", "baseline"))
    elif not row["base"].startswith("missing"):
        base.mkdir()
        (base / "bad.jsonl").write_bytes(b"not JSON\n")
        if row["base"] == "mixed":
            (base / "good.jsonl").write_bytes(
                "".join(json.dumps(event) + "\n" for event in SEED).encode("utf-8")
            )
    if row.get("head") == "dangling-file":
        head = tmp_path / "head.jsonl"
        symlink(tmp_path / "missing-target.jsonl", head, "file")
    elif row.get("head"):
        head = tmp_path / "head"
        head.mkdir()
        (head / "good.jsonl").write_bytes(configured_run("zero-head", "candidate"))
        if row["head"] == "cost-mixed":
            (head / "bad.jsonl").write_bytes(b'{"type":')
    return base, head


@pytest.mark.parametrize("row", ROWS, ids=lambda row: row["name"])
def test_input_preparation(
    row: dict[str, Any],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    symlink: Callable[[Path, Path, str], None],
) -> None:
    base, head = _history_paths(row, tmp_path, symlink)
    output_path = tmp_path / "existing.md"
    if row.get("preserveOut"):
        output_path.write_bytes(b"keep this exact output\n")
    args = [
        "compare",
        str(base),
        str(head),
        "--format",
        "json",
        "--no-gate-rate",
        *row.get("flags", []),
    ]
    if row["allowMissing"]:
        args.append("--allow-missing-base")
    if row["gate"]:
        args.append("--fail-on-regression")
    if row.get("preserveOut"):
        args += ["--out", str(output_path)]
    assert main(args) == row["exitCode"]
    output = capsys.readouterr()
    if "lineWarnings" in row:
        assert output.err.count("invalid JSON") == row["lineWarnings"]
    if "runIds" in row:
        result = json.loads(output.out)
        assert len(result["evals"]) == 1
        series = result["evals"][0]
        assert [series["base"]["runId"], series["head"]["runId"]] == row["runIds"]
        assert result["failureCategories"] == ["quality-regression"]
        assert result["failed"]
    elif row["exitCode"] == 2:
        assert f"--base-config sha256:a matches 2 configs in {base}" in output.err
        assert "input is unusable" not in output.err
    elif "inputStatus" in row or (row["gate"] and not row["base"].startswith("missing")):
        status = row.get("inputStatus", "unusable")
        assert output.err.count(f"input is {status}") == row.get("inputCount", 1)
        assert output.out == ""
    elif row.get("head"):
        result = json.loads(output.out)
        assert not result["failed"]
        if row.get("noComparison"):
            assert result["evals"] == []
            assert len(result["notCompared"]) == 1
            assert "the cost gate still applies" in output.err
        assert "input is unreadable" not in output.err
        assert "input is unusable" not in output.err
    if row.get("preserveOut"):
        assert output.out == ""
        assert output_path.read_bytes() == b"keep this exact output\n"


@pytest.mark.parametrize(
    "row",
    json.loads((ROOT / "gate-evidence.json").read_text(encoding="utf-8")),
    ids=lambda row: row["name"],
)
def test_gate_evidence(
    row: dict[str, Any], tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    def lines(run_id: str, summary: dict[str, Any] | None = None) -> list[str]:
        return [
            json.dumps(
                {
                    **event,
                    "runId": run_id,
                    **(
                        {"evalName": "removed"}
                        if event["type"] == "RunStarted" and run_id == "removed"
                        else {}
                    ),
                    **(
                        {"evalName": "new"}
                        if event["type"] == "RunStarted"
                        and run_id == "head"
                        and row.get("extra") == "added"
                        else {}
                    ),
                    **(
                        {"time": "2026-11-02T10:00:00Z"}
                        if run_id == "other" and row.get("extra") == "incomplete"
                        else {}
                    ),
                    **(
                        {"time": "2026-10-31T10:00:00Z"}
                        if run_id == "other" and row.get("extra") == "worker"
                        else {}
                    ),
                    **(
                        {"summary": {"ok": True, **(summary or {})}}
                        if event["type"] == "RunCompleted"
                        else {}
                    ),
                }
            )
            for event in SEED
        ]

    base = tmp_path / "base.jsonl"
    head_dir = tmp_path / "head"
    head_dir.mkdir()
    run = lines("head", row.get("headSummary"))
    extra = lines("other")
    if row.get("extra") == "interleaved":
        run = [line for pair in zip(run, extra, strict=True) for line in pair]
    elif row.get("extra") in ("serial", "added"):
        run += extra
    elif row.get("extra") == "incomplete":
        run += extra[:-1]
    elif row.get("extra") == "orphan":
        run += ['{"type":"RunStarted",', extra[-1]]
    baseline = lines("base", row.get("baseSummary"))
    if row.get("extra") == "removed":
        baseline.extend(
            line for line in lines("removed", row["baseSummary"]) if "CaseCompleted" not in line
        )
    base.write_text("\n".join(baseline) + "\n", encoding="utf-8")
    (head_dir / "head.jsonl").write_text(
        "\n".join(filter(None, [row.get("prefix"), *run, row.get("tail")])) + "\n",
        encoding="utf-8",
    )
    if row.get("extra") == "worker":
        (head_dir / "worker.jsonl").write_text(
            "\n".join([*extra[:-1], '{"type":']), encoding="utf-8"
        )
    if row.get("empty"):
        (head_dir / "empty.jsonl").touch()
    compare = ["compare", str(base), str(head_dir), "--by="]
    if row.get("extra") == "first":
        compare[1] = str(tmp_path / "missing.jsonl")
        compare.append("--allow-missing-base")
    code = main([*compare, *row.get("gate", ["--fail-on-regression"])])
    captured = capsys.readouterr()
    assert code == (1 if row.get("diagnostic") else 0), captured.err
    if row.get("diagnostic"):
        assert row["diagnostic"] in captured.err
        assert captured.out == ""
    for argv in (compare, ["report", str(head_dir), "--format", "json"]):
        assert main(argv) == (row.get("informationalExit", 0) if argv is compare else 0)
        informational = capsys.readouterr()
        assert informational.out
        if row.get("warning"):
            assert row["warning"] in informational.err
    assert main(["report", str(base)]) == 0
