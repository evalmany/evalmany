"""Matching, counters and recordability for the httpx and stdlib integrations."""

from __future__ import annotations

import re
import threading
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from hashlib import sha256
from typing import Literal
from urllib.parse import parse_qsl, urlsplit

from evalmany.core.util import canonical_json, describe_value, trim_text

from ._cassette import (
    TOKEN,
    body_paths,
    canonical_url,
    credential,
    index_cassette,
    names,
    portable_header_value,
    query_key,
    redact_body_paths,
    request_key,
    url_problem,
)
from ._errors import misuse_error
from ._json import copy_plain_json, loads, normalize_numbers
from ._types import Cassette, CassetteEntry, CassetteRequest, CassetteResponse

STREAM_TYPES = {
    "text/event-stream",
    "application/x-ndjson",
    "application/ndjson",
    "application/json-seq",
}
MAX_STREAM_BYTES = 16 * 1024 * 1024
MAX_RAW_STREAM_BYTES = 16 * 1024 * 1024


def check_response_bytes(size: int, *, raw: bool = False) -> None:
    """Raise `OverflowError` for a reply that a cassette must not keep."""
    if size > (MAX_RAW_STREAM_BYTES if raw else MAX_STREAM_BYTES):
        cap = "raw-read" if raw else "decoded-response"
        raise OverflowError(
            f"response exceeds the 16 MiB {cap} cap; "
            "the cassette was not saved. Re-record the response."
        )


ResponseKind = Literal["json", "stream"]
_MEDIA = re.compile(f"{TOKEN}/{TOKEN}")


def _media_fields(field: str) -> Iterator[str]:
    """Split coalesced values only at commas outside quoted parameters."""
    if not portable_header_value(field):
        yield ""
        return
    start = 0
    quoted = escaped = False
    for offset, char in enumerate(field):
        if escaped:
            escaped = False
        elif quoted and char == "\\":
            escaped = True
        elif char == '"':
            quoted = not quoted
        elif char == "," and not quoted:
            yield field[start:offset].strip(" \t")
            start = offset + 1
    yield "" if quoted else field[start:].strip(" \t")


def _content_type(fields: Iterable[str]) -> tuple[str, str] | None:
    content_type = media = ""
    for field in fields:
        for value in _media_fields(field):
            candidate = trim_text(value.partition(";")[0]).lower()
            if _MEDIA.fullmatch(candidate) is None or (media and media != candidate):
                return None
            if not media:
                content_type, media = value, candidate
    return (content_type, media) if media else None


def _request_text(content: bytes, content_type: str | None) -> str | None:
    if content_type is not None:
        parsed = _content_type((content_type,))
        if parsed is None:
            return None
        _, media = parsed
        if not (
            media.startswith("text/")
            or media in ("application/json", "application/xml", "application/x-www-form-urlencoded")
            or media in STREAM_TYPES
            or media.endswith(("+json", "+xml"))
        ):
            return None
    try:
        return content.decode("utf-8")
    except UnicodeDecodeError:
        return None


def response_kind(
    method: str, status: int, fields: Iterable[str]
) -> tuple[ResponseKind, str] | None:
    """How to record a reply, or None for a reply that no recorder keeps."""
    if method == "HEAD" or not 200 <= status <= 299 or status in (204, 205):
        return None
    parsed = _content_type(fields)
    if parsed is None:
        return None
    content_type, media = parsed
    if media in STREAM_TYPES:
        return "stream", content_type
    if media == "application/json" or media.endswith("+json"):
        return "json", content_type
    return None


def json_response(status: int, text: str) -> CassetteResponse | None:
    text = text.removeprefix("\ufeff")
    if not text:
        return None
    body = loads(text)
    if isinstance(body, dict) and body.get("error") is not None:
        return None
    return {"status": int.__int__(status), "body": normalize_numbers(body)}


def check_hint(hint: object, who: str) -> None:
    if hint is not None and (not isinstance(hint, str) or not trim_text(hint)):
        raise misuse_error(f"{who}: hint must be non-empty text, got {describe_value(hint)}")


def _parse_body(text: str) -> tuple[object, str | None] | None:
    """The parsed JSON body and its canonical form, which is None for text-only JSON."""
    try:
        body = loads(text)
    except (TypeError, ValueError):
        return None
    try:
        return body, canonical_json(body)
    except (TypeError, ValueError):
        return body, None


@dataclass(slots=True)
class _Slot:
    entry: CassetteEntry
    seed_limit: int
    publish_at: int | None = None
    cursor: int = 0


class State:
    def __init__(  # noqa: PLR0913 - shared implementation of the public matching and mode options
        self,
        cassette: Cassette,
        *,
        who: str,
        recording: bool,
        match_headers: Sequence[str] = (),
        redact_query: Sequence[str] = (),
        redact_body: Sequence[str] = (),
        mode: str = "record",
        hint: str | None = None,
        recording_advice: str = "Record the request again.",
    ) -> None:
        self.who = who
        self.header_names = names(match_headers, "match_headers", self.who)
        self.redacted = names(redact_query, "redact_query", self.who)
        self.redacted_body = body_paths(redact_body, self.who)
        if mode not in ("record", "auto"):
            raise misuse_error(
                f'{self.who}: mode must be "record" or "auto", got {describe_value(mode)}'
            )
        check_hint(hint, self.who)
        self.cassette = cassette

        def slot(position: int, entry: CassetteEntry) -> _Slot:
            # The public queue stays intact until the first successful capture.
            if recording and mode == "record":
                entry["responses"].clear()
            return _Slot(entry, len(entry["responses"]), position if recording else None)

        self.slots = index_cassette(copy_plain_json(cassette, self.who), self.who, slot)
        self.recording = recording
        self.mode = mode
        self.hint = recording_advice if hint is None else f"{recording_advice} {hint}"
        self.lock = threading.Lock()

    def request(
        self,
        method: str,
        url_text: str,
        headers: dict[str, str],
        content: bytes,
        *,
        content_type: str | None = None,
    ) -> tuple[CassetteRequest, str]:
        url = canonical_url(url_text, self.redacted)
        if url is None:
            raise misuse_error(f"{self.who}: the request URL {url_problem(url_text)}")
        for name, _ in parse_qsl(urlsplit(url).query, keep_blank_values=True):
            if credential(name) and query_key(name) not in self.redacted:
                raise misuse_error(
                    f"{self.who}: the request URL has the query parameter {describe_value(name)}, "
                    "which can hold a credential. Send it in a header, or name it in redact_query."
                )
        value: CassetteRequest = {"method": method.upper(), "url": url}
        if headers:
            value["headers"] = headers
        if not content:
            return value, request_key(value, None)
        text = _request_text(content, content_type)
        if text is None:
            value["bodySha256"] = sha256(content).hexdigest()
            return value, request_key(value, None)
        body: object = None
        fragment = None
        if text:
            parsed = _parse_body(text)
            if parsed is not None and parsed[1] is None and self.redacted_body:
                raise misuse_error(
                    f"{self.who}: cannot redact the request body: a cassette keeps it as text "
                    "because it is nested deeper than 500 levels, has a lone surrogate, or has "
                    "a number that is not finite. Fix the request, or remove redact_body."
                )
            if parsed is None or parsed[1] is None:
                value["text"] = text
            else:
                body, fragment = parsed
                if redact_body_paths(body, self.redacted_body):
                    fragment = canonical_json(body)
        key = request_key(value, fragment)
        if fragment is not None:
            value["body"] = body
        return value, key

    def select(self, request: CassetteRequest, key: str) -> CassetteResponse | None:
        if self.recording and self.mode == "record":
            return None
        with self.lock:
            slot = self.slots.get(key)
            if slot is not None and slot.cursor < slot.seed_limit:
                response = slot.entry["responses"][slot.cursor]
                slot.cursor += 1
                return response
        if self.recording:
            return None
        return self._miss(request, slot.entry if slot is not None else None)

    def _miss(self, request: CassetteRequest, entry: CassetteEntry | None) -> CassetteResponse:
        target = f"{request['method']} {request['url']}"
        if "body" in request:
            target += f" with the body {describe_value(request['body'])}"
        elif "text" in request:
            target += f" with the text {describe_value(request['text'])}"
        elif "bodySha256" in request:
            target += " with a binary body"
        if entry is not None:
            message = (
                f"No recorded response is left for {target}. The recorded responses are used up: "
                f"the cassette has {len(entry['responses'])}, and the run made more identical "
                "calls than that."
            )
        else:
            message = f"No recording matches {target}. "
            if not self.slots:
                message += "The cassette has no recordings."
            else:
                message += (
                    "The request changed since the recording. Use the same base URL and matching "
                    "options."
                )
        message += f" {self.hint}"
        return {"status": 404, "body": {"error": {"message": message}}}

    def add(self, request: CassetteRequest, key: str, response: CassetteResponse) -> None:
        with self.lock:
            slot = self.slots.get(key)
            if slot is None:
                entry: CassetteEntry = {"request": request, "responses": [response]}
                self.cassette.append(entry)
                self.slots[key] = _Slot(entry, 0)
                return
            slot.entry["responses"].append(response)
            if slot.publish_at is not None:
                self.cassette[slot.publish_at] = slot.entry
                slot.publish_at = None
