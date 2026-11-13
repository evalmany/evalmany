"""Read YAML case documents with the optional ruamel.yaml parser."""

from __future__ import annotations

import math
import os
import re
from collections.abc import Iterator
from typing import Any

from trialkit.cases._common import (
    MAX_DEPTH,
    NESTING_ERROR,
    document_cases,
    exact_integer,
    read_text,
)
from trialkit.core import EvalCase
from trialkit.core.util import describe_value

_TAG = "tag:yaml.org,2002:"
_INTEGER = re.compile(r"^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$")
_TIMESTAMP = re.compile(r"^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:$|[Tt \t])")
_RAW_CHARACTER = re.compile(r"[\r\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\ufffe\uffff]")
_SURROGATE_PAIR = re.compile(r"[\ud800-\udbff][\udc00-\udfff]")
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
    text = _yaml_source(text, file)
    depth_line = 1
    try:
        depth_line = _inspect_yaml(YAML(typ="safe", pure=True), text, file)
        loader = YAML(typ="safe", pure=True)
        loader.version = (1, 2)
        _use_core_schema(loader)
        node = loader.compose(text)
        if node is not None:
            _check_unique_keys(node, file)
            _check_nodes(node, file)
            _check_top_level(node, file)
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
    except (ValueError, AssertionError) as error:
        raise TypeError(f"{file}:1: invalid YAML document") from error
    return document_cases(document, file, "YAML", lines=lines, depth_line=depth_line)


def _yaml_source(raw: str, file: str) -> str:
    text = raw.replace("\r\n", "\n")
    invalid = _RAW_CHARACTER.search(text)
    if invalid is not None:
        line = text.count("\n", 0, invalid.start()) + 1
        reason = (
            "YAML CR-only line breaks are not supported"
            if invalid.group() == "\r"
            else "YAML raw control and Unicode line-break characters are not supported"
        )
        raise TypeError(f"{file}:{line}: {reason}")
    for index, line_text in enumerate(text.split("\n"), 1):
        directive = re.match(r"^%YAML[ \t]+([^ #]+)", line_text)
        if directive is not None and directive[1] != "1.2":
            raise TypeError(f"{file}:{index}: only YAML 1.2 is supported")
    return text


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
    replaced = {_TAG + name for name in ("int", "float", "merge", "value", "timestamp")}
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
        if isinstance(node, ScalarNode) and node.tag == _TAG + "str":
            node.value = _SURROGATE_PAIR.sub(_join_surrogates, node.value)
            if node.style is None and _TIMESTAMP.match(node.value):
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


def _join_surrogates(match: re.Match[str]) -> str:
    high, low = map(ord, match.group())
    return chr(0x10000 + ((high - 0xD800) << 10) + low - 0xDC00)


def _check_unique_keys(root: Any, file: str) -> None:
    """Refuse the first repeated mapping key at the repeated key, before any other node problem.

    The TypeScript parser reports a repeated key as a parse error, so it comes first there. ruamel
    finds it only when it builds the document, after the checks of the nodes.
    """
    from ruamel.yaml.nodes import MappingNode, SequenceNode

    stack: list[Iterator[Any]] = [iter([root])]
    while stack:
        node = next(stack[-1], None)
        if node is None:
            stack.pop()
        elif isinstance(node, SequenceNode):
            stack.append(iter(node.value))
        elif isinstance(node, MappingNode):
            stack.append(_entries(node, file))


def _entries(node: Any, file: str) -> Iterator[Any]:
    """The keys and values of a mapping in order. A key that repeats raises when it is reached."""
    from ruamel.yaml.nodes import ScalarNode

    seen: set[tuple[Any, Any]] = set()
    for key, value in node.value:
        if isinstance(key, ScalarNode):
            if (key.tag, key.value) in seen:
                raise _node_error(file, key, "YAML mapping keys must be unique")
            seen.add((key.tag, key.value))
        yield key
        yield value


def _check_top_level(root: Any, file: str) -> None:
    """Refuse the first key other than `cases` at its own line, as the TypeScript reader does.

    A document without `cases` is not a problem of a key: `document_cases` words that one.
    """
    from ruamel.yaml.nodes import MappingNode

    if not isinstance(root, MappingNode):
        return
    keys = [key for key, _ in root.value]
    unknown = next((key for key in keys if key.value != "cases"), None)
    if unknown is not None and any(key.value == "cases" for key in keys):
        reason = f"the document has unknown key {describe_value(unknown.value)}"
        raise _node_error(file, unknown, reason)


def _row_lines(root: Any) -> list[int] | None:
    from ruamel.yaml.nodes import MappingNode, SequenceNode

    if isinstance(root, MappingNode):
        for key, value in root.value:
            if key.tag == _TAG + "str" and key.value == "cases" and isinstance(value, SequenceNode):
                return [row.start_mark.line + 1 for row in value.value]
    return None
