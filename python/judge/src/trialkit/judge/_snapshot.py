"""Detach plain JSON evidence without calling subclass methods."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
from typing import Any, Literal, NoReturn, cast

from trialkit.core import Span
from trialkit.core.adapter import misuse
from trialkit.core.internal import json_text
from trialkit.core.util import canonical_json, describe_value

NO_SNAPSHOT = object()


class SnapshotProblem(Exception):
    def __init__(self, message: str, kind: Literal["data", "depth", "bytes", "encoding"]) -> None:
        super().__init__(message)
        self.kind = kind


def raise_refusal(error: TypeError) -> NoReturn:
    """Raise a snapshot refusal without linking an exception active in the caller."""
    try:
        raise error from None
    finally:
        error.__context__ = None


@dataclass(slots=True)
class _Owned:
    source: object  # Keep the identity alive until the end of the read session.
    value: Any
    levels: int = 0
    size: int | None = None
    span_size: int | None = None


@dataclass(slots=True)
class _Visit:
    source: object
    owned: _Owned
    members: Iterator[Any]
    key: str | int | None
    offset: int
    mapping: bool
    levels: int = 1
    index: int = 0


@dataclass(slots=True)
class _Budget:
    limit: int
    spans: bool = False
    used: int = 0

    def check(self, size: int) -> None:
        if size > self.limit:
            subject = "spans must not exceed" if self.spans else "mcp must be at most"
            raise SnapshotProblem(f"{subject} {self.limit} UTF-8 bytes", "bytes")

    def take(self, size: int) -> None:
        self.used += size
        self.check(self.used)

    def scalar(self, value: object) -> None:
        if isinstance(value, str):
            self.check(self.used + len(value) + 2)
        try:
            text = json_text(value) if self.spans else canonical_json(value)
            count = len(text.encode("utf-8"))
        except (TypeError, ValueError):
            if self.spans:
                self.take(4)  # Core checks this field on the owned record.
                return
        else:
            self.take(count)
            return
        raise SnapshotProblem("value has no canonical JSON text", "encoding")


class JsonSnapshot:
    """Reuse owned JSON containers; every occurrence still counts."""

    def __init__(self) -> None:
        self._memo: dict[int, _Owned] = {}

    def span_records(self, value: Any) -> Iterator[Any]:
        entry = self._memo.get(id(value))
        source = value if entry is None else entry.value
        kind = type(source)
        if issubclass(kind, list):
            length, items = list.__len__(source), list.__iter__(source)
        elif issubclass(kind, tuple):
            length, items = tuple.__len__(source), tuple.__iter__(source)
        else:
            raise SnapshotProblem("spans must be an array", "data")
        if length > 1_000:
            raise SnapshotProblem(f"spans length must be at most 1000, got {length}", "data")
        budget = _Budget(1_048_576, spans=True, used=2)
        for index, span in enumerate(items):
            budget.take(int(index > 0))
            yield self.read(span, f"spans[{index}]", 498, budget=budget)

    def read(
        self, value: object, subject: str, limit: int, *, budget: _Budget | None = None
    ) -> Any:
        return _Walk(self._memo, subject, limit, budget).read(value)


def snapshot_spans(value: object, label: str) -> list[Span]:
    """Own app-supplied spans before sending them to core."""
    try:
        return list(JsonSnapshot().span_records(value))
    except SnapshotProblem as problem:
        error = misuse(TypeError(f"{label}: {problem}"))
    return raise_refusal(error)


class _Walk:
    def __init__(
        self, memo: dict[int, _Owned], subject: str, limit: int, budget: _Budget | None
    ) -> None:
        self.memo = memo
        self.subject = subject
        self.limit = limit
        self.budget = budget
        self.stack: list[_Visit] = []

    def _path(self, key: str | int | None = None) -> str:
        path = self.subject
        for visit in self.stack:
            if visit.key is not None:
                path += _suffix(visit.key)
        return path if key is None else path + _suffix(key)

    def _child(self, levels: int) -> None:
        if self.stack:
            parent = self.stack[-1]
            parent.levels = max(parent.levels, levels + 1)

    def _own(self, item: Any, key: str | int | None = None) -> Any:
        kind = type(item)
        if item is None or issubclass(kind, str | int | float):
            value = _scalar(item, kind)
            if self.budget is not None:
                self.budget.scalar(value)
            return value
        prior = self.memo.get(id(item))
        levels = 1 if prior is None else prior.levels
        if levels == 0:
            raise SnapshotProblem(f"{self._path(key)} contains a cycle", "data")
        if len(self.stack) + levels > self.limit:
            raise SnapshotProblem(f"nested deeper than {self.limit} levels", "depth")
        if prior is not None:
            if self.budget is None:
                self._child(levels)
                return prior.value
            size = prior.size
            if self.budget.spans:
                # A record omits optional nulls, unlike the same object used as JSON.
                size = (prior.span_size or size) if self.stack else None
            if size is not None:
                self.budget.take(size)
                self._child(levels)
                return prior.value
        return self._open(item if prior is None else prior.value, key, prior)

    def _open(self, source: Any, key: str | int | None, prior: _Owned | None) -> Any:
        kind = type(source)
        offset = 0 if self.budget is None else self.budget.used
        if self.budget is not None:
            self.budget.take(2)
        mapping = issubclass(kind, dict)
        if mapping:
            members: Iterator[Any] = iter(dict.items(source))
        elif issubclass(kind, list):
            members = list.__iter__(source)
        elif issubclass(kind, tuple):
            members = tuple.__iter__(source)
        else:
            raise SnapshotProblem(f"{self._path(key)} must be plain JSON data", "data")
        owned = prior
        if owned is None:
            value: Any = {} if mapping else []
            owned = _Owned(source, value)
            self.memo[id(source)] = self.memo[id(value)] = owned
        self.stack.append(_Visit(source, owned, members, key, offset, mapping))
        return owned.value

    def read(self, value: object) -> Any:
        root = self._own(value)
        while self.stack:
            visit = self.stack[-1]
            try:
                item = next(visit.members)
            except StopIteration:
                self.stack.pop()
                visit.owned.levels = visit.levels
                if self.budget is not None and (not self.budget.spans or self.stack):
                    size = self.budget.used - visit.offset
                    if self.budget.spans:
                        visit.owned.span_size = size
                    else:
                        visit.owned.size = size
                self._child(visit.levels)
            except RuntimeError:
                # Built-in dict iteration can fail if the caller changes its contents.
                break
            else:
                self._member(visit, item)
        else:
            return root
        raise SnapshotProblem(f"{self._path()} changed during snapshot", "data")

    def _member(self, visit: _Visit, item: Any) -> None:
        key: str | int
        if visit.mapping:
            raw_key, value = item
            if not issubclass(type(raw_key), str):
                raise SnapshotProblem(f"{self._path()}: JSON object keys must be strings", "data")
            key = str.__str__(raw_key)
        else:
            key, value = visit.index, item

        budget = self.budget
        omitted = (
            value is None
            and budget is not None
            and budget.spans
            and len(self.stack) == 1
            and key in ("parentSpanId", "start", "end")
        )
        if not omitted:
            if budget is not None:
                budget.take(int(visit.index > 0) + int(visit.mapping))
                if visit.mapping:
                    budget.scalar(key)
            visit.index += 1
        member = None if omitted else self._own(value, key)
        owned = visit.owned.value
        if owned is visit.source:
            return
        if visit.mapping:
            if key in owned:
                raise SnapshotProblem(f"{self._path(key)} is a duplicate JSON key", "data")
            owned[key] = member
        else:
            owned.append(member)


def _suffix(key: str | int) -> str:
    if isinstance(key, str) and key.isidentifier():
        return f".{key}"
    return f"[{describe_value(key)}]"


def _scalar(value: Any, kind: type[Any]) -> str | int | float | bool | None:
    if value is None or kind is str or kind is int or kind is float or kind is bool:
        return cast("str | int | float | bool | None", value)
    if issubclass(kind, str):
        return str.__str__(value)
    if issubclass(kind, int):
        return int.__int__(value)
    return float.__float__(value)
