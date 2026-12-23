# trialkit-replay

Record HTTP replies once and replay them without a network or model fees. Give the wrapped transport to your HTTPX client or to a trialkit model client. These cassettes also work with [@trialkit/replay](https://github.com/lzehrung/trialkit/blob/main/packages/replay/README.md).

## Install

Requires Python 3.11 or later. The distribution installs `trialkit-core`. Until the first release, [install the wheels](https://github.com/lzehrung/trialkit/blob/main/README.md#before-the-first-release). After release, choose the extra for your client:

```sh
# Classic httpx, used in the offline example:
pip install 'trialkit-replay[httpx]'
# Current OpenAI and Anthropic SDKs:
pip install 'trialkit-replay[httpx2]'
# trialkit model clients:
pip install 'trialkit-replay[judge]'
```

The root import does not import HTTPX or judge. Replay does not install the SDKs, patch globals, or read environment variables.

## Example

Save this as `replay.py` and run `python replay.py`. The classic httpx `MockTransport` provides a local reply; the replayer serves it from memory.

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

For a cassette on disk, use the setup helper for [your SDK](#current-openai-and-anthropic-sdks-httpx2) or [trialkit model client](#trialkit-model-clients).

## Current OpenAI and Anthropic SDKs (httpx2)

Install `openai`, `pytest`, and the `httpx2` extra. Save this as `test_model.py` and save the [example cassette](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/replay/onboarding-openai.json) as `cassettes/model.json`. Pass the HTTP client to the SDK's `http_client` option. For `httpx2.AsyncClient`, use `cassette_async_transport`.

```python
import os

import httpx2
from openai import OpenAI

from trialkit.replay.httpx2 import cassette_transport


def test_reply() -> None:
    setting = os.environ.get("TRIALKIT_RECORD")
    mode = "record" if setting == "1" else "auto" if setting == "auto" else "replay"
    with OpenAI(
        api_key="replay" if mode == "replay" else os.environ["OPENAI_API_KEY"],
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

Run `pytest test_model.py` offline. With `OPENAI_API_KEY` set, use `TRIALKIT_RECORD=auto` to add missing replies or `TRIALKIT_RECORD=1` to refresh every request. Each real call can cost money. The example reads the switch, not the library. Keep the base URL the same and [label replayed runs separately](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies).

### Classic httpx

For OpenAI 2.x or Anthropic 0.x, use the same setup with `httpx.Client` and `cassette_transport` from `trialkit.replay.httpx`. Use `httpx.AsyncClient` with `cassette_async_transport`.

## trialkit model clients

`recording_http` and `replay_http` use the synchronous `HttpTransport` protocol from `trialkit.judge.http`. This example uses a fake byte transport without HTTPX.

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

| Adapter                  | Integration range                              | Tested versions   | Tested SDKs                      |
| ------------------------ | ---------------------------------------------- | ----------------- | -------------------------------- |
| `trialkit.replay.httpx2` | `httpx2>=2.12,<3`                              | 2.12.0 and 2.16.2 | OpenAI 3.59.0; Anthropic 2.14.0  |
| `trialkit.replay.httpx`  | `httpx>=0.28.1,<0.29`                          | 0.28.1            | OpenAI 2.54.0; Anthropic 0.125.0 |
| `trialkit.replay`        | `trialkit-judge>=0.1.0,<0.2` for model clients | Workspace version | trialkit model clients           |

The floors exclude versions affected by [the httpx2 advisory](https://github.com/advisories/GHSA-8xx6-hgc6-gc2m) and [the httpx advisory](https://github.com/advisories/GHSA-h8pj-cxx2-jfg2). See the [offline test matrix setup](https://github.com/lzehrung/trialkit/blob/main/CONTRIBUTING.md#development).

| Export                                                                                                | Use                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `httpx2.cassette_transport(...)`, `httpx.cassette_transport(...)`                                     | File-backed sync transport for the named HTTPX family.                                                                                                                                       |
| `httpx2.cassette_async_transport(...)`, `httpx.cassette_async_transport(...)`                         | File-backed async transport for the named family. The client calls `aclose()`.                                                                                                               |
| `cassette_transport(...)`                                                                             | From `trialkit.replay`. File-backed synchronous `HttpTransport`; call `close()` after use.                                                                                                   |
| `httpx2.recording_transport(inner, cassette, ...)`, `httpx.recording_transport(inner, cassette, ...)` | Wrap the named family's sync or async transport. Use `[]` to start a new cassette.                                                                                                           |
| `httpx2.replay_transport(cassette, ...)`, `httpx.replay_transport(cassette, ...)`                     | Return a network-free native transport with its own reply counters.                                                                                                                          |
| `recording_http(inner, cassette, ...)`                                                                | Wrap a synchronous `trialkit.judge.http.HttpTransport`.                                                                                                                                      |
| `replay_http(cassette, ...)`                                                                          | Return a network-free synchronous `HttpTransport`.                                                                                                                                           |
| `read_cassette(path)`                                                                                 | Read and validate version-1 JSON, with or without a UTF-8 BOM. Raises `FileNotFoundError` for a missing file, `ValueError` for bad JSON or UTF-8, and `TypeError` for invalid cassette data. |
| `write_cassette(path, cassette)`                                                                      | Validate, create parent folders, and atomically replace the JSON file.                                                                                                                       |
| `cassette_saver(path)`                                                                                | Synchronous file-save callback. Share one per destination.                                                                                                                                   |
| `Cassette`, `CassetteEntry`, `CassetteRequest`, `CassetteResponse`                                    | Typed request and response entries. See the [file format and validation](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#files-and-validation).                                |

| Keyword option  | Default    | Use                                                                                                                                                                                 |
| --------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `path`          | Required   | File-backed helpers: path to the cassette.                                                                                                                                          |
| `mode`          | Required   | File-backed helpers: [choose a recording mode](#recording-modes).                                                                                                                   |
| `inner`         | `None`     | Upstream for real calls. Required for `live` (you own it) and stdlib `record` and `auto`. HTTPX defaults to a native transport without environment settings in `record` and `auto`. |
| `match_headers` | `()`       | Store and match these case-insensitive request headers.                                                                                                                             |
| `redact_query`  | `()`       | Replace matched query values with `REDACTED` in storage and matching. Case, `_`, and `-` do not count in names.                                                                     |
| `redact_body`   | `()`       | Replace values at these JSON paths with `REDACTED` in storage and matching.                                                                                                         |
| `hint`          | `None`     | Append recording advice to HTTP 404 responses for a miss or exhausted recording, and to the missing-cassette error in file-backed replay.                                           |
| `mode`          | `"record"` | Lower-level recorders only: `record` or `auto`.                                                                                                                                     |
| `save`          | `None`     | Lower-level recorders only: callback after each append. Async transports can await it; sync transports require a sync callback.                                                     |

## Recording modes

| Mode     | Makes real calls?                     | Uses saved replies?                  | What is saved                            | Costs money?                           |
| -------- | ------------------------------------- | ------------------------------------ | ---------------------------------------- | -------------------------------------- |
| `replay` | No                                    | Yes, once each                       | Nothing                                  | No                                     |
| `auto`   | Only for missing or exhausted replies | Yes, once each from the initial file | Append new replies for the next run      | Only real calls can cost money         |
| `record` | Every request                         | No                                   | Replace each refreshed request's replies | Every call can cost money on every run |
| `live`   | Every request                         | No                                   | Nothing                                  | Every call can cost money on every run |

Use `auto` to fill gaps and `record` to refresh. One run lasts as long as one wrapper. Identical requests share a queue, even across filtered tests. The first capture replaces the old queue in `record`; later replies append in capture order. A run that stops early can leave fewer replies, so replay can run out. Use `auto` to add the missing ones.

File-backed `auto` and `record` start empty if the file is missing. They save once on successful close, even if an eval failed. A capture or close failure leaves the old file intact. A request with no new capture keeps its old replies. Check the file diff for retained requests. To remove stale ones, set the file aside and record a full run from empty.

Use one writer per file and the same matching options across runs. In `replay` a missing file is an error. Closing `replay` or `live` does nothing. See [file-backed setup](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#file-backed-setup) for paths and shutdown.

If capture fails, the file-backed stdlib recorder returns the live reply and reports the failure on the next request and on close. It does not replace the cassette file.

## Matching and requests

- **Key:** Same method, normalized HTTP(S) URL, body, and selected headers. JSON matching ignores key order and whitespace when the body can be canonicalized. See [request keys](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#request-keys) for URL, UTF-8, depth, and legacy cassette rules. Set aside an affected cassette and re-record from empty rather than merging old queues.
- **Secrets and changing values:** Keep credentials in unmatched headers. Credential names such as `X-Amz-Credential` and `Session_ID` cannot be matched as headers and require redaction in queries. For changing or sensitive JSON values, give paths like `metadata.request_id` to `redact_body`. Changing redaction changes the key: record into a new cassette and review the diff. See [matching and credentials](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#matching-options-and-credentials).
- **Binary bodies:** Match the exact buffered bytes by `CassetteRequest["bodySha256"]`. The cassette stores a SHA-256 digest, not the upload bytes. A new multipart boundary changes the digest. `redact_body` applies only to JSON. Replies can still contain private data.
- **Transport inputs:** Use buffered bodies, including for multipart uploads. A stdlib `HttpRequest.body` must be `bytes`. Use ASCII or valid WHATWG punycode hosts. In stdlib requests, precombine selected headers and `content-type` so each name occurs once. Use the HTTPX module that matches your client family and the upstream sync or async interface that matches your client.

## Responses and saves

- **Replay:** Serves each saved reply once in order. Misses and exhausted entries return HTTP 404 with recording advice. SDKs raise on that status. With plain HTTPX, call `raise_for_status()` so a miss is an `error`, not a quality `fail`.
- **Capture:** Records eligible 2xx JSON and SSE, NDJSON, or JSON-sequence streams up to 16 MiB decoded, with a separate 16 MiB raw-read cap in HTTPX. Replayed JSON omits provider headers. See [response rules](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#responses) for skipped responses and stream headers.
- **Shutdown:** Wait for all requests before closing. The HTTPX adapters report known capture or save failures on the next request and on close. Own the HTTPX client context directly if you need it to preserve an active exception during shutdown. The stdlib `recording_http` has no close step. It raises capture and save failures immediately as `InfrastructureError` and refuses later calls. See [calls, modes, and errors](https://github.com/lzehrung/trialkit/blob/main/spec/replay.md#calls-modes-and-errors) for buffer fallback, stdlib differences, cleanup, and misuse.
