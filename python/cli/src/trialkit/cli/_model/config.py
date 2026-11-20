"""The config of a run: the names `config` and `config.<path>` that pair runs, what differs between
two configs, and the selectors of `--base-config` and `--head-config`.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from trialkit.cli._format import SHORT_HASH
from trialkit.cli._json import loads_strict
from trialkit.cli._model.types import Difference
from trialkit.cli._model.value import (
    UNDEFINED,
    difference,
    field_value,
    hash_value,
    long_hash,
)
from trialkit.cli._util import js_items
from trialkit.core.util import canonical_json, is_plain_object

# The name in `by` for the hash of the whole config. A name `config.<path>` is a field of it.
CONFIG = "config"
_FIELD_PREFIX = f"{CONFIG}."


def config_path(name: str) -> list[str] | None:
    """The keys of a `config.<path>` name, or `None` for any other name."""
    if not name.startswith(_FIELD_PREFIX):
        return None
    return name[len(_FIELD_PREFIX) :].split(".")


def config_value(config: Mapping[str, Any] | None, path: Sequence[str]) -> Any:
    """The value at the path in the config, or `UNDEFINED`.

    A path goes through objects only, so it never reaches into an array.
    """
    value: Any = config
    for key in path:
        if not (is_plain_object(value) and key in value):
            return UNDEFINED
        value = value[key]
    return value


def by_text(by: Sequence[str]) -> str:
    """The `by` names in words: `the label model`, `the labels model, prompt`, `the config field
    effort`."""
    fields = [name[len(_FIELD_PREFIX) :] for name in by if name.startswith(_FIELD_PREFIX)]
    labels = [name for name in by if name != CONFIG and not name.startswith(_FIELD_PREFIX)]
    parts: list[str] = []
    if labels:
        parts.append(f"the {'label' if len(labels) == 1 else 'labels'} {', '.join(labels)}")
    if CONFIG in by:
        parts.append("the config")
    if fields:
        parts.append(f"the config {'field' if len(fields) == 1 else 'fields'} {', '.join(fields)}")
    return " and ".join(parts)


def config_differences(base: Mapping[str, Any], head: Mapping[str, Any]) -> list[Difference]:
    """What differs between the configs of two runs: each field whose value differs, in the order
    of the head config, then the fields that only the base config has.

    A field is one key of the top level, so a nested object is one value. When a run has no config,
    the fields cannot be compared, and the difference is the config hash, if the hashes differ. Two
    values are the same when their canonical JSON is, so the order of the keys does not matter, and
    `null` is not the string `"null"`.
    """
    base_config, head_config = base.get("config"), head.get("config")
    if base_config is not None and head_config is not None:
        return _field_differences(base_config, head_config)
    return difference(
        "config", "hash", hash_value(base.get("configHash")), hash_value(head.get("configHash"))
    )


def _field_differences(base: Mapping[str, Any], head: Mapping[str, Any]) -> list[Difference]:
    names = list(
        dict.fromkeys([*(key for key, _ in js_items(head)), *(key for key, _ in js_items(base))])
    )
    return [
        item
        for name in names
        for item in difference(
            "config",
            name,
            field_value(base.get(name, UNDEFINED)),
            field_value(head.get(name, UNDEFINED)),
        )
    ]


@dataclass(frozen=True, slots=True)
class FieldMatch:
    """How `<field>=<value>` of `--base-config` and `--head-config` reads its value."""

    kind: str  # `shortHash`, `json` or `string`
    text: str


@dataclass(frozen=True, slots=True)
class ConfigSelector:
    """A choice among the runs of a side by their config: the hash, or the value of a field."""

    kind: str  # `hash` or `field`
    label: str
    # The start of a config hash, for `hash`.
    prefix: str = ""
    # The keys of the field, and how its value is read, for `field`.
    path: tuple[str, ...] = ()
    match: FieldMatch | None = None


def field_match(text: str) -> FieldMatch:
    """Reads the value of `<field>=<value>` in this order:

    - A short hash, as a report shows a long text (`sha256:` and 12 hex digits, then `…`): the field
      whose text is too long to show, and has this short hash.
    - JSON (`null`, `true`, `1`, `"1"`, `["###"]`): that JSON value, whatever the order of its keys.
    - Any other text: that string.

    So `x=1` is the number 1, `x="1"` is the string `1`, and `x=low` is the string `low`. Raises a
    `TypeError` for JSON that no config can hold, such as a string with a lone surrogate.
    """
    if SHORT_HASH.fullmatch(text):
        return FieldMatch("shortHash", text)
    try:
        parsed = loads_strict(text)
    except (ValueError, RecursionError):
        return FieldMatch("string", text)
    return FieldMatch("json", canonical_json(parsed))


def matches_config(run: Mapping[str, Any], selector: ConfigSelector) -> bool:
    """True when the run has the config that the selector names: a config hash that starts with
    the prefix, or a field with the value that `field_match` read."""
    if selector.kind == "hash":
        config_hash = run.get("configHash")
        return config_hash is not None and config_hash.startswith(selector.prefix)
    field = config_value(run.get("config"), selector.path)
    assert selector.match is not None
    return field is not UNDEFINED and _matches_field(field, selector.match)


def _matches_field(field: Any, match: FieldMatch) -> bool:
    if match.kind == "shortHash":
        return long_hash(field) == match.text
    if match.kind == "json":
        return canonical_json(field) == match.text
    return isinstance(field, str) and field == match.text
