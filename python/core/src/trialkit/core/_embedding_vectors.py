"""Validate numeric vectors from text and audio embedding clients."""

from collections.abc import Sequence
from math import isfinite
from typing import Literal, TypeGuard, cast, overload

_MAX_DIMENSIONS = 8_192
_MAX_COORDINATES = 262_144


def is_embedding_sequence(value: object) -> TypeGuard[Sequence[object]]:
    """Accept ordered values but not text or byte buffers."""
    return isinstance(value, Sequence) and not isinstance(
        value, (str, bytes, bytearray, memoryview)
    )


def _coordinates(vector: Sequence[object], width: int, *, copy: bool) -> Sequence[float] | str:
    values: list[float] | None = [] if copy else None
    size = 0
    for value in vector:
        if size == width:
            return "inconsistent vector dimensions"
        if type(value) is not int and type(value) is not float:
            return "vectors must contain finite numbers"
        try:
            number = float(value)
        except OverflowError:
            return "vectors must contain finite numbers"
        if not isfinite(number):
            return "vectors must contain finite numbers"
        if values is not None:
            values.append(number)
        size += 1
    if size != width:
        return "inconsistent vector dimensions"
    return values if values is not None else cast(Sequence[float], vector)


def _vector_width(vector: object, dimensions: int | None, count: int) -> int | str:
    width = len(vector) if is_embedding_sequence(vector) else 0
    if not 1 <= width <= _MAX_DIMENSIONS or (dimensions is not None and width != dimensions):
        return "vectors must have equal dimensions from 1 to 8,192"
    return "vectors exceed 262,144 coordinates" if width * count > _MAX_COORDINATES else width


@overload
def read_embedding_vectors(
    raw: object, count: int, *, copy: Literal[True]
) -> list[list[float]] | str: ...


@overload
def read_embedding_vectors(
    raw: object, count: int, *, copy: bool = False
) -> Sequence[Sequence[float]] | str: ...


def read_embedding_vectors(
    raw: object, count: int, *, copy: bool = False
) -> Sequence[Sequence[float]] | str:
    """Validate a batch, optionally snapshotting an app-owned reply."""
    if not is_embedding_sequence(raw) or len(raw) != count:
        return f"expected vector count {count}"
    vectors: list[Sequence[float]] | None = [] if copy else None
    dimensions = None
    size = 0
    for vector in raw:
        if size == count:
            return f"expected vector count {count}"
        width = _vector_width(vector, dimensions, count)
        if isinstance(width, str):
            return width
        dimensions = width
        coordinates = _coordinates(cast(Sequence[object], vector), width, copy=copy)
        if isinstance(coordinates, str):
            return coordinates
        if vectors is not None:
            vectors.append(coordinates)
        size += 1
    if size != count:
        return f"expected vector count {count}"
    return vectors if vectors is not None else cast(Sequence[Sequence[float]], raw)
