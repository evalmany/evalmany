"""Read YAML case documents with the optional ruamel.yaml parser."""

from __future__ import annotations

import math
import os
import re
from typing import Any

from trialkit.cases._common import (
    MAX_DEPTH,
    NESTING_ERROR,
    document_cases,
    exact_integer,
    read_text,
)
from trialkit.core import EvalCase

_TAG = "tag:yaml.org,2002:"
_INTEGER = re.compile(r"^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$")
_FLOAT = re.compile(
    r"^(?:[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)"
    r"|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+"
    r"|[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*))$"
)
_TAG_ERRORS = {
    _TAG + "timestamp": "YAML timestamps are not supported",
    _TAG + "binary": "YAML binary values are not supported",
    _TAG + "set": "YAML sets are not supported",
}


def read_yaml_cases(path: str | os.PathLike[str]) -> list[EvalCase[Any, Any]]:
    """Read and validate the cases array in a UTF-8 YAML 1.2 file."""
    try:
        from ruamel.yaml import YAML
        from ruamel.yaml.constructor import DuplicateKeyError
        from ruamel.yaml.error import YAMLError
    except ModuleNotFoundError as error:
        if error.name not in {"ruamel", "ruamel.yaml"}:
            raise
        raise ImportError(
            "read_yaml_cases requires ruamel.yaml; pip install trialkit-cases[yaml]"
        ) from error

    file, text = read_text(path, "read_yaml_cases")
    depth_line = 1
    try:
        depth_line = _inspect_yaml(YAML(typ="safe", pure=True), text, file)
        loader = YAML(typ="safe", pure=True)
        loader.version = (1, 2)
        _use_core_schema(loader)
        node = loader.compose(text)
        if node is not None:
            _check_nodes(node, file)
        document = loader.constructor.construct_document(node) if node is not None else None
        lines = _row_lines(node) if node is not None else None
    except YAMLError as error:
        mark = getattr(error, "problem_mark", None)
        normalized = text.replace("\r\n", "\n").replace("\r", "\n")
        last_line = max(1, len(normalized.rstrip("\n").split("\n")))
        line = min(mark.line + 1, last_line) if mark is not None else 1
        reason = (
            "YAML mapping keys must be unique"
            if isinstance(error, DuplicateKeyError)
            else "invalid YAML document"
        )
        raise TypeError(f"{file}:{line}: {reason}") from error
    except RecursionError as error:
        raise TypeError(f"{file}:{depth_line}: {NESTING_ERROR}") from error
    except ValueError as error:
        raise TypeError(f"{file}:1: invalid YAML document") from error
    return document_cases(document, file, "YAML", lines=lines, depth_line=depth_line)


def _inspect_yaml(inspector: Any, text: str, file: str) -> int:
    from ruamel.yaml.events import (
        AliasEvent,
        CollectionEndEvent,
        CollectionStartEvent,
        DocumentStartEvent,
    )

    documents = 0
    depth = 0
    depth_line = None
    for event in inspector.parse(text):
        if isinstance(event, AliasEvent):
            raise _node_error(file, event, "YAML aliases are not supported")
        tag = getattr(event, "tag", None)
        if tag is not None:
            raise _node_error(file, event, _TAG_ERRORS.get(tag, "YAML tags are not supported"))
        if isinstance(event, DocumentStartEvent):
            documents += 1
            if documents > 1:
                raise _node_error(file, event, "YAML file must contain one document")
            if event.version is not None and event.version != (1, 2):
                raise _node_error(file, event, "only YAML 1.2 is supported")
        elif isinstance(event, CollectionStartEvent):
            depth += 1
            if depth > MAX_DEPTH and depth_line is None:
                depth_line = event.start_mark.line + 1
        elif isinstance(event, CollectionEndEvent):
            depth -= 1
    return depth_line or 1


def _node_error(file: str, node: Any, reason: str) -> TypeError:
    mark = node.start_mark
    return TypeError(f"{file}:{mark.line + 1}: {reason}")


def _use_core_schema(loader: Any) -> None:
    # ruamel's safe resolver also recognizes YAML 1.1-style binary integers, underscores,
    # merge keys and `=`, which are strings in the YAML 1.2 core schema used by npm yaml.
    resolvers = loader.resolver.versioned_resolver
    replaced = {_TAG + name for name in ("int", "float", "merge", "value")}
    for first, entries in resolvers.items():
        resolvers[first] = [(tag, regex) for tag, regex in entries if tag not in replaced]
    for first in "-+0123456789.":
        entries = resolvers.setdefault(first, [])
        entries.insert(0, (_TAG + "float", _FLOAT))
        entries.insert(0, (_TAG + "int", _INTEGER))


def _check_nodes(root: Any, file: str) -> None:
    from ruamel.yaml.nodes import MappingNode, ScalarNode, SequenceNode

    scalar_tags = {_TAG + name for name in ("str", "int", "float", "bool", "null")}
    pending = [(root, False)]
    while pending:
        node, is_key = pending.pop()
        if node.tag == _TAG + "timestamp":
            raise _node_error(file, node, "YAML timestamps are not supported")
        if is_key and (not isinstance(node, ScalarNode) or node.tag != _TAG + "str"):
            raise _node_error(file, node, "YAML mapping keys must be strings")
        if isinstance(node, ScalarNode) and node.tag in scalar_tags:
            _check_scalar(node, file)
            continue
        if isinstance(node, SequenceNode) and node.tag == _TAG + "seq":
            pending.extend((item, False) for item in reversed(node.value))
        elif isinstance(node, MappingNode) and node.tag == _TAG + "map":
            for key, value in reversed(node.value):
                pending.append((value, False))
                pending.append((key, True))
        else:
            raise _node_error(file, node, "YAML tags are not supported")


def _check_scalar(node: Any, file: str) -> None:
    if node.tag == _TAG + "int":
        try:
            base = 0 if node.value.startswith(("0o", "0x")) else 10
            number = int(node.value, base)
        except ValueError:
            raise _node_error(file, node, "integer is not exactly a double") from None
        if not exact_integer(number):
            raise _node_error(file, node, "integer is not exactly a double")
    elif node.tag == _TAG + "float":
        value = node.value.lower()
        if value.endswith(".inf") or value == ".nan" or not math.isfinite(float(value)):
            raise _node_error(file, node, "YAML non-finite numbers are not supported")


def _row_lines(root: Any) -> list[int] | None:
    from ruamel.yaml.nodes import MappingNode, SequenceNode

    if isinstance(root, MappingNode):
        for key, value in root.value:
            if key.tag == _TAG + "str" and key.value == "cases" and isinstance(value, SequenceNode):
                return [row.start_mark.line + 1 for row in value.value]
    return None
