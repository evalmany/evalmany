"""The edit of `pyproject.toml`: new requirements go into the dependency group `dev`, and every
other byte of the file stays."""

from __future__ import annotations

import tomllib

import pytest

from evalmany.cli._init.toml_edit import add_requirements

WANTED = ["pytest-evalmany>=0.1.0,<0.2"]
NEW = '"pytest-evalmany>=0.1.0,<0.2"'
BLOCK = f"[dependency-groups]\ndev = [\n    {NEW},\n]\n"

# (text before, text after). Each row shows one form of the file and what init makes of it.
EDITS = {
    "no file": (None, BLOCK),
    "an empty file": ("", BLOCK),
    "a project table": (
        '[project]\nname = "x"\n',
        f'[project]\nname = "x"\n\n{BLOCK}',
    ),
    "a blank line at the end already": (
        '[project]\nname = "x"\n\n',
        f'[project]\nname = "x"\n\n{BLOCK}',
    ),
    "no final newline stays so": (
        '[project]\nname = "x"',
        f'[project]\nname = "x"\n\n{BLOCK.removesuffix(chr(10))}',
    ),
    "CRLF": (
        '[project]\r\nname = "x"\r\n',
        f'[project]\r\nname = "x"\r\n\r\n{BLOCK.replace(chr(10), chr(13) + chr(10))}',
    ),
    "a group without dev": (
        '[dependency-groups]\nlint = ["ruff"]\n',
        f'[dependency-groups]\nlint = ["ruff"]\ndev = [\n    {NEW},\n]\n',
    ),
    "a group without dev, before another table": (
        '[dependency-groups]\nlint = ["ruff"]\n\n[tool.ruff]\nline-length = 100\n',
        f'[dependency-groups]\nlint = ["ruff"]\ndev = [\n    {NEW},\n]\n'
        "\n[tool.ruff]\nline-length = 100\n",
    ),
    "an empty group table": (
        "[dependency-groups]\n",
        f"[dependency-groups]\ndev = [\n    {NEW},\n]\n",
    ),
    "a group at the end with no final newline": (
        '[dependency-groups]\nlint = ["ruff"]',
        f'[dependency-groups]\nlint = ["ruff"]\ndev = [\n    {NEW},\n]',
    ),
    "a dev array with trailing commas": (
        '[dependency-groups]\ndev = [\n  "pytest>=9",\n  "ruff",\n]\n',
        f'[dependency-groups]\ndev = [\n  "pytest>=9",\n  "ruff",\n  {NEW},\n]\n',
    ),
    "a dev array without a trailing comma": (
        '[dependency-groups]\ndev = [\n  "pytest>=9",\n  "ruff"\n]\n',
        f'[dependency-groups]\ndev = [\n  "pytest>=9",\n  "ruff",\n  {NEW}\n]\n',
    ),
    "a dev array on one line": (
        '[dependency-groups]\ndev = ["pytest>=9"]\n',
        f'[dependency-groups]\ndev = ["pytest>=9", {NEW}]\n',
    ),
    "a one-line array with a trailing comma": (
        '[dependency-groups]\ndev = ["a",]\n',
        f'[dependency-groups]\ndev = ["a", {NEW},]\n',
    ),
    "an empty array": (
        "[dependency-groups]\ndev = []\n",
        f"[dependency-groups]\ndev = [{NEW}]\n",
    ),
    "an empty array on two lines": (
        "[dependency-groups]\ndev = [\n]\n",
        f"[dependency-groups]\ndev = [\n    {NEW},\n]\n",
    ),
    "a comment after the last element": (
        '[dependency-groups]\ndev = [\n  "ruff",  # the linter\n]\n',
        f'[dependency-groups]\ndev = [\n  "ruff",  # the linter\n  {NEW},\n]\n',
    ),
    "a comment after the last element, without a comma": (
        '[dependency-groups]\ndev = [\n  "ruff"  # the linter\n]\n',
        f'[dependency-groups]\ndev = [\n  "ruff",  # the linter\n  {NEW}\n]\n',
    ),
    "an inline table in the array": (
        '[dependency-groups]\ndev = [\n  { include-group = "lint" },\n  "pytest",\n]\n',
        '[dependency-groups]\ndev = [\n  { include-group = "lint" },\n  "pytest",\n'
        f"  {NEW},\n]\n",
    ),
    "tabs": (
        '[dependency-groups]\ndev = [\n\t"pytest",\n]\n',
        f'[dependency-groups]\ndev = [\n\t"pytest",\n\t{NEW},\n]\n',
    ),
    "the closing bracket after the last element": (
        '[dependency-groups]\ndev = [\n    "pytest",\n    "ruff"]\n',
        f'[dependency-groups]\ndev = [\n    "pytest",\n    "ruff",\n    {NEW}]\n',
    ),
    "CRLF in the array": (
        '[dependency-groups]\r\ndev = [\r\n  "ruff",\r\n]\r\n',
        f'[dependency-groups]\r\ndev = [\r\n  "ruff",\r\n  {NEW},\r\n]\r\n',
    ),
    "a dotted key at the top": (
        'dependency-groups.dev = ["pytest"]\n',
        f'dependency-groups.dev = ["pytest", {NEW}]\n',
    ),
    "brackets and hashes in strings": (
        '[dependency-groups]\ndev = ["a]b", "c#d"]\n',
        f'[dependency-groups]\ndev = ["a]b", "c#d", {NEW}]\n',
    ),
    "text that looks like a table inside strings and comments": (
        '[project]\ndescription = "a [dependency-groups] # not a table"\n'
        'notes = """\n[dependency-groups]\ndev = ["trap"]\n"""\n'
        "# [dependency-groups]\n\n"
        '[dependency-groups]\ndev = ["pytest"]\n',
        '[project]\ndescription = "a [dependency-groups] # not a table"\n'
        'notes = """\n[dependency-groups]\ndev = ["trap"]\n"""\n'
        "# [dependency-groups]\n\n"
        f'[dependency-groups]\ndev = ["pytest", {NEW}]\n',
    ),
    "a quoted table name and spaces in the header": (
        '[ "dependency-groups" ]\ndev = ["pytest"]\n',
        f'[ "dependency-groups" ]\ndev = ["pytest", {NEW}]\n',
    ),
    "a date with a space, then the group": (
        '[project]\nwhen = 1979-05-27 07:32:00Z\n\n[dependency-groups]\ndev = ["pytest"]\n',
        f'[project]\nwhen = 1979-05-27 07:32:00Z\n\n[dependency-groups]\ndev = ["pytest", {NEW}]\n',
    ),
}


@pytest.mark.parametrize(("before", "after"), EDITS.values(), ids=EDITS.keys())
def test_adds_the_requirement_and_keeps_the_rest(before: str | None, after: str) -> None:
    edit = add_requirements(before, tomllib.loads(before or ""), WANTED)

    assert edit.text == after
    assert edit.conflicts == ()
    # The edit is the one that was meant: the new text reads back with the requirement in `dev`.
    assert tomllib.loads(edit.text)["dependency-groups"]["dev"][-1] == WANTED[0]


@pytest.mark.parametrize(("before", "after"), EDITS.values(), ids=EDITS.keys())
def test_a_second_edit_changes_nothing(before: str | None, after: str) -> None:
    edit = add_requirements(after, tomllib.loads(after), WANTED)

    assert edit.text == after
    assert edit.conflicts == ()


def test_adds_several_requirements_in_order() -> None:
    wanted = ["a>=1", "b>=2", "c>=3"]
    text = '[dependency-groups]\ndev = [\n  "pytest",\n]\n'

    edit = add_requirements(text, tomllib.loads(text), wanted)

    assert edit.text == (
        '[dependency-groups]\ndev = [\n  "pytest",\n  "a>=1",\n  "b>=2",\n  "c>=3",\n]\n'
    )


def test_adds_only_the_requirements_that_are_missing() -> None:
    wanted = ["pytest-evalmany>=0.1.0,<0.2", "evalmany-replay>=0.1.0,<0.2"]
    text = '[dependency-groups]\ndev = ["Evalmany_Replay==0.0.1"]\n'

    edit = add_requirements(text, tomllib.loads(text), wanted)

    assert edit.text == f'[dependency-groups]\ndev = ["Evalmany_Replay==0.0.1", {NEW}]\n'


@pytest.mark.parametrize(
    "text",
    [
        '[dependency-groups]\ndev = ["Pytest_Evalmany>=0.0.1"]\n',
        '[dependency-groups]\ndev = ["pytest.evalmany"]\n',
        '[project]\nname = "x"\ndependencies = ["pytest-evalmany"]\n',
    ],
    ids=["case and underscore", "a dot", "a project dependency"],
)
def test_a_requirement_with_the_same_name_stays_as_it_is(text: str) -> None:
    edit = add_requirements(text, tomllib.loads(text), WANTED)

    assert edit.text == text
    assert edit.conflicts == ()


@pytest.mark.parametrize(
    ("text", "conflict"),
    [
        ("dependency-groups = 5\n", "dependency-groups is not a table"),
        ('[dependency-groups]\ndev = "x"\n', "dependency-groups.dev is not an array"),
        (
            'dependency-groups = { dev = ["pytest"] }\n',
            "dependency-groups is written in a form that init cannot edit",
        ),
        (
            'dependency-groups.lint = ["ruff"]\n',
            "dependency-groups is written in a form that init cannot edit",
        ),
    ],
    ids=["not a table", "dev is not an array", "an inline table", "dotted keys without dev"],
)
def test_a_file_that_init_cannot_edit_is_a_conflict_and_stays(text: str, conflict: str) -> None:
    edit = add_requirements(text, tomllib.loads(text), WANTED)

    assert edit.text == text
    assert edit.conflicts == (conflict,)
