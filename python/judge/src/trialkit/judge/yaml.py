"""Read a judge template or the text of a prompt from a YAML file.

`read_template` and `read_prompt` need `trialkit-cases` and its YAML parser:
`pip install trialkit-judge[yaml]`.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from typing import Any, TypeVar

from ._templates import JudgeTemplate, load_template, prompt_texts

__all__ = ["read_prompt", "read_template"]

_T = TypeVar("_T")


def read_template(path: str | os.PathLike[str]) -> JudgeTemplate:
    """Read a template from a YAML file and check it with `load_template`.

    The file has the fields of a `JudgeTemplate`: `id`, `version`, `description`, `system`, `user`,
    `output`, `schema`, optional `requires`, `labels` and `passRule`, and for a metric template
    `evidence`, `rubric` and, for `choice`,
    `choices` and `labels`. A key that is no field is refused, so a misspelled `lables` is an
    error. Write `version` as text (`version: "1"`): YAML reads `1` as a number, and
    `load_template` refuses it.

    The file follows the YAML rules of the case files, which `read_yaml_mapping` of
    `trialkit.cases` applies. A YAML problem raises `TypeError` with `<path>:<line>: <reason>`. A
    template that `load_template` refuses raises `TypeError` with `<path>: ` before its message.
    """
    return _read_checked("read_template", path, load_template)


def read_prompt(path: str | os.PathLike[str]) -> dict[str, str]:
    """Read the text of a prompt from a YAML file, for the `prompt` option of `metric_judge`.

    The file has the keys `system` and `user`, and no other: both are strings that are not blank,
    and a key that is neither is refused, so a misspelled `usr` is an error. Write each text as a
    block scalar: `|-` ends the text at its last character, and `|` adds a line break at the end,
    which changes the prompt hash. The placeholders are not checked here, because they depend on
    the metric: `metric_judge` checks them when it makes the judge.

    The file follows the YAML rules of the case files, which `read_yaml_mapping` of
    `trialkit.cases` applies. A YAML problem raises `TypeError` with `<path>:<line>: <reason>`. A
    prompt that is not valid raises `TypeError` with `<path>: ` before its message.
    """
    return _read_checked("read_prompt", path, lambda data: prompt_texts("prompt", data))


def _read_checked(
    reader: str, path: str | os.PathLike[str], check: Callable[[dict[str, Any]], _T]
) -> _T:
    """Read the mapping of a YAML file and check it; a refusal names the file."""
    try:
        from trialkit.cases import read_yaml_mapping
    except ModuleNotFoundError as error:
        if error.name != "trialkit.cases":
            raise
        raise ImportError(
            f"{reader} requires trialkit-cases; pip install trialkit-judge[yaml]"
        ) from error
    data = read_yaml_mapping(path)
    try:
        return check(data)
    except TypeError as error:
        raise TypeError(f"{os.fspath(path)}: {error}") from error
