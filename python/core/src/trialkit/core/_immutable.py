"""Immutable JSON containers shared by recorded diagnostics and spans."""

from __future__ import annotations

from typing import Any, NoReturn, TypeAlias

Json: TypeAlias = bool | int | float | str | list["Json"] | dict[str, "Json"] | None


class _FrozenDict(dict[str, Any]):
    """A dict that only the snapshot builder can fill."""

    __slots__ = ()

    def __reduce__(self) -> tuple[object, tuple[object]]:
        return dict, (dict(self),)

    def _put(self, key: str, value: Json) -> None:
        dict.__setitem__(self, key, value)

    def __setitem__(self, key: str, value: Any) -> NoReturn:
        _immutable()

    def __delitem__(self, key: str) -> NoReturn:
        _immutable()

    def clear(self) -> NoReturn:
        _immutable()

    def pop(self, *args: Any, **kwargs: Any) -> NoReturn:
        _immutable()

    def popitem(self) -> NoReturn:
        _immutable()

    def setdefault(self, key: str, default: Any = None) -> NoReturn:
        _immutable()

    def update(self, *args: Any, **kwargs: Any) -> NoReturn:
        _immutable()

    def __ior__(self, value: object) -> _FrozenDict:  # type: ignore[override, misc]
        _immutable()


class _FrozenList(list[Any]):
    """A list that only the snapshot builder can fill."""

    __slots__ = ()

    def __reduce__(self) -> tuple[object, tuple[object]]:
        return list, (list(self),)

    def _append(self, value: Json) -> None:
        list.append(self, value)

    def __setitem__(self, index: object, value: object) -> None:
        _immutable()

    def __delitem__(self, index: object) -> None:
        _immutable()

    def __iadd__(self, value: object) -> _FrozenList:  # type: ignore[misc]
        _immutable()

    def __imul__(self, value: object) -> _FrozenList:
        _immutable()

    def append(self, value: Any) -> NoReturn:
        _immutable()

    def clear(self) -> NoReturn:
        _immutable()

    def extend(self, value: object) -> None:
        _immutable()

    def insert(self, index: object, value: object) -> None:
        _immutable()

    def pop(self, index: object = -1) -> Any:
        _immutable()

    def remove(self, value: Any) -> NoReturn:
        _immutable()

    def reverse(self) -> NoReturn:
        _immutable()

    def sort(self, *, key: Any = None, reverse: bool = False) -> NoReturn:
        _immutable()


def _immutable() -> NoReturn:
    raise TypeError("recorded snapshots are immutable")
