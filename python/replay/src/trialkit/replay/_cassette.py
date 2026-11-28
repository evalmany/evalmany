"""Cassette validation and the request keys shared with TypeScript."""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import cast
from urllib.parse import parse_qsl, quote, urlencode, urlsplit, urlunsplit

from trialkit.core.internal import utf16_order
from trialkit.core.util import canonical_json, describe_value, trim_text

from ._types import CassetteEntry, CassetteRequest

_HEADER = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+\Z")
_WORDS = ("authorization", "cookie", "key", "password", "secret", "signature", "token")
_DEFAULT_PORTS = {"http": 80, "https": 443, "ws": 80, "wss": 443, "ftp": 21}


def query_key(name: str) -> str:
    """Ignore case, `_` and `-` for both credential detection and query redaction, not bodies."""
    return name.lower().replace("_", "").replace("-", "")


def credential(name: str) -> bool:
    """Match whole `auth`/`sig` keys, or credential-word substrings, after normalization."""
    key = query_key(name)
    return key in ("auth", "sig") or any(word in key for word in _WORDS)


def names(value: Sequence[str], option: str, who: str) -> tuple[str, ...]:
    if not isinstance(value, list | tuple):
        raise TypeError(
            f"{who}: {option} must be a list or tuple of names, got {describe_value(value)}"
        )
    result: dict[str, None] = {}
    for name in value:
        valid = isinstance(name, str) and (
            _HEADER.fullmatch(name) is not None
            if option == "match_headers"
            else query_key(name) != ""
        )
        if not valid:
            raise TypeError(f"{who}: {option} has an invalid name {describe_value(name)}")
        if option == "match_headers" and credential(name):
            raise TypeError(
                f"{who}: match_headers must not name a header that holds a credential, "
                f"got {describe_value(name)}"
            )
        result[name.lower() if option == "match_headers" else query_key(name)] = None
    return tuple(result)


def canonical_url(text: str, redacted: Sequence[str] = ()) -> str | None:
    try:
        parts = urlsplit(text)
        if not parts.scheme:
            return None
        scheme = parts.scheme.lower()
        netloc = parts.netloc
        if scheme in _DEFAULT_PORTS and not parts.hostname:
            return None
        if parts.hostname is not None:
            host = parts.hostname.lower()
            host = f"[{host}]" if ":" in host else host.encode("idna").decode("ascii")
            port = parts.port
            netloc = host + (f":{port}" if port and port != _DEFAULT_PORTS.get(scheme) else "")
        path = parts.path
        if scheme in _DEFAULT_PORTS:
            path = _path(path or "/")
        path = quote(path, safe="/%:@!$&'()*+,;=-._~[]|")
        params = [
            (name, "REDACTED" if query_key(name) in redacted else value)
            for name, value in parse_qsl(parts.query, keep_blank_values=True)
        ]
        params.sort(key=lambda pair: utf16_order(pair[0]))
        query = urlencode(params, safe="*", encoding="utf-8", errors="replace").replace("~", "%7E")
        return urlunsplit((scheme, netloc, path, query, ""))
    except (ValueError, UnicodeError):
        return None


def _path(path: str) -> str:
    segments: list[str] = []
    for part in path.split("/"):
        dot = part.lower().replace("%2e", ".")
        if dot == "..":
            if len(segments) > 1:
                segments.pop()
        elif dot != ".":
            segments.append(part)
    if path.split("/")[-1].lower().replace("%2e", ".") in (".", ".."):
        segments.append("")
    return "/".join(segments) or "/"


def normalize(request: CassetteRequest) -> CassetteRequest:
    result: CassetteRequest = {
        "method": request["method"].upper(),
        "url": canonical_url(request["url"]) or request["url"],
    }
    if request.get("headers"):
        result["headers"] = {key.lower(): value for key, value in request["headers"].items()}
    if "body" in request:
        result["body"] = request["body"]
    if "text" in request:
        result["text"] = request["text"]
    return result


def _headers(value: object, path: str) -> None:
    if not isinstance(value, dict):
        raise TypeError(f"{path} must be an object of header values, got {describe_value(value)}")
    seen: set[str] = set()
    for name, text in value.items():
        if not isinstance(name, str) or not isinstance(text, str):
            raise TypeError(f"{path}[{describe_value(name)}] must be a string")
        if name.lower() in seen:
            raise TypeError(f"{path} has the header {describe_value(name)} twice, in two cases")
        seen.add(name.lower())


def _request(value: object, path: str) -> None:
    if not isinstance(value, dict):
        raise TypeError(f"{path} must be an object, got {describe_value(value)}")
    method, url = value.get("method"), value.get("url")
    if not isinstance(method, str) or not trim_text(method):
        raise TypeError(f"{path}.method must be an HTTP method, got {describe_value(method)}")
    if not isinstance(url, str) or canonical_url(url) is None:
        raise TypeError(f"{path}.url must be an absolute URL, got {describe_value(url)}")
    if "body" in value and "text" in value:
        raise TypeError(f"{path} has a body and a text: it can have only one of them")
    if "text" in value and not isinstance(value["text"], str):
        raise TypeError(f"{path}.text must be a string, got {describe_value(value['text'])}")
    if "headers" in value:
        _headers(value["headers"], f"{path}.headers")


def _response(value: object, path: str) -> None:
    if not isinstance(value, dict):
        raise TypeError(f"{path} must be an object with a status and a body")
    status = value.get("status")
    if (
        isinstance(status, bool)
        or not isinstance(status, int | float)
        or not 200 <= status <= 299
        or int(status) != status
        or status in (204, 205)
    ):
        raise TypeError(f"{path}.status must be an integer from 200 to 299, but not 204 or 205")
    if "chunks" not in value:
        if "body" not in value:
            raise TypeError(f"{path}.body is missing: a response has a JSON body")
        return
    if "body" in value:
        raise TypeError(f"{path} has a body and chunks: it can have only one")
    _headers(value.get("headers"), f"{path}.headers")
    chunks = value["chunks"]
    if not isinstance(chunks, list):
        raise TypeError(f"{path}.chunks must be an array of text chunks")
    for index, chunk in enumerate(chunks):
        if not isinstance(chunk, str):
            raise TypeError(f"{path}.chunks[{index}] must be a string")


def index_cassette(value: object, who: str) -> dict[str, CassetteEntry]:
    if not isinstance(value, list):
        raise TypeError(
            f"{who}: the cassette must be an array of entries, got {describe_value(value)}"
        )
    entries: dict[str, CassetteEntry] = {}
    for position, entry in enumerate(value):
        path = f"{who}: cassette[{position}]"
        if not isinstance(entry, dict):
            raise TypeError(f"{path} must be an object with a request and responses")
        _request(entry.get("request"), f"{path}.request")
        responses = entry.get("responses")
        if not isinstance(responses, list) or not responses:
            raise TypeError(f"{path}.responses must be an array with at least one response")
        for response_position, response in enumerate(responses):
            _response(response, f"{path}.responses[{response_position}]")
        try:
            key = canonical_json(normalize(cast(CassetteRequest, entry["request"])))
        except (TypeError, ValueError) as error:
            raise TypeError(f"{path}.request is not JSON: {error}") from error
        if key in entries:
            raise TypeError(
                f"{path} has the same request as an earlier cassette entry; keep one entry"
            )
        entries[key] = cast(CassetteEntry, entry)
    return entries
