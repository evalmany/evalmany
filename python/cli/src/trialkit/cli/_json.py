"""The JSON that the commands read and write, as the TypeScript command line does: `JSON.parse`,
and `JSON.stringify(value, null, 2)`.

The compact text comes from core (`json_text`: the numbers, the key order and the escapes of
`JSON.stringify`). This module indents it, so the two command lines write the same bytes.
"""

from __future__ import annotations

import json
import re
from typing import Any, NoReturn

from trialkit.core.internal import json_text

# A string, a character of structure, or a run of anything else (a number, `true`, `null`).
_TOKENS = re.compile(r'"(?:[^"\\]|\\.)*"|[\[\]{},:]|[^"\[\]{},:]+')
_CLOSERS = {"[": "]", "{": "}"}


def loads_strict(text: str) -> Any:
    """The JSON value of a text, as `JSON.parse` reads it: Python reads `NaN` and `Infinity`, and
    JSON has not. Raises a `ValueError` for text that is not JSON."""
    return json.loads(text, parse_constant=_not_json)


def _not_json(constant: str) -> NoReturn:
    raise ValueError(constant)


def to_json(value: object) -> str:
    """The JSON of a value, indented by two spaces, with a line end. An empty array stays `[]`."""
    tokens = _TOKENS.findall(json_text(value))
    out: list[str] = []
    depth = 0
    index = 0
    while index < len(tokens):
        token = tokens[index]
        if token in _CLOSERS:
            if tokens[index + 1] == _CLOSERS[token]:
                out.append(token + tokens[index + 1])
                index += 2
                continue
            depth += 1
            out.append(f"{token}\n{'  ' * depth}")
        elif token in ("]", "}"):
            depth -= 1
            out.append(f"\n{'  ' * depth}{token}")
        elif token == ",":
            out.append(f",\n{'  ' * depth}")
        elif token == ":":
            out.append(": ")
        else:
            out.append(token)
        index += 1
    return "".join(out) + "\n"
