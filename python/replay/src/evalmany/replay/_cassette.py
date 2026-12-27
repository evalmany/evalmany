"""Cassette validation and the request keys shared with TypeScript."""

from __future__ import annotations

import re
from collections.abc import Callable, Sequence
from ipaddress import IPv6Address
from struct import unpack
from typing import Any, TypeVar, cast
from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit, urlunsplit

from evalmany.core.adapter import misuse
from evalmany.core.internal import utf16_order
from evalmany.core.util import canonical_json, describe_value, trim_text

from ._errors import misuse_error
from ._json import loads
from ._types import CassetteEntry, CassetteRequest

_INDEX = re.compile(r"(0|[1-9][0-9]{0,15})\Z")
TOKEN = r"[!#$%&'*+.^_`|~0-9A-Za-z-]+"
_HEADER = re.compile(TOKEN)
_NONPORTABLE_HEADER = re.compile(r"[\x00\r\n\u0100-\U0010ffff]")
_SHA256 = re.compile(r"[0-9a-f]{64}")
_WORDS = (
    "authorization",
    "bearer",
    "cookie",
    "credential",
    "csrf",
    "jwt",
    "key",
    "passwd",
    "password",
    "pwd",
    "secret",
    "sessionid",
    "signature",
    "token",
    "xsrf",
)
_DEFAULT_PORTS = {"http": 80, "https": 443}
_NOT_HTTP = "must use the http or https scheme"
_LEGACY_REPLACEMENT_ESCAPE = "%EF%BF%BD"
_Slot = TypeVar("_Slot")


def query_key(name: str) -> str:
    """Ignore case, `_` and `-` for both credential detection and query redaction, not bodies."""
    return name.lower().replace("_", "").replace("-", "")


def credential(name: str) -> bool:
    """Match whole `auth`/`sig` keys, or credential-word substrings, after normalization."""
    key = query_key(name)
    return key in ("auth", "sig") or any(word in key for word in _WORDS)


def names(value: Sequence[str], option: str, who: str) -> tuple[str, ...]:
    if not isinstance(value, list | tuple):
        raise misuse_error(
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
            raise misuse_error(f"{who}: {option} has an invalid name {describe_value(name)}")
        if option == "match_headers" and credential(name):
            raise misuse_error(
                f"{who}: match_headers must not name a header that holds a credential, "
                f"got {describe_value(name)}"
            )
        result[name.lower() if option == "match_headers" else query_key(name)] = None
    return tuple(result)


def body_paths(value: Sequence[str], who: str) -> tuple[tuple[str, ...], ...]:
    """Split each path of `redact_body` into its keys and indexes."""
    if not isinstance(value, list | tuple):
        raise misuse_error(
            f"{who}: redact_body must be a list or tuple of JSON paths, got {describe_value(value)}"
        )
    paths = []
    for index, path in enumerate(value):
        segments = path.split(".") if isinstance(path, str) else [""]
        if "" in segments:
            raise misuse_error(
                f'{who}: redact_body must hold JSON paths such as "metadata.request_id", '
                f"got {describe_value(path)} at index {index}"
            )
        paths.append(tuple(segments))
    return tuple(paths)


def redact_body_paths(body: object, paths: Sequence[Sequence[str]]) -> bool:
    """Replace the value at each path of the parsed JSON `body` with `REDACTED`, in place.

    A path that the body does not have changes nothing. Return whether a value was replaced.
    """
    replaced = False
    for path in paths:
        holder: Any = body
        key: str | int | None = None
        for segment in path:
            if key is not None:
                holder = holder[key]
            key = _member_key(holder, segment)
            if key is None:
                break
        if key is not None:
            holder[key] = "REDACTED"
            replaced = True
    return replaced


def _member_key(holder: Any, segment: str) -> str | int | None:
    """The key of `holder`'s member for `segment`: an object key, or an index inside the list."""
    if isinstance(holder, dict):
        return segment if segment in holder else None
    if isinstance(holder, list) and _INDEX.fullmatch(segment) and int(segment) < len(holder):
        return int(segment)
    return None


def _authority_host(authority: str) -> str:
    host_port = authority.rpartition("@")[2]
    if not host_port.startswith("["):
        return host_port.partition(":")[0]
    host, bracket, suffix = host_port[1:].partition("]")
    if not bracket or (suffix and not suffix.startswith(":")):
        raise ValueError("invalid bracketed host")
    # Percent-decoding can turn a scope delimiter and its ID into an address digit.
    if "%" in host:
        raise ValueError("scoped IPv6 host")
    return host


def _ipv6_host(host: str) -> str:
    groups = unpack("!8H", IPv6Address(host).packed)
    best_start, best_length = 0, 1
    start = 0
    for index, group in enumerate(groups):
        if group:
            start = index + 1
        elif index - start + 1 > best_length:
            best_start, best_length = start, index - start + 1
    if best_length == 1:
        return ":".join(f"{group:x}" for group in groups)
    head = ":".join(f"{group:x}" for group in groups[:best_start])
    tail = ":".join(f"{group:x}" for group in groups[best_start + best_length :])
    return f"{head}::{tail}"


def canonical_url(text: str, redacted: Sequence[str] = ()) -> str | None:
    try:
        if text.partition(":")[0].lower() in _DEFAULT_PORTS:
            prefix, separator, query = text.partition("?")
            text = prefix.replace("\\", "/") + separator + query
        # Inspect the original host before urlsplit rejects or lowercases Unicode.
        target = text.partition(":")[2].replace("\t", "").replace("\r", "").replace("\n", "")
        authority = re.split(r"[/#?]", target[2:], maxsplit=1)[0] if target.startswith("//") else ""
        host = unquote(_authority_host(authority), errors="replace")
        if not host.isascii():
            raise misuse(
                TypeError(
                    "replay URL: host must be ASCII after percent-decoding, "
                    f"got {describe_value(host)}; "
                    "use a valid WHATWG punycode or plain ASCII host instead."
                )
            )
        parts = urlsplit(text)
        scheme = parts.scheme.lower()
        if scheme not in _DEFAULT_PORTS or not parts.hostname:
            return None
        host = host.lower()
        if ":" in parts.hostname:
            host = f"[{_ipv6_host(host)}]"
        else:
            if any(ord(char) <= 32 or char in "#%/:<>?@[\\]^|" for char in host):
                return None
            host = _ipv4_host(host)
        port = parts.port
        netloc = host + (f":{port}" if port is not None and port != _DEFAULT_PORTS[scheme] else "")
        path = quote(_path(parts.path or "/"), safe="/%:@!$&'()*+,;=-._~[]^|")
        params = [
            (name, "REDACTED" if query_key(name) in redacted else value)
            for name, value in parse_qsl(parts.query, keep_blank_values=True, errors="strict")
        ]
        params.sort(key=lambda pair: utf16_order(pair[0]))
        # Distinguish genuine U+FFFD from old keys that may have merged invalid query octets.
        query = (
            urlencode(params, safe="*")
            .replace("~", "%7E")
            .replace(_LEGACY_REPLACEMENT_ESCAPE, "%ef%bf%bd")
        )
        return urlunsplit((scheme, netloc, path, query, ""))
    except (ValueError, UnicodeError):
        return None


def url_problem(text: object) -> str:
    """Name a rejected URL rule without including its URL, query, or user information."""
    if not isinstance(text, str):
        return "must be an absolute URL"
    clean = re.sub(r"^[\x00-\x20]+|[\x00-\x20]+$", "", text)
    clean = clean.replace("\t", "").replace("\r", "").replace("\n", "")
    scheme = re.match(r"[A-Za-z][A-Za-z0-9+.-]*:", clean)
    if scheme is None:
        return "must be an absolute URL"
    if scheme[0].lower() not in ("http:", "https:"):
        return _NOT_HTTP
    target_url, query_marker, _ = clean.partition("?")
    if query_marker and "#" not in target_url and canonical_url(target_url) is not None:
        return "query must be UTF-8"
    target = clean[len(scheme[0]) :].replace("\\", "/").lstrip("/")
    authority = re.split(r"[/#?]", target, maxsplit=1)[0]
    host_port = authority.rpartition("@")[2]
    bracketed = host_port.startswith("[")
    colon = host_port.find("]:") if bracketed else host_port.find(":")
    if colon >= 0:
        host = host_port[: colon + (1 if bracketed else 0)]
        if canonical_url(f"{scheme[0]}//{host}/") is not None:
            return "has an invalid port"
    return "has an invalid host"


def _ipv4_number(part: str) -> int | None:
    if not part:
        return None
    radix = 10
    if part.lower().startswith("0x"):
        radix, part = 16, part[2:]
    elif len(part) > 1 and part.startswith("0"):
        radix, part = 8, part[1:]
    if any(char not in "0123456789abcdef"[:radix] for char in part.lower()):
        return None
    return int(part, radix) if part else 0


def _ipv4_host(host: str) -> str:
    """Apply WHATWG's numeric IPv4 forms, including fewer than four components."""
    parts = host.removesuffix(".").split(".")
    last = parts[-1]
    if not (last.isascii() and last.isdecimal()) and _ipv4_number(last) is None:
        return host
    if len(parts) > 4 or any(not part for part in parts):
        raise ValueError("invalid numeric IPv4 host")
    values = [_ipv4_number(part) for part in parts]
    if any(value is None for value in values):
        raise ValueError("invalid numeric IPv4 host")
    numbers = cast(list[int], values)
    if any(value > 255 for value in numbers[:-1]) or numbers[-1] >= 256 ** (5 - len(numbers)):
        raise ValueError("numeric IPv4 host is out of range")
    address = numbers[-1]
    for index, number in enumerate(numbers[:-1]):
        address += number * 256 ** (3 - index)
    return ".".join(str((address >> shift) & 255) for shift in (24, 16, 8, 0))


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


def _saved_metadata(request: CassetteRequest, url: str) -> CassetteRequest:
    result: CassetteRequest = {
        "method": request["method"].upper(),
        "url": url,
    }
    if request.get("headers"):
        result["headers"] = {key.lower(): value for key, value in request["headers"].items()}
    if "text" in request:
        result["text"] = request["text"]
    if "bodySha256" in request:
        result["bodySha256"] = request["bodySha256"]
    return result


def request_key(metadata: CassetteRequest, fragment: str | None) -> str:
    """Combine normal metadata with an already canonical body fragment."""
    key = canonical_json(metadata)
    return key if fragment is None else '{"body":' + fragment + "," + key[1:]


def portable_header_value(value: str) -> bool:
    return _NONPORTABLE_HEADER.search(value) is None


def _headers(value: object, path: str, *, stream: bool = False) -> None:
    if not isinstance(value, dict):
        raise misuse_error(
            f"{path} must be an object of header values, got {describe_value(value)}"
        )
    seen: set[str] = set()
    for name, text in value.items():
        if not isinstance(name, str) or not isinstance(text, str):
            raise misuse_error(f"{path}[{describe_value(name)}] must be a string")
        lower = name.lower()
        if lower in seen:
            raise misuse_error(f"{path} has the header {describe_value(name)} twice, in two cases")
        seen.add(lower)
        if stream and (_HEADER.fullmatch(name) is None or not portable_header_value(text)):
            raise misuse_error(
                f"{path}[{describe_value(name)}] needs an HTTP token name and a Latin-1 "
                "value without NUL, CR, or LF"
            )
        if stream and lower == "content-encoding" and text.strip(" \t").lower() != "identity":
            raise misuse_error(
                f"{path}.content-encoding must be absent or identity for decoded chunks"
            )


def _request(value: object, path: str) -> str:
    if not isinstance(value, dict):
        raise misuse_error(f"{path} must be an object, got {describe_value(value)}")
    method, url = value.get("method"), value.get("url")
    if not isinstance(method, str) or not trim_text(method):
        raise misuse_error(f"{path}.method must be an HTTP method, got {describe_value(method)}")
    canonical = canonical_url(url) if isinstance(url, str) else None
    if canonical is None:
        raise misuse_error(f"{path}.url {url_problem(url)}")
    if (
        isinstance(url, str)
        and _LEGACY_REPLACEMENT_ESCAPE in url
        and _LEGACY_REPLACEMENT_ESCAPE in url.partition("#")[0].partition("?")[2]
    ):
        raise misuse_error(
            f"{path}.url may have a merged query key; "
            "set this cassette aside and re-record from an empty cassette"
        )
    if "body" in value and "text" in value:
        raise misuse_error(f"{path} has a body and a text: it can have only one of them")
    if "bodySha256" in value:
        digest = value["bodySha256"]
        if not isinstance(digest, str) or _SHA256.fullmatch(digest) is None:
            raise misuse_error(f"{path}.bodySha256 must be 64 lowercase hexadecimal digits")
        if "body" in value or "text" in value:
            raise misuse_error(f"{path}.bodySha256 cannot appear with body or text")
    if "text" in value:
        text = value["text"]
        if not isinstance(text, str):
            raise misuse_error(f"{path}.text must be a string, got {describe_value(text)}")
        if _legacy_fetch_text(text):
            raise misuse_error(
                f"{path}.text may be an old Fetch key; "
                "set this cassette aside and re-record from an empty cassette"
            )
    if "headers" in value:
        _headers(value["headers"], f"{path}.headers")
    return canonical


def _legacy_fetch_text(text: str) -> bool:
    if "\ufffd" not in text:
        return False
    try:
        canonical_json(loads(text))
    except (TypeError, ValueError):
        return False
    return True


def _response(value: object, path: str) -> None:
    if not isinstance(value, dict):
        raise misuse_error(f"{path} must be an object with a status and a body")
    status = value.get("status")
    if (
        isinstance(status, bool)
        or not isinstance(status, int | float)
        or not 200 <= status <= 299
        or int(status) != status
        or status in (204, 205)
    ):
        raise misuse_error(f"{path}.status must be an integer from 200 to 299, but not 204 or 205")
    if "chunks" not in value:
        if "body" not in value:
            raise misuse_error(f"{path}.body is missing: a response has a JSON body")
        return
    if "body" in value:
        raise misuse_error(f"{path} has a body and chunks: it can have only one")
    _headers(value.get("headers"), f"{path}.headers", stream=True)
    chunks = value["chunks"]
    if not isinstance(chunks, list):
        raise misuse_error(f"{path}.chunks must be an array of text chunks")
    for index, chunk in enumerate(chunks):
        if not isinstance(chunk, str):
            raise misuse_error(f"{path}.chunks[{index}] must be a string")


def index_cassette(
    value: object, who: str, make_slot: Callable[[int, CassetteEntry], _Slot]
) -> dict[str, _Slot]:
    if not isinstance(value, list):
        raise misuse_error(
            f"{who}: the cassette must be an array of entries, got {describe_value(value)}"
        )
    slots: dict[str, _Slot] = {}
    for position in range(len(value)):
        entry = value[position]
        path = f"{who}: cassette[{position}]"
        if not isinstance(entry, dict):
            raise misuse_error(f"{path} must be an object with a request and responses")
        request = cast(CassetteRequest, entry.get("request"))
        url = _request(request, f"{path}.request")
        responses = entry.get("responses")
        if not isinstance(responses, list) or not responses:
            raise misuse_error(f"{path}.responses must be an array with at least one response")
        for response_position, response in enumerate(responses):
            _response(response, f"{path}.responses[{response_position}]")
        try:
            fragment = canonical_json(request["body"]) if "body" in request else None
            key = request_key(_saved_metadata(request, url), fragment)
        except (TypeError, ValueError) as error:
            raise misuse_error(f"{path}.request is not JSON: {error}") from error
        if key in slots:
            raise misuse_error(
                f"{path} has the same request as an earlier cassette entry; keep one entry"
            )
        slots[key] = make_slot(position, cast(CassetteEntry, entry))
    return slots
