"""The JSON text of an event: the settings of the JSON Lines writer, and the checks that guard it.

`jsonl_file` writes each event with `json_text`. `ctx.attach`, the `data` of a score and the
`config` of a run call `json_problem`, so a value that the writer cannot write fails where the
task, the scorer or the run declaration made it, not later in a reporter that then has a file
without `RunCompleted`. `read_runs` calls `nests_too_deep` before it parses a line. This module
imports nothing from core, so every other module can import it. TypeScript has the same rules
(`json.ts`) and the same texts.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Iterable, Iterator

# The most levels of arrays and objects that one JSON text may have, where core reads it or writes
# it: a line of a JSON Lines file, the canonical JSON of a dataset, and an event. A scalar has no
# level, `[]` has one, and `[[]]` has two. The `json` module of Python raises a `RecursionError` at
# about 1000 levels in Python 3.11 (a later version goes deeper, and the stack of the caller
# counts), and JavaScript reads far more: one limit, with the same text, keeps the two readers and
# the two writers equal.
MAX_DEPTH = 500

# Why a value is too deep. The text is the same in Python and in TypeScript.
TOO_DEEP = f"nested deeper than {MAX_DEPTH} levels"

# A value that a user gives sits in an event, and the limit counts the whole line of the event. So a
# writer counts the levels of the event that hold the value, and `read_runs` can read every line
# that a reporter writes.
ATTACHMENT_LEVELS = 1  # the `Attachment` event holds the value of `ctx.attach`
SCORER_DATA_LEVELS = 3  # the `TrialCompleted` event, its `scores` list and the score hold `data`
CHECK_DATA_LEVELS = 1  # the `CheckCompleted` event holds the `data` of a set check
CONFIG_LEVELS = 1  # the `RunStarted` event holds the `config` of a run
# The `Attachment` event and its `{input, output}` value hold the input and the output of `run`.
RUN_VALUE_LEVELS = 2

# A lone surrogate (half of an emoji that a streaming client cut) has no UTF-8 bytes.
_LONE_SURROGATE = re.compile("[\ud800-\udfff]")


def json_text(value: object) -> str:
    """The compact JSON text of the value, with no line end.

    It accepts what JSON has: a `dict` with string keys, a list, a tuple, a string, a finite number,
    a `bool` and `None`. Anything else raises a `TypeError` (a class instance, a `set`, `bytes`, a
    key that is a tuple) or a `ValueError` (a `NaN`, a cycle). There is no `default` hook: a value
    that is not JSON is a bug of the caller, and a silent conversion would hide it. `json_problem`
    says in advance whether the value is one that this function writes.

    The text always has valid UTF-8 bytes. A lone surrogate becomes the escape `\\ud83d`, as
    `JSON.stringify` writes it, so a text can never make the writer fail.
    """
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return escape_lone_surrogates(text)


def json_problem(value: object, inside: int = 0) -> str | None:
    """Why `json_text` cannot write the value, or `None` when it can.

    `inside` is how many levels of the event already hold the value (see `ATTACHMENT_LEVELS`). The
    reasons are `NaN is not valid JSON` (also `Infinity` and `-Infinity`), `nested deeper than 500
    levels`, `an object key must be a string, not a tuple` and `a set is not a JSON value`. The
    first three are the same in TypeScript.

    It walks the value with a list of iterators, not with calls, so that a value of 500 levels is
    no problem for the interpreter, and a value that holds itself ends at the limit of the depth,
    not in a `RecursionError`. It finds the first problem in the order of the text.
    """
    holders: list[Iterator[object]] = [iter((value,))]
    while holders:
        for item in holders[-1]:
            if item is None or isinstance(item, str | int):  # a `bool` is an `int`
                continue
            if isinstance(item, float):
                if not math.isfinite(item):
                    return f"{non_finite_text(item)} is not valid JSON"
                continue
            children: Iterable[object]
            if isinstance(item, list | tuple):
                children = item
            elif isinstance(item, dict):
                for key in item:
                    if not isinstance(key, str):
                        return f"an object key must be a string, not a {type(key).__name__}"
                children = item.values()
            else:
                return f"a {type(item).__name__} is not a JSON value"
            # The first holder is not an array or an object: it only gives the value.
            if inside + len(holders) > MAX_DEPTH:
                return TOO_DEEP
            holders.append(iter(children))
            break
        else:
            holders.pop()
    return None


def nests_too_deep(text: str) -> bool:
    """True when the text has arrays and objects nested deeper than `MAX_DEPTH`.

    It counts the brackets and the braces that are outside of strings, and it does not parse the
    text, so it also gives an answer for a text that is not valid JSON, and the answer is the same
    as in TypeScript. A text that has no more than `MAX_DEPTH` brackets and braces in all cannot be
    too deep, and the two counts are fast, so the common line costs no loop.
    """
    if text.count("[") + text.count("{") <= MAX_DEPTH:
        return False
    depth = 0
    in_string = False
    skip = False
    for char in text:
        if skip:
            skip = False
        elif in_string:
            if char == "\\":
                skip = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in "[{":
            depth += 1
            if depth > MAX_DEPTH:
                return True
        elif char in "]}":
            depth -= 1
    return False


def non_finite_text(number: float) -> str:
    """The text of a number that JSON cannot write, as ECMAScript prints it: `NaN`, `Infinity`."""
    if math.isnan(number):
        return "NaN"
    return "Infinity" if number > 0 else "-Infinity"


def escape_lone_surrogates(text: str) -> str:
    """The text, with each lone surrogate as the escape `\\ud83d`, as `JSON.stringify` writes it."""
    return _LONE_SURROGATE.sub(_escape, text)


def _escape(match: re.Match[str]) -> str:
    return f"\\u{ord(match.group()):04x}"
