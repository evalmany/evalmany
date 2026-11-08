"""Both language implementations use this case-file corpus."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.cases import read_toml_cases, read_yaml_cases
from trialkit.core import EvalCase

FOLDER = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "read-case-files"
FILES: dict[str, dict[str, Any]] = json.loads((FOLDER / "expected.json").read_text("utf-8"))[
    "files"
]


def test_corpus_lists_every_file() -> None:
    names = {file.name for file in FOLDER.iterdir() if file.suffix in {".yaml", ".toml"}}
    assert set(FILES) == names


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
