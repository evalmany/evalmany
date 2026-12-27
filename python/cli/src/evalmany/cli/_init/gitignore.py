"""The `.gitignore` rule: init adds `eval-results/` unless a line of the file ignores that folder.

The rows of `spec/fixtures/init/gitignore.json` and `gitignore-update.json` pin both functions.
"""

from __future__ import annotations

import re

_FOLDER = "eval-results"


def _matches_folder(pattern: str) -> bool:
    """True when the pattern names the folder `eval-results` at the top of the project."""
    value = pattern.removeprefix("/").removesuffix("/").removeprefix("**/")
    if "/" in value:
        return False
    expression = ""
    index = 0
    while index < len(value):
        character = value[index]
        if character == "*":
            expression += "[^/]*"
        elif character == "?":
            expression += "[^/]"
        elif character == "\\" and index + 1 < len(value):
            index += 1
            expression += re.escape(value[index])
        else:
            expression += re.escape(character)
        index += 1
    return re.fullmatch(expression, _FOLDER) is not None


def ignores_results(text: str) -> bool:
    """True when the text ignores `eval-results/`. A later pattern that matches wins, and `!`
    includes the folder again."""
    ignored = False
    for line in re.split(r"\r?\n", text):
        trimmed = re.sub(r"(?<!\\) +$", "", line)
        if not trimmed or trimmed.startswith("#"):
            continue
        negated = trimmed.startswith("!")
        if _matches_folder(trimmed[1:] if negated else trimmed):
            ignored = not negated
    return ignored


def update_gitignore(text: str | None) -> str:
    """The text with `eval-results/` added, in the line ending and the final newline of the file."""
    if text is None or text == "":
        return f"{_FOLDER}/\n"
    if ignores_results(text):
        return text
    eol = "\r\n" if "\r\n" in text else "\n"
    final_newline = text.endswith("\n")
    return f"{text}{'' if final_newline else eol}{_FOLDER}/{eol if final_newline else ''}"
