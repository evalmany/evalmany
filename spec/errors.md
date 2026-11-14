# Error classification

`fixtures/error-classes.json` gives the shared infrastructure rule. Each row has `why`, an `error` shape, the expected `class` (`error` or `fail`) and, for a shape that one language cannot build, `only`. `name` and `message` make an error of that name. `constructorName` overrides the constructor or class name without changing its `name` property. `status`, `statusCode`, `response`, `reason`, `cause`, `lastError` and `errors` make the corresponding fields. Python maps `statusCode` to `status_code`; `response` is an object with those same status fields. `cause`, `lastError` and the entries of `errors` are shapes in the same format. `infrastructure` adds the infrastructure brand, `code` is a TypeScript network code, `errno` makes a Python `OSError`, and `value` is a TypeScript thrown JSON value.

The rule checks the value and its linked errors breadth-first, at most three links from the value. At each value it follows `cause`, then `lastError`, then the entries of an `errors` array in order. Python uses `__cause__`, or the unsuppressed `__context__` when there is no explicit cause. It reads at most 64 values in total, including repeated or non-error entries. The bound applies while gathering entries too, so a large array cannot make the walk unbounded. A repeated object is not examined again. `response` is not a link: only its HTTP status is read.

Python also follows the entries of a list or tuple `errors`, then the `exceptions` tuple of a `BaseExceptionGroup` (including `ExceptionGroup` from `asyncio.TaskGroup`). They use the same link depth and 64-value bound. Python-only fixture shapes with `exceptions` construct a real exception group, so a grouped outage agrees with TypeScript `AggregateError`.

The signals are the infrastructure brand; a whole-number `status` or `statusCode` (`status_code` in Python) from 400 to 599 on the value or its `response`; a network error code or Python network type or `errno`; the Node.js `TypeError` with message `fetch failed`; or a name in this fixed list. Both implementations match an error's own `name` and its constructor or class name, without importing SDKs. Python also matches the names of base classes:

- `AbortError`, `TimeoutError`;
- `APIConnectionTimeoutError`, `APIConnectionError`, `APIUserAbortError`, `APITimeoutError`;
- `TimeoutException`, `ReadTimeout`, `ConnectTimeout`, `WriteTimeout`, `PoolTimeout`, `ConnectError`, `RemoteProtocolError`;
- `ServerDisconnectedError`, `ClientConnectorError`.

`RetryError` and `AI_RetryError` count by name only when `reason` is `maxRetriesExceeded`. Their linked errors count by the same rule regardless of `reason`. A status such as `503.0` counts as the integer in both languages. The trial records only the `cause` chain, not `lastError` or `errors`. Every other thrown value is a `fail`, with its message as the reason; a trial whose signal aborted is an `error` regardless of the value.
