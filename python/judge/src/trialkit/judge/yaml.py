"""Read a judge template from a YAML file.

`read_template` needs `trialkit-cases` and its YAML parser: `pip install trialkit-judge[yaml]`.
"""

from __future__ import annotations

import os

from ._templates import JudgeTemplate, load_template

__all__ = ["read_template"]


def read_template(path: str | os.PathLike[str]) -> JudgeTemplate:
    """Read a template from a YAML file and check it with `load_template`.

    The file has the fields of a `JudgeTemplate`: `id`, `version`, `description`, `system`, `user`,
    `output` and `schema`, and for a metric template `evidence`, `rubric` and, for `choice`,
    `choices` and `labels`. A key that is no field is refused, so a misspelled `lables` is an
    error. Write `version` as text (`version: "1"`): YAML reads `1` as a number, and
    `load_template` refuses it.

    The file follows the YAML rules of the case files, which `read_yaml_mapping` of
    `trialkit.cases` applies. A YAML problem raises `TypeError` with `<path>:<line>: <reason>`. A
    template that `load_template` refuses raises `TypeError` with `<path>: ` before its message.
    """
    try:
        from trialkit.cases import read_yaml_mapping
    except ModuleNotFoundError as error:
        if error.name != "trialkit.cases":
            raise
        raise ImportError(
            "read_template requires trialkit-cases; pip install trialkit-judge[yaml]"
        ) from error
    data = read_yaml_mapping(path)
    try:
        return load_template(data)
    except TypeError as error:
        raise TypeError(f"{os.fspath(path)}: {error}") from error
