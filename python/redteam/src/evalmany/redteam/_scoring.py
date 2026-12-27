"""What both scorers of this package read from their options: a name and where the answer is."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from evalmany.core.internal import require_plain_function
from evalmany.core.util import describe_value


def check_answer_options(fn: str, name: object, output: object) -> None:
    """Raise a `TypeError` for a name or an `output` that a scorer cannot use.

    `fn` is the name of the call: it starts the message.
    """
    if not isinstance(name, str) or name == "":
        raise TypeError(f"{fn}: name must be a non-empty string, got {describe_value(name)}")
    if output is not None:
        require_plain_function(f"{fn}: output", output)


def answer_of(name: str, output: Any, pick: Callable[[Any], Any] | None) -> str:
    """The answer of a trial: the output, or what `pick` takes from it. It must be a string."""
    answer = output if pick is None else pick(output)
    if not isinstance(answer, str):
        raise TypeError(f"{name}: output must be a string, got {describe_value(answer)}")
    return answer
