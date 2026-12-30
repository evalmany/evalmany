"""Both language implementations use this case-file corpus."""

from __future__ import annotations

import json
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from evalmany.cases import read_toml_cases, read_yaml_cases, read_yaml_mapping
from evalmany.core import EvalCase
from evalmany.core.util import canonical_json

FOLDER = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "read-case-files"
FILES: dict[str, dict[str, Any]] = json.loads((FOLDER / "expected.json").read_text("utf-8"))[
    "files"
]
UNREADABLE = json.loads((FOLDER / "errors.json").read_text("utf-8"))
READERS = {"yaml": read_yaml_cases, "mapping": read_yaml_mapping, "toml": read_toml_cases}


def test_corpus_lists_every_file() -> None:
    names = {file.name for file in FOLDER.iterdir() if file.suffix in {".yaml", ".toml"}}
    assert set(FILES) == names


@pytest.mark.parametrize("row", UNREADABLE["rows"])
def test_unreadable_file_keeps_its_cause(row: dict[str, str], tmp_path: Path) -> None:
    file = tmp_path / f"entry{row['suffix']}"
    if row["entry"] == "directory":
        file.mkdir()
    with pytest.raises(OSError, match="cannot read the file") as caught:
        READERS[row["reader"]](file)
    assert str(caught.value) == UNREADABLE["message"].replace("{file}", str(file))
    assert isinstance(caught.value.__cause__, OSError)


def _place(file: Path, error: dict[str, Any]) -> str:
    """Where the message starts: a line, a row of a source without lines, or the file alone."""
    if "line" in error:
        return f"{file}:{error['line']}"
    if "row" in error:
        return f"{file}: row {error['row']}"
    return str(file)


@pytest.mark.parametrize("name", list(FILES))
def test_shared_corpus(name: str) -> None:
    fixture = FILES[name]
    file = FOLDER / name
    reader = read_yaml_cases if file.suffix == ".yaml" else read_toml_cases
    if "error" in fixture:
        expected = fixture["error"]
        reason = expected["reason"].replace("{file}", str(file))
        with pytest.raises(TypeError) as caught:
            reader(file)
        assert str(caught.value) == f"{_place(file, expected)}: {reason}"
    else:
        assert reader(file) == [EvalCase(**row) for row in fixture["cases"]]


@pytest.mark.parametrize("name", [name for name in FILES if name.endswith(".yaml")])
def test_mapping_reader_has_the_yaml_rules_of_the_corpus(name: str) -> None:
    fixture = FILES[name]
    file = FOLDER / name
    expected = fixture.get("mapping")
    if expected is None:
        expected = (
            {"error": fixture["error"]}
            if "error" in fixture
            else {"value": {"cases": fixture["cases"]}}
        )
    if "error" in expected:
        error = expected["error"]
        reason = error["reason"].replace("{file}", str(file))
        with pytest.raises(TypeError) as caught:
            read_yaml_mapping(file)
        assert str(caught.value) == f"{_place(file, error)}: {reason}"
    else:
        assert canonical_json(read_yaml_mapping(file)) == canonical_json(expected["value"])


def test_leading_blank_blocks_use_linear_event_work(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from evalmany.cases import _yaml

    original = _yaml._walk_events
    visits = attempts = 0

    def inspect(events: Iterator[Any], lines: list[str], file: str) -> tuple[int, TypeError | None]:
        nonlocal visits, attempts
        attempts += 1

        def counted() -> Iterator[Any]:
            nonlocal visits
            for event in events:
                visits += 1
                yield event

        return original(counted(), lines, file)

    monkeypatch.setattr(_yaml, "_walk_events", inspect)
    work: list[int] = []
    passes: list[int] = []
    for size in (4, 16):
        file = tmp_path / f"blocks-{size}.yaml"
        file.write_text(
            "cases:\n"
            + "".join(
                f"  - id: c{index}\n    input: |\n   \n"
                f"      item {index}\n        indented\n\n      tail\n"
                for index in range(size)
            ),
            encoding="utf-8",
        )
        elapsed: list[int] = []
        for _ in range(3):
            visits = attempts = 0
            start = time.perf_counter_ns()
            cases = read_yaml_cases(file)
            elapsed.append(time.perf_counter_ns() - start)
            assert [case.input for case in cases] == [
                f"\nitem {index}\n  indented\n\ntail\n" for index in range(size)
            ]
        work.append(visits)
        passes.append(attempts)
        print(f"blocks={size} events={visits} passes={attempts} best_elapsed_ns={min(elapsed)}")
    assert work[1] <= work[0] * 8
    assert passes == [1, 1]


def test_a_very_deep_document_is_refused_before_a_recursive_step() -> None:
    # Code that runs near the recursion limit, such as a finalizer, fails there at random.
    path = FOLDER / "depth-2000.yaml"
    with pytest.raises(TypeError, match="nested deeper than 64 levels") as caught:
        read_yaml_cases(path)
    assert caught.value.__cause__ is None
