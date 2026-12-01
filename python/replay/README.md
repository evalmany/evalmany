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

| Export                                                                                            | Contract                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `httpx2.recording_transport(...)`, `httpx.recording_transport(...)`                               | `recording_transport(inner, cassette, *, match_headers=(), redact_query=(), mode="record", save=None)` wraps the named technology's sync or async transport. Supply `[]` for a new cassette.                                          |
| `httpx2.replay_transport(...)`, `httpx.replay_transport(...)`                                     | `replay_transport(cassette, *, match_headers=(), redact_query=(), hint=None)` validates and indexes a network-free transport at creation.                                                                                             |
| `recording_http(inner, cassette, *, match_headers=(), redact_query=(), mode="record", save=None)` | Wrap a synchronous `trialkit.judge.http.HttpTransport`. The same recording options apply.                                                                                                                                             |
| `replay_http(cassette, *, match_headers=(), redact_query=(), hint=None)`                          | Return a synchronous `HttpTransport`, with the same replay options.                                                                                                                                                                   |
| `read_cassette(path)`                                                                             | Read and validate a version-1 JSON file, allowing one leading BOM. Missing files raise `FileNotFoundError`; malformed JSON raises `ValueError`; invalid cassettes raise `TypeError`.                                                  |
| `write_cassette(path, cassette)`                                                                  | Validate, create parent folders, and atomically replace a two-space JSON file with LF and a final newline. A failed write leaves the old file intact. Both file functions accept a string or path object.                             |
| `cassette_saver(path)`                                                                            | Return a synchronous save callback with its own lock. Use `save=cassette_saver(path)` and share one callback per file. Each snapshot and replacement runs under that lock, so overlapping requests cannot lose a completed recording. |
| `Cassette`, `CassetteEntry`, `CassetteRequest`, `CassetteResponse`                                | Typed JSON entries. Files wrap the entries in `{ "version": 1, "entries": [...] }`.                                                                                                                                                   |

Response bodies must contain JSON values. Unsupported values fail serialization before a file is replaced, so the previous cassette remains intact. The 500-level request-key limit does not apply to response JSON or cassette envelopes. Accepted responses remain replayable and writable at the same depth.

TypeScript also validates serialization before a recorder can call upstream or save. Its file writer applies reader validation to the exact output and compares it against an independent pre-hook snapshot, so hooks cannot hide missing or changed response data by mutating the cassette. Documented number normalization still applies.

Each native replay transport supports synchronous and asynchronous clients. Use `trialkit.replay.httpx2` with `httpx2` clients, and `trialkit.replay.httpx` with `httpx` clients. A recorder's upstream transport must support the client's interface. Closing the client closes that upstream transport. Each wrapper owns its counters. Share one recorder when clients share a cassette. Do not mutate an active cassette.

| Option          | Default    | Meaning                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `match_headers` | `()`       | Header names to store and match, case-insensitively. Credential names are refused at creation.                                                                                                                                                                                                                                                                                                    |
| `redact_query`  | `()`       | Query names whose values become `REDACTED`. Case, `_`, and `-` do not count. Use the same names for recording and replay.                                                                                                                                                                                                                                                                         |
| `mode`          | `"record"` | Always call upstream. `"auto"` first consumes saved responses once each, then records each further call. A newly recorded response counts as used.                                                                                                                                                                                                                                                |
| `save`          | `None`     | Called with the changed cassette after each appended response. JSON waits before returning; streams wait at their final read. Async clients await an async callback; sync calls require a sync callback. A failure raises `InfrastructureError` with its cause. A native recorder then fails closed: every later transport attempt raises the same error without upstream access or another save. |
| `hint`          | `None`     | Non-empty text appended to the 404 message of a miss or used-up responses.                                                                                                                                                                                                                                                                                                                        |

Names must be lists or tuples of strings; options are checked at creation, and unknown keywords raise `TypeError`. A credential name contains `authorization`, `cookie`, `key`, `password`, `secret`, `signature`, or `token`, or equals `auth` or `sig`, after normalization. A request with such a query parameter is refused before upstream access unless `redact_query` names it. Credentials in unmatched headers are not stored. Bodies are not redacted.

## Matching and recording

Methods compare in uppercase. URLs omit credentials, fragments, and default ports, and sort query names while retaining repeated values in order. Non-default ports, including explicit `0`, remain distinct. JSON bodies compare by canonical JSON; text compares exactly; no body matches only no body. Multipart, non-UTF-8 bytes, and unbuffered request streams are refused before upstream access.

HTTP(S) keys normalize ASCII host escapes, path backslashes, and numeric IPv4 forms such as `127.1`, hexadecimal, octal, and one-component addresses. Python refuses request and cassette hosts that are non-ASCII after percent-decoding, raw or escaped, before matching or upstream access. Its error names only the host, never the URL, path, or query, and gives the punycode hint. Use plain ASCII or a valid WHATWG punycode host for portable calls. Invalid numeric hosts fail before upstream access. Query backslashes remain data; percent-encoded path backslashes are not separators.

Cassette-key change before the first release: literal HTTP(S) authority/path backslashes now normalize to `/`. Older recordings stored a path backslash as `%5C`; that key no longer matches the slash key. Re-record affected requests. Literal `%5C` inputs remain distinct from slash paths; query backslashes are unchanged.

Canonical JSON permits exactly 500 container levels in a request body, without counting the key or file envelope. Deeper bodies use exact text matching instead.

TypeScript checks effective multipart headers for every body form. It buffers opaque native `Request` bodies, including streamed sources, with fixed 16 MiB and 30 s preflight caps and abort support. Python still requires a buffered request body before transport access.

The recorder stores successful JSON without a non-null `error` field, or successful SSE, NDJSON, and JSON-sequence streams. It stores a stream's status, `content-type`, and text chunks, not its timing. When a caller closes after `[DONE]` or another early stop, the recorder drains and saves the entire upstream stream, including trailing bytes; the caller receives only what it read. Failed or aborted drains save nothing. Save failures reject the final read or close, after all unread live chunks remain available. JSON responses retain their live bytes and headers; replays serialize the saved body and omit provider-specific headers. JSON numbers follow JavaScript doubles: spelling can change, large integers round, `-0` becomes `0`, and numeric overflow becomes `null`.

Stream recordings have a fixed **16 MiB decoded-response cap**. Early-close draining has a fixed **30 s cap**, shortened by the request's read timeout or cancellation. The upstream sync transport must honor its read timeout. A cap error is infrastructure, names the cap, and says the cassette was not saved and must be re-recorded. Close waits for the complete recording and save; no partial stream is committed. These limits have no options.

After a failed async drain, the recorder closes upstream first, then cancels the pending read and waits at most a further 0.25 s. The drain deadline bounds close for upstream transports that honor cancellation. Python cannot kill a task that ignores cancellation. Such a transport can keep its own task alive after close returns; the recorder does not await it past the bounded grace. This does not bound event-loop shutdown.

Only eligible JSON media types are read eagerly. If that read fails or is cancelled, the recorder closes upstream, appends and saves nothing, and propagates the original error. A cleanup failure becomes a note on that error. Responses such as `text/plain` pass through unread and are never recorded. SDK retry policies otherwise remain the SDK's own.

Already buffered native streams use the cached decoded bytes, not the exhausted transport stream. Live bytes and headers remain intact. Save still runs at the final read or close; a save failure does not discard unread bytes.

TypeScript reads effective Fetch fields before enumerable own init extensions, once per property, and respects an explicit null signal override; other getter side effects are not supported. Python transports receive the native client's already constructed request.

When selected, content-type matching uses the native client's effective header. TypeScript also includes Fetch's inferred text or form media type for URL/init calls; explicit headers win and byte bodies remain untyped.

Replay-generated option, cassette (including unsupported file versions), credential, and request-body validation errors are misuse `TypeError`s. Evals report `error` and no quality failure. Exceptions from the supplied upstream keep their original classification.

JSON recording strictly decodes UTF-8. Corrupt live bytes pass through without saving. Corrupt cassette encoding raises a path-naming `ValueError`; one leading BOM and valid U+FFFD text remain accepted.

TypeScript cancellation before a queue slot commits consumes no saved reply; a committed hit is delivered even if its signal then aborts. Python propagates cancellation through its async transport.

Malformed request and cassette URL errors name the field and failed rule: absolute URL, valid host, or valid port. They never echo the original URL, query, or user information. Non-ASCII host refusals retain their host-only diagnostic.

Both languages serialize accepted deep responses without recursion at factory, replay, and file-write boundaries. The request-key depth limit does not apply to responses.

TypeScript serves seeded replies from validated parsed data and uses the same request key for appending to the public cassette. Replay and auto hits do not invoke caller conversion hooks again.

All Python factories validate every seeded response body at creation, even for unused requests. Unsupported values, cycles, and non-string object keys raise a misuse `TypeError` with the response field path before upstream or save. Repeated acyclic references remain valid.

IPv6 keys use WHATWG's compressed lowercase hexadecimal form, including IPv4-mapped addresses. Expanded and compressed inputs match and count as duplicate equivalent entries. Non-default ports remain distinct.

Native stream `close()` and `aclose()` wrap upstream `Exception` failures as `InfrastructureError`, with the close exception as cause. Cancellation, `KeyboardInterrupt`, and `SystemExit` propagate unchanged. A note always names any stored iteration error's type and message. `__context__` contains that earlier error only while it is active; the note remains after it was handled.

Selected request and stream response header values map raw octets to the same Latin-1 code points, also at the stdlib boundary. Repeated request values combine with `, ` in order; ignored names and values are not decoded for matching.

The fixed 16 MiB recording cap counts decoded response bytes incrementally. A separate 16 MiB raw-read cap bounds native transport input when available. Cached bodies and Fetch expose decoded bytes only; compressed content cannot bypass the stored-response cap.

TypeScript live stream wrappers retain upstream URL, type, and redirected metadata through clones. Replayed responses still have no original URL or redirect history.

A native recorder fails closed after a save failure. The SDK can wrap or retry its infrastructure error, but retries through the same recorder cannot repeat the paid request. Later calls also raise that same error, even for a different request or in `auto` mode. TypeScript recorders use the same policy. Fix the save failure before creating a new recorder. The stdlib model client propagates its recorder's save error without retrying.

Cancellation during an async save also fails the native recorder closed. The cancellation still propagates. Later attempts raise the retained `InfrastructureError`, with that `CancelledError` as its cause, without another upstream call or save.

Recorded hosts are ASCII, including punycode. No IDNA conversion occurs in Python's key path: the stdlib IDNA 2003 codec cannot match WHATWG Unicode normalization and validation. Replay adds no Unicode URL parsing dependency, so it refuses all non-ASCII hosts, raw or percent-escaped, including café, faß, Cherokee, and leading combining marks. Cassette reads refuse these hosts too. Pass a valid WHATWG punycode or plain ASCII host instead. TypeScript keeps WHATWG behavior. httpx2 and httpx encode raw Unicode to ASCII punycode before the replay transport receives it; those already-ASCII hosts remain accepted. The stdlib adapters receive raw hosts and refuse non-ASCII ones with a host-only misuse `TypeError`.

Each request gets its saved responses once each, in order. Each wrapper starts with fresh counters. TypeScript also preserves invocation order when calls mix `Request` and URL/init inputs, without blocking other methods or normalized targets behind a stalled body. A call after the last response returns 404; it never repeats an answer. Record again for a run with more identical calls. In `auto` mode, concurrent misses each call upstream and append responses in completion order. See the [shared contract](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md) and [recording guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies).

Unknown keyword options raise a misuse `TypeError` naming only the option, never its value. Remove the keyword or use a documented option; evals report setup error, not quality failure.

New Python entries appear together with their first response. Overlapping file saves cannot observe a transient empty entry; `cassette_saver` holds its lock through validation, snapshot serialization, and replacement.

An invalid `cassette_saver` path is a misuse `TypeError`, not a quality failure. Pass a non-empty string or a path object whose filesystem form is a non-empty string; byte paths are refused.
