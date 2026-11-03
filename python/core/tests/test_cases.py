"""The shared file corpus pins case reading and dataset hashes in both languages."""

from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import pytest

from python.core.tests.support import SPEC, read_spec
from trialkit.core import Dataset, EvalCase, dataset_hash, read_cases
from trialkit.core.hashing import hashed_cases

FOLDER = SPEC / "fixtures" / "read-cases"
FILES: dict[str, dict[str, Any]] = read_spec("fixtures/read-cases/expected.json")["files"]


def fastest(file: Path) -> float:
    timings: list[float] = []
    for _ in range(3):
        start = time.perf_counter()
        read_cases(file)
        timings.append(time.perf_counter() - start)
    return min(timings)


def test_corpus_covers_every_file() -> None:
    names = {file.name for file in FOLDER.iterdir() if file.suffix in {".jsonl", ".csv"}}
    assert set(FILES) == names


@pytest.mark.parametrize("name", list(FILES))
def test_shared_corpus(name: str) -> None:
    fixture = FILES[name]
    file = FOLDER / name
    if "error" in fixture:
        error = fixture["error"]
        reason = error["reason"].replace("{file}", str(file))
        with pytest.raises(TypeError) as caught:
            read_cases(file)
        assert str(caught.value) == f"{file}:{error['line']}: {reason}"
    else:
        cases = read_cases(file)
        assert hashed_cases(Dataset(cases=cases)) == fixture["cases"]
        assert dataset_hash(Dataset(cases=cases)) == fixture["hash"]


def test_file_and_inline_cases_have_the_same_hash() -> None:
    cases = read_cases(FOLDER / "valid.jsonl")
    inline = [EvalCase(**fields) for fields in FILES["valid.jsonl"]["cases"]]
    assert dataset_hash(Dataset(cases=cases)) == dataset_hash(Dataset(cases=inline))


def test_empty_file_missing_input_and_unknown_extension(tmp_path: Path) -> None:
    empty = tmp_path / "empty.jsonl"
    missing = tmp_path / "missing.jsonl"
    empty.write_text(" \t\n", encoding="utf-8")
    missing.write_text('{"id":"x"}\n', encoding="utf-8")
    with pytest.raises(TypeError) as caught:
        read_cases(empty)
    assert str(caught.value) == f"{empty}:1: the file has no cases"
    with pytest.raises(TypeError) as caught:
        read_cases(missing)
    assert str(caught.value) == f"{missing}:1: dataset.cases[0].input is required"
    with pytest.raises(ValueError, match=r"file\.txt"):
        read_cases(tmp_path / "file.txt")


def test_quoted_csv_value_spans_file_chunks(tmp_path: Path) -> None:
    file = tmp_path / "large.csv"
    prefix = "x" * 200_000
    file.write_bytes(f'id,input,expected\r\nlarge,"{prefix},\r\n""quoted""",ok\r\n'.encode())
    assert read_cases(file) == [EvalCase(id="large", input=f'{prefix},\r\n"quoted"', expected="ok")]


def test_reader_grows_linearly(tmp_path: Path) -> None:
    file = tmp_path / "cases.jsonl"
    rows = [json.dumps({"id": f"c{id}", "input": id}) + "\n" for id in range(2000)]
    file.write_text("".join(rows), encoding="utf-8")
    small = fastest(file)
    rows.extend(json.dumps({"id": f"c{id}", "input": id}) + "\n" for id in range(2000, 8000))
    file.write_text("".join(rows), encoding="utf-8")
    large = fastest(file)
    assert large / small < 8
