"""YAML writer styles, loaded only when a YAML draft is requested."""

from __future__ import annotations

import io
import re
from collections.abc import Sequence
from typing import Any

from ruamel.yaml import YAML
from ruamel.yaml.nodes import MappingNode
from ruamel.yaml.representer import SafeRepresenter

from trialkit.cases._common import exact_integer

# Quote scalars that a reader could take for a different type, and unsafe plain/block text.
_AMBIGUOUS = re.compile(
    r"(?:[-+]?[.0-9][^\n]*|y|n|yes|no|on|off|true|false|null|~|<<|=)", re.IGNORECASE | re.ASCII
)
_UNSAFE = re.compile("[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]")


class Quoted(str):
    """Text that is written in double quotes."""


class Block(str):
    """Text with several lines that is written as a literal block."""


class Row(dict[str, Any]):
    """A mapping with keys in row order: id, input, expected."""


class Representer(SafeRepresenter):
    def ignore_aliases(self, data: Any) -> bool:
        return True


def quoted(dumper: Any, data: Quoted) -> Any:
    return dumper.represent_scalar("tag:yaml.org,2002:str", str(data), style='"')


def block(dumper: Any, data: Block) -> Any:
    return dumper.represent_scalar("tag:yaml.org,2002:str", str(data), style="|")


def ordered(dumper: Any, data: Row) -> Any:
    pairs = [
        (dumper.represent_data(key), dumper.represent_data(item)) for key, item in data.items()
    ]
    return MappingNode("tag:yaml.org,2002:map", pairs, flow_style=False)


Representer.add_representer(Row, ordered)
Representer.add_representer(Quoted, quoted)
Representer.add_representer(Block, block)


def needs_quotes(text: str) -> bool:
    return bool(_AMBIGUOUS.fullmatch(text) or _UNSAFE.search(text))


def styled_key(text: str) -> str:
    return Quoted(text) if needs_quotes(text) or "\n" in text else text


def styled(value: Any) -> Any:
    if isinstance(value, dict):
        return Row({styled_key(key): styled(item) for key, item in value.items()})
    if isinstance(value, list | tuple):
        return [styled(item) for item in value]
    if isinstance(value, str):
        if needs_quotes(value) or ("\n" in value and value.startswith((" ", "\n"))):
            return Quoted(value)
        return Block(value) if "\n" in value else value
    if isinstance(value, int) and not isinstance(value, bool) and not exact_integer(value):
        return float(value)
    return value


def yaml_document(cases: Sequence[dict[str, Any]]) -> str:
    """Write each object by value, with no aliases, folded lines or indentation indicators."""
    yaml = YAML(typ="safe", pure=True)
    yaml.Representer = Representer
    yaml.default_flow_style = False
    yaml.allow_unicode = True
    yaml.width = 2**31 - 1
    yaml.indent(mapping=2, sequence=4, offset=2)
    out = io.StringIO()
    yaml.dump({"cases": styled(list(cases))}, out)
    return out.getvalue()
