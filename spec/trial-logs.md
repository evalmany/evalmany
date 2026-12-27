# Trial logs

`ctx.log(message, data?)` in TypeScript and `ctx.log(message, *, data=None)` in Python emit an `AttachmentAdded` named `evalmany.log.v1`.

- Its value has `sequence`, `offsetMs` and `message`, and has `data` only when it is not null, undefined or None.
- `message` is a string.
- `sequence` starts at 1 for each trial and increases by 1 for each accepted log.
- `offsetMs` is a finite, non-negative number of milliseconds from the monotonic origin captured at `TrialStarted`.
- Clamp a negative difference to zero and round to the nearest microsecond, with ties toward positive infinity.
- A log has no span parent.
- Offsets do not establish a total execution order with spans.

Snapshot the payload once before emission, and validate that snapshot. The snapshot runs the code of the application in `data` (a getter, `toJSON`) first. Only then does the call read the sequence number and the byte total of the trial: a log that such code records takes the earlier number, and its bytes count in the total.

- `data` follows [Values in events](values.md#values-in-events), with at most 498 levels because the event and payload take two levels.
- Unlike other event values, a log rejects nested undefined values, functions, symbols, sparse array slots, extra array properties, non-enumerable object properties and symbol-keyed properties instead of silently dropping them or replacing them with null.
- A non-null `data` value whose `toJSON` returns null is invalid.
- Serialization failures are misuse errors at the call site.
- A compact JSON payload is at most 8192 UTF-8 bytes.
- A trial accepts at most 1000 logs and at most 262144 bytes of compact payloads in total.
- An invalid or over-limit call names the field, emits nothing and does not consume a sequence number.
- Calls after the trial ends do nothing.
- Python snapshots `data` before it takes the context lock, so a slow or nested hook of the data cannot stop the end of the trial or another thread. It assigns the sequence and emits under the lock.

The trace history reader keeps valid logs in sequence order, rejects duplicate sequence numbers and over-limit evidence, and warns about omitted evidence or sequence gaps.

- The core run reader does not validate log payloads.
- A user can still call `attach` with this name; JSONL retains the attachment unchanged.
- A skipped or interrupted trial can have logs without a `TrialCompleted` event.

`formatLogs` / `format_logs` show at most 20 valid entries.

- Each line uses ECMAScript number text and clips after 300 Unicode code points, adding `…` when clipped.
- The whole lines cost at most 4096 UTF-16 code units, counting one newline per line; an omission line then names the number left out.
- Case diagnostics add `trial <n>: ` and apply a separate 4096-unit whole-line budget, then add `More logs omitted; see source JSONL` when needed.

## Schema and fixtures

- `schemas/log.schema.json`: the value of an `evalmany.log.v1` attachment. The attachment name is a convention, not a reserved name.
- `log-offsets.json`: elapsed clock differences in milliseconds and the recorded offsets, including negative values, half-microsecond ties and floating-point noise.
- `log-validation-order.json`: the first problem of a log that breaks several rules, and the size of an entry with its real sequence and offset. Both languages check the count, then the levels, then the size, then the total.
- `log-bounds.json`: bounded trial and case diagnostics. `format` rows expand log `groups`; `cases` rows group them by trial. Expected `lines` are literal strings or compact `template`/`prefix`, `repeat`, `suffix`, `count` and `start` specifications. Each file's description defines expansion. The fixture pins line count, clipping, UTF-16 budgets, whole-line omission, ECMAScript number text and integer-key order.
- `trace-view.json`: a span forest, ordered logs and malformed log payloads for trace readers and renderers.
- `trace-mixed.jsonl`: interleaved TypeScript- and Python-shaped runs with v1 logs and spans.
