"""Both language implementations use this case-file corpus."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

from trialkit.cases import read_toml_cases, read_yaml_cases, read_yaml_mapping
from trialkit.core import EvalCase

FOLDER = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "read-case-files"
FILES: dict[str, dict[str, Any]] = json.loads((FOLDER / "expected.json").read_text("utf-8"))[
    "files"
]
# The case reader refuses a file for its YAML or for its cases. The mapping reader has the same YAML
# rules and no case rules: it refuses the first kind with the same message, and reads the second.
CASE_RULE = re.compile(r"\bcases\b|dataset|unknown key")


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
