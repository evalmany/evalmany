"""Immutable JSON containers that still support JSON encoders and ordinary deep copies."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from copy import deepcopy
from typing import Any, NoReturn, TypeVar, cast

_T = TypeVar("_T")


def _readonly(*_args: Any, **_kwargs: Any) -> NoReturn:
    raise TypeError("judge data is immutable")


class _FrozenDict(dict[str, Any]):
    __setitem__ = _readonly
    __delitem__ = _readonly
    __ior__ = _readonly
    clear = _readonly
    pop = _readonly
    popitem = _readonly
    setdefault = _readonly
    update = _readonly

    def __deepcopy__(self, memo: dict[int, Any]) -> dict[str, Any]:
        return {key: deepcopy(value, memo) for key, value in self.items()}


class _FrozenList(list[Any]):
    __setitem__ = _readonly
    __delitem__ = _readonly
    __iadd__ = _readonly
    __imul__ = _readonly
    append = _readonly
    clear = _readonly
    extend = _readonly
    insert = _readonly
    pop = _readonly
    remove = _readonly
    reverse = _readonly
    sort = _readonly

    def __deepcopy__(self, memo: dict[int, Any]) -> list[Any]:
        return [deepcopy(value, memo) for value in self]


def freeze(value: _T) -> _T:
    """Snapshot accepted mappings and non-text sequences as immutable JSON containers."""
    if isinstance(value, Mapping):
        return cast("_T", _FrozenDict({key: freeze(member) for key, member in value.items()}))
    if isinstance(value, Sequence) and not isinstance(value, str | bytes | bytearray):
        return cast("_T", _FrozenList(freeze(member) for member in value))
    return value
