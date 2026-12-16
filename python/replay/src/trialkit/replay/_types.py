"""The shared cassette format; files wrap these entries in a versioned envelope."""

from __future__ import annotations

from typing import NotRequired, TypeAlias, TypedDict


class CassetteRequest(TypedDict):
    method: str
    url: str
    headers: NotRequired[dict[str, str]]
    body: NotRequired[object]
    text: NotRequired[str]
    bodySha256: NotRequired[str]


class _JsonResponse(TypedDict):
    status: int
    body: object


class _StreamResponse(TypedDict):
    status: int
    headers: dict[str, str]
    chunks: list[str]


CassetteResponse: TypeAlias = _JsonResponse | _StreamResponse


class CassetteEntry(TypedDict):
    request: CassetteRequest
    responses: list[CassetteResponse]


Cassette: TypeAlias = list[CassetteEntry]
