# Traces to cases

`readTraces` / `read_traces` read OTLP/JSON, Phoenix OTLP span pages and Langfuse Observations API v2 rows.

- Each input file is a JSON object, an array of rows, or JSON Lines.
- A folder contributes its `.jsonl` files recursively; paths, symlinks, line endings, blank lines and UTF-8 follow [Run files](run-files.md).
- The total input is at most 134,217,728 bytes; exceeding it throws before a result is returned.

A path that ends in `.json` is read as one document; every other file is read as JSON Lines, so `.JSON` is read as lines.

- A folder contributes only `.jsonl` files.
- A folder that contributes none is a problem, with the folder as `file` and the reason `no .jsonl file in <folder>`, so a folder of `.json` exports gives a reason instead of an empty result.
- A `TraceProblem` has `file` and `reason` and may have `line`, `traceId` (`trace_id` in Python), or both.
- A path that does not exist is no problem: the file system error is thrown.
- A span time is the offset from the earliest start in milliseconds, rounded once from the nanosecond difference, also for offsets of 2^53 ns or more (`fixtures/traces/large-offset.json`).
- A trace whose earliest span starts, or whose span ends, in the year 10000 or later is a problem (`trace start must be before the year 10000`, `trace end must be before the year 10000`), because Python cannot print the date and the offsets of such times lose precision.
- `fixtures/traces/problems.json` lists files and folders that are no trace (`{file}` stands for the path), including a line of 499 nested arrays, which is valid and gives no problem.
- The `.json` rule and a folder next to a readable path are in the tests.

OTLP accepts JSON protobuf camelCase and proto snake_case field names.

- An OTLP resource span contains resource attributes and scope spans (including the older instrumentation library name).
- A Phoenix page has `data` containing OTLP spans; its attributes use snake_case AnyValue fields.
- A Langfuse row has `traceId`, `id`, `parentObservationId`, `name`, `startTime`, `endTime`, `input`, `output` and `level`.
- Page `data` can also contain Langfuse rows.
- IDs are nonzero 32-digit trace and 16-digit span hexadecimal strings; upper case is normalized. A parent span ID that is absent, null, empty or 16 zeros means no parent (`fixtures/traces/zero-parent.json`).
- Times are OTLP nanoseconds or Langfuse ISO timestamps, with seconds and up to nine fractional digits; a timestamp without an offset is UTC.
- Langfuse `ERROR` is an error status.
- An OTLP `status.code` is `0`, `1`, `2` or its `STATUS_CODE_*` name. `2.0` and `2e0` are `2`. `fixtures/traces/status-code-numbers.json` pins it.
- Parse Langfuse string input and output as JSON when possible.
- Decode OTLP `input.value` and `output.value` as JSON only if the corresponding `.mime_type`, without parameters, is `application/json` or ends in `+json`.

When recognizing a document, first use the non-null `resourceSpans` or `resource_spans` field (camelCase first), then a `data` array, then an observation with a trace ID.

- If none applies, an explicitly null resource-spans field is an empty OTLP envelope.
- Other unrecognized objects, including `data: null` alone, are invalid.
- `fixtures/traces/null-envelope.jsonl` pins this order.

For an embedded input or output string, first decide whether the entire string is valid JSON.

- Invalid JSON remains plaintext, even when it has more than 500 unmatched or otherwise invalid brackets.
- Valid JSON with more than 500 array or object levels is a trace problem: `invalid JSON: nested deeper than 500 levels`.
- Valid JSON within the limit is parsed.
- Brackets inside strings do not count.

AnyValue maps string, boolean, double and int to their JSON values, bytes to their encoded text, arrays recursively, kvlists to objects, and an empty AnyValue to null.

- Integers become ECMAScript numbers.
- A nonfinite double cannot be represented in a span and makes its trace a problem.
- Attributes must have unique keys.
- Count the root AnyValue at depth zero. Up to 64 nested array or map steps are allowed.
  [AnyValue depth cases](fixtures/traces/any-value-depth.json) pin the boundary.
- GenAI evaluation events named `gen_ai.evaluation.result` supply finite numeric `gen_ai.evaluation.score.value` under `gen_ai.evaluation.name`; the last value of a name wins.
- Langfuse scores are not included: they are a separate export.

An OTLP integer must be a signed 64-bit integer before conversion to an ECMAScript number.

- A decimal string or JSON number can use exponent notation or a zero fractional part.
- The exact decimal value must be integral and in range.
- `fixtures/traces/integer-values.jsonl` pins the valid forms and bounds, out-of-range numbers, fractions, and a valid fractional double.

OTLP span timestamps are nonnegative integer nanoseconds.

- Read a JSON number, including exponent notation or a zero fractional part, before rounding.
- Quoted timestamps use digits only.
- Check the span's start and end in exact nanoseconds; do not apply this rule to untyped observation data.
- `fixtures/traces/timestamps.jsonl` pins the exact duration and rejects reversed and fractional times.

OTLP scope spans, spans, events, attributes and AnyValue `values` are empty when omitted or null. A non-array repeated field or a null array element is invalid. `fixtures/traces/null-repeated.jsonl` pins both decoded empty values and invalid entries without discarding unrelated traces.

Group spans by trace ID across files, in file and record order.

- A valid trace has exactly one root (a span with no parent), no missing parent, duplicate ID or cycle, and at most 1000 spans and 1 MiB of normalized core spans.
- Report a bad line, unreadable file or invalid trace as a problem; keep other traces.
- Adapt spans through `spansOf` / `spans_of`, with times relative to the earliest start.
- Compute offsets from integer nanosecond differences, without rounding the epoch to milliseconds first.
- Core requires parents before children, so the normalized spans have converter order; an additional record-order ID list preserves the original order for selection.
- The trace carries the first source file's base name, the root's resource attributes and the start time as an ISO UTC string.

Validate each observation, resource, scope and span independently.

- Report discovery problems first, then ungrouped file and line problems in source order.
- Within one document, report structural problems before ungrouped span problems.
- An invalid span with a known trace ID invalidates that trace.
- Report known-ID problems last, in the order the trace IDs first appeared.
- A problem detected while decoding a span, such as an invalid name or an end time before the start, uses the first bad record's file and line.
- A reason that shows a bad field value shows an absent field as `null`: `span name must be a non-empty string, got null`. `fixtures/traces/missing-fields.json` pins four reasons.
- In JSON Lines this is the record's line number; a whole `.json` document uses line 1 rather than the physical line of a nested span.
- If decoding succeeds but trace finalization rejects the group, such as when it has two roots, use the group's first source file and no line.
- Keep valid siblings and surviving trace record order.
- `fixtures/traces/provenance/` pins sources across files, and `mixed-problem-order.json` pins problem order within a document.

`casesFromTraces` / `cases_from_traces` require `redact`: a callback taking the input, optional output, spans, score map and provenance (`traceId`, `spanId`, `start`, `file`, optional `service`) in both languages. It returns those fields after redaction, or the caller gives explicit `null` / `None` to keep the data. All trace-derived data in the result passes through the callback, including skipped trace IDs and reasons. A callback may remove `service` or score entries; provenance strings and score names must be nonblank, and score values must be finite numbers. `file` is the first input file's base name, and the returned `file` must be a base name, not a path. Validate the entire result before hashing or returning anything; an invalid returned field is a misuse error naming that field. A thrown or invalid callback writes nothing. Filters are combined with AND before redaction: `error` requires an error span; every `attributes` pair must occur on a span or the root resource; every `scoreBelow` pair requires a score strictly below its threshold. Values compare as canonical JSON. A missing `where` selects all.

The basename rule applies to source-file provenance, not to trace content. Payloads, attributes and service text can contain local paths. Redact those values before export; `null` / `None` keeps them as recorded.

Errors for an invalid redactor return name `redact` or its field, the required shape and the received type, not the rejected value or score key. They do not forward raw validator errors that can contain returned data. This rule also covers non-JSON input or output objects containing otherwise valid private text.

Returned provenance fields must be own data fields in TypeScript. Python redactors must return an ordinary dict with built-in string keys; the projector snapshots its fields before validating nested values. A failure while reading returned evidence is an opaque validation error. The library propagates an exception from the redactor unchanged, for kept and skipped traces alike. The [CLI](cli.md#cases-from-trace-exports) does not print that exception.

Validate input within the case-list envelope (at most 498 container levels in the input) and output within its evidence row (at most 499). All span values must also be canonical JSON, including Unicode strings; the event format alone permits lone surrogates that evidence cannot contain. Check these boundaries before hashing or deduplication. `fixtures/traces/projection.json` pins the last accepted and first refused levels and invalid span Unicode. Every accepted projection can be serialized by the evidence writer and as a JSON Lines draft. A YAML draft keeps its own limit of 64 levels per file, so `writeCases` can refuse a deeper accepted case when it writes YAML.

Projection owns a plain JSON snapshot of each returned input and output before the next redactor call. Hash, deduplicate and store that same input snapshot; later reuse or mutation of callback-owned buffers must not change cases or evidence.

Python redactors must be synchronous: reject async functions and async callable objects before selection, even with no matches. Close an unexpectedly returned coroutine and report redactor misuse without an unawaited-coroutine warning. TypeScript redactors can return a promise or a compatible thenable. A failure reading `then` is an opaque validation error.

Trim only HTTP space and tab around the MIME media type before case-insensitive JSON detection; U+FEFF and U+0085 are not MIME whitespace. Langfuse ISO offsets require hours 00–23 and minutes 00–59 before conversion. `fixtures/traces/normalization.json` pins decoded input types, full case IDs and the valid offset-minute neighbor.

`scoreBelow` / `score_below` requires a present, finite score strictly below the threshold, including for hand-built traces. A missing score, `NaN` or either infinity does not match. `fixtures/traces/score-below.json` pins this rule; string scores in that fixture construct non-finite numbers in memory, not valid trace-file values.

Input defaults to the first `input.value` in source record order, not necessarily the root.

- Output defaults to the first `output.value`.
- Each picker can be an attribute name or a function of the trace.
- A picker uses `undefined` in TypeScript or `MISSING` in Python for absence.
- Null is a value.
- Missing input skips the trace; missing output omits the evidence field.
- For a skipped trace, the callback receives null input, no output, the root span ID and a `reason`. Return a nonblank `reason` along with the other required fields.
- `skipped` holds the returned trace ID and reason, or the originals when redaction is off. A skipped trace does not become a case even if the callback replaces the null input. `fixtures/traces/skipped-redaction.json` pins this behavior and callback failures.

Sort matched traces newest first, with source order breaking equal times.

- A validated, redacted candidate is discarded once if either its canonical input or its generated ID is already taken by `existing` or a newer candidate.
- This keeps the new cases appendable to `existing`, even after a reviewer changes a case's input or ID.
- A discarded candidate has no evidence.
- The default limit is 50 cases. Set `stoppedBy` to `limit` at the first fresh candidate it excludes, then stop picking, redacting and validating candidates.
- `matched` counts all traces passing the filter. `discarded` and `skipped` count candidates examined before the stop.
- `fixtures/traces/projection-conflicts.json` pins both conflicts independently and checks the cap.

Each case is `{ id, input, tags: ["trace"], metadata }`, with no `expected`.

- Its id is `trace-` followed by the lowercase SHA-256 of the canonical input.
- Metadata has flat `trace.id`, `trace.spanId` (the input span), `trace.start` and `trace.file` (a basename, not the source path). `trace.service` is present when the returned provenance includes `service`.
- An input callback has no input span, so it uses the root span ID.
- The evidence is one object per case: `{ id, traceId, output?, scores, spans }`; it contains redacted output and spans, not a trusted expected answer.
- `writeTraceEvidence` / `write_trace_evidence` create a new JSON Lines file exclusively, with one canonical JSON object per line.
- A failed write removes its incomplete file and reports a cleanup failure.

The CLI `evalmany cases from-traces` requires `--out` and exactly one of `--redact <module>` and `--no-redact`; it supports repeated `--attribute key=value` and `--score-below name=number`, plus `--error`, `--input`, `--output`, `--existing` and `--limit`.

- The evidence path replaces the case file extension with `.evidence.jsonl`.
- A result with no case exits 1.
- The cases peer is optional for other commands; this command tells the user to install it when it is missing.

`fixtures/traces/` contains hand-made exports and shared expected results. Both implementations read the same files. These fixtures are examples of the wire formats, not claims that a Phoenix or Langfuse server was run.
