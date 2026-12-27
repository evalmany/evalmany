"""Close a file-backed recorder once, in the caller's thread or task."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from evalmany.core import InfrastructureError

from ._errors import failure_diagnostic, misuse_error
from ._files import write_cassette
from ._types import Cassette

_CLOSED = object()


class FileClose:
    """Persist once, without waiting on another caller or retaining a traceback."""

    def __init__(self, who: str, path: Path, cassette: Cassette) -> None:
        self._who = who
        self._path = path
        self._cassette = cassette
        self._outcome: dict[str, object] = {}

    def _start(self, active: BaseException | None) -> bool:
        outcome = self._outcome.get("close")
        if outcome is None:
            # Claim close in one operation even if two threads call it at once.
            claim = object()
            outcome = self._outcome.setdefault("close", claim)
            if outcome is claim:
                return True
        if isinstance(outcome, str):
            self._report(outcome, active)
        elif outcome is not _CLOSED:
            message = (
                f"{self._who}: the recorder is already closing. Wait for the first close to finish."
            )
            if active is None:
                raise misuse_error(message)
            active.add_note(message)
        return False

    def check_open(self) -> None:
        outcome = self._outcome.get("close")
        if outcome is None:
            return
        if isinstance(outcome, str):
            self._report(outcome)
        raise misuse_error(
            f"{self._who}: the recorder is closing or closed. Create a new recorder."
        )

    def fail(self, error: BaseException) -> None:
        self._outcome.setdefault("close", self._failure(error))

    def close(
        self, shutdown: Callable[[], None] | None = None, active: BaseException | None = None
    ) -> None:
        if self._start(active):
            with self._finish(active):
                if shutdown is not None:
                    shutdown()

    async def aclose(
        self, shutdown: Callable[[], Awaitable[None]], active: BaseException | None = None
    ) -> None:
        if self._start(active):
            with self._finish(active):
                await shutdown()

    @contextmanager
    def _finish(self, active: BaseException | None) -> Iterator[None]:
        outcome = _CLOSED
        try:
            yield
            if active is not None and not isinstance(active, Exception):
                outcome = self._failure(active)
            else:
                self._save()
        except BaseException as error:
            outcome = self._failure(error)
            if active is None:
                raise
            if error is not active:
                active.add_note(outcome)
        finally:
            self._outcome["close"] = outcome

    def _save(self) -> None:
        try:
            write_cassette(self._path, self._cassette)
        except Exception as error:
            raise InfrastructureError(
                f"{self._who}: cannot save cassette: {failure_diagnostic(error)}"
            ) from error

    def _failure(self, error: BaseException) -> str:
        if type(error) is InfrastructureError:
            return str(error)
        return f"{self._who}: the recorder failed earlier: {failure_diagnostic(error)}"

    @staticmethod
    def _report(failure: str, active: BaseException | None = None) -> None:
        if active is not None:
            active.add_note(failure)
        else:
            raise InfrastructureError(failure)
