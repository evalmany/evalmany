# Error classification

`fixtures/error-classes.json` gives the shared infrastructure rule.

- Each row has `why`, an `error` shape, the expected `class` (`error` or `fail`) and, for a shape that one language cannot build, `only`.
- `name` and `message` make an error of that name.
- `constructorName` overrides the constructor or class name without changing its `name` property.
- `status`, `statusCode`, `response`, `reason`, `cause`, `lastError` and `errors` make the corresponding fields.
- Python maps `statusCode` to `status_code`; `response` is an object with those same status fields.
- `cause`, `lastError` and the entries of `errors` are shapes in the same format.
- `infrastructure` adds the infrastructure brand, `code` is a TypeScript network code, `errno` makes a Python `OSError`, and `value` is a TypeScript thrown JSON value.

The rule checks the value and its linked errors breadth-first, at most three links from the value.

- At each value it follows `cause`, then `lastError`, then the entries of an `errors` array in order.
- Python uses `__cause__`, or the unsuppressed `__context__` when there is no explicit cause.
- It reads at most 64 values in total, including repeated or non-error entries.
- The bound applies while gathering entries too, so a large array cannot make the walk unbounded.
- A repeated object is not examined again.
- `response` is not a link: only its HTTP status is read.

Python also follows the entries of a list or tuple `errors`, then the `exceptions` tuple of a `BaseExceptionGroup` (including `ExceptionGroup` from `asyncio.TaskGroup`). They use the same link depth and 64-value bound. Python-only fixture shapes with `exceptions` construct a real exception group, so a grouped outage agrees with TypeScript `AggregateError`.

Infrastructure signals are the infrastructure brand; a whole-number `status` or `statusCode` (`status_code` in Python) from 400 to 599 on the value or its `response`; a network signal listed below; the Node.js `TypeError` with message `fetch failed`; or a name in this fixed list. Both implementations match an error's own `name` and its constructor or class name without importing SDKs. Python also matches base class names:

- `AbortError`, `TimeoutError`;
- `APIConnectionTimeoutError`, `APIConnectionError`, `APIUserAbortError`, `APITimeoutError`;
- `TimeoutException`, `ReadTimeout`, `ConnectTimeout`, `WriteTimeout`, `PoolTimeout`, `ConnectError`, `RemoteProtocolError`;
- `ServerDisconnectedError`, `ClientConnectorError`.

Replay misses and used-up recordings return HTTP 404 in both languages. SDKs and Python model clients turn that status into an infrastructure error. Plain httpx callers must call `raise_for_status()`; plain fetch callers must check the status and throw `infrastructureError`.

TypeScript network codes are `ECONNRESET`, `ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `EPIPE`, `EHOSTUNREACH`, `ENETUNREACH`, `UND_ERR_SOCKET`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT` and `UND_ERR_BODY_TIMEOUT`. Python recognizes `asyncio.CancelledError`, `ConnectionError`, `TimeoutError`, `socket.gaierror`, `socket.herror` and `ssl.SSLError`, including subclasses. It also recognizes an `OSError` with an available `errno` or Windows `WSA` counterpart for `ECONNABORTED`, `ECONNREFUSED`, `ECONNRESET`, `EHOSTDOWN`, `EHOSTUNREACH`, `ENETDOWN`, `ENETRESET`, `ENETUNREACH`, `EPIPE` or `ETIMEDOUT`.

Both Python eval forms classify a scorer as cancelled if its task ends cancelled or returns with an outstanding cancellation request.

- The scorer records no score.
- Its own completion determines the infrastructure error, independent of any waiter.
- The first sticky problem wins; unfinished sibling scorers stop.
- Caller and suite cancellation keep their own propagation rules.

`RetryError` and `AI_RetryError` count by name only when `reason` is `maxRetriesExceeded`; their linked errors count regardless of `reason`.

- A status such as `503.0` counts as an integer.
- The trial records only the `cause` chain, not `lastError` or `errors`.
- Core-branded misuse also ends in `error`.
- A `ctx.skip` call is not a failure; see the [core outcome table](../packages/core/README.md#when-a-case-stops).
- Other thrown values are `fail`, with their message as the reason; an aborted trial is an `error` regardless of the value.

## Recorded error class

`TrialCompleted` and `CheckCompleted` record optional `errorClass: "infrastructure" | "misuse"` when their outcome is `error`.

- The core writes it where it classifies the error, before it discards status fields and non-enumerable brands.
- A deadline or abort is infrastructure unless core has classified a misuse.
- Validation of a scorer or check result, and a thrown check filter, are misuse.
- A `model`, `decisions` or `client` option that is not a client is misuse in each judge, generator and simulator of `@trialkit/judge` and `trialkit.judge` that takes one, with the same message in both languages. [model-misuse.json](fixtures/model-misuse.json) has a row for each function, and a test in each language fails for a public function that is in no row. The connector factories (`openaiCompatible`, `openaiModel`, `anthropicModel` and the like) are not in the fixture: they refuse bad options as misuse (`TypeError`) when they are created, before any trial, as [One OpenAI-compatible endpoint](model-clients.md#one-openai-compatible-endpoint) says.
- Passes, ordinary failures and skips do not have this field.
- This is additive in schema version 1.
- An exception while core reads or snapshots a returned score is also misuse, in either form and for set checks. In Python this includes an `asyncio.CancelledError` that a member of the score raises: no task cancellation arrives during that synchronous read.
- A getter, serialization hook or dictionary access cannot turn invalid metadata into a counted quality failure.
- A `TypeError` raised by the scorer's evaluation itself remains a quality failure.

Python catches `asyncio.CancelledError` raised by a synchronous set-check callback at that callback boundary. It is infrastructure in `evaluate` and misuse in `where`; finalization still emits completion and closes reporters. Caller cancellation, `KeyboardInterrupt` and `SystemExit` are not swallowed.

The trial's `error.name` and `error.message` and the check's `reason` keep their existing text.
Older histories may lack the class; readers must call them unclassified, not guess from text.
[error-events.json](fixtures/error-events.json) pins task and check errors in both languages.
