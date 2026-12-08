"""Hide a configured key and URL secrets in text that came from a provider or a transport."""

from __future__ import annotations

import json
import re

from trialkit.core._errors import InfrastructureError
from trialkit.core._util import error_message

_REDACTED = "[redacted]"
_URL_TEXT = re.compile(r"\bhttps?://[^\s\"'<>]+", re.IGNORECASE)
_USER_INFO = re.compile(r"^(https?://)[^/?#]*@", re.IGNORECASE)
_QUERY_VALUE = re.compile(r"([?&][^=&#]*)=[^&#]*")
# A cause that keeps producing new errors must not keep the walk going.
_MAX_LINKS = 100
# A shorter value cannot be a real API key, and hiding it would blank ids and error codes.
_MIN_KEY_LENGTH = 8


def redact_diagnostic(text: str, key: str) -> str:
    """Hides `key` and the secrets of URLs in `text`.

    The key goes in its raw, JSON-escaped and Python `repr` spellings. A URL loses its user
    information and its query values. A key shorter than 8 characters is not hidden.
    """
    without_key = _redact_key(text, key) if len(key) >= _MIN_KEY_LENGTH else text
    return _URL_TEXT.sub(
        lambda url: _QUERY_VALUE.sub(rf"\1={_REDACTED}", _USER_INFO.sub(r"\1", url[0])),
        without_key,
    )


def _redact_key(text: str, key: str) -> str:
    spellings = sorted(
        (json.dumps(key, ensure_ascii=False)[1:-1], repr(key)[1:-1], key), key=len, reverse=True
    )

    def redact(marker: str) -> str:
        result = text
        for spelling in spellings:
            result = result.replace(spelling, marker)
        return result

    marked = redact(_REDACTED)
    # The marker can join its neighbors into the key again: use one that cannot.
    return redact("…") if any(spelling in marked for spelling in spellings) else marked


def _copy(error: BaseException, message: str) -> BaseException:
    if isinstance(error, InfrastructureError):
        return InfrastructureError(message)
    kind = type(error)
    return Exception(f"{kind.__module__}.{kind.__qualname__}: {message}")


def redact_error(error: BaseException, key: str) -> BaseException:
    """The error itself when no message in its first 100 links holds a secret and none follows.

    Otherwise the chain of causes and contexts is rebuilt from copies with redacted messages, so
    the original never reaches a message, a cause or a recorded trial; links past the 100th are
    dropped. A copy of an `InfrastructureError` is one. Any other copy is an `Exception` whose
    message starts with the qualified class name, as in `builtins.ValueError: <text>`.
    """
    chain = [error]
    position = {id(error): 0}
    # The position in `chain` of the cause and of the context of each node, read once: a property
    # can make a new error on every read.
    edges: list[tuple[int | None, int | None]] = []
    more = False
    for node in chain:
        found: list[int | None] = []
        for link in (node.__cause__, node.__context__):
            if link is not None and id(link) not in position:
                if len(chain) < _MAX_LINKS:
                    position[id(link)] = len(chain)
                    chain.append(link)
                else:
                    more = True
            found.append(None if link is None else position.get(id(link)))
        edges.append((found[0], found[1]))
    messages = [error_message(node) for node in chain]
    clean = [redact_diagnostic(message, key) for message in messages]
    if not more and clean == messages:
        return error
    copies = [_copy(node, message) for node, message in zip(chain, clean, strict=True)]
    for node, copy, (cause, context) in zip(chain, copies, edges, strict=True):
        if cause is not None:
            copy.__cause__ = copies[cause]
        if context is not None:
            copy.__context__ = copies[context]
        copy.__suppress_context__ = node.__suppress_context__
    return copies[0]
