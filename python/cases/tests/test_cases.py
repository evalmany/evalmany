"""Behavior of the YAML and TOML case readers."""

from __future__ import annotations

import builtins
from pathlib import Path
from typing import Any

import pytest

from trialkit.cases import read_toml_cases, read_yaml_cases, read_yaml_mapping
from trialkit.core import EvalCase


def test_yaml_and_toml_cases(tmp_path: Path) -> None:
    yaml = tmp_path / "cases.yaml"
    toml = tmp_path / "cases.toml"
    yaml.write_text(
        "cases:\n  - id: hello\n    input: |\n      Hello\n      world\n", encoding="utf-8"
    )
    toml.write_text('[[cases]]\nid = "hello"\ninput = """\nHello\nworld\n"""\n', encoding="utf-8")
    expected = [EvalCase(id="hello", input="Hello\nworld\n")]
    assert read_yaml_cases(yaml) == expected
    assert read_toml_cases(toml) == expected


def test_yaml_mapping_is_plain_data_with_block_scalars_lists_and_nested_mappings(
    tmp_path: Path,
) -> None:
    file = tmp_path / "template.yaml"
    file.write_text(
        'id: custom\nversion: "1"\nsystem: |\n  First line.\n  Second line.\n'
        "user: >-\n  Folded\n  text.\nclosing: |-\n  Kept as written.\n\n  After a blank line.\n"
        "evidence: [request, answer]\n"
        "choices:\n  good: 1\n  bad: 0\nnothing: null\n",
        encoding="utf-8",
    )
    mapping = read_yaml_mapping(file)
    assert mapping == {
        "id": "custom",
        "version": "1",
        "system": "First line.\nSecond line.\n",
        "user": "Folded text.",
        "closing": "Kept as written.\n\nAfter a blank line.",
        "evidence": ["request", "answer"],
        "choices": {"good": 1, "bad": 0},
        "nothing": None,
    }
    # `load_template` takes the mappings and lists of the standard library, and nothing else.
    assert type(mapping) is dict
    assert type(mapping["evidence"]) is list


@pytest.mark.parametrize(
    ("second_key", "problem"),
    [
        (r"😀\uD800", "2: YAML mapping keys must be unique"),
        (r"😀\uD801", "1: a string has a lone surrogate"),
    ],
)
def test_yaml_compares_keys_with_unpaired_surrogates_before_rejecting_them(
    tmp_path: Path, second_key: str, problem: str
) -> None:
    file = tmp_path / "keys.yaml"
    file.write_text(f'"\\uD83D\\uDE00\\uD800": 1\n"{second_key}": 2\n', encoding="utf-8")

    with pytest.raises(TypeError) as caught:
        read_yaml_mapping(file)
    assert str(caught.value) == f"{file}:{problem}"


@pytest.mark.parametrize(
    "text",
    ["- a\n- b\n", "text\n", "", "# nothing here\n"],
    ids=["a sequence", "a scalar", "an empty file", "a file of comments"],
)
def test_yaml_mapping_refuses_a_root_that_is_no_mapping(tmp_path: Path, text: str) -> None:
    file = tmp_path / "root.yaml"
    file.write_text(text, encoding="utf-8")
    with pytest.raises(TypeError) as caught:
        read_yaml_mapping(file)
    assert str(caught.value) == f"{file}:1: the document must be a mapping"


def test_yaml_mapping_names_its_own_function_for_a_path_that_is_no_file_name() -> None:
    with pytest.raises(
        TypeError, match=r'^read_yaml_mapping: path must be a non-empty string, got ""$'
    ):
        read_yaml_mapping("")


def test_missing_yaml_parser_is_optional(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    file = tmp_path / "cases.yaml"
    file.write_text("cases: [{id: x, input: 1}]\n", encoding="utf-8")
    original = builtins.__import__

    def missing(name: str, *args: Any, **kwargs: Any) -> Any:
        if name == "ruamel.yaml":
            raise ModuleNotFoundError("No module named 'ruamel'", name="ruamel")
        return original(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", missing)
    with pytest.raises(ImportError, match=r"pip install trialkit-cases\[yaml\]"):
        read_yaml_cases(file)
    with pytest.raises(
        ImportError, match=r"^read_yaml_mapping requires ruamel\.yaml; pip install trialkit-cases"
    ):
        read_yaml_mapping(file)
    toml = tmp_path / "cases.toml"
    toml.write_text('[[cases]]\nid = "x"\ninput = 1\n', encoding="utf-8")
    assert read_toml_cases(toml) == [EvalCase(id="x", input=1)]


def test_yaml_core_schema_and_dates(tmp_path: Path) -> None:
    file = tmp_path / "cases.yaml"
    file.write_text(
        'cases: [{id: x, input: [no, on, 010, 0b10, 1_000, .1e2, "2025-01-01"]}]\n',
        encoding="utf-8",
    )
    assert read_yaml_cases(file)[0].input == ["no", "on", 10, "0b10", "1_000", 10, "2025-01-01"]
    file.write_text("cases: [{id: x, input: 2025-01-01}]\n", encoding="utf-8")
    with pytest.raises(TypeError, match="timestamp"):
        read_yaml_cases(file)


def test_toml_rejects_inexact_integer_and_datetime(tmp_path: Path) -> None:
    file = tmp_path / "cases.toml"
    file.write_text('[[cases]]\nid = "x"\ninput = 9007199254740993\n', encoding="utf-8")
    with pytest.raises(TypeError, match="exactly"):
        read_toml_cases(file)
    file.write_text('[[cases]]\nid = "x"\ninput = 1979-05-27T07:32:00Z\n', encoding="utf-8")
    with pytest.raises(TypeError, match=r"date|time"):
        read_toml_cases(file)


@pytest.mark.parametrize(
    ("text", "reason"),
    [
        ("cases: [{id: x, input: 1, input: 2}]\n", "keys must be unique"),
        ("cases: [{id: x, input: {1: value}}]\n", "keys must be strings"),
        ("cases: [{id: x, input: !!binary SGVsbG8=}]\n", "YAML binary values"),
        ("cases: [{id: x, input: !!set {a: null}}]\n", "YAML sets"),
        ("cases: [{id: x, input: !custom value}]\n", "YAML tags"),
        ("cases: [{id: x, input: !!int 0b10}]\n", "YAML tags"),
        ("cases: [{id: x, input: !!bool yes}]\n", "YAML tags"),
        ("cases: [{id: x, input: &shared hello, expected: *shared}]\n", "aliases"),
        ("cases: [{id: x, input: 1}]\n---\ncases: []\n", "one document"),
        ("%YAML 1.1\n---\ncases: [{id: x, input: no}]\n", "only YAML 1.2"),
        ("cases: [{id: x, input: .nan}]\n", "non-finite"),
        ("cases: [{id: x, input: 9007199254740993}]\n", "exactly"),
        ("cases: [{id: x, input: 1}]\nextra: true\n", "unknown key"),
        ("cases: []\n", "no cases"),
    ],
)
def test_yaml_rejects_invalid_documents(tmp_path: Path, text: str, reason: str) -> None:
    file = tmp_path / "invalid.yaml"
    file.write_text(text, encoding="utf-8")
    with pytest.raises(TypeError) as caught:
        read_yaml_cases(file)
    assert str(caught.value).startswith(str(file))
    assert reason in str(caught.value)


@pytest.mark.parametrize(
    ("text", "reason"),
    [
        ('[[cases]]\nid = "x"\ninput = 1\ninput = 2\n', "TOML"),
        ('[[cases]]\nid = "x"\ninput = inf\n', "non-finite"),
        ('[[cases]]\nid = "x"\ninput = 1979-05-27\n', "date"),
        ('[[cases]]\nid = "x"\ninput = 07:32:00\n', "time"),
        ('extra = 1\n[[cases]]\nid = "x"\ninput = 1\n', "unknown key"),
        ("cases = []\n", "no cases"),
    ],
)
def test_toml_rejects_invalid_documents(tmp_path: Path, text: str, reason: str) -> None:
    file = tmp_path / "invalid.toml"
    file.write_text(text, encoding="utf-8")
    with pytest.raises(TypeError) as caught:
        read_toml_cases(file)
    assert str(caught.value).startswith(str(file))
    assert reason in str(caught.value)


def test_integer_values_must_be_exactly_representable(tmp_path: Path) -> None:
    yaml = tmp_path / "numbers.yaml"
    toml = tmp_path / "numbers.toml"
    yaml.write_text("cases: [{id: x, input: 9007199254740994}]\n", encoding="utf-8")
    toml.write_text('[[cases]]\nid = "x"\ninput = 9007199254740994\n', encoding="utf-8")
    expected = [EvalCase(id="x", input=9007199254740994)]
    assert read_yaml_cases(yaml) == expected
    assert read_toml_cases(toml) == expected


def test_huge_integers_raise_case_file_errors(tmp_path: Path) -> None:
    digits = "9" * 5000
    yaml = tmp_path / "huge.yaml"
    toml = tmp_path / "huge.toml"
    yaml.write_text(f"cases: [{{id: x, input: {digits}}}]\n", encoding="utf-8")
    toml.write_text(f'[[cases]]\nid = "x"\ninput = {digits}\n', encoding="utf-8")
    for file, reader in ((yaml, read_yaml_cases), (toml, read_toml_cases)):
        with pytest.raises(TypeError) as caught:
            reader(file)
        assert str(caught.value).startswith(str(file))


@pytest.mark.parametrize("kind", ["yaml", "toml"])
@pytest.mark.parametrize(
    ("levels", "error"),
    [(61, None), (62, "nested deeper than 64 levels"), (2000, "nested deeper than 64 levels")],
)
def test_document_nesting_limit(tmp_path: Path, kind: str, levels: int, error: str | None) -> None:
    nested = "[" * levels + "0" + "]" * levels
    file = tmp_path / f"deep.{kind}"
    if kind == "yaml":
        file.write_text(f"cases:\n  - id: deep\n    input: {nested}\n", encoding="utf-8")
        reader = read_yaml_cases
    else:
        file.write_text(f'[[cases]]\nid = "deep"\ninput = {nested}\n', encoding="utf-8")
        reader = read_toml_cases
    if error is not None:
        with pytest.raises(TypeError) as caught:
            reader(file)
        line = 3 if kind == "yaml" else 1
        assert str(caught.value) == f"{file}:{line}: {error}"
        return
    value = reader(file)[0].input
    for _ in range(levels):
        assert isinstance(value, list)
        assert len(value) == 1
        value = value[0]
    assert value == 0


@pytest.mark.parametrize("kind", ["yaml", "toml"])
@pytest.mark.parametrize(("levels", "error"), [(61, None), (62, "nested deeper than 64 levels")])
def test_mapping_nesting_limit(tmp_path: Path, kind: str, levels: int, error: str | None) -> None:
    file = tmp_path / f"mapping.{kind}"
    if kind == "yaml":
        nested = "{v: " * levels + "0" + "}" * levels
        file.write_text(f"cases:\n  - id: deep\n    input: {nested}\n", encoding="utf-8")
        reader = read_yaml_cases
    else:
        nested = "{v = " * levels + "0" + "}" * levels
        file.write_text(f'[[cases]]\nid = "deep"\ninput = {nested}\n', encoding="utf-8")
        reader = read_toml_cases
    if error is not None:
        with pytest.raises(TypeError) as caught:
            reader(file)
        line = 3 if kind == "yaml" else 1
        assert str(caught.value) == f"{file}:{line}: {error}"
        return
    value = reader(file)[0].input
    for _ in range(levels):
        assert isinstance(value, dict)
        assert set(value) == {"v"}
        value = value["v"]
    assert value == 0
