"""Read YAML case documents with the optional ruamel.yaml parser."""

from __future__ import annotations

import functools
import math
import os
import re
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from typing import Any

from evalmany.cases._common import (
    NESTING_ERROR,
    check_json_values,
    document_cases,
    exact_integer,
    read_text,
)
from evalmany.core import EvalCase
from evalmany.core.internal import MAX_CASE_FILE_DEPTH, join_surrogate_pairs
from evalmany.core.util import describe_value

_TAG = "tag:yaml.org,2002:"
# The parser composes a document recursively. Above this depth the reader stops before that step;
# below it, a duplicate key is still reported before the nesting.
_MAX_COMPOSED_DEPTH = 4 * MAX_CASE_FILE_DEPTH
_INTEGER = re.compile(r"^(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)$")
_TIMESTAMP = re.compile(r"^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:$|[Tt \t])")
_RAW_CHARACTER = re.compile(r"[\r\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029\ufffe\uffff]")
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


@dataclass(frozen=True, slots=True)
class _Parsed:
    """A YAML document that passed the rules of every YAML file, before a reader checks it."""

    file: str
    node: Any  # The root node: `None` for an empty document.
    value: Any
    depth_line: int


def read_yaml_cases(path: str | os.PathLike[str]) -> list[EvalCase[Any, Any]]:
    """Read and validate the cases array in a UTF-8 YAML 1.2 file."""
    parsed = _parse_yaml(path, "read_yaml_cases", check_node=_check_top_level)
    lines = _row_lines(parsed.node) if parsed.node is not None else None
    return document_cases(
        parsed.value, parsed.file, "YAML", lines=lines, depth_line=parsed.depth_line
    )


def read_yaml_mapping(path: str | os.PathLike[str]) -> dict[str, Any]:
    """Read a UTF-8 YAML 1.2 file whose root is a mapping, and return the mapping as plain data.

    The file follows the rules of the case files: the YAML 1.2 core schema, one document, unique
    string keys, no alias, tag, timestamp, non-finite number or integer that a double cannot hold,
    and at most 64 levels. A problem raises `TypeError` with `<path>:<line>: <reason>`.
    """
    parsed = _parse_yaml(path, "read_yaml_mapping")
    check_json_values(parsed.value, parsed.file, "YAML", depth_line=parsed.depth_line)
    if not isinstance(parsed.value, dict):
        raise TypeError(f"{parsed.file}:1: the document must be a mapping")
    return parsed.value


def _parse_yaml(
    path: str | os.PathLike[str],
    reader: str,
    *,
    check_node: Callable[[Any, str], None] | None = None,
) -> _Parsed:
    """The steps that each reader takes first. `reader` is the name that its messages show.

    `check_node` looks at the root node, after the checks of every file and before the document is
    built, so that its problem comes before one of the document.
    """
    try:
        from ruamel.yaml import YAML
        from ruamel.yaml.constructor import DuplicateKeyError
        from ruamel.yaml.error import YAMLError
    except ModuleNotFoundError as error:
        if error.name not in {"ruamel", "ruamel.yaml"}:
            raise
        raise ImportError(
            f"{reader} requires ruamel.yaml; pip install evalmany-cases[yaml]"
        ) from error

    file, text = read_text(path, reader)
    text = _yaml_source(text, file)
    depth_line = 1
    try:
        new_loader = functools.partial(_new_loader, YAML, file)
        depth_line, text, semantic_error = _inspect_yaml(new_loader, text, file)
        loader = new_loader()
        loader.version = (1, 2)
        _use_core_schema(loader)
        node = loader.compose(text)
        if node is not None:
            _check_unique_keys(node, file)
            if semantic_error is not None:
                raise semantic_error
            _check_nodes(node, file)
            if check_node is not None:
                check_node(node, file)
        value = loader.constructor.construct_document(node) if node is not None else None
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
    return _Parsed(file=file, node=node, value=value, depth_line=depth_line)


def _yaml_source(raw: str, file: str) -> str:
    # The UTF-8 reader has already consumed one initial BOM.
    if raw.startswith("\ufeff"):
        raise TypeError(f"{file}:1: YAML has more than one leading UTF-8 BOM; remove the extra BOM")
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
    return text


# A scanner and a ruamel version differ from the TypeScript parser on a few forms. The corpus pins
# each of them (`spec/fixtures/read-case-files/`); the rules are in `spec/cases.md`.
_SPACE_OR_END = "\0 \t\r\n\x85\u2028\u2029"


@functools.cache
def _scanner_class() -> Any:
    """ruamel's scanner with the YAML 1.2 rule for `?` in a flow collection.

    ruamel reads `[?x]` as an explicit key, as YAML 1.1 does: `{"x": None}`. In YAML 1.2 a `?`
    starts a key only before a space, so `?x` is a plain scalar, as the TypeScript parser reads it.
    """
    from ruamel.yaml.scanner import Scanner

    def is_plain_question_mark(scanner: Any) -> bool:
        peek = scanner.reader.peek
        return bool(scanner.flow_level) and peek() == "?" and peek(1) not in _SPACE_OR_END

    def check_key(scanner: Any) -> bool:
        return False if is_plain_question_mark(scanner) else bool(Scanner.check_key(scanner))

    def check_plain(scanner: Any) -> bool:
        return True if is_plain_question_mark(scanner) else bool(Scanner.check_plain(scanner))

    def scan_to_next_token(scanner: Any) -> Any:
        result = Scanner.scan_to_next_token(scanner)
        reader = scanner.reader
        if reader.column == 0 and not scanner.flow_level and reader.peek() == "\ufeff":
            offset = 1
            while reader.peek(offset) == "\ufeff":
                offset += 1
            if reader.peek(offset) == "%":
                raise TypeError(
                    f"{scanner.loader.evalmany_file}:{reader.line + 1}: "
                    "YAML directives cannot start with a UTF-8 BOM here"
                )
        return result

    def scan_yaml_directive_value(scanner: Any, start_mark: Any) -> Any:
        reader = scanner.reader
        offset = 0
        while reader.peek(offset) == " ":
            offset += 1
        prefix = reader.prefix(offset + 3)[offset:]
        if prefix != "1.2" or reader.peek(offset + 3) not in _SPACE_OR_END:
            raise TypeError(
                f"{scanner.loader.evalmany_file}:{start_mark.line + 1}: only YAML 1.2 is supported"
            )
        return Scanner.scan_yaml_directive_value(scanner, start_mark)

    def scan_block_scalar_indentation(scanner: Any) -> tuple[list[str], int, Any]:
        # Match YAML 1.2 and ruamel 0.17: a leading blank line does not set a smaller indent.
        chunks: list[str] = []
        max_indent = 0
        end_mark = scanner.reader.get_mark()
        while scanner.reader.peek() in " \r\n\x85\u2028\u2029":
            if scanner.reader.peek() == " ":
                scanner.reader.forward()
                max_indent = max(max_indent, scanner.reader.column)
            else:
                chunks.append(scanner.scan_line_break())
                end_mark = scanner.reader.get_mark()
        return chunks, max_indent, end_mark

    return type(
        "Yaml12Scanner",
        (Scanner,),
        {
            "check_key": check_key,
            "check_plain": check_plain,
            "scan_block_scalar_indentation": scan_block_scalar_indentation,
            "scan_to_next_token": scan_to_next_token,
            "scan_yaml_directive_value": scan_yaml_directive_value,
        },
    )


def _new_loader(yaml_class: Any, file: str) -> Any:
    loader = yaml_class(typ="safe", pure=True)
    loader.Scanner = _scanner_class()
    loader.evalmany_file = file
    return loader


def _inspect_yaml(
    new_loader: Callable[[], Any], text: str, file: str
) -> tuple[int, str, TypeError | None]:
    """Scan once for depth and semantic problems; construction checks duplicates first."""
    depth, semantic_error = _walk_events(new_loader().parse(text), text.split("\n"), file)
    return depth, text, semantic_error


def _walk_events(
    events: Iterator[Any], lines: list[str], file: str
) -> tuple[int, TypeError | None]:
    from ruamel.yaml.events import (
        AliasEvent,
        CollectionEndEvent,
        CollectionStartEvent,
        DocumentStartEvent,
        ScalarEvent,
    )

    documents = 0
    depth = 0
    depth_line = None
    too_deep = False
    semantic_error = None
    # One entry for each open collection: the column of a block collection, None for a flow one.
    parents: list[int | None] = []
    for event in events:
        if isinstance(event, AliasEvent) and semantic_error is None:
            semantic_error = _node_error(file, event, "YAML aliases are not supported")
        tag = getattr(event, "tag", None)
        if tag is not None and semantic_error is None:
            semantic_error = _node_error(
                file, event, _TAG_ERRORS.get(tag, "YAML tags are not supported")
            )
        if isinstance(event, DocumentStartEvent):
            documents += 1
            if documents > 1:
                raise _node_error(file, event, "YAML file must contain one document")
        elif isinstance(event, CollectionStartEvent):
            depth += 1
            if depth > MAX_CASE_FILE_DEPTH and depth_line is None:
                depth_line = event.start_mark.line + 1
            too_deep = too_deep or depth > _MAX_COMPOSED_DEPTH
            parents.append(None if event.flow_style else event.start_mark.column)
        elif isinstance(event, CollectionEndEvent):
            depth -= 1
            parents.pop()
        elif isinstance(event, ScalarEvent):
            _check_wrapped_scalar(event, parents, lines, file)
    if too_deep:
        raise TypeError(f"{file}:{depth_line}: {NESTING_ERROR}")
    return depth_line or 1, semantic_error


def _check_wrapped_scalar(
    event: Any, parents: list[int | None], lines: list[str], file: str
) -> None:
    """Refuse a quoted scalar that wraps to a line that is not indented more than its parent.

    YAML 1.2 requires it and the TypeScript parser refuses it; ruamel does not check. The parent is
    the nearest block collection: a mapping value needs more spaces than its key has before it, a
    sequence item more than its dash. A scalar with no block parent has no limit. Empty lines are
    free.
    """
    start, end = event.start_mark, event.end_mark
    if event.style not in ('"', "'") or end.line == start.line:
        return
    parent = next((column for column in reversed(parents) if column is not None), None)
    if parent is None:
        return
    for line in lines[start.line + 1 : end.line + 1]:
        if line.strip(" ") and len(line) - len(line.lstrip(" ")) <= parent:
            raise _node_error(file, event, "invalid YAML document")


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
            text = join_surrogate_pairs(node.value)
            if text is None:
                raise _node_error(file, node, "a string has a lone surrogate")
            node.value = text
            if node.style is None and _TIMESTAMP.match(text):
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


def _check_unique_keys(root: Any, file: str) -> None:
    """Refuse the first repeated mapping key at the repeated key, before any other node problem.

    The TypeScript parser reports a repeated key as a parse error, so it comes first there. ruamel
    finds it only when it builds the document, after the checks of the nodes. Two keys repeat when
    they resolve to the same value (`_key_identity`), not when their text is the same.
    """
    from ruamel.yaml.nodes import MappingNode, SequenceNode

    stack: list[Iterator[Any]] = [iter([root])]
    visited: set[int] = set()
    while stack:
        node = next(stack[-1], None)
        if node is None:
            stack.pop()
        elif isinstance(node, SequenceNode | MappingNode) and id(node) not in visited:
            visited.add(id(node))
            stack.append(
                iter(node.value) if isinstance(node, SequenceNode) else _entries(node, file)
            )


def _entries(node: Any, file: str) -> Iterator[Any]:
    """The keys and values of a mapping in order. A key that repeats raises when it is reached."""
    from ruamel.yaml.nodes import ScalarNode

    seen: set[tuple[str, Any]] = set()
    for key, value in node.value:
        identity = _key_identity(key) if isinstance(key, ScalarNode) else None
        if identity is not None:
            if identity in seen:
                raise _node_error(file, key, "YAML mapping keys must be unique")
            seen.add(identity)
        yield key
        yield value


def _key_identity(key: Any) -> tuple[str, Any] | None:
    """The kind and the value of a scalar key, as the TypeScript parser compares keys with `===`.

    `1` and `0x1` are one key, as are `true` and `True`, and an escaped and a literal character.
    A number is a double, so `1` and `1.0` are one key. A boolean is not a number: `1` and `true`
    are two keys. `.nan` is no key's equal, also not another `.nan`: the result is `None`.
    """
    tag, text = key.tag, key.value
    if tag == _TAG + "str":
        # Duplicate-key errors come before errors for unpaired surrogates.
        return "str", join_surrogate_pairs(text, keep_unpaired=True)
    if tag == _TAG + "bool":
        return "bool", text.lower() == "true"
    if tag == _TAG + "null":
        return "null", None
    if tag in {_TAG + "int", _TAG + "float"}:
        number = _double(text)
        return None if math.isnan(number) else ("number", number)
    return tag, text


def _double(text: str) -> float:
    """The double that the text of an integer or float scalar of the core schema reads as."""
    lowered = text.lower()
    if lowered.endswith(".inf"):
        return -math.inf if lowered.startswith("-") else math.inf
    if lowered == ".nan":
        return math.nan
    if lowered.startswith(("0x", "0o")):
        try:
            return float(int(lowered, 0))
        except OverflowError:
            return math.inf
    return float(lowered)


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
