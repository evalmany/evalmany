# @trialkit/replay

Record the HTTP replies of one real eval run, then replay them in CI with no model call and no fee.

`recordingFetch` wraps a `fetch` function and keeps each response in a cassette, a plain JSON value. It records JSON bodies and text response streams. `replayFetch` returns a `fetch` function that answers from the cassette and never calls the network. Give either one to the `fetch` option of your SDK client. The request builder, the SDK and the parser still run; only the network is replaced.

Pre-release: nothing is published yet.

## Install

```sh
npm install --save-dev @trialkit/replay @trialkit/core
```

- `@trialkit/core` is a peer. The package has no runtime dependencies. It uses the helpers of `@trialkit/core/util` (`canonicalJson`, `describeValue`, `errorMessage` and `isPlainObject`), so that your app holds one copy of each.
- Node.js 22.23.4 or later.
- The root entry is runtime-neutral. It needs only `fetch`, `Request`, `Response`, `Headers`, `URL`, `TextEncoder`, `TextDecoder` and the ES2024 string method `toWellFormed`. The `@trialkit/replay/node` subpath uses the file system to load and save cassette files.
- No global state. The package never patches `fetch` and never reads the environment: the app chooses when to record and when to replay.
- ESM and CommonJS builds, each with its own type declarations.
- Design: [docs/design.md](https://github.com/lzehrung/trialkit/blob/main/docs/design.md), sections 5, 12 and 14.

## Example

A person records the cassette once, with the real server, which costs money. CI replays it on every change. Your code picks the mode, here with an environment variable:

```ts
// model.ts
import { fileURLToPath } from 'node:url';
import { type Cassette, recordingFetch, replayFetch } from '@trialkit/replay';
import { loadCassette, saveCassette } from '@trialkit/replay/node';
import OpenAI from 'openai';

const path = fileURLToPath(new URL('./cassettes/triage.json', import.meta.url));

function modelFetch(mode: string | undefined): typeof fetch {
  if (mode === 'record') {
    const cassette: Cassette = [];
    return recordingFetch(globalThis.fetch, cassette, {
      save: () => saveCassette(path, cassette),
    });
  }
  if (mode === 'replay') {
    return replayFetch(loadCassette(path), { hint: 'Run `pnpm record` to record again.' });
  }
  return globalThis.fetch;
}

export const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY ?? 'replay',
  fetch: modelFetch(process.env.CASSETTES),
});
```

- `CASSETTES=record` calls the real server. `saveCassette` writes `cassettes/triage.json` after each response, so a run that stops early keeps what it recorded.
- `CASSETTES=replay` calls no server. Any API key works.
- Without the variable, the client calls the real server and records nothing.

Without an SDK, the wrapper works the same way with a plain call:

```ts
import { type Cassette, recordingFetch } from '@trialkit/replay';

const cassette: Cassette = [];
const fetch = recordingFetch(globalThis.fetch, cassette);
await fetch('https://api.example.com/v1/answer', {
  method: 'POST',
  body: JSON.stringify({ question: 'What is a cassette?' }),
});
console.log(JSON.stringify(cassette, null, 2));
```

Label a replayed run, for example `labels: { model: 'replay:<model>' }`, so that a report never mixes it with a real run. See [Record and replay model replies](https://github.com/lzehrung/trialkit/blob/main/docs/guide.md#record-and-replay-model-replies) in the guide.

## How a replay answers

- **A request that the cassette holds** gets the first response that was recorded for it. The next call of the same request gets the next response, in the order of the recording. When the calls pass the number of recorded responses, the answers start again from the first one. So an eval with several trials sees the different answers that the model gave when you recorded. Each `replayFetch` counts its own calls.
- **A request that the cassette does not hold** gets a 404 response. Its body is JSON, `{ "error": { "message": "…" } }`, the shape that OpenAI-compatible clients read. The message names the method, the URL and the start of the body. A query parameter that `redactQuery` names shows as `REDACTED`. It tells how many recordings the cassette has for this method and URL, says to record again, and ends with your `hint`.
- **A miss ends the trial in `error`.** An SDK client throws on a 404, and its error has the status 404. An HTTP error status (400 to 599) is infrastructure, so the trial ends in `error`, never in `fail`: a miss cannot pass or fail by accident. This holds in your own task and scorer too, not only in a judge. A plain `fetch` does not throw on a 404: check `response.ok` and throw `infrastructureError`.
- **A JSON response** has the recorded status and JSON body, and only the header `content-type: application/json`.
- **A streamed response** has the recorded status and headers. Its body is a `ReadableStream` that yields the recorded text chunks in order, with no timing delay.
- **The network** is never called. A call whose signal is already aborted rejects, as `fetch` does.

## What the recorder records

`recordingFetch` always passes the call to your `fetch`. A JSON response comes back unchanged. A streamed response comes back with the same status, headers and body, while the recorder reads a clone.

It records either of these 2xx responses:

- A JSON response whose content type is `application/json` or ends in `+json`, whose body is valid JSON and has no `error` member. An `error` that is `null` does not count. Some servers send an error with status 200, and a recorded error would replay for ever.
- A text stream: `text/event-stream`, a chunked JSON format such as newline-delimited JSON (`application/x-ndjson` or `application/ndjson`), or a JSON text sequence (`application/json-seq`). The cassette keeps its status, headers and text chunks.

It records nothing else, so the client retries an error response as in a live run, and an error never replays. The recorder saves a stream after its final chunk. A failure from `save` rejects the read that reaches the end of that stream.

The cassette keeps a JSON body as parsed JSON, and a replay writes it again with `JSON.stringify`. So the white space of the body and the spelling of a number (`1.0`) change. A number is a double, as `JSON.parse` reads it. An integer above 9007199254740991 loses its low digits. `-0` comes back as `0`. A number beyond the largest double (`1e400`) is `Infinity` in the cassette and comes back as `null`. The same holds for a cassette file: `saveCassette` writes what `JSON.stringify` writes. For the body of a request, two bodies that differ only in such digits count as one request.

## The same request

A recorded response answers a request only when the request is the same one. The cassette compares these parts:

| Part    | How it is compared                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Method  | In upper case: `post` and `POST` are the same.                                                                                                                                                                                                                                                                                                                                                                                      |
| URL     | The host in lower case, no default port, no fragment, no user name and no password, and the query sorted by name (a name that repeats keeps the order of its values). The scheme, the host, the port, the path and each query value count, so record and replay with the same base URL. The URL must be absolute. A query parameter that `redactQuery` names has the value `REDACTED` in the cassette, so its value does not count. |
| Body    | JSON: compared as canonical JSON (RFC 8785). The order of the keys, the white space and the spelling of a number (`2.0` and `2`) do not count. Text that is not JSON: compared as exact text. No body: the same only as no body.                                                                                                                                                                                                    |
| Headers | None, unless the `matchHeaders` option names them. Then the value of each named header counts.                                                                                                                                                                                                                                                                                                                                      |

Anything else in the body counts, so a timestamp or a random id in a prompt makes every replay a 404. Keep the prompts of an eval the same from run to run.

The body of a call can be a string, a `URLSearchParams`, or bytes (an `ArrayBuffer` or a typed array) of UTF-8 text. The input of the call can be a string, a `URL` or a `Request`, with an `init` that overrides it, as `fetch` allows. The wrappers read a `Request` through a clone, so the real `fetch` still gets its body. Other bodies make the call reject with a `TypeError` before the real `fetch` runs: a `FormData`, a `Blob`, a stream or an iterable, a multipart `Request`, and bytes that are not UTF-8 text.

The headers that an SDK sends change from run to run (`authorization`, `user-agent`, `x-stainless-retry-count`). That is why no header counts by default.

### A host that differs between machines

The host counts. A host that differs between machines (for example the URL of a workspace) makes a cassette useless on another machine, and a secret host would stay in the cassette. So give the client the same placeholder base URL when you record and when you replay. The `fetch` that you give to `recordingFetch` sends the call to the real host, and the cassette keeps the placeholder:

```ts
import { type Cassette, recordingFetch } from '@trialkit/replay';
import OpenAI from 'openai';

const PLACEHOLDER = 'https://replay.invalid';
const cassette: Cassette = [];

// The client calls PLACEHOLDER. This function sends the call to the real host.
// The `openai` package passes the URL as a string.
const toRealHost: typeof fetch = (input, init) =>
  globalThis.fetch(String(input).replace(PLACEHOLDER, process.env.MODEL_HOST ?? ''), init);

const client = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  baseURL: `${PLACEHOLDER}/v1`,
  fetch: recordingFetch(toRealHost, cassette),
});
```

In a replay, give the client the same `baseURL` and `replayFetch(cassette)`.

## `recordingFetch(fetch, cassette, options?)`

Returns a `fetch` function that calls `fetch` and adds what it records to `cassette`. The return type is `typeof fetch`.

- `fetch`: the function that makes the real call, for example `globalThis.fetch`. It is required: the package never reads the global one.
- `cassette`: the `Cassette` to record into. Give `[]` to record from scratch. Do not change the cassette while the wrapper is in use.
- Give one wrapper to every client that records into the same cassette. The wrapper indexes the cassette when you call `recordingFetch`, so two wrappers would add two entries for one request.
- `options`: an object, see the table.

| Option         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Default                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `matchHeaders` | An array of the names of the request headers that count as part of the request. Names are not case sensitive. The cassette keeps the values of these headers, so the option refuses a header that holds a credential (`authorization`, `proxy-authorization`, `x-api-key`, `api-key` and `cookie`, in any case) with a `TypeError`. Use the same names when you replay.                                                                                                | `[]`: no header counts                           |
| `redactQuery`  | An array of query parameter names. The cassette keeps `REDACTED` instead of the value of each such parameter, and a replay with the same names finds the request whatever the value is. The real call still sends the real value. Without the option, a request whose URL has the parameter `key`, `api_key`, `token`, `access_token` or `sig` is refused before the call (case, `_` and `-` do not count: `apiKey` is `api_key`). Use the same names when you replay. | `[]`: no parameter                               |
| `mode`         | `record` calls `fetch` and adds every recordable response. `auto` answers a cassette hit without a network call, and calls `fetch` and records only a miss.                                                                                                                                                                                                                                                                                                            | `'record'`                                       |
| `save`         | A function that writes a changed cassette, for example with `saveCassette`. A JSON response calls it before `fetch` resolves. A streamed response calls it after its final chunk; a failure rejects the read that reaches the end. It can run again before an earlier call ended when calls happen at the same time.                                                                                                                                                   | none: the app saves the cassette when it chooses |

`recordingFetch` checks its arguments and options when you call it. A wrong one throws a `TypeError` that names it and shows the value, for example `recordingFetch: save must be a function, got "file"`. The function that it returns reads the request before it calls `fetch`, so a request that the cassette cannot keep rejects before it costs money.

### Add only a missing request

Use `mode: 'auto'` with the cassette that CI replays:

```ts
const cassette = loadCassette(path);
const fetch = recordingFetch(globalThis.fetch, cassette, {
  mode: 'auto',
  save: () => saveCassette(path, cassette),
});
```

A recorded request never calls the network. A miss calls the real server and adds its response, so the cassette file changes. Review the changed file before you commit it.

## `replayFetch(cassette, options?)`

Returns a `fetch` function that answers from `cassette`. The return type is `typeof fetch`. The function reads the cassette when you call `replayFetch`: a change that you make to the cassette later does not reach it.

| Option         | Meaning                                                                                                                                                                                                                                          | Default                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------- |
| `matchHeaders` | An array of the names of the request headers that count as part of the request. Use the same names as when you recorded. It refuses the same headers as `recordingFetch`.                                                                        | `[]`: no header counts        |
| `redactQuery`  | An array of query parameter names whose values are not part of the request. Use the same names as when you recorded. A request whose URL has `key`, `api_key`, `token`, `access_token` or `sig`, and that this option does not name, is refused. | `[]`: no parameter            |
| `hint`         | A non-empty string that ends the message of the 404 response. Say which cassette this is and how to record it again, for example the command.                                                                                                    | none: the message has no hint |

`replayFetch` checks the options and the cassette when you call it, with the same messages as `recordingFetch`.

## The cassette

A `Cassette` is an array of entries, and each entry is the recording of one request. It is a plain JSON value: `JSON.stringify` writes it, and `JSON.parse` reads it. The file in a repository shows what each response answers, so a cassette is easy to review, and you can edit it by hand.

```json
[
  {
    "request": {
      "method": "POST",
      "url": "https://openrouter.ai/api/v1/chat/completions",
      "body": {
        "model": "z-ai/glm-5.3-flash",
        "messages": [{ "role": "user", "content": "search is slow" }]
      }
    },
    "responses": [
      { "status": 200, "body": { "choices": [{ "message": { "content": "first answer" } }] } },
      { "status": 200, "body": { "choices": [{ "message": { "content": "second answer" } }] } }
    ]
  }
]
```

A streamed response has `headers` and `chunks` instead of `body`. Each `chunks` item is the text of one byte chunk that the recorder received.

```json
{
  "status": 200,
  "headers": {
    "content-type": "text/event-stream",
    "x-request-id": "req_123"
  },
  "chunks": ["data: {\"type\":\"text-delta\",\"text\":\"hello\"}\\n\\n", "data: [DONE]\\n\\n"]
}
```

| Field                 | Meaning                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `request.method`      | The HTTP method, in upper case.                                                                                                                                                |
| `request.url`         | The absolute URL, with the query sorted by name, and without a fragment, a user name and a password. The value of each query parameter that `redactQuery` names is `REDACTED`. |
| `request.headers`     | The values of the headers that the `matchHeaders` option names, by header name in lower case. There is no such member when the request has none of them.                       |
| `request.body`        | The parsed JSON body. A request has `body` or `text`, or neither when it has no body.                                                                                          |
| `request.text`        | The body of a request whose body is text but not JSON. A JSON body that has a lone surrogate or is nested deeper than 500 levels is also a text.                               |
| `responses`           | The responses of the server, in the order of the calls. At least one.                                                                                                          |
| `responses[].status`  | An integer from 200 to 299, but not 204 or 205: those two statuses have no body.                                                                                               |
| `responses[].body`    | The JSON body of the response. A response has `body` or `chunks`.                                                                                                              |
| `responses[].headers` | The headers of a streamed response, by lower-case name.                                                                                                                        |
| `responses[].chunks`  | The UTF-8 text chunks of a streamed response, in the byte-chunk order of the recording.                                                                                        |

`replayFetch`, `recordingFetch`, `loadCassette` and `saveCassette` check a cassette. They throw a `TypeError` that names the part that is wrong, for example `replayFetch: cassette[3].request.url must be an absolute URL, got "/v1/chat"`.

They also refuse a cassette with two entries for the same request, for example `cassette[5] has the same request as cassette[2]; keep one entry`. This holds also when the entries spell the request in ways that [The same request](#the-same-request) treats as one (`post` and `POST`, or a URL with and without a fragment). Merge such entries.

A cassette keeps the URL, the body and the responses as they are. Treat it as a file that you commit:

- Send keys in a header, not in the URL or in the body. A request header is kept only when `matchHeaders` names it. A streamed response keeps its response headers, so do not record one that sends a secret header.
- If your SDK puts a key in the URL (`?key=...`), name the parameter in `redactQuery`: the cassette then keeps `REDACTED`. Without the option, the call is refused before it costs money. The message names the parameter, never its value.
- Do not wrap a call that fetches a token. Its response can hold the token.
- Read the diff of a new recording before you commit it.

## `@trialkit/replay/node`

Cassette files. This subpath uses `node:fs`. Both functions are synchronous, so that two responses that arrive together never write the file at the same time, and so that a recording is on disk before the caller gets its response.

### `loadCassette(path)`

Reads a JSON file and returns the `Cassette`. A byte order mark at the start of the file is fine. It throws when:

- the file does not exist (`loadCassette: <path> does not exist`);
- the file is not valid JSON (`loadCassette: <path> is not valid JSON: …`);
- the JSON is not a cassette (`loadCassette: <path>: cassette[1].request must be an object, got null`).

A path that is a folder throws the error of the file system. There is no option: a missing file is an error, so that a wrong path never looks like an empty cassette.

### `saveCassette(path, cassette)`

Writes the cassette as JSON with two spaces of indent and a line feed at the end, so that a file in a repository gives clear diffs. It makes the missing folders, and it replaces a file that exists. It checks the cassette first. So it never writes a file that `loadCassette` refuses, and a cassette that fails the check leaves the existing file as it was.

The text comes from `JSON.stringify`. A formatter that your repository runs on JSON files can change it (Biome and Prettier print a short array of numbers or strings on one line). Run the formatter on the cassette after you record.

## Errors

| Where                                     | What happens                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `recordingFetch`, `replayFetch`           | Throw a `TypeError` for a wrong argument, a wrong option (also `matchHeaders` that names a credential header), or a value that is not a cassette. The message names it.                                                                                                                                                                                                                                      |
| The `fetch` that `recordingFetch` returns | Rejects with a `TypeError` when it cannot read the request: a URL that is not absolute, a URL with a query parameter that can hold a credential (see `redactQuery`), or a body that the cassette cannot keep. A JSON response rejects with the error of your `fetch` or `save`. A streamed response reports a `save` failure when its body reaches the end. A response that is not recorded is not an error. |
| The `fetch` that `replayFetch` returns    | Rejects with a `TypeError` when it cannot read the request (the same cases), and with the reason of a signal that is already aborted. A request that the cassette does not hold is not an error: it gets the 404 response.                                                                                                                                                                                   |
| `loadCassette`, `saveCassette`            | Throw the errors in their sections. A failed read or write throws the error of the file system.                                                                                                                                                                                                                                                                                                              |
