# Streaming tasks

`fromStream` (TypeScript), `from_async_stream` and `from_stream` (Python) turn a function that returns a stream into a task. Both languages read `fixtures/streams.json`.

## Task

`stream(input, ctx)` returns the source.

- `collect(chunks)` turns the list of chunks into the output. Use a synchronous collector for a task that must work in both languages.
- Both arguments must be callable. For a noncallable argument, `TypeError` names the argument and shows the rejected value.
- In Python, supply an iterable factory or generator as `stream`, not a coroutine function.
- A stream that takes only `input` is valid.

| Function            | Source         | Task                            | Collector result      |
| ------------------- | -------------- | ------------------------------- | --------------------- |
| `fromStream`        | async iterable | async function                  | a value or a promise  |
| `from_async_stream` | async iterable | `async def`                     | a non-awaitable value |
| `from_stream`       | iterable       | plain `def`, in a worker thread | a non-awaitable value |

The task reads chunks in order. After a clean end it calls `collect` once with all chunks. TypeScript awaits the result of an async collector. Python refuses an async collector at creation and reports misuse if a synchronous collector returns an awaitable.

## First chunk

The task records the trial metric `firstChunkMs` once, when the first chunk arrives: the milliseconds since the task started, before it calls `stream`. A stream with no chunk records no metric.

## Errors

- An error of `stream`, of the source or of `collect` leaves the task unchanged, so [the error contract](errors.md) classifies it. When the source fails, the task does not call `collect`.
- Misuse is a returned value that is not a source. TypeScript: not an async iterable, or an iterator without `next`. Python: a `TypeError` from `aiter()` (`iter()` for `from_stream`) on the value. The trial ends in `error`, and the task never calls `next`. The message names the function and the value.

## Close

Once the task has an iterator, it calls its close method if present, including on a clean end, a read error or an abort. The wrapper does not start a worker thread to close the iterator.

- TypeScript calls `return()` without waiting for it. Close errors are ignored. The `return()` promise can remain pending after the trial.
- `from_async_stream` awaits `aclose()` inline; `from_stream` calls `close()` in the same worker thread. If another error or cancellation is already propagating, a close that raises `Exception` or `asyncio.CancelledError` does not replace it. After a clean end, a close error becomes the task's error and outside cancellation propagates.
- A missing close method, or a Python method set to `None`, needs no cleanup call.

## Abort

The trial can end while the task reads: a timeout or a stopped run.

1. The task checks for the end of the trial before each read, right after each read (before it records `firstChunkMs` or uses the chunk), and after the close, right before `collect`. A trial that ended before the first read gets no `next` call.
2. An abort at the end of the last read or before dispatch of `collect` prevents collection.
3. The task throws the abort: the signal's reason in TypeScript, `asyncio.CancelledError` in Python.

Both languages treat a passed trial deadline as the end of the trial, even before the timer fires. TypeScript stops waiting for a read when the trial signal aborts, even if a listener stops propagation on the public signal. Python cancels an async task and bounds the wait for its cleanup. The deadline does not prove that application work stopped: in `from_stream`, core stops waiting for the worker but cannot interrupt blocking `next()` or `close()`.

## Fixture

`fixtures/streams.json` has `cases`. Each case has:

- `steps`: what the source does, in order. `{"chunk": text, "advanceMs": n}` gives a chunk after the test clock moves `n` ms. `{"throw": message}` fails. `{"hang": true}` never settles. `{"abortThenChunk": text}` and `{"abortThenEnd": true}` end the trial and then give a chunk or the end of the stream.
- `returns`: a value that `stream` returns instead of a source.
- `streamThrows`, `iteratorThrows`: a message. `stream`, or the iterator factory of the source, throws an error that is no `TypeError`.
- `collect`: `"join"` (concatenate) or `{"throw": message}`.
- `abort`: `"before"` (the trial ended before the first read) or `"while-hanging"` (it ends while the source hangs).
- `closeThrows`: the close of the source throws.
- `expected`: `output`, `error` (`null`, `{"message"}`, `{"misuse": true}` or `{"abort": true}`), `metrics`, `nextCalls`, `closes` and `collected` (the lists that `collect` got).

`from_stream` runs the cases without `hang`.
