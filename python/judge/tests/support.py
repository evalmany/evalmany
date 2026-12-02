"""What the tests of the model clients share: a local HTTP server that answers and records."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from trialkit.core import EvalCase, ModelReply, Scorer, ScoreValue, TokenUsage, TrialContext

_FIXTURES = Path(__file__).resolve().parents[3] / "spec/fixtures"
TEXT_REPLY_ENVELOPES = json.loads((_FIXTURES / "text-reply-envelopes.json").read_text("utf-8"))
CUSTOM_USAGE = json.loads((_FIXTURES / "custom-model-usage.json").read_text("utf-8"))


def token_usage(fields: Mapping[str, Any]) -> TokenUsage:
    return TokenUsage(
        input_tokens=fields.get("inputTokens"),
        output_tokens=fields.get("outputTokens"),
        cached_input_tokens=fields.get("cachedInputTokens"),
        reasoning_tokens=fields.get("reasoningTokens"),
        cost=fields.get("cost"),
    )


def draft_reply(fields: Mapping[str, Any], structured: Any) -> ModelReply:
    """Build a reply without replacing missing envelope slots with valid values."""
    reply = object.__new__(ModelReply)
    for key, value in fields.items():
        object.__setattr__(reply, key, value)
    object.__setattr__(reply, "json", structured)
    object.__setattr__(reply, "usage", None)
    return reply


def score_judge(
    judge: Scorer[Any, Any, Any],
    *,
    expected: Any = None,
    output: Any = "a",
    input: Any = "q",
    ctx: TrialContext | None = None,
) -> ScoreValue:
    async def score() -> ScoreValue:
        result = judge.score(
            EvalCase("c", input, expected), output, ctx or TrialContext("c", 1, lambda *_: None)
        )
        return result if isinstance(result, ScoreValue) else await result

    return asyncio.run(score())


@contextmanager
def server(handler: type[BaseHTTPRequestHandler]) -> Iterator[str]:
    http = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    # `shutdown()` waits for one poll of the server: 0.5 s by default, and many tests start servers.
    thread = threading.Thread(
        target=http.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
    )
    thread.start()
    try:
        yield f"http://127.0.0.1:{http.server_port}"
    finally:
        http.shutdown()
        http.server_close()
        thread.join()


@dataclass(frozen=True)
class Seen:
    """A request that reached the server: its path, its headers and its JSON body."""

    path: str
    headers: Message
    body: Any


def answering(
    status: int,
    body: object,
    headers: Mapping[str, str] | None = None,
    *,
    body_text: str | None = None,
) -> tuple[type[BaseHTTPRequestHandler], list[Seen]]:
    """A handler that answers each POST with one reply, and the list of the requests it saw."""
    seen: list[Seen] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            raw = self.rfile.read(int(self.headers["Content-Length"]))
            seen.append(Seen(self.path, self.headers, json.loads(raw)))
            payload = (body_text if body_text is not None else json.dumps(body)).encode()
            self.send_response(status)
            for name, value in (headers or {}).items():
                self.send_header(name, value)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *args: Any) -> None:
            pass

    return Handler, seen
