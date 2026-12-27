"""Read TOML case documents using the Python standard library."""

from __future__ import annotations

import os
import re
import tomllib
from typing import Any

from evalmany.cases._common import NESTING_ERROR, document_cases, read_text
from evalmany.cases._toml10 import assert_toml10
from evalmany.core import EvalCase


def read_toml_cases(path: str | os.PathLike[str]) -> list[EvalCase[Any, Any]]:
    """Read and validate the cases array in a UTF-8 TOML 1.0 file."""
    file, text = read_text(path, "read_toml_cases")
    text = text.replace("\r\n", "\n")
    assert_toml10(text, file)
    try:
        document = tomllib.loads(text)
    except RecursionError as error:
        raise TypeError(f"{file}:1: {NESTING_ERROR}") from error
    except tomllib.TOMLDecodeError as error:
        match = re.search(r"\bat line (\d+)\b", str(error))
        line = int(match.group(1)) if match is not None else 1
        raise TypeError(f"{file}:{line}: invalid TOML document") from error
    except ValueError as error:
        # int() can refuse a decimal literal before tomllib constructs its document.
        raise TypeError(f"{file}:1: integer is not exactly a double") from error
    return document_cases(document, file, "TOML")
