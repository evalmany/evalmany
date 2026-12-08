# Streaming tasks

`fromStream` (TypeScript), `from_async_stream` and `from_stream` (Python) turn a function that returns a stream into a task. Both languages read `fixtures/streams.json`.

## Task

`stream(input, ctx)` returns the source.

- `collect(chunks)` turns the list of chunks into the output.
- Both must be callable: otherwise the call throws a `TypeError` that names the argument and the value.
- A stream that takes only `input` is valid.

| Function            | Source                 | Task                            |
| ------------------- | ---------------------- | ------------------------------- |
| `fromStream`        | async iterable         | async function                  |
| `from_async_stream` | async iterable         | `async def`                     |
| `from_stream`       | iterable (Python only) | plain `def`, in a worker thread |

The task reads every chunk in order. It calls `collect` once with all chunks, after the source ends, and returns what `collect` returns.

## First chunk

The task records the trial metric `firstChunkMs` once, when the first chunk arrives: the milliseconds since the task started, before it calls `stream`. A stream with no chunk records no metric.

## Errors

- An error of `stream`, of the source or of `collect` leaves the task unchanged, so [the error contract](errors.md) classifies it. When the source fails, the task does not call `collect`.
- Misuse is a returned value that is not a source. TypeScript: not an async iterable, or an iterator without `next`. Python: a `TypeError` from `aiter()` (`iter()` for `from_stream`) on the value. The trial ends in `error`, and the task never calls `next`. The message names the function and the value.

## Close

The task closes the source on every exit after it has a source: the end of the stream, an error of the source, an abort (`return()` in TypeScript, `aclose()` in Python `from_async_stream`, `close()` in Python `from_stream`). The task is plain code and adds no task or thread.

- TypeScript starts `return()` and does not wait for it. It ignores an error of the close.
- Python awaits the close inline. When the task already has an outcome (an error or an abort), it ignores every error of the close, a cancellation included: the earlier error is the one that the task raises. After a clean end, an error of the close is the error of the task, and an outside cancellation propagates.
- A source with no close method, or with the method set to `None`, closes as a no-op.

A read or a close that never settles ends with the trial: the runner enforces the trial timeout and cancels the task. The task does nothing more for it.

## Abort

The trial can end while the task reads: a timeout or a stopped run.

1. The task checks for the end of the trial before each read, right after each read (before it records `firstChunkMs` or uses the chunk), and after the close, right before `collect`. A trial that ended before the first read gets no `next` call.
2. An abort that arrives as the last read ends (a chunk, or the end of the stream), or while the source closes, gives no `collect`.
3. The task throws the abort: the signal's reason in TypeScript, `asyncio.CancelledError` in Python.

Both languages treat a passed trial deadline as the end of the trial, also before the timer fires. TypeScript stops waiting for a read when the trial's signal aborts, even when an app listener stops that event for other listeners. In Python the runner cancels the asyncio task, and the cancellation interrupts an async read. `from_stream` is blocking Python: it cannot interrupt `next()`, so a source stuck there ends with the worker thread, which core abandons at the trial deadline.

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
