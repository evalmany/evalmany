"""One value of a run (a label, a config hash, a field of the config) as the reports compare and
show it: two values are the same by their `id`, the report shows their `text`, and it shows their
`exact` text when two values that are not the same would show the same text.
"""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from evalmany.cli._format import SHORT_HASH, short_hash, short_hashes
from evalmany.cli._json import loads_strict
from evalmany.cli._model.types import Difference
from evalmany.cli._util import MISSING, SEPARATOR
from evalmany.core.internal import json_text
from evalmany.core.util import canonical_json

# A config value with more characters than this, or with a line break, shows as its short hash.
_MAX_SHOWN = 40
# What the reports write for an empty string, which would show nothing.
_EMPTY = '""'
_LINE_BREAK = re.compile(r"[\r\n]")

# A field that the config lacks. `None` is the JSON value `null`.
UNDEFINED: Any = object()


@dataclass(frozen=True, slots=True)
class Value:
    # `None` for a value that the run lacks.
    id: str | None
    text: str
    exact: str


ABSENT = Value(None, MISSING, MISSING)


def label_value(text: str | None) -> Value:
    """A label. Its text is its identity, so `-` and `""` are values, and a missing label is not."""
    return ABSENT if text is None else _shown(text, text, _readable(text))


def hash_value(hash_text: str | None) -> Value:
    """A config hash. The whole hash is its identity. The reports cut it to 12 hex digits."""
    if hash_text is None:
        return ABSENT
    return _shown(hash_text, short_hashes(hash_text), _readable(hash_text))


def field_value(field: Any) -> Value:
    """A field of the config. Its canonical JSON is its identity. `UNDEFINED` is a missing field."""
    if field is UNDEFINED:
        return ABSENT
    text = field_text(field)
    exact = field_text(_readable(field)) if isinstance(field, str) else text
    return _shown(canonical_json(field), text, exact)


def field_text(value: Any) -> str:
    """A config value as the reports show it: a string as it is, any other value as canonical JSON.

    A text of more than 40 characters, or with a line break, is its short hash
    (`sha256:0123456789ab…`). The value must be JSON; the reader has checked that.
    """
    text = _text_of(value)
    shortened = _shortened(text)
    return text if shortened is None else shortened


def long_hash(value: Any) -> str | None:
    """The short hash that the reports show for a value with a long text, or `None`."""
    return _shortened(_text_of(value))


def _text_of(value: Any) -> str:
    return value if isinstance(value, str) else canonical_json(value)


def _shortened(text: str) -> str | None:
    # `len` counts characters, and the limit is in characters.
    if len(text) > _MAX_SHOWN or _LINE_BREAK.search(text):
        return short_hash(text)
    return None


def _shown(identity: str, text: str, exact: str) -> Value:
    return Value(identity, text or _EMPTY, exact or _EMPTY)


def _readable(text: str) -> str:
    """A string as the reports show it when it must not read like another kind of value."""
    return json_text(text) if _reads_like_another_kind(text) else text


def _reads_like_another_kind(text: str) -> bool:
    """True when a report could show the text for a value of another kind: the missing mark, a
    short hash, the canonical JSON of a value (`null`, `1`, `["a"]`), or the separator of a series
    name."""
    return (
        text == MISSING
        or SHORT_HASH.fullmatch(text) is not None
        or SEPARATOR in text
        or _is_canonical_json(text)
    )


def _is_canonical_json(text: str) -> bool:
    try:
        return canonical_json(loads_strict(text)) == text
    except (ValueError, TypeError, RecursionError):
        return False


def apart(before: Value, after: Value) -> tuple[str, str] | None:
    """The texts of a value in the base run and a value in the head run, or `None` when the values
    are the same. When the two texts would be the same, each shows as its exact text."""
    if before.id == after.id:
        return None
    if before.text == after.text:
        return before.exact, after.exact
    return before.text, after.text


def show_apart(values: Sequence[Value]) -> list[str]:
    """Show exact texts for values whose shortened texts would otherwise be the same."""
    clash = len({value.text for value in values}) < len({value.id for value in values})
    return [value.exact if clash else value.text for value in values]


def difference(kind: str, name: str, before: Value, after: Value) -> list[Difference]:
    """What differs for a name between the base run and the head run: one difference, or none when
    the values are the same."""
    texts = apart(before, after)
    if texts is None:
        return []
    return [{"kind": kind, "name": name, "base": texts[0], "head": texts[1]}]  # type: ignore[typeddict-item]
