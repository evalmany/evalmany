"""Cassette validation and the request keys shared with TypeScript."""

from __future__ import annotations

import re
from collections.abc import Sequence
from ipaddress import IPv6Address
from typing import cast
from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit, urlunsplit

from trialkit.core.adapter import misuse
from trialkit.core.internal import utf16_order
from trialkit.core.util import canonical_json, describe_value, trim_text

from ._errors import misuse_error
from ._json import dumps
from ._types import CassetteRequest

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


def canonical_url(text: str, redacted: Sequence[str] = ()) -> str | None:
    try:
        if text.partition(":")[0].lower() in _DEFAULT_PORTS:
            prefix, separator, query = text.partition("?")
            text = prefix.replace("\\", "/") + separator + query
        # Inspect the original host before urlsplit rejects or lowercases Unicode.
        target = text.partition(":")[2].replace("\t", "").replace("\r", "").replace("\n", "")
        authority = re.split(r"[/#?]", target[2:], maxsplit=1)[0] if target.startswith("//") else ""
        host = authority.rpartition("@")[2]
        host = host[1:].partition("]")[0] if host.startswith("[") else host.partition(":")[0]
        host = unquote(host, errors="replace")
        if not host.isascii():
            raise misuse(
                TypeError(
                    "replay URL: host must be ASCII after percent-decoding, "
                    f"got {describe_value(host)}; "
                    "use a valid WHATWG punycode or plain ASCII host instead."
                )
            )
        parts = urlsplit(text)
        if not parts.scheme:
            return None
        scheme = parts.scheme.lower()
        netloc = parts.netloc
        if scheme in _DEFAULT_PORTS and not parts.hostname:
            return None
        if parts.hostname is not None:
            host = host.lower()
            if ":" in parts.hostname:
                host = f"[{IPv6Address(host).compressed}]"
            else:
                if any(ord(char) <= 32 or char in "#%/:<>?@[\\]^|" for char in host):
                    return None
                if scheme in _DEFAULT_PORTS:
                    host = _ipv4_host(host)
            port = parts.port
            netloc = host + (
                f":{port}" if port is not None and port != _DEFAULT_PORTS.get(scheme) else ""
            )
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


def url_problem(text: object) -> str:
    """Name a rejected URL rule without including its URL, query, or user information."""
    if not isinstance(text, str):
        return "must be an absolute URL"
    clean = re.sub(r"^[\x00-\x20]+|[\x00-\x20]+$", "", text)
    clean = clean.replace("\t", "").replace("\r", "").replace("\n", "")
    scheme = re.match(r"[A-Za-z][A-Za-z0-9+.-]*:", clean)
    if scheme is None:
        return "must be an absolute URL"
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


def request_key(normal: CassetteRequest) -> str:
    """Count canonical JSON depth on the body, not its key envelope."""
    if "body" not in normal:
        return canonical_json(normal)
    metadata = {name: value for name, value in normal.items() if name != "body"}
    return '{"body":' + canonical_json(normal["body"]) + "," + canonical_json(metadata)[1:]


def _headers(value: object, path: str) -> None:
    if not isinstance(value, dict):
        raise misuse_error(
            f"{path} must be an object of header values, got {describe_value(value)}"
        )
    seen: set[str] = set()
    for name, text in value.items():
        if not isinstance(name, str) or not isinstance(text, str):
            raise misuse_error(f"{path}[{describe_value(name)}] must be a string")
        if name.lower() in seen:
            raise misuse_error(f"{path} has the header {describe_value(name)} twice, in two cases")
        seen.add(name.lower())


def _request(value: object, path: str) -> None:
    if not isinstance(value, dict):
        raise misuse_error(f"{path} must be an object, got {describe_value(value)}")
    method, url = value.get("method"), value.get("url")
    if not isinstance(method, str) or not trim_text(method):
        raise misuse_error(f"{path}.method must be an HTTP method, got {describe_value(method)}")
    if not isinstance(url, str) or canonical_url(url) is None:
        raise misuse_error(f"{path}.url {url_problem(url)}")
    if "body" in value and "text" in value:
        raise misuse_error(f"{path} has a body and a text: it can have only one of them")
    if "text" in value and not isinstance(value["text"], str):
        raise misuse_error(f"{path}.text must be a string, got {describe_value(value['text'])}")
    if "headers" in value:
        _headers(value["headers"], f"{path}.headers")


def _response(value: object, path: str, *, json_checked: bool) -> None:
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
        if not json_checked:
            try:
                dumps(value["body"])
            except (TypeError, ValueError, OverflowError) as error:
                raise misuse_error(
                    f"{path}.body must contain JSON values without cycles; use a parsed JSON body"
                ) from error
        return
    if "body" in value:
        raise misuse_error(f"{path} has a body and chunks: it can have only one")
    _headers(value.get("headers"), f"{path}.headers")
    chunks = value["chunks"]
    if not isinstance(chunks, list):
        raise misuse_error(f"{path}.chunks must be an array of text chunks")
    for index, chunk in enumerate(chunks):
        if not isinstance(chunk, str):
            raise misuse_error(f"{path}.chunks[{index}] must be a string")


def index_cassette(value: object, who: str, *, json_checked: bool = False) -> dict[str, int]:
    if not isinstance(value, list):
        raise misuse_error(
            f"{who}: the cassette must be an array of entries, got {describe_value(value)}"
        )
    positions: dict[str, int] = {}
    for position in range(len(value)):
        entry = value[position]
        path = f"{who}: cassette[{position}]"
        if not isinstance(entry, dict):
            raise misuse_error(f"{path} must be an object with a request and responses")
        request = entry.get("request")
        _request(request, f"{path}.request")
        responses = entry.get("responses")
        if not isinstance(responses, list) or not responses:
            raise misuse_error(f"{path}.responses must be an array with at least one response")
        for response_position in range(len(responses)):
            _response(
                responses[response_position],
                f"{path}.responses[{response_position}]",
                json_checked=json_checked,
            )
        try:
            key = request_key(normalize(cast(CassetteRequest, request)))
        except (TypeError, ValueError) as error:
            raise misuse_error(f"{path}.request is not JSON: {error}") from error
        if key in positions:
            raise misuse_error(
                f"{path} has the same request as an earlier cassette entry; keep one entry"
            )
        positions[key] = position
    return positions
