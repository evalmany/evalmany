"""The JSON text of an event: the settings of the JSON Lines writer, and the checks that guard it.

`jsonl_file` writes each event with `json_text`. `ctx.attach`, the `data` of a score and the
`config` of a run call `json_problem`, so a value that the writer cannot write fails where the
task, the scorer or the run declaration made it, not later in a reporter that then has a file
without `RunCompleted`. `read_runs` calls `nests_too_deep` before it parses a line. This module
imports nothing from core, so every other module can import it. TypeScript has the same rules
(`json.ts`) and the same texts. A number has the value and the text that ECMAScript gives it
(`number_text`), so TypeScript reads a line that Python wrote as the same numbers.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Iterable, Iterator
from decimal import Decimal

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

# A double holds each int of this size or less. A larger int needs the check of `exceeds_doubles`.
_EXACT_INTS = 2**53


class _Raw(str):
    """Text that `json_text` writes as it is. A `str` of the caller is a value, not a text."""

    __slots__ = ()


class _End(_Raw):
    """The end of an array or an object. It also leaves one level of the depth."""

    __slots__ = ()


_COMMA = _Raw(",")
_END_ARRAY = _End("]")
_END_OBJECT = _End("}")


def json_text(value: object) -> str:
    """The compact JSON text of the value, with no line end.

    It accepts what JSON has: a `dict` with string keys, a list, a tuple, a string, a finite number,
    a `bool` and `None`. Anything else raises a `TypeError` (a class instance, a `set`, `bytes`, a
    key that is a tuple) or a `ValueError` (a `NaN`, a cycle). There is no `default` hook: a value
    that is not JSON is a bug of the caller, and a silent conversion would hide it. `json_problem`
    says in advance whether the value is one that this function writes.

    A number has the text of ECMAScript (`number_text`): `1` for `1.0`, and `1e+21` for `10**21`.
    An int that a double does not hold exactly is written as the double that it becomes
    (`2**63 - 1` is `9223372036854776000`), as `JSON.stringify` would write it, so that TypeScript
    and Python read the same number from one file.

    The text always has valid UTF-8 bytes. A lone surrogate becomes the escape `\\ud83d`, as
    `JSON.stringify` writes it, so a text can never make the writer fail. The function does not
    call itself, so the depth of the caller's stack does not matter.
    """
    out: list[str] = []
    # What is left to write, the next item last. A `_Raw` is written as it is, and any other item
    # is a value that the loop turns into text. An array or an object puts its end and its items
    # on the list in reverse order.
    todo: list[object] = [value]
    depth = 0
    while todo:
        item = todo.pop()
        if isinstance(item, _Raw):
            out.append(item)
            if isinstance(item, _End):
                depth -= 1
        elif item is None:
            out.append("null")
        elif isinstance(item, bool):
            out.append("true" if item else "false")
        elif isinstance(item, str):
            out.append(json.dumps(item, ensure_ascii=False))
        elif isinstance(item, int | float):
            out.append(number_text(item))
        elif isinstance(item, dict | list | tuple):
            depth += 1
            if depth > MAX_DEPTH:
                raise ValueError(TOO_DEEP)
            if isinstance(item, dict):
                _open_object(item, out, todo)
            else:
                _open_array(item, out, todo)
        else:
            raise TypeError(f"a {type(item).__name__} is not a JSON value")
    return escape_lone_surrogates("".join(out))


def _open_array(
    array: list[object] | tuple[object, ...], out: list[str], todo: list[object]
) -> None:
    out.append("[")
    todo.append(_END_ARRAY)
    for index in range(len(array) - 1, -1, -1):
        todo.append(array[index])
        if index > 0:
            todo.append(_COMMA)


def _open_object(members: dict[object, object], out: list[str], todo: list[object]) -> None:
    out.append("{")
    todo.append(_END_OBJECT)
    items = list(members.items())
    for index in range(len(items) - 1, -1, -1):
        key, member = items[index]
        if not isinstance(key, str):
            raise TypeError(f"an object key must be a string, not a {type(key).__name__}")
        todo.append(member)
        todo.append(_Raw(json.dumps(key, ensure_ascii=False) + ":"))
        if index > 0:
            todo.append(_COMMA)


def json_problem(value: object, inside: int = 0) -> str | None:
    """Why `json_text` cannot write the value, or `None` when it can.

    `inside` is how many levels of the event already hold the value (see `ATTACHMENT_LEVELS`). The
    reasons are `NaN is not valid JSON` (also `Infinity` and `-Infinity`, for an int that no double
    holds too), `nested deeper than 500 levels`, `an object key must be a string, not a tuple` and
    `a set is not a JSON value`. The first three are the same in TypeScript, which reads such an int
    as `Infinity`.

    It walks the value with a list of iterators, not with calls, so that a value of 500 levels is
    no problem for the interpreter, and a value that holds itself ends at the limit of the depth,
    not in a `RecursionError`. It finds the first problem in the order that TypeScript walks a
    value: the items of an array in order, and the members of an object by the UTF-16 code units of
    their keys.
    """
    holders: list[Iterator[object]] = [iter((value,))]
    while holders:
        for item in holders[-1]:
            if item is None or isinstance(item, str):
                continue
            if isinstance(item, int | float):  # a `bool` is an `int`
                problem = _number_problem(item)
                if problem is not None:
                    return problem
                continue
            children: Iterable[object]
            if isinstance(item, list | tuple):
                children = item
            elif isinstance(item, dict):
                problem = _key_problem(item)
                if problem is not None:
                    return problem
                children = [item[key] for key in sorted(item, key=utf16_order)]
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


def _number_problem(number: int | float) -> str | None:
    """Why a number is no JSON value: a float that is not finite, or an int that no double holds."""
    not_json = exceeds_doubles(number) if isinstance(number, int) else not math.isfinite(number)
    return f"{non_finite_text(number)} is not valid JSON" if not_json else None


def _key_problem(members: dict[object, object]) -> str | None:
    """Why an object is no JSON value: a key that is not a string, or `None`."""
    for key in members:
        if not isinstance(key, str):
            return f"an object key must be a string, not a {type(key).__name__}"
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


def number_text(number: int | float) -> str:
    """The text of a finite number as ECMAScript prints it: the shortest digits that read back as
    the same double, in plain or exponent form (`1`, `0.5`, `1e+21`, `5e-7`).

    An int has the text of the double that it becomes, so `2**53 + 1` is `9007199254740992`. A
    number that is not a finite double (`NaN`, an infinity, an int that no double holds) raises a
    `ValueError` whose message is `NaN is not valid JSON`, or `Infinity` or `-Infinity` for the
    others. A `bool` is an `int` to Python, and its text is `1` or `0`.
    """
    if isinstance(number, int):
        if -_EXACT_INTS <= number <= _EXACT_INTS:
            return int.__repr__(number)
        if exceeds_doubles(number):
            raise ValueError(f"{non_finite_text(number)} is not valid JSON")
    double = float(number)
    if not math.isfinite(double):
        raise ValueError(f"{non_finite_text(double)} is not valid JSON")
    if double == 0:
        return "0"
    plain = repr(double)
    if "e" not in plain:
        # Python prints a float between 1e-4 and 1e16 as ECMAScript does, except that it keeps `.0`.
        return plain.removesuffix(".0")
    # `repr` writes an exponent only below 1e-4 and from 1e16, with the shortest digits that read
    # back as the same double and no trailing zero. So `n`, the position of the decimal point, is
    # -4 or less (below 1e-4) or 17 or more (from 1e16), and the digits never hold the decimal
    # point inside (the step of ECMAScript for `0 < n <= 21` and `k > n`). `Decimal(str)` parses
    # the digits exactly, whatever the decimal context is.
    _, digit_tuple, exponent = Decimal(repr(abs(double))).as_tuple()
    assert isinstance(exponent, int)
    digits = "".join(map(str, digit_tuple))
    sign = "-" if double < 0 else ""
    k, n = len(digits), len(digits) + exponent
    if k <= n <= 21:
        return sign + digits + "0" * (n - k)
    if -6 < n <= 0:
        return sign + "0." + "0" * -n + digits
    mantissa = digits if k == 1 else digits[0] + "." + digits[1:]
    return f"{sign}{mantissa}e{'+' if n > 0 else '-'}{abs(n - 1)}"


def exceeds_doubles(number: int) -> bool:
    """True for an int that no double holds: ECMAScript reads it as `Infinity` (or `-Infinity`).

    Python cannot print such an int when it has more than 4300 digits (`str` raises a
    `ValueError`), and `float` raises an `OverflowError` for it, so a function that prints or
    converts an int that came from a user asks this function first.
    """
    if -_EXACT_INTS <= number <= _EXACT_INTS:
        return False
    try:
        float(number)
    except OverflowError:
        return True
    return False


def non_finite_text(number: int | float) -> str:
    """The text of a number that JSON cannot write, as ECMAScript prints it: `NaN`, `Infinity`.

    An int that no double holds (`exceeds_doubles`) is `Infinity`, or `-Infinity` when negative.
    """
    if isinstance(number, float) and math.isnan(number):
        return "NaN"
    return "Infinity" if number > 0 else "-Infinity"


def utf16_order(text: str) -> bytes:
    """A sort key that orders strings by their UTF-16 code units, as JavaScript does.

    It never raises: a lone surrogate sorts as the code unit that it is. Python sorts by code
    points, which differs for a character beyond U+FFFF against one from U+E000 to U+FFFF.
    """
    return text.encode("utf-16-be", "surrogatepass")


def escape_lone_surrogates(text: str) -> str:
    """The text, with each lone surrogate as the escape `\\ud83d`, as `JSON.stringify` writes it."""
    return _LONE_SURROGATE.sub(_escape, text)


def _escape(match: re.Match[str]) -> str:
    return f"\\u{ord(match.group()):04x}"
