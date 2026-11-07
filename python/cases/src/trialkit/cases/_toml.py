"""Read TOML case documents using the Python standard library."""

from __future__ import annotations

import os
import re
import tomllib
from typing import Any

from trialkit.cases._common import NESTING_ERROR, document_cases, read_text
from trialkit.core import EvalCase


def read_toml_cases(path: str | os.PathLike[str]) -> list[EvalCase[Any, Any]]:
    """Read and validate the cases array in a UTF-8 TOML file."""
    file, text = read_text(path, "read_toml_cases")
    try:
        document = tomllib.loads(text)
    except RecursionError as error:
        raise TypeError(f"{file}:1: {NESTING_ERROR}") from error
    except ValueError as error:
        match = re.search(r"\bat line (\d+)\b", str(error))
        line = int(match.group(1)) if match is not None else 1
        raise TypeError(f"{file}:{line}: invalid TOML document") from error
    return document_cases(document, file, "TOML")
