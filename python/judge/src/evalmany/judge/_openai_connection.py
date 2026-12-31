"""Validate the endpoint and key passed to the OpenAI-compatible factory."""

from __future__ import annotations

from urllib.parse import SplitResult, urlsplit

from evalmany.core.adapter import misuse
from evalmany.core.util import describe_value, trim_text


def shown(value: object, redacted: str) -> str:
    """An absent value as it is, since it holds no secret, and any other as `redacted`."""
    absent = value is None or (type(value) is str and not value)
    return describe_value(value) if absent else redacted


def parse_openai_base_url(value: object) -> SplitResult | None:
    """Parse a credential-free HTTP(S) URL, including the port check."""
    if isinstance(value, str):
        try:
            parsed = urlsplit(trim_text(value).rstrip("/"))
            if (
                parsed.scheme in ("http", "https")
                and parsed.hostname
                and parsed.username is None
                and parsed.password is None
                and "?" not in value
                and "#" not in value
            ):
                # Accessing .port is when urlsplit validates the port syntax and range.
                _ = parsed.port
                return parsed
        except ValueError:
            pass
    return None


def openai_base_url(who: str, value: object) -> str:
    """Validate with urllib's parser without exposing the rejected value."""
    parsed = parse_openai_base_url(value)
    if parsed is not None:
        return parsed.geturl()
    text = shown(value, "a redacted URL")
    raise misuse(
        TypeError(
            f"{who}: base_url must be an HTTP(S) URL with a host and without credentials, "
            f"query or fragment, got {text}"
        )
    )


def check_openai_key(who: str, value: object) -> str:
    """The key when it is a nonempty visible ASCII string. A rejected key is never shown."""
    if isinstance(value, str) and value and all(32 < ord(char) < 127 for char in value):
        return value
    text = shown(value, "a redacted value")
    raise misuse(TypeError(f"{who}: api_key must be a nonempty visible ASCII string, got {text}"))
