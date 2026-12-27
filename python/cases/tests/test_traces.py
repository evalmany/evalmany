"""The TypeScript and Python trace readers share these export fixtures."""

from __future__ import annotations

import gc
import inspect
import json
import os
import stat
import warnings
from dataclasses import replace
from pathlib import Path
from typing import Any, cast

import pytest

from evalmany.cases import (
    MISSING,
    Trace,
    TraceContent,
    TraceProblem,
    cases_from_traces,
    read_traces,
    write_cases,
    write_trace_evidence,
)
from evalmany.core import EvalCase, cases_from_rows
from evalmany.core.internal import case_row
from evalmany.core.util import canonical_json, sha256_hex

FOLDER = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "traces"
EXPECTED: dict[str, dict[str, Any]] = json.loads((FOLDER / "expected.json").read_text("utf-8"))
SCORE_BELOW: list[dict[str, Any]] = json.loads((FOLDER / "score-below.json").read_text("utf-8"))
CONFLICTS = json.loads((FOLDER / "projection-conflicts.json").read_text("utf-8"))
SKIPPED_REDACTION = json.loads((FOLDER / "skipped-redaction.json").read_text("utf-8"))
ANY_VALUE_DEPTH = json.loads((FOLDER / "any-value-depth.json").read_bytes())


@pytest.mark.parametrize("row", ANY_VALUE_DEPTH, ids=lambda row: str(row["depth"]))
def test_any_value_depth(row: dict[str, Any], tmp_path: Path) -> None:
    encoded: Any = {"stringValue": "leaf"}
    decoded: Any = row.get("value")
    for _ in range(row["depth"]):
        encoded = {"arrayValue": {"values": [encoded]}}
        decoded = [decoded]
    path = tmp_path / "depth.json"
    span = {
        "traceId": "a" * 32,
        "spanId": "b" * 16,
        "name": "depth",
        "startTimeUnixNano": "1",
        "endTimeUnixNano": "2",
        "attributes": [{"key": "nested", "value": encoded}],
    }
    path.write_text(json.dumps([span]), encoding="utf-8")

    found = read_traces([path])
    if "reason" in row:
        assert found.traces == []
        assert [problem.reason for problem in found.problems] == [row["reason"]]
    else:
        assert found.problems == []
        assert found.traces[0].spans[0]["attributes"]["nested"] == decoded


@pytest.mark.parametrize("file", list(EXPECTED))
def test_shared_trace(file: str) -> None:
    row = EXPECTED[file]
    found = read_traces([FOLDER / file])
    assert found.problems == []
    assert len(found.traces) == 1
    trace = found.traces[0]
    assert trace.trace_id == row["traceId"]
    assert trace.root_span_id == row["rootId"]
    assert len(trace.spans) == row["spans"]
    assert trace.start == row["start"]
    assert list(trace.spans) == row["normalizedSpans"]
    assert trace.spans[0]["spanId"] == row["rootId"]
    result = cases_from_traces(found.traces, redact=None)
    assert len(result.cases) == 1
    case = result.cases[0]
    case_id = "trace-" + sha256_hex(canonical_json(row["input"]))
    assert case_id == row["id"]
    assert case.id == case_id
    assert case.input == row["input"]
    assert list(case.tags) == ["trace"]
    assert case.expected is None
    assert case.metadata["trace.id"] == row["traceId"]
    assert case.metadata["trace.spanId"] == row["inputSpanId"]
    assert case.metadata["trace.file"] == file
    if "service" in row:
        assert case.metadata["trace.service"] == row["service"]
    evidence = result.evidence[0]
    assert evidence["id"] == case_id
    assert evidence["traceId"] == row["traceId"]
    assert evidence["output"] == row["output"]
    if "score" in row:
        assert evidence["scores"]["quality"] == row["score"]
    if "scores" in row:
        assert trace.scores == row["scores"]


PROBLEMS: dict[str, dict[str, Any]] = json.loads((FOLDER / "problems.json").read_text("utf-8"))


@pytest.mark.parametrize("file", list(PROBLEMS))
def test_shared_problems(file: str) -> None:
    # Both readers keep the listed traces and report the same problems.
    row = PROBLEMS[file]
    path = FOLDER / file
    found = read_traces([path])
    assert len(found.traces) == row["traces"]
    if "traceIds" in row:
        assert [trace.trace_id for trace in found.traces] == row["traceIds"]
    if "rootAttributes" in row:
        assert [trace.spans[0]["attributes"] for trace in found.traces] == row["rootAttributes"]
    if "rootEnds" in row:
        assert [trace.spans[0]["end"] for trace in found.traces] == row["rootEnds"]
    if "rootStatuses" in row:
        assert [trace.spans[0]["status"] for trace in found.traces] == row["rootStatuses"]
    if "recordOrders" in row:
        assert [list(trace.record_order) for trace in found.traces] == row["recordOrders"]
    assert [
        {
            key: value
            for key, value in {
                "line": problem.line,
                "traceId": problem.trace_id,
                "reason": problem.reason,
            }.items()
            if value is not None
        }
        for problem in found.problems
    ] == [
        {**problem, "reason": problem["reason"].replace("{file}", str(path))}
        for problem in row["problems"]
    ]


def test_bad_record_source_differs_from_trace_finalization_source() -> None:
    directory = FOLDER / "provenance"
    expected = json.loads((directory / "expected.json").read_text("utf-8"))
    found = read_traces([directory / file for file in expected["files"]])
    assert found.problems == [
        TraceProblem(
            str(directory / row["file"]),
            row["reason"],
            line=row.get("line"),
            trace_id=row.get("traceId"),
        )
        for row in expected["problems"]
    ]
    (trace,) = found.traces
    assert trace.file == expected["trace"]["file"]
    assert trace.trace_id == expected["trace"]["traceId"]
    assert list(trace.record_order) == expected["trace"]["recordOrder"]
    assert [span["spanId"] for span in trace.spans] == expected["trace"]["spanOrder"]


def test_a_folder_without_a_jsonl_file_is_a_problem_and_the_other_paths_are_still_read(
    tmp_path: Path,
) -> None:
    empty = tmp_path / "empty"
    empty.mkdir()

    found = read_traces([empty, FOLDER / "phoenix.jsonl"])

    assert len(found.traces) == 1
    assert [(problem.file, problem.reason, problem.line) for problem in found.problems] == [
        (str(empty), f"no .jsonl file in {empty}", None)
    ]


def test_nested_exports_use_utf16_order_and_deduplicate_before_reading(tmp_path: Path) -> None:
    root = tmp_path / "folder"
    child = root / "child"
    child.mkdir(parents=True)
    astral = child / "😀.jsonl"
    astral.write_bytes((FOLDER / "phoenix.jsonl").read_bytes())
    (child / "\uff01.jsonl").write_bytes((FOLDER / "langfuse.jsonl").read_bytes())
    (child / "ignored.json").write_text("invalid JSON", "utf-8")
    other = tmp_path / "other"
    other.mkdir()
    (other / "ignored.jsonl").write_text("invalid JSON", "utf-8")
    try:
        (root / "directory-link.jsonl").symlink_to(other, target_is_directory=True)
    except OSError as error:
        # Windows can deny symlink privileges. Exercise the rest regardless.
        if getattr(error, "winerror", None) != 1314:
            raise

    found = read_traces([f"{child}/./😀.jsonl", child, root, astral])

    assert found.problems == []
    assert [trace.trace_id for trace in found.traces] == [
        EXPECTED["phoenix.jsonl"]["traceId"],
        EXPECTED["langfuse.jsonl"]["traceId"],
    ]
    with pytest.raises(FileNotFoundError):
        read_traces([root / "missing"])


def test_pipe_modes_are_excluded_and_a_broken_link_is_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "regular.jsonl").write_bytes((FOLDER / "phoenix.jsonl").read_bytes())
    pipe_names = {"pipe.jsonl", "pipe-link.jsonl"}
    real_stat = os.stat

    def entry_stat(path: Any, *args: Any, **kwargs: Any) -> os.stat_result:
        if os.path.basename(os.fspath(path)) in pipe_names:
            return os.stat_result((stat.S_IFIFO, 0, 0, 0, 0, 0, 0, 0, 0, 0))
        return real_stat(path, *args, **kwargs)

    # Substitute file types even on a platform that cannot create a native pipe.
    monkeypatch.setattr(
        os,
        "walk",
        lambda *_args, **_kwargs: [
            (str(tmp_path), [], ["regular.jsonl", "broken.jsonl", *sorted(pipe_names)])
        ],
    )
    monkeypatch.setattr(os, "stat", entry_stat)

    found = read_traces([tmp_path])
    assert [trace.trace_id for trace in found.traces] == [EXPECTED["phoenix.jsonl"]["traceId"]]
    assert [problem.file for problem in found.problems] == [str(tmp_path / "broken.jsonl")]
    assert found.problems[0].reason.startswith("cannot read the file (")


def test_a_json_file_is_one_document_and_the_same_lines_in_a_jsonl_file_are_lines(
    tmp_path: Path,
) -> None:
    lines = json.dumps({"data": []}) + "\n" + json.dumps({"data": []}) + "\n"
    (tmp_path / "rows.json").write_text(lines, "utf-8")
    (tmp_path / "rows.jsonl").write_text(lines, "utf-8")

    as_document = read_traces([tmp_path / "rows.json"])
    as_lines = read_traces([tmp_path / "rows.jsonl"])

    assert [(problem.line, problem.reason) for problem in as_document.problems] == [
        (1, "invalid JSON")
    ]
    assert as_lines.problems == []


def test_a_picker_function_reports_a_missing_value_with_missing_and_a_value_with_none() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces

    missing = cases_from_traces(traces, redact=None, input=lambda _: MISSING)
    nothing = cases_from_traces(traces, redact=None, input=lambda _: None)
    no_output = cases_from_traces(traces, redact=None, output=lambda _: MISSING)

    assert missing.cases == []
    assert [(item.trace_id, item.reason) for item in missing.skipped] == [
        (traces[0].trace_id, "no input")
    ]
    assert nothing.cases[0].input is None
    assert "output" not in no_output.evidence[0]


@pytest.mark.parametrize("row", SKIPPED_REDACTION["scenarios"], ids=lambda row: row["name"])
def test_skipped_redaction(row: dict[str, Any]) -> None:
    source = read_traces([FOLDER / SKIPPED_REDACTION["source"]]).traces[0]
    trace = replace(source, trace_id=SKIPPED_REDACTION["traceId"])
    attribute = SKIPPED_REDACTION["inputAttribute"]

    def redact(content: TraceContent) -> TraceContent:
        assert content["input"] is None
        assert content["traceId"] == trace.trace_id
        assert content["spanId"] == trace.root_span_id
        assert content["reason"] == f"no {attribute}"
        assert "output" not in content
        if row["policy"] == "throw":
            raise RuntimeError(row["error"])
        redacted: TraceContent = {**content, "input": "not a case", "traceId": "redacted-trace"}
        if row["policy"] == "omit-reason":
            del redacted["reason"]
        else:
            redacted["reason"] = "input unavailable"
        return redacted

    policy = None if row["policy"] == "none" else redact
    if "error" in row:
        error_type = RuntimeError if row["policy"] == "throw" else TypeError
        with pytest.raises(error_type, match=row["error"]):
            cases_from_traces([trace], input=attribute, redact=policy)
        return
    result = cases_from_traces([trace], input=attribute, redact=policy)
    assert [{"traceId": item.trace_id, "reason": item.reason} for item in result.skipped] == row[
        "skipped"
    ]
    assert result.cases == []
    assert result.evidence == []


@pytest.mark.parametrize("input_attribute", ["input.value", "missing"])
def test_redactor_exception_propagates_unchanged(input_attribute: str) -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    refusal = RuntimeError("app refused trace data")

    def redact(_: TraceContent) -> TraceContent:
        raise refusal

    with pytest.raises(RuntimeError) as caught:
        cases_from_traces(traces, input=input_attribute, redact=redact)
    assert caught.value is refusal


def test_invalid_lines_and_traces_are_problems() -> None:
    found = read_traces([FOLDER / "invalid.jsonl"])
    assert found.traces == []
    assert len(found.problems) == 3
    assert all(problem.file == str(FOLDER / "invalid.jsonl") for problem in found.problems)
    assert found.problems[0].line == 1
    assert [problem.trace_id for problem in found.problems[1:]] == [
        "dddddddddddddddddddddddddddddddd",
        "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    ]


def test_shared_json_text_depth_limit(tmp_path: Path) -> None:
    file = tmp_path / "depth.jsonl"
    deep = '{"data":[],"ignored":' + "[" * 500 + "0" + "]" * 500 + "}"
    quoted = json.dumps({"data": [], "note": "[" * 600})
    valid = (FOLDER / "phoenix.jsonl").read_text("utf-8")
    file.write_text(f"{deep}\n{quoted}\n{valid}", "utf-8")
    found = read_traces([file])
    assert len(found.problems) == 1
    assert found.problems[0].line == 1
    assert found.problems[0].reason == "invalid JSON: nested deeper than 500 levels"
    assert len(found.traces) == 1


def test_embedded_json_depth_is_reported() -> None:
    found = read_traces([FOLDER / "embedded-depth.jsonl"])
    assert found.traces == []
    assert len(found.problems) == 4
    assert [problem.reason for problem in found.problems] == [
        "invalid JSON: nested deeper than 500 levels"
    ] * 4


def _syntax_source(row: dict[str, Any], index: int, variant: str) -> dict[str, Any]:
    trace_id, span_id = f"{index:032x}", f"{index:016x}"
    field = "input" if variant.endswith("input") else "output"
    if variant.startswith("langfuse"):
        return {
            "traceId": trace_id,
            "id": span_id,
            "name": row["name"],
            "startTime": "2023-11-14T22:13:20Z",
            "endTime": "2023-11-14T22:13:21Z",
            field: row["text"],
        }
    return {
        "trace_id": trace_id,
        "span_id": span_id,
        "name": row["name"],
        "start_time_unix_nano": "1700000000000000000",
        "end_time_unix_nano": "1700000001000000000",
        "attributes": [
            {"key": f"{field}.value", "value": {"string_value": row["text"]}},
            {"key": f"{field}.mime_type", "value": {"string_value": "application/json"}},
        ],
    }


def test_embedded_json_syntax_and_plaintext(tmp_path: Path) -> None:
    rows: list[dict[str, Any]] = json.loads(
        (FOLDER / "embedded-json-syntax.json").read_text("utf-8")
    )
    variants = ("langfuse-input", "langfuse-output", "otel-input", "otel-output")
    entries = [
        (row, variant, index * len(variants) + variant_index + 1)
        for index, row in enumerate(rows)
        for variant_index, variant in enumerate(variants)
    ]
    file = tmp_path / "embedded.jsonl"
    file.write_text(
        "".join(
            json.dumps(_syntax_source(row, index, variant)) + "\n"
            for row, variant, index in entries
        ),
        "utf-8",
    )
    found = read_traces([file])
    traces = {trace.trace_id: trace for trace in found.traces}
    problems = {problem.trace_id: problem for problem in found.problems}
    for row, variant, index in entries:
        trace_id = f"{index:032x}"
        label = f"{row['name']}: {variant}"
        if row["expect"] == "too-deep":
            assert problems[trace_id].reason == "invalid JSON: nested deeper than 500 levels", label
            assert trace_id not in traces, label
        else:
            assert trace_id not in problems, label
            field = "input" if variant.endswith("input") else "output"
            value = row["value"] if row["expect"] == "parsed" else row["text"]
            assert traces[trace_id].spans[0]["attributes"][f"{field}.value"] == value, label


def test_invalid_trees_and_missing_mime_input() -> None:
    found = read_traces([FOLDER / "odd.jsonl"])
    assert [item.trace_id for item in found.problems] == [
        "11111111111111111111111111111111",
        "22222222222222222222222222222222",
        "33333333333333333333333333333333",
    ]
    assert len(found.traces) == 1
    draft = cases_from_traces(found.traces, redact=None)
    assert draft.cases == []
    assert draft.skipped[0].reason == "no input.value"


def test_core_span_count_and_size_limits(tmp_path: Path) -> None:
    trace_id = "1234567890abcdef1234567890abcdef"

    def span(index: int) -> dict[str, Any]:
        row: dict[str, Any] = {
            "trace_id": trace_id,
            "span_id": f"{index + 1:016x}",
            "name": "span",
            "start_time_unix_nano": "1700000000000000000",
            "end_time_unix_nano": "1700000000000000001",
            "attributes": [],
        }
        if index:
            row["parent_span_id"] = "0000000000000001"
        return row

    file = tmp_path / "many.jsonl"
    file.write_text(json.dumps({"data": [span(index) for index in range(1001)]}), "utf-8")
    assert "1000" in read_traces([file]).problems[0].reason
    large = span(0)
    large["attributes"] = [{"key": "body", "value": {"string_value": "x" * 1_048_576}}]
    file.write_text(json.dumps({"data": [large]}), "utf-8")
    assert "1048576" in read_traces([file]).problems[0].reason


def test_input_limit_across_files(tmp_path: Path) -> None:
    for name, size in (("a.jsonl", 64 * 1024 * 1024), ("b.jsonl", 64 * 1024 * 1024 + 1)):
        with (tmp_path / name).open("wb") as stream:
            stream.truncate(size)
    with pytest.raises(ValueError, match="134217728 bytes"):
        read_traces([tmp_path])


def test_filter_and_redact_before_hashing() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces

    def redact(content: TraceContent) -> TraceContent:
        return {
            **content,
            "input": "redacted",
            "output": "safe",
            "spans": [{**span, "attributes": {}} for span in content["spans"]],
        }

    result = cases_from_traces(
        traces,
        redact=redact,
        where={
            "error": True,
            "attributes": {"deployment": "prod"},
            "score_below": {"quality": 0.5},
        },
    )
    assert result.cases[0].id == "trace-" + sha256_hex('"redacted"')
    assert result.cases[0].input == "redacted"
    assert result.evidence[0]["output"] == "safe"
    assert all(not span["attributes"] for span in result.evidence[0]["spans"])
    assert (
        cases_from_traces(traces, redact=None, where={"score_below": {"quality": 0.2}}).matched == 0
    )
    assert (
        cases_from_traces(traces, redact=None, where={"attributes": {"deployment": "test"}}).matched
        == 0
    )


@pytest.mark.parametrize("row", SCORE_BELOW, ids=lambda row: row["why"])
def test_shared_score_below(row: dict[str, Any]) -> None:
    source = read_traces([FOLDER / "otel.jsonl"]).traces[0]
    trace = replace(source, scores={"quality": float(row["score"])} if "score" in row else {})
    calls = 0

    def redact(content: TraceContent) -> TraceContent:
        nonlocal calls
        calls += 1
        return {**content, "scores": {}}

    result = cases_from_traces([trace], redact=redact, where={"score_below": {"quality": 1}})
    assert result.matched == row["matched"]
    assert len(result.cases) == row["matched"]
    assert calls == row["matched"]


def test_selects_original_scores_before_redactor_removes_them() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    calls = 0

    def redact(content: TraceContent) -> TraceContent:
        nonlocal calls
        calls += 1
        redacted: TraceContent = {**content, "scores": {}}
        redacted.pop("service", None)
        return redacted

    result = cases_from_traces(traces, redact=redact, where={"score_below": {"quality": 0.5}})
    assert result.matched == 1
    assert len(result.cases) == 1
    assert "trace.service" not in result.cases[0].metadata
    assert result.evidence[0]["scores"] == {}
    assert calls == 1
    assert (
        cases_from_traces(traces, redact=redact, where={"score_below": {"quality": 0.1}}).matched
        == 0
    )
    assert calls == 1


def test_numeric_payload_is_normalized_without_losing_timestamp_tokens() -> None:
    found = read_traces([FOLDER / "langfuse-numeric-payload.jsonl"])
    assert found.problems == []
    result = cases_from_traces(found.traces, redact=None)
    assert result.cases[0].input == {
        "start_time_unix_nano": 9007199254740992,
        "nested": [9007199254740992],
    }


def test_int_value_key_of_a_langfuse_payload_is_plain_data() -> None:
    found = read_traces([FOLDER / "langfuse-int-value-payload.jsonl"])
    assert found.problems == []
    assert [trace.spans[0]["attributes"]["output.value"] for trace in found.traces] == [
        {"intValue": 5},
        {"a": {"intValue": 5}},
        [{"int_value": 5}],
        {"intValue": 5.5},
    ]


@pytest.mark.parametrize(
    "row",
    json.loads((FOLDER / "projection.json").read_text("utf-8")),
    ids=lambda row: row["why"],
)
def test_projection_destination_boundaries(row: dict[str, Any], tmp_path: Path) -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    value: Any = "safe"
    for _ in range(row.get("depth", 0)):
        value = [value]
    if row["field"] == "spans":
        value = [{**traces[0].spans[0], "attributes": {"private": "\ud800"}}]

    def redact(content: TraceContent) -> TraceContent:
        return cast(
            TraceContent,
            {**content, "input": "safe", "output": "safe", "spans": [], row["field"]: value},
        )

    if not row["valid"]:
        with pytest.raises(TypeError, match=f"redact\\.{row['field']}"):
            cases_from_traces(traces, redact=redact)
        return
    result = cases_from_traces(traces, redact=redact)
    write_cases(tmp_path / "cases.jsonl", result.cases)
    write_trace_evidence(tmp_path / "evidence.jsonl", result.evidence)
    assert len(result.cases) == 1


def test_snapshots_reused_nested_redaction_buffers(tmp_path: Path) -> None:
    traces = read_traces([FOLDER / "otel.jsonl", FOLDER / "langfuse.jsonl"]).traces
    buffer = {"nested": {"file": ""}}

    def redact(content: TraceContent) -> TraceContent:
        buffer["nested"]["file"] = content["file"]
        return {**content, "input": buffer, "output": buffer}

    result = cases_from_traces(traces, redact=redact)
    buffer["nested"]["file"] = "changed-after-projection"
    cases_file = tmp_path / "cases.jsonl"
    evidence_file = tmp_path / "evidence.jsonl"
    write_cases(cases_file, result.cases)
    write_trace_evidence(evidence_file, result.evidence)
    rows = [json.loads(line) for line in cases_file.read_text("utf-8").splitlines()]
    evidence = [json.loads(line) for line in evidence_file.read_text("utf-8").splitlines()]
    assert len(result.cases) == 2
    for index, row in enumerate(result.cases):
        expected = {"nested": {"file": row.metadata["trace.file"]}}
        assert row.input == expected
        assert row.id == "trace-" + sha256_hex(canonical_json(expected))
        assert result.evidence[index]["output"] == expected
        assert rows[index]["input"] == expected
        assert evidence[index]["output"] == expected


def test_redacts_provenance_and_score_names_in_written_files(tmp_path: Path) -> None:
    trace = read_traces([FOLDER / "otel.jsonl"]).traces[0]
    sensitive = replace(
        trace,
        trace_id="secret-trace",
        file="secret-file",
        start="secret-time",
        resource={"service.name": "secret-service"},
        scores={"secret-score": 0.2},
    )

    def redact(content: TraceContent) -> TraceContent:
        return {
            **content,
            "input": "safe",
            "output": "safe",
            "spans": [],
            "traceId": "safe-trace",
            "spanId": "safe-span",
            "start": "safe-start",
            "file": "safe-file",
            "service": "safe-service",
            "scores": {"safe-score": 0.2},
        }

    result = cases_from_traces([sensitive], redact=redact)
    cases_file = tmp_path / "cases.jsonl"
    evidence_file = tmp_path / "cases.evidence.jsonl"
    write_cases(cases_file, result.cases)
    write_trace_evidence(evidence_file, result.evidence)
    assert "secret" not in cases_file.read_text("utf-8") + evidence_file.read_text("utf-8")
    metadata = result.cases[0].metadata
    assert metadata["trace.id"] == "safe-trace"
    assert metadata["trace.spanId"] == "safe-span"
    assert metadata["trace.start"] == "safe-start"
    assert metadata["trace.file"] == "safe-file"
    assert metadata["trace.service"] == "safe-service"
    assert result.evidence[0]["traceId"] == "safe-trace"
    assert result.evidence[0]["scores"] == {"safe-score": 0.2}


def test_limit_duplicates_and_missing_input() -> None:
    traces = read_traces(
        [FOLDER / name for name in ("langfuse.jsonl", "phoenix.jsonl", "otel.jsonl")]
    ).traces
    limited = cases_from_traces(traces, redact=None, limit=1)
    assert limited.cases[0].input == {"ticket": "langfuse"}
    assert limited.stopped_by == "limit"
    repeated = cases_from_traces(traces, redact=None, input=lambda _: "same", limit=1)
    assert len(repeated.cases) == 1
    assert repeated.discarded == 2
    assert repeated.stopped_by is None
    missing = cases_from_traces(traces, redact=None, input="does.not.exist")
    assert len(missing.skipped) == 3
    assert missing.cases == []


@pytest.mark.parametrize("row", CONFLICTS["scenarios"], ids=lambda row: row["why"])
def test_projection_reserves_input_and_id_keys(row: dict[str, Any]) -> None:
    traces = read_traces([FOLDER / name for name in CONFLICTS["sources"]]).traces
    if "repeat" in row:
        traces.append(next(trace for trace in traces if trace.file == row["repeat"]))
    existing = [
        EvalCase[Any, Any](item.get("id", EXPECTED[item["source"]]["id"]), item["input"])
        for item in row["existing"]
    ]
    picked: list[str] = []
    redacted: list[str] = []

    def output(trace: Trace) -> object:
        picked.append(trace.trace_id)
        return MISSING

    def redact(content: TraceContent) -> TraceContent:
        redacted.append(content["traceId"])
        return content

    result = cases_from_traces(
        traces, redact=redact, output=output, existing=existing, limit=row["limit"]
    )
    assert len(redacted) == row.get("examined", len(traces))
    assert picked == redacted
    ids = [EXPECTED[source]["id"] for source in row["accepted"]]
    assert [case.id for case in result.cases] == ids
    assert [(item["id"], item["traceId"]) for item in result.evidence] == [
        (EXPECTED[source]["id"], EXPECTED[source]["traceId"]) for source in row["accepted"]
    ]
    assert (result.matched, result.discarded, result.skipped) == (len(traces), row["discarded"], [])
    assert result.stopped_by == ("limit" if row["stopped"] else None)
    combined = cases_from_rows(
        [case_row(case) for case in [*existing, *result.cases]], source="combined"
    )
    assert [case.id for case in combined] == [*(case.id for case in existing), *ids]


def test_options_redaction_and_exclusive_evidence(tmp_path: Path) -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    with pytest.raises(TypeError, match="redact"):
        cases_from_traces(traces, redact=42)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="limit"):
        cases_from_traces(traces, redact=None, limit=0)
    with pytest.raises(TypeError, match=r"where\.error"):
        cases_from_traces(traces, redact=None, where={"error": None})  # type: ignore[arg-type]

    def bad(content: TraceContent) -> TraceContent:
        return {**content, "input": float("nan"), "spans": []}

    with pytest.raises((TypeError, ValueError)):
        cases_from_traces(traces, redact=bad)

    def bad_score(content: TraceContent) -> TraceContent:
        return {**content, "scores": {"bad": float("nan")}}

    def bad_id(content: TraceContent) -> TraceContent:
        return {**content, "traceId": ""}

    def bad_service(content: TraceContent) -> TraceContent:
        return {**content, "service": 42}  # type: ignore[typeddict-item]

    with pytest.raises(TypeError, match=r"redact\.scores"):
        cases_from_traces(traces, redact=bad_score)
    with pytest.raises(TypeError, match=r"redact\.traceId"):
        cases_from_traces(traces, redact=bad_id)
    with pytest.raises(TypeError, match=r"redact\.service"):
        cases_from_traces(traces, redact=bad_service)
    result = cases_from_traces(traces, redact=None)
    path = tmp_path / "draft.evidence.jsonl"
    write_trace_evidence(path, result.evidence)
    assert path.read_text("utf-8") == canonical_json(result.evidence[0]) + "\n"
    with pytest.raises(FileExistsError):
        write_trace_evidence(path, result.evidence)


def test_rejected_redactor_values_are_not_copied_into_errors() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    marker = "redact-private-marker"
    invalid: list[tuple[str, Any]] = [
        ("input", {"token": marker, "bad": object()}),
        ("output", {"token": marker, "bad": object()}),
        ("redact", marker),
        ("traceId", {"token": marker}),
        ("spanId", {"token": marker}),
        ("start", {"token": marker}),
        ("file", f"private/{marker}"),
        ("service", {"token": marker}),
        ("scores", marker),
        ("scores", {marker: marker}),
        ("spans", [{**traces[0].spans[0], "end": marker}]),
    ]
    field = ""
    value: Any = None

    def redact(content: TraceContent) -> TraceContent:
        return cast(TraceContent, value if field == "redact" else {**content, field: value})

    for field, value in invalid:
        with pytest.raises(TypeError) as caught:
            cases_from_traces(traces, redact=redact)
        message = str(caught.value)
        assert ("redact" if field == "redact" else f"redact.{field}") in message
        assert marker not in message
        assert type(value).__name__ in message
        assert getattr(caught.value, "evalmany", None) == "misuse"


def test_errors_reading_returned_redaction_data_are_opaque() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    secret = RuntimeError("private sample marker")

    class Returned(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            if key == "input":
                raise secret
            return super().__getitem__(key)

    def returns(content: TraceContent) -> TraceContent:
        return cast(TraceContent, Returned(content))

    def throws(_: TraceContent) -> TraceContent:
        raise secret

    with pytest.raises(TypeError, match="redact") as caught:
        cases_from_traces(traces, redact=returns)
    assert str(secret) not in str(caught.value)
    assert caught.value.__cause__ is None
    with pytest.raises(RuntimeError) as thrown:
        cases_from_traces(traces, redact=throws)
    assert thrown.value is secret


def test_rejects_an_untrusted_key_in_a_plain_redactor_dict() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    secret = RuntimeError("private key marker")

    class PrivateKey(str):
        __hash__ = str.__hash__

        def __eq__(self, other: object) -> bool:
            raise secret

    def redact(content: TraceContent) -> TraceContent:
        result = dict(content)
        input_value = result.pop("input")
        result[PrivateKey("input")] = input_value
        return cast(TraceContent, result)

    with pytest.raises(TypeError, match=r"redact.*keys") as caught:
        cases_from_traces(traces, redact=redact)
    assert str(secret) not in str(caught.value)
    assert caught.value.__cause__ is None


def test_snapshots_redactor_fields_before_reading_nested_scores() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces

    def redact(content: TraceContent) -> TraceContent:
        result = dict(content)

        class Scores(dict[str, float]):
            def items(self) -> Any:
                result.pop("output")
                return super().items()

        result["scores"] = Scores(quality=0.5)
        return cast(TraceContent, result)

    result = cases_from_traces(traces, redact=redact)
    assert result.evidence[0]["output"] == "bad answer"
    assert result.evidence[0]["scores"] == {"quality": 0.5}


def test_invalid_redactor_fields_are_misuse_and_local_paths_are_refused() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    invalid: list[tuple[str, dict[str, Any]]] = [
        ("traceId", {"traceId": " \ufeff "}),
        ("spanId", {"spanId": "\t"}),
        ("start", {"start": ""}),
        ("file", {"file": "/home/user/trace.jsonl"}),
        ("file", {"file": "C:\\Users\\user\\trace.jsonl"}),
        ("file", {"file": "C:trace.jsonl"}),
        ("service", {"service": " "}),
        ("scores", {"scores": {" ": 1}}),
        ("scores", {"scores": {"quality": float("nan")}}),
        ("scores", {"scores": None}),
        ("spans", {"spans": "bad"}),
        ("input", {"input": float("nan")}),
        ("output", {"output": float("nan")}),
    ]
    change: dict[str, Any] = {}

    def redact(content: TraceContent) -> TraceContent:
        return cast(TraceContent, {**content, **change})

    for name, current in invalid:
        change = current
        with pytest.raises(TypeError) as caught:
            cases_from_traces(traces, redact=redact)
        assert f"redact.{name}" in str(caught.value)
        assert getattr(caught.value, "evalmany", None) == "misuse"


def test_missing_required_redactor_fields_are_misuse() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces
    missing = ""

    def redact(content: TraceContent) -> TraceContent:
        partial: dict[str, Any] = dict(content)
        del partial[missing]
        return cast(TraceContent, partial)

    for name in ("input", "spans", "scores", "traceId", "spanId", "start", "file"):
        missing = name
        with pytest.raises(TypeError) as caught:
            cases_from_traces(traces, redact=redact)
        assert f"redact.{name}" in str(caught.value)
        assert getattr(caught.value, "evalmany", None) == "misuse"


def test_groups_across_files_in_record_order(tmp_path: Path) -> None:
    trace_id = "1234567890abcdef1234567890abcdef"

    def span(span_id: str, parent: str | None = None) -> dict[str, Any]:
        return {
            "trace_id": trace_id,
            "span_id": span_id,
            "parent_span_id": parent,
            "name": span_id,
            "start_time_unix_nano": "1700000000000000000",
            "end_time_unix_nano": "1700000000000000001",
            "attributes": [],
        }

    (tmp_path / "a.jsonl").write_text(
        json.dumps({"data": [span("2222222222222222", "1111111111111111")]}) + "\n", "utf-8"
    )
    (tmp_path / "b.jsonl").write_text(
        json.dumps({"data": [span("1111111111111111")]}) + "\n", "utf-8"
    )
    found = read_traces([tmp_path, tmp_path / "a.jsonl"])
    assert found.problems == []
    assert found.traces[0].record_order == ("2222222222222222", "1111111111111111")
    assert [item["spanId"] for item in found.traces[0].spans] == [
        "1111111111111111",
        "2222222222222222",
    ]


@pytest.mark.parametrize(
    "row",
    json.loads((FOLDER / "normalization.json").read_text("utf-8")),
    ids=lambda row: row["why"],
)
def test_trace_normalization_boundaries(row: dict[str, Any], tmp_path: Path) -> None:
    source: dict[str, Any] = {"traceId": "11111111111111111111111111111111", "name": "root"}
    if "mime" in row:
        source.update(
            spanId="1111111111111111",
            startTimeUnixNano="1704067200000000000",
            endTimeUnixNano="1704067200000000000",
            attributes=[
                {"key": "input.value", "value": {"stringValue": '{"hello":1}'}},
                {"key": "input.mime_type", "value": {"stringValue": row["mime"]}},
            ],
        )
    else:
        source.update(
            id="1111111111111111", startTime=row["start"], endTime=row["start"], input={"hello": 1}
        )
    file = tmp_path / "trace.json"
    file.write_text(json.dumps(source), encoding="utf-8")
    found = read_traces([file])
    if "error" in row:
        assert found.traces == []
        assert row["error"] in found.problems[0].reason
        return
    assert found.problems == []
    result = cases_from_traces(found.traces, redact=None)
    assert result.cases[0].input == row["input"]
    assert result.cases[0].id == row["id"]
    if "normalizedStart" in row:
        assert found.traces[0].start == row["normalizedStart"]


@pytest.mark.parametrize("empty", [True, False])
@pytest.mark.parametrize("callable_object", [True, False])
def test_async_redactors_are_rejected_before_selection(
    *, empty: bool, callable_object: bool
) -> None:
    async def redact(content: TraceContent) -> TraceContent:
        return content

    class AsyncRedactor:
        async def __call__(self, content: TraceContent) -> TraceContent:
            return content

    traces = [] if empty else read_traces([FOLDER / "otel.jsonl"]).traces
    callback = AsyncRedactor() if callable_object else redact
    with pytest.raises(TypeError, match=r"redact.*plain function.*async function") as caught:
        cases_from_traces(traces, redact=cast(Any, callback))
    assert getattr(caught.value, "evalmany", None) == "misuse"


def test_returned_redactor_coroutine_is_closed_without_warning() -> None:
    traces = read_traces([FOLDER / "otel.jsonl"]).traces

    async def later(content: TraceContent) -> TraceContent:
        return content

    returned = []

    def redact(content: TraceContent) -> TraceContent:
        coroutine = later(content)
        returned.append(coroutine)
        return cast(TraceContent, coroutine)

    with warnings.catch_warnings(record=True) as observed:
        warnings.simplefilter("always")
        with pytest.raises(TypeError, match=r"redact.*plain value.*awaitable") as caught:
            cases_from_traces(traces, redact=redact)
        assert getattr(caught.value, "evalmany", None) == "misuse"
        assert inspect.getcoroutinestate(returned[0]) == inspect.CORO_CLOSED
        returned.clear()
        gc.collect()
    assert not [warning for warning in observed if issubclass(warning.category, RuntimeWarning)]
