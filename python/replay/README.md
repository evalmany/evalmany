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

Jump to your HTTP client: [httpx2 (OpenAI 3.x / Anthropic 2.x)](#current-openai-and-anthropic-sdks-httpx2), [classic httpx (OpenAI 2.x / Anthropic 0.x)](#classic-httpx), or [trialkit model clients](#trialkit-model-clients).

## Current OpenAI and Anthropic SDKs (httpx2)

Install `openai` and `pytest` for this example. Pass the HTTPX client to the SDK's `http_client` option. The `with` block closes it after the test reads the reply.

```python
import os

import httpx2
from openai import OpenAI

from trialkit.replay.httpx2 import cassette_transport


def test_reply() -> None:
    mode = "record" if os.environ.get("RECORD_MODELS") == "1" else "replay"
    with OpenAI(
        api_key=os.environ["OPENAI_API_KEY"] if mode == "record" else "replay",
        base_url="https://api.openai.com/v1",
        http_client=httpx2.Client(
            transport=cassette_transport(mode=mode, path="cassettes/model.json")
        ),
    ) as client:
        reply = client.chat.completions.create(
            model="gpt-4.1-mini",
            messages=[{"role": "user", "content": "Reply with exactly the word billing."}],
            stream=False,
        )
        text = reply.choices[0].message.content
        assert text is not None and "billing" in text.lower()
```

Save this as `test_model.py`. With `OPENAI_API_KEY` set, run `RECORD_MODELS=1 pytest test_model.py` once to record a real reply. Then run `pytest test_model.py` without a key or network access. For `httpx2.AsyncClient`, use `cassette_async_transport`.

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
- Request and response bodies are stored. Review cassette diffs for secrets before committing. `redact_body=["metadata.request_id"]` replaces a changing or secret value in a JSON request body, and changes the request key, so delete the old cassette and record again (recording into it keeps the old unredacted entries).
- Misses and used-up responses return 404. SDKs raise on it; plain httpx callers must call `raise_for_status()` so the trial ends in infrastructure `error`, not quality `fail`.

## trialkit model clients

The stdlib-only `trialkit.judge.http` protocol needs neither httpx2 nor httpx. `recording_http` and `replay_http` share matching and cassette state with both native transports. They accept and return the public `HttpRequest` and `HttpResponse` values of `trialkit.judge.http`.

The stdlib transport and its cassette setup are synchronous. Use an HTTPX adapter for async transport.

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

| Export                                                                                                            | Contract                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `httpx2.cassette_transport(...)`, `httpx.cassette_transport(...)`                                                 | Set up a file-backed sync transport for the named HTTPX family.                                                                                                                                        |
| `httpx2.cassette_async_transport(...)`, `httpx.cassette_async_transport(...)`                                     | Set up a file-backed async transport for the named HTTPX family. The client calls `aclose()`.                                                                                                          |
| `cassette_transport(...)`                                                                                         | From `trialkit.replay`; set up a file-backed synchronous `HttpTransport` with `close()`.                                                                                                               |
| `httpx2.recording_transport(...)`, `httpx.recording_transport(...)`                                               | `recording_transport(inner, cassette, *, match_headers=(), redact_query=(), redact_body=(), mode="record", save=None)` wraps the named family's sync or async transport. Use `[]` for a new recording. |
| `httpx2.replay_transport(...)`, `httpx.replay_transport(...)`                                                     | `replay_transport(cassette, *, match_headers=(), redact_query=(), redact_body=(), hint=None)` validates and indexes a cassette and returns a network-free transport.                                   |
| `recording_http(inner, cassette, *, match_headers=(), redact_query=(), redact_body=(), mode="record", save=None)` | Wrap a synchronous `trialkit.judge.http.HttpTransport`.                                                                                                                                                |
| `replay_http(cassette, *, match_headers=(), redact_query=(), redact_body=(), hint=None)`                          | Return a synchronous `HttpTransport` for replay.                                                                                                                                                       |
| `read_cassette(path)`                                                                                             | Read version-1 UTF-8 JSON, allowing a leading BOM. Missing files raise `FileNotFoundError`; malformed JSON and invalid UTF-8 raise `ValueError`; invalid cassettes raise `TypeError`.                  |
| `write_cassette(path, cassette)`                                                                                  | Validate, make parent directories, and atomically replace a two-space JSON file with LF and one final newline. Failures leave the old file intact.                                                     |
| `cassette_saver(path)`                                                                                            | Synchronous file-save callback. Share one per destination; the lock covers validation and snapshot creation through file replacement.                                                                  |
| `Cassette`, `CassetteEntry`, `CassetteRequest`, `CassetteResponse`                                                | Typed JSON entries. Files wrap them in `{ "version": 1, "entries": [...] }`.                                                                                                                           |

Each setup helper takes keyword arguments `mode`, `path`, `inner=None`, `match_headers=()`, `redact_query=()`, `redact_body=()`, and `hint=None`. The app must pass `mode` and `path`. `replay` serves only saved replies and tells you how to record if the file is missing. `record` serves saved replies, records misses, and writes the cassette atomically when closed. It starts empty if the file is missing. `live` does not read or write the file.

In record mode, HTTPX uses its native transport without environment settings unless you pass `inner`. Pass `inner` for stdlib recording or live mode; your app owns the live `inner`. See the [setup contract](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#file-backed-setup) for paths and shutdown. Use the lower-level recorders for a custom `save` callback.

- **File paths:** Helpers accept non-empty strings or path objects with non-empty string filesystem form; byte paths fail.
- **Plain JSON only:** Factories accept exact `list` and `dict` objects, strings, finite numbers, booleans, and `None`. Subclasses, non-string keys, callables, and cycles fail before upstream or save.
- **Copies & overflow:** Wrappers use deep copies. Captured responses and file reads normalize numeric overflow outside request keys to `None`. Request-key depth limits do not apply to responses or the file envelope.
- **Transport wiring:** Use `trialkit.replay.httpx2` with httpx2 and `trialkit.replay.httpx` with httpx. Upstream transports must match the client's sync or async interface; client contexts enter and exit the upstream context, and explicit close closes the upstream transport.
- **Stdlib adapters:** Share matching, modes, and counters with HTTPX transports, but transfer complete bodies (non-empty streams become one text chunk). Each replayed stream reply gets its own header mapping, so edits do not mutate the cassette or later saves. Model clients keep their own status checks, retries, and deadlines. A reply over the 16 MiB decoded-response cap is returned live and not recorded; `recording_http` stays silent about it, and `cassette_transport` fails its next request and `close()`.

| Option          | Default    | Meaning                                                                                                                                       |
| --------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `match_headers` | `()`       | Case-insensitive header names to store and match.                                                                                             |
| `redact_query`  | `()`       | Query names whose values become `REDACTED`. Case, `_`, and `-` do not count.                                                                  |
| `redact_body`   | `()`       | JSON body paths whose values become `REDACTED` in the key and the stored body.                                                                |
| `mode`          | `"record"` | Lower-level recorders only. `"record"` always calls upstream. `"auto"` serves saved replies first, then records misses.                       |
| `save`          | `None`     | Lower-level recorders only. Receives the cassette on append. Async transports accept an async callback; sync callers require a sync callback. |
| `hint`          | `None`     | Recording advice for a miss or exhausted replies. Setup also uses it when the replay file is missing.                                         |

- **Match consistency:** Use identical `match_headers`, `redact_query` and `redact_body` options for recording and replay. Sequences must contain strings.
- **Body paths:** A path joins object keys and list indexes with dots: `metadata.request_id`, `messages.0.timestamp`. A path that the body lacks does nothing, and a body that is not JSON is unchanged. A JSON body that a cassette must keep as text (nested over 500 levels, a lone surrogate, a number that is not finite) is refused while any path is set. Keys that contain a dot cannot be named.
- **Credential names:** After normalization, a name can hold a credential if it contains `authorization`, `cookie`, `key`, `password`, `secret`, `signature`, or `token`, or equals `auth` or `sig`.
- **Credential rules:** `match_headers` refuses credential names. Requests fail unless `redact_query` covers each matching query parameter. Unmatched headers are not stored. Name the paths of a credential in a request body in `redact_body`.

## Matching and recording

### Matching rules

- **Methods & URLs:** Methods compare in uppercase. URLs must be absolute `http://host/…` or `https://host/…` URLs; another scheme or spelling is misuse. Keys drop credentials, fragments, and default ports, and sort query names while keeping repeated-value order. Non-default ports, including `0`, stay distinct.
- **Bodies & depth:** Bodies must be buffered UTF-8; multipart fails before upstream access. JSON keys ignore whitespace and key order up to 500 body containers; deeper bodies match as exact text. No body matches only no body.
- **Query UTF-8:** Query names and values must be valid UTF-8 after percent-decoding, even when redacted. Live requests with genuine U+FFFD still match.
- **Hostnames & IPv6:** Use ASCII or valid WHATWG punycode hostnames. Python rejects hosts that are non-ASCII after percent-decoding (raw or escaped) in requests and cassettes; errors name only the host with the punycode hint, never the URL, path, or query. Native httpx2/httpx may pass pre-encoded ASCII names; stdlib transports see the raw host.
- **Malformed URLs & IPv6:** Malformed URL errors name the invalid field and rule, not the input. Bracketed IPv6 hosts need a colon before a port. Use unscoped IPv6 hosts (Fetch cannot represent scoped hosts).
- **Backslashes & carets:** Literal HTTP(S) authority/path backslashes normalize to `/`; query backslashes stay data. Literal `^` and `%5E` in paths stay distinct.
- **Headers:** Native transports map selected header octets to Latin-1 code points and join repeated values with `, ` in wire order. In stdlib `HttpRequest.headers`, precombine each selected name and `content-type` to one string (multiple case variants raise misuse `TypeError` before upstream or replay; unselected names besides `content-type` do not affect matching).
- **Replay & `auto` mode:** Replay transports keep independent counters and serve saved replies once each; misses or exhausted lists return 404 (call `raise_for_status()` with plain HTTPX and re-record for more identical calls). In `auto` mode, misses call upstream and append in capture-completion order (share one unmutated recorder per cassette; the first append to a seeded request replaces that entry and its response list; read updates from the outer cassette; new entries appear with their first reply).

### Cassettes to re-record

- **Old non-ASCII HTTPX headers:** If an older cassette used non-ASCII values in selected headers, set it aside before replay or `auto`. Run a person-initiated `record` from `[]`, review, and replace (do not seed with the old file; original octets cannot be recovered).
- **Percent-decoded `%EF%BF%BD` queries:** Wrappers and file helpers reject older cassettes with `%EF%BF%BD` in saved queries because old keys could merge distinct requests. Set the cassette aside and re-record from `[]`.
- **Older Fetch lone surrogates:** Replay rejects split response queues from older Fetch recordings for JSON requests with literal lone surrogates. Set the cassette aside and [re-record from an empty cassette](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#request-keys).
- **Path `%5C` & `%5E`:** Older cassettes stored path backslashes as `%5C` (still a different key from `/`). Older Python or TypeScript recorders could encode both `^` and `%5E` as `%5E`. Re-record affected requests from `[]`.

## Recording bounds and failures

- **Eligible responses:** Saves 2xx JSON (without a non-null `error` member) and 2xx SSE, NDJSON, or JSON-sequence streams. Recorders skip `HEAD` responses and empty JSON bodies; noneligible responses pass through.
- **Replayed JSON & hand-written streams:** Replayed JSON uses `content-type: application/json` instead of provider headers. Hand-written stream headers need HTTP token names and Latin-1 values without NUL, CR, or LF (omit `content-encoding` or use `identity` since chunks are decoded).
- **`Content-Type` agreement:** Repeated or coalesced `Content-Type` fields must name the same eligible media type (`urllib_transport` joins repeated fields; commas inside quoted parameters do not split values). Conflicting values pass through unrecorded.
- **Buffering & 16 MiB caps:** HTTPX and HTTPX2 buffer eligible replies up to a **16 MiB decoded-response cap** and a separate **16 MiB raw-read cap**. Buffered replies keep live headers and decoded bytes (including bytes after `[DONE]`); raw iteration raises `StreamConsumed`.
- **Cap or UTF-8 fallback:** On a cap overflow or invalid UTF-8 in an uncached body, the recorder drops its capture buffer and hands back the live response (reading buffered wire bytes, then the rest of the stream). Close the stream normally if you stop early.
- **Failures & `close()`/`aclose()`:** Capture and save failures do not alter completed HTTP replies, but a known failure blocks the next request and raises a fresh `InfrastructureError` with bounded text on close. Failed captures never append or save; failed saves keep the in-memory append. Each request saves before returning; wait for all requests before closing (`close()`/`aclose()` shut down the inner transport and report known failures without waiting for other requests or saves).
- **Cleanup & unwinding:** Native recorders own cleanup only for buffered responses and transport shutdown; unbuffered or fallback responses use their own close behavior (caller sees live close errors separately; recorder-owned close failures add a bounded note if capture failed first). Cancellation, `KeyboardInterrupt`, and `SystemExit` propagate unchanged when unwinding HTTPX contexts; OpenAI/Anthropic SDK contexts suppress unwinding exceptions on `close()`, so own the HTTPX `Client`/`AsyncClient` context yourself when preserving unwind exceptions matters.
- **Async & shutdown diagnostics:** Async shutdown awaits the inner transport in the caller task; a cancelled close can leave it closing. Ordinary shutdown failures add at most one bounded note instead of replacing an earlier error.
- **Stdlib `recording_http`:** Has no close step and does not retain save errors across calls. Save failures raise immediately as infrastructure without model-client retries; invalid UTF-8 and JSON pass through unrecorded.
- **Misuse errors:** Bad options, cassettes, paths, credential names, and request bodies raise misuse `TypeError` (evals report `error`, never quality `fail`). Unknown keywords name the option, not its value. Upstream request exceptions keep their own classification.

See the [shared cassette contract and fixtures](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md), the TypeScript package [`@trialkit/replay`](https://github.com/lzehrung/trialkit/blob/main/packages/replay/README.md), and the [recording guide](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies).
