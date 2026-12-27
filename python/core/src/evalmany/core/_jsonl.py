"""The lines of a JSON Lines file and their JSON values, for the two readers of such files.

`read_runs` reads events and `read_cases` reads cases. Both skip the same blank lines, number the
same lines, refuse a line that is too deep before they parse it, and read a number as TypeScript
does, with the same reasons. TypeScript has these rules in `json.ts` and `node/read.ts`.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Iterator
from typing import Any, NoReturn

from evalmany.core._jsontext import TOO_DEEP, nests_too_deep

INVALID_JSON = "invalid JSON"
LINE_TOO_DEEP = f"{INVALID_JSON}: {TOO_DEEP}"

# A line that may hold an integer of 16 digits or more. `JSON.parse` reads every integer as a
# double, so such an integer is rounded to one, and one beyond the doubles is `Infinity`.
_LONG_DIGITS = re.compile(r"\d{16}")


class Unreadable(Exception):
    """The file system refused the file."""


def content_lines(file: str) -> Iterator[tuple[int, str]]:
    """The lines of the file that are not blank, with their numbers from 1.

    The file is UTF-8. A byte order mark at its start is not part of the JSON, and a byte that is
    not UTF-8 becomes U+FFFD. A line ends with `\\n`, `\\r\\n` or `\\r`.
    """
    try:
        with open(file, encoding="utf-8-sig", errors="replace") as lines:
            for number, line in enumerate(lines, 1):
                text = line.rstrip("\n")
                # A blank line holds only spaces and tabs, as in TypeScript. A line of a no-break
                # space, or of a byte order mark, is not blank: it is not an event.
                if text.strip(" \t") != "":
                    yield number, text
    except OSError as error:
        raise Unreadable(str(error)) from error


def parse_json_line(text: str, *, unique_keys: bool = False) -> tuple[object, str | None]:
    """One JSON Lines value, or its invalid-JSON reason, shared by both file readers."""
    # Before the parse, and without it: the answer must not depend on how deep `json` can go.
    if nests_too_deep(text):
        return None, LINE_TOO_DEEP
    duplicate = False

    object_hook = None
    if unique_keys:

        def keep_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
            nonlocal duplicate
            result = dict(pairs)
            duplicate = duplicate or len(result) != len(pairs)
            return result

        object_hook = keep_keys

    try:
        value = json.loads(
            text,
            parse_constant=_no_constant,
            parse_int=read_json_int if _LONG_DIGITS.search(text) else None,
            object_pairs_hook=object_hook,
        )
    except (ValueError, RecursionError):
        return None, INVALID_JSON
    return (None, "duplicate JSON object key") if duplicate else (value, None)


def _no_constant(name: str) -> NoReturn:
    """JSON has no `NaN` or `Infinity`: Python reads them, JavaScript does not."""
    raise ValueError(name)


def read_json_int(text: str) -> int | float:
    """An integer literal as `JSON.parse` reads it: as the double that is nearest to it.

    `int` would read every digit, and refuses more than 4300 of them (a `ValueError`, so the line
    would be invalid here and not in TypeScript). One that no double holds is `Infinity`.
    """
    if len(text) - text.startswith("-") <= 15:
        return int(text)
    number = float(text)
    return number if math.isinf(number) else int(number)
