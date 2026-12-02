"""Native test inputs shared across the replay contract files."""

from __future__ import annotations

import importlib
import os
from collections.abc import AsyncIterator, Iterator
from types import ModuleType

import httpx
import httpx2

MATRIX_GROUP = os.environ.get("TRIALKIT_REPLAY_SDK_GROUP")
_BACKEND_BY_GROUP = {
    "replay-httpx": "httpx",
    "replay-httpx2-floor": "httpx2",
    "replay-httpx2-current": "httpx2",
}
FAMILIES = ("httpx", "httpx2") if MATRIX_GROUP is None else (_BACKEND_BY_GROUP[MATRIX_GROUP],)


def native_backend(name: str) -> tuple[ModuleType, ModuleType]:
    return importlib.import_module(name), importlib.import_module(f"trialkit.replay.{name}")


class ByteChunks(
    httpx.SyncByteStream, httpx.AsyncByteStream, httpx2.SyncByteStream, httpx2.AsyncByteStream
):
    def __init__(self, chunks: list[bytes]) -> None:
        self.chunks = chunks
        self.closes = 0

    @property
    def closed(self) -> bool:
        return self.closes != 0

    def __iter__(self) -> Iterator[bytes]:
        yield from self.chunks

    async def __aiter__(self) -> AsyncIterator[bytes]:
        for chunk in self.chunks:
            yield chunk

    def close(self) -> None:
        self.closes += 1

    async def aclose(self) -> None:
        self.closes += 1
