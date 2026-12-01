"""Both language implementations use this case-file corpus."""

from __future__ import annotations

import json
import re
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from trialkit.cases import read_toml_cases, read_yaml_cases, read_yaml_mapping
from trialkit.core import EvalCase

FOLDER = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "read-case-files"
FILES: dict[str, dict[str, Any]] = json.loads((FOLDER / "expected.json").read_text("utf-8"))[
    "files"
]
UNREADABLE = json.loads((FOLDER / "errors.json").read_text("utf-8"))
READERS = {"yaml": read_yaml_cases, "mapping": read_yaml_mapping, "toml": read_toml_cases}
# The case reader refuses a file for its YAML or for its cases. The mapping reader has the same YAML
# rules and no case rules: it refuses the first kind with the same message, and reads the second.
CASE_RULE = re.compile(r"\bcases\b|dataset|unknown key")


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


def _mapping_reason(name: str, error: dict[str, Any] | None) -> str | None:
    """The reason `read_yaml_mapping` must give for a file of the corpus, or None to read it."""
    if name == "not-a-mapping.yaml":
        return "the document must be a mapping"
    if error is None or CASE_RULE.search(error["reason"]):
        return None
    return str(error["reason"])


@pytest.mark.parametrize("name", [name for name in FILES if name.endswith(".yaml")])
def test_mapping_reader_has_the_yaml_rules_of_the_corpus(name: str) -> None:
    fixture = FILES[name]
    file = FOLDER / name
    error = fixture.get("error")
    reason = _mapping_reason(name, error)
    if error is not None and reason is not None:
        with pytest.raises(TypeError) as caught:
            read_yaml_mapping(file)
        assert str(caught.value) == f"{_place(file, error)}: {reason}"
        return
    mapping = read_yaml_mapping(file)
    if "cases" in fixture:
        assert [row["id"] for row in mapping["cases"]] == [row["id"] for row in fixture["cases"]]


def test_leading_blank_blocks_use_linear_event_work(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from trialkit.cases import _yaml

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
