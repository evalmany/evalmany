"""Matching, counters and recordability for the httpx and stdlib integrations."""

from __future__ import annotations

import threading
from collections.abc import Mapping, Sequence
from typing import cast
from urllib.parse import parse_qsl, urlsplit

from trialkit.core import InfrastructureError
from trialkit.core.util import canonical_json, describe_value, trim_text

from ._cassette import (
    canonical_url,
    credential,
    index_cassette,
    names,
    normalize,
    query_key,
    request_key,
    url_problem,
)
from ._errors import misuse_error
from ._json import copy_plain_json, loads, normalize_numbers, utf8
from ._types import Cassette, CassetteEntry, CassetteRequest, CassetteResponse

STREAM_TYPES = {
    "text/event-stream",
    "application/x-ndjson",
    "application/ndjson",
    "application/json-seq",
}
MAX_STREAM_BYTES = 16 * 1024 * 1024
MAX_RAW_STREAM_BYTES = 16 * 1024 * 1024
MAX_DRAIN_SECONDS = 30


def check_stream_bytes(size: int, *, raw: bool = False) -> None:
    if size > (MAX_RAW_STREAM_BYTES if raw else MAX_STREAM_BYTES):
        cap = "raw-read" if raw else "decoded-response"
        raise InfrastructureError(
            f"recording transport: stream exceeds the 16 MiB {cap} cap; "
            "the cassette was not saved. Re-record the response."
        )


def media_type(headers: Mapping[str, str]) -> str:
    return (
        next((value for name, value in headers.items() if name.lower() == "content-type"), "")
        .split(";", 1)[0]
        .strip()
        .lower()
    )


def recordable(status: int) -> bool:
    return 200 <= status <= 299 and status not in (204, 205)


def json_response(
    status: int, headers: Mapping[str, str], content: bytes
) -> CassetteResponse | None:
    media = media_type(headers)
    if not recordable(status) or not (media == "application/json" or media.endswith("+json")):
        return None
    try:
        body = loads(content.decode("utf-8").removeprefix("\ufeff"))
    except ValueError:
        return None
    if isinstance(body, dict) and body.get("error") is not None:
        return None
    return {"status": status, "body": normalize_numbers(body)}


class State:
    def __init__(  # noqa: PLR0913 - shared implementation of the public matching and mode options
        self,
        cassette: Cassette,
        *,
        recording: bool,
        match_headers: Sequence[str] = (),
        redact_query: Sequence[str] = (),
        mode: str = "record",
        hint: str | None = None,
    ) -> None:
        self.who = "recording transport" if recording else "replay transport"
        self.header_names = names(match_headers, "match_headers", self.who)
        self.redacted = names(redact_query, "redact_query", self.who)
        if mode not in ("record", "auto"):
            raise misuse_error(
                f'{self.who}: mode must be "record" or "auto", got {describe_value(mode)}'
            )
        if hint is not None and (not isinstance(hint, str) or not trim_text(hint)):
            raise misuse_error(
                f"{self.who}: hint must be non-empty text, got {describe_value(hint)}"
            )
        self.cassette = cassette
        self.snapshot = cast(Cassette, copy_plain_json(cassette, self.who))
        self.positions = index_cassette(self.snapshot, self.who, json_checked=True)
        self.seed_count = len(self.snapshot)
        self.published_seeds: set[int] = set()
        self.recording = recording
        self.mode = mode
        self.hint = hint
        self.served: dict[str, int] = {}
        self.lock = threading.Lock()

    def request(
        self, method: str, url_text: str, headers: Mapping[str, str], content: bytes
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
        if media_type(headers).startswith("multipart/"):
            raise misuse_error(
                f"{self.who}: cannot read a multipart request body. Send a text body."
            )
        try:
            text = content.decode("utf-8")
        except UnicodeError as error:
            raise misuse_error(f"{self.who}: the request body is not UTF-8 text") from error
        value: CassetteRequest = {"method": method, "url": url}
        if text:
            try:
                body = loads(text)
                canonical_json(body)
                value["body"] = body
            except (TypeError, ValueError):
                value["text"] = utf8(text).decode("utf-8")
        lower = {name.lower(): value for name, value in headers.items()}
        picked = {name: lower[name] for name in self.header_names if name in lower}
        if picked:
            value["headers"] = picked
        value = normalize(value)
        return value, request_key(value)

    def select(self, request: CassetteRequest, key: str) -> CassetteResponse | None:
        if self.recording and self.mode == "record":
            return None
        with self.lock:
            count = self.served.get(key, 0)
            position = self.positions.get(key)
            entry = self.snapshot[position] if position is not None else None
            if entry is not None and count < len(entry["responses"]):
                self.served[key] = count + 1
                return entry["responses"][count]
            if self.recording:
                # Reserve this call before upstream completes; its saved reply is already consumed.
                self.served[key] = count + 1
                return None
        return self._miss(request, entry)

    def _miss(self, request: CassetteRequest, entry: CassetteEntry | None) -> CassetteResponse:
        target = f"{request['method']} {request['url']}"
        if "body" in request:
            target += f" with the body {describe_value(request['body'])}"
        elif "text" in request:
            target += f" with the text {describe_value(request['text'])}"
        if entry is not None:
            message = (
                f"No recorded response is left for {target}. The recorded responses are used up: "
                f"the cassette has {len(entry['responses'])}, and the run made more identical "
                "calls than that. If that is on purpose, record the cassette again."
            )
        else:
            message = f"No recording matches {target}. "
            if not self.positions:
                message += "The cassette has no recordings. Record the cassette first."
            else:
                message += (
                    "The request changed since the recording. Use the same base URL and matching "
                    "options. If that is on purpose, record the cassette again."
                )
        if self.hint is not None:
            message += f" {self.hint}"
        return {"status": 404, "body": {"error": {"message": message}}}

    def add(self, request: CassetteRequest, key: str, response: CassetteResponse) -> None:
        with self.lock:
            position = self.positions.get(key)
            if position is None:
                position = len(self.snapshot)
                entry: CassetteEntry = {"request": request, "responses": [response]}
                self.cassette.append(entry)
                self.snapshot.append(entry)
                self.positions[key] = position
                return
            entry = self.snapshot[position]
            entry["responses"].append(response)
            if position < self.seed_count and position not in self.published_seeds:
                self.cassette[position] = entry
                self.published_seeds.add(position)
