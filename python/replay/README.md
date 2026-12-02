# trialkit-replay

Record HTTP replies once and replay them without network calls or model fees. Pass a transport to your app's httpx2 or httpx client, or use the stdlib adapters with trialkit model clients. Cassettes use the same format as `@trialkit/replay`.

## Install

```sh
pip install 'trialkit-replay[httpx2]'
# Older SDKs that use classic httpx:
pip install 'trialkit-replay[httpx]'
# trialkit.judge model clients (no HTTPX dependency):
pip install 'trialkit-replay[judge]'
```

Requires Python 3.11 or later and `trialkit-core`. The `httpx2`, `httpx`, and `judge` extras add only their named integration; SDKs are not installed by replay. Importing `trialkit.replay` imports neither HTTPX module nor judge. The package never patches globals or reads the environment.

| Adapter                          | Integration range            | Tested integration versions | Tested SDK versions              |
| -------------------------------- | ---------------------------- | --------------------------- | -------------------------------- |
| `trialkit.replay.httpx2`         | `httpx2>=2.12,<3`            | 2.12.0 and 2.16.2           | OpenAI 3.59.0; Anthropic 2.14.0  |
| `trialkit.replay.httpx`          | `httpx>=0.28.1,<0.29`        | 0.28.1 (floor and current)  | OpenAI 2.54.0; Anthropic 0.125.0 |
| `recording_http` / `replay_http` | `trialkit-judge>=0.1.0,<0.2` | Workspace version           | trialkit's own model clients     |

The httpx2 floor includes the fix for [GHSA-8xx6-hgc6-gc2m](https://github.com/advisories/GHSA-8xx6-hgc6-gc2m); earlier 2.x versions are not supported. The httpx floor is above the affected range of [GHSA-h8pj-cxx2-jfg2](https://github.com/advisories/GHSA-h8pj-cxx2-jfg2). The offline SDK matrix runs in `pnpm check`; see [development setup](https://github.com/lzehrung/trialkit/blob/main/CONTRIBUTING.md#development).


## Current OpenAI and Anthropic SDKs (httpx2)

Both current SDK majors accept `http_client=httpx2.Client(transport=...)`; async clients take `httpx2.AsyncClient`. Their request builders and reply parsers still run. These examples use only a local `MockTransport`, with a fake key to satisfy SDK configuration: no network or real credential. Supply `httpx2.HTTPTransport()` (or `AsyncHTTPTransport`) for a real upstream. Keep separate cassettes for different SDK requests.

```python
import httpx2
from openai import OpenAI

from trialkit.replay import Cassette
from trialkit.replay.httpx2 import recording_transport, replay_transport


def upstream(request: httpx2.Request) -> httpx2.Response:
    return httpx2.Response(
        200,
        json={
            "id": "chatcmpl-local",
            "object": "chat.completion",
            "created": 0,
            "model": "example",
            "choices": [
                {
                    "index": 0,
                    "finish_reason": "stop",
                    "message": {"role": "assistant", "content": "billing"},
                }
            ],
        },
    )


cassette: Cassette = []
for record in (True, False):
    transport = (
        recording_transport(httpx2.MockTransport(upstream), cassette)
        if record
        else replay_transport(cassette)
    )
    with OpenAI(
        api_key="unused",
        base_url="https://model.test/v1",
        http_client=httpx2.Client(transport=transport),
    ) as model:
        reply = model.chat.completions.create(
            model="example",
            messages=[{"role": "user", "content": "charged twice"}],
        )
        assert reply.choices[0].message.content == "billing"
```

```python
import httpx2
from anthropic import Anthropic

from trialkit.replay import Cassette
from trialkit.replay.httpx2 import recording_transport, replay_transport


def upstream(request: httpx2.Request) -> httpx2.Response:
    return httpx2.Response(
        200,
        json={
            "id": "msg-local",
            "type": "message",
            "role": "assistant",
            "model": "example",
            "content": [{"type": "text", "text": "billing"}],
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 1},
        },
    )


cassette: Cassette = []
for record in (True, False):
    transport = (
        recording_transport(httpx2.MockTransport(upstream), cassette)
        if record
        else replay_transport(cassette)
    )
    with Anthropic(
        api_key="unused",
        base_url="https://model.test",
        http_client=httpx2.Client(transport=transport),
    ) as model:
        reply = model.messages.create(
            model="example",
            max_tokens=16,
            messages=[{"role": "user", "content": "charged twice"}],
        )
        assert reply.content[0].type == "text"
        assert reply.content[0].text == "billing"
```

## Classic httpx

OpenAI 2.x and Anthropic 0.x use the classic `httpx.Client` in the same SDK setup above, with imports from `trialkit.replay.httpx`. This plain-httpx example uses a local `MockTransport`, without a network or key. A real app can supply `httpx.HTTPTransport()` instead.

```python
import httpx

from trialkit.replay import Cassette
from trialkit.replay.httpx import recording_transport, replay_transport


def upstream(request: httpx.Request) -> httpx.Response:
    assert request.url.path == "/v1/chat/completions"
    return httpx.Response(
        200,
        json={"choices": [{"message": {"role": "assistant", "content": "billing"}}]},
    )


cassette: Cassette = []
body = {"model": "example", "messages": [{"role": "user", "content": "charged twice"}]}
with httpx.Client(transport=recording_transport(httpx.MockTransport(upstream), cassette)) as client:
    live = client.post("https://model.test/v1/chat/completions", json=body)
    live.raise_for_status()
with httpx.Client(transport=replay_transport(cassette)) as client:
    replayed = client.post("https://model.test/v1/chat/completions", json=body)
    replayed.raise_for_status()
    assert replayed.json() == live.json()
```

- Use the same base URL and matching options for recording and replay. Label replayed runs separately.
- Request and response bodies are stored. Review cassette diffs for secrets before committing.
- Misses and used-up responses return 404. SDKs raise on it; plain httpx callers must call `raise_for_status()` so the trial ends in infrastructure `error`, not quality `fail`.

## trialkit model clients

The stdlib-only `trialkit.judge.http` protocol needs neither httpx2 nor httpx. `recording_http` and `replay_http` share matching and cassette state with both native transports. They accept and return the public `HttpRequest` and `HttpResponse` values of `trialkit.judge.http`.

```python
import asyncio

from trialkit.judge import ModelMessage, ModelRequest, openai_model
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.replay import Cassette, recording_http, replay_http


def upstream(request: HttpRequest) -> HttpResponse:
    return HttpResponse(
        200,
        {"content-type": "application/json"},
        b'{"model":"example","choices":[{"finish_reason":"stop","message":{"content":"billing"}}]}',
    )


async def example() -> None:
    cassette: Cassette = []
    request = ModelRequest(messages=[ModelMessage(role="user", content="charged twice")])
    for record in (True, False):
        transport = recording_http(upstream, cassette) if record else replay_http(cassette)
        model = openai_model(
            base_url="https://model.test/v1", api_key="unused", model="example", transport=transport
        )
        assert (await model.generate(request)).text == "billing"


asyncio.run(example())
```

## Reference

| Export                                                                                            | Contract                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `httpx2.recording_transport(...)`, `httpx.recording_transport(...)`                               | `recording_transport(inner, cassette, *, match_headers=(), redact_query=(), mode="record", save=None)` wraps the named family's sync or async transport. Use `[]` for a new recording. |
| `httpx2.replay_transport(...)`, `httpx.replay_transport(...)`                                     | `replay_transport(cassette, *, match_headers=(), redact_query=(), hint=None)` validates and indexes a cassette and returns a network-free transport.                                   |
| `recording_http(inner, cassette, *, match_headers=(), redact_query=(), mode="record", save=None)` | Wrap a synchronous `trialkit.judge.http.HttpTransport`.                                                                                                                                |
| `replay_http(cassette, *, match_headers=(), redact_query=(), hint=None)`                          | Return a synchronous `HttpTransport` for replay.                                                                                                                                       |
| `read_cassette(path)`                                                                             | Read version-1 UTF-8 JSON, allowing a leading BOM. Missing files raise `FileNotFoundError`; malformed JSON and invalid UTF-8 raise `ValueError`; invalid cassettes raise `TypeError`.  |
| `write_cassette(path, cassette)`                                                                  | Validate, make parent directories, and atomically replace a two-space JSON file with LF and one final newline. Failures leave the old file intact.                                     |
| `cassette_saver(path)`                                                                            | Synchronous file-save callback. Share one per destination; the lock covers validation and snapshot creation through file replacement.                                                  |
| `Cassette`, `CassetteEntry`, `CassetteRequest`, `CassetteResponse`                                | Typed JSON entries. Files wrap them in `{ "version": 1, "entries": [...] }`.                                                                                                           |

File helpers take a non-empty string or a path object with non-empty string filesystem form. Byte paths are refused. Factories accept only plain JSON data: exact `list` and `dict` objects, strings, finite numbers, booleans, and `None`. Subclasses, non-string keys, callables, and cycles are refused before upstream or save. Wrappers use deep copies. Captured responses and file reads normalize numeric overflow outside a request key to `None`. Request-key depth limits do not apply to responses or the file envelope.

Use `trialkit.replay.httpx2` with httpx2, and `trialkit.replay.httpx` with httpx. The upstream transport must support the client's sync or async interface. Client contexts enter and exit the upstream transport context. Explicit close calls the upstream transport's close method. The stdlib adapters use the same matching, modes, and counters but transfer complete bodies; a non-empty streaming response becomes one text chunk. Model clients retain their own status checks, retry policies, and deadlines.

Each replayed stdlib stream reply has its own header mapping. Changing it does not change the cassette or a later save.

| Option          | Default    | Meaning                                                                                                                                             |
| --------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `match_headers` | `()`       | Case-insensitive header names to store and match.                                                                                                   |
| `redact_query`  | `()`       | Query names whose values become `REDACTED`. Case, `_`, and `-` do not count.                                                                        |
| `mode`          | `"record"` | Always call upstream. `"auto"` serves only replies present at creation, then calls upstream and appends for future wrappers.                        |
| `save`          | `None`     | Receives the changed cassette on append, before response delivery. Async transports accept an async callback; sync callers require a sync callback. |
| `hint`          | `None`     | Non-empty text appended to the 404 message for a miss or exhausted replies.                                                                         |

If a cassette made with the old HTTPX matching rule used non-ASCII values in selected headers, set it aside before replay or `auto`. Start a person-initiated `record` run with an empty cassette (`[]`), review it, then replace the affected file. Do not seed the new run with the old file: its original header octets cannot be recovered.

Use the same matching options for recording and replay. Name lists or tuples must contain strings. After normalization a name can hold a credential if it contains `authorization`, `cookie`, `key`, `password`, `secret`, `signature`, or `token`, or equals `auth` or `sig`. `match_headers` refuses such names. A request is refused unless `redact_query` covers each such query parameter. Unmatched headers are not stored; bodies are not redacted.

## Matching and recording

Methods compare in uppercase. URLs omit credentials, fragments, and default ports, and sort query names without reordering repeated values. Non-default ports, including `0`, remain distinct. Bodies must be buffered UTF-8; multipart is refused before upstream access. JSON keys ignore whitespace and object-key order up to 500 body containers; deeper bodies match as exact text. No body matches only no body.

Query names and values must be UTF-8 after percent-decoding, even when a value would be redacted. The wrappers and file helpers refuse older cassettes with `%EF%BF%BD` in a saved query. The old key can merge replies from different requests. Set the cassette aside and re-record from `[]`. A live request with genuine U+FFFD still matches.

Cassettes from older Fetch recordings can contain split response queues for JSON requests with literal lone surrogates. Replay refuses those ambiguous text keys. Set the old cassette aside and [re-record from an empty cassette](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#request-keys).

Use ASCII or valid WHATWG punycode hostnames. Python refuses hosts that are non-ASCII after percent-decoding, raw or escaped, in requests and cassettes. The error names only the host and gives the punycode hint, never the URL, path, or query. Native httpx2 and httpx may supply already encoded ASCII names; stdlib transports see the raw host. Malformed URL errors name the invalid field and rule, not the input.

Literal HTTP(S) authority/path backslashes now normalize to `/`. Older cassettes stored a path backslash as `%5C`, which remains a different key. Re-record the affected requests instead of treating `%5C` as `/`. Query backslashes remain data.

Literal `^` and `%5E` in the path are distinct. Older Python cassettes could use `%5E` for either; re-record affected requests from an empty cassette. A bracketed IPv6 host needs a colon before a port. Use an unscoped IPv6 host in requests and cassettes; Fetch cannot represent scoped hosts.

Native transports map selected header octets to Latin-1 code points and join repeated values with `, ` in wire order. In a stdlib `HttpRequest.headers` mapping, precombine each selected name and `content-type` to one string. Multiple case variants raise misuse `TypeError` before upstream access or replay; unselected names other than `content-type` do not affect matching.

Replay transports have independent counters and give each request its saved replies once each. A replay miss or exhausted reply list returns 404; call `raise_for_status()` with plain HTTPX and re-record for runs with more identical calls. A recorder in `auto` calls upstream on those misses and appends in capture-completion order. Share one recorder per cassette, and do not mutate it during use. The first append to a seeded request replaces the entry and its response list; read the updated entry from the outer cassette. New entries appear together with their first reply.

## Recording bounds and failures

The recorder stores successful JSON without a non-null `error` member, and successful SSE, NDJSON, and JSON-sequence streams. Native recorders do not capture HEAD responses or empty JSON bodies. Noneligible responses pass through. Replayed JSON uses `content-type: application/json` instead of provider headers. For hand-written streams, use HTTP token names and Latin-1 values without NUL, CR, or LF; omit `content-encoding` or use `identity` because chunks are already decoded.

Repeated or coalesced `Content-Type` fields must all name the same eligible media type. `urllib_transport` joins repeated fields. Commas inside quoted parameters do not separate values. Conflicting values pass through without recording.

HTTPX and HTTPX2 buffer eligible replies up to the **16 MiB decoded-response cap** and a separate **16 MiB raw-read cap**. Buffered replies keep live headers and decoded bytes, including bytes after `[DONE]`; raw iteration raises `StreamConsumed`. If an uncached JSON or stream body reaches a cap violation or invalid UTF-8, the recorder drops its capture buffer and immediately hands back the live response. Live reads use the wire bytes already read and then the rest of the stream. Close it normally if you stop early.

Capture and save failures do not alter a completed HTTP reply. A known failure blocks the next request and is reported on close, using a fresh `InfrastructureError` with bounded text. A failed capture never appends or saves; a failed save has already seen the in-memory append. Each request runs its save before returning. Wait for all requests before closing the client. `close()` and `aclose()` shut down the inner transport and report failures already known; they do not wait for other requests or their saves.

The native recorder owns cleanup only for responses it buffers and for transport shutdown. A response passed through unread or handed back after incomplete capture has its own close behavior. The caller sees any live close error separately from the recorder's capture error. A recorder-owned response-close failure becomes a bounded note if reading or capture failed first. When cancellation, `KeyboardInterrupt`, or `SystemExit` unwinds an HTTPX context, it propagates unchanged. OpenAI and Anthropic SDK contexts call `close()` / `aclose()` without forwarding the unwinding exception. To preserve that exception when cleanup also fails, own the HTTPX `Client` or `AsyncClient` context yourself, pass it as the SDK's `http_client`, and do not enter the SDK's own context.

Async shutdown awaits the inner transport in the caller's task. A cancelled close may leave the inner transport closing.

An ordinary transport shutdown failure does not replace an earlier failure. At most one additional shutdown diagnostic appears as a bounded note.

`recording_http` has no close step and does not retain save errors across calls. A save failure raises immediately as infrastructure; the stdlib model client does not retry it. Invalid UTF-8 and invalid JSON pass through without recording.

Bad options, cassettes, paths, credential names, and request bodies produce misuse `TypeError`s; evals report `error`, not a quality failure. Unknown keywords name the option, not its value. Exceptions from supplied upstream requests keep their own classification.

See the [shared cassette contract and fixtures](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md), the TypeScript package [`@trialkit/replay`](https://github.com/lzehrung/trialkit/blob/main/packages/replay/README.md), and the [recording guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies).
