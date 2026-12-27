# Agent spans

`TrialCompleted.spans` is an optional array of finished spans in record order.

- A span has `name`, `spanId`, `attributes` and `status`, and may have `parentSpanId`, `start` and `end`.
- It has no other fields: in particular, no events, links, trace id or resource.
- The schema version remains 1.

The following rules apply to `ctx.span` in both languages:

- `name` is a non-empty string. `spanId` and `parentSpanId` are strings of 1 to 64 Unicode code points. An id is unique in its trial. A parent id names a span already recorded in that trial, not the span itself or a later span. The list order is meaningful even when spans have no times.
- `start` and `end` are optional, finite numbers of milliseconds since `TrialStarted`. Each is non-negative, and `start <= end` when both are present. The parent and child times need not be nested. `status` is `ok` or `error`.
- `attributes` is an object of string keys and JSON values. Keys at any depth must not contain lone surrogates; string values may contain them because the event writer escapes them. Values must be writable as JSON: no non-finite number, non-plain object or cycle. A span and its attributes must be plain objects. Other event values still follow [Values in events](values.md#values-in-events).
- At most 1000 spans may be recorded per trial. The compact JSON text of the whole `spans` array, encoded as UTF-8, is at most 1,048,576 bytes, including its brackets and commas. Measure the text as the JSON Lines writer writes it, with no spaces and with ECMAScript number formatting; key order does not change its byte length.
- The complete `TrialCompleted` JSON line has at most 500 levels of arrays and objects. The event, `spans`, each span and its `attributes` take four levels, so a value inside `attributes` has at most 496 levels. Count a scalar as zero levels. Check depth without recursion.
- A `null` or absent optional field is not given; omit it from the recorded span. Validate and snapshot before appending. An invalid call raises a `misuse`-class error whose message names the field and shows the offending value with `describeValue` / `describe_value`. It does not append the span. A TypeScript span can hold getters, so its snapshot can run application code. A `ctx.span` call from such a getter is a `misuse` error: the outer call has not yet checked the ids and the byte total. A Python span holds only plain dicts and lists, and runs no such code. After the trial ends `ctx.span` does nothing, including for invalid input. TypeScript freezes recorded spans. Python's `ctx.spans` returns detached copies, so changes to those copies cannot change recorded spans.
- The first problem is the count, then an unexpected field (string keys in UTF-16 code-unit order, then any other key), then `name`, `spanId` format, uniqueness, `parentSpanId`, `start`, `end`, `start <= end`, `status`, `attributes`, then the byte length. Inside `attributes`, keys are walked in that same UTF-16 order.
- Span snapshots and results that contain them can be copied: `structuredClone` in TypeScript, and `copy.copy` and pickle in Python. Python `copy.deepcopy` follows the interpreter's recursion limit and may fail on deep attributes. Copies and unpickled Python snapshots use ordinary containers, without changing the original snapshot.

Appending spans and validating a complete list maintain accepted IDs incrementally: uniqueness and parent checks must not rescan earlier spans. An ID becomes available only after the entire span passes validation, including its byte limit; a rejected append reserves neither an ID nor a parent.

The schema checks the shape, field types, non-negative times, id lengths, status and count.

- JSON Schema cannot check unique ids by member, earlier parents, a comparison of two times, byte length, object prototypes or the complete event's depth.
- The core validator checks those rules and JSON validity too.
- The event schema test uses that same core validator in addition to the schema.
- A schema validator alone is not proof of the full contract.

For `toolCallsOf` / `tool_calls_of`, select spans whose `gen_ai.operation.name` is `execute_tool`.

- Return `{ name, arguments, hasArguments, result, hasResult, spanId, index, error? }` in record order; `index` is zero-based in the original span list.
- Take `name`, `arguments` and `result` from `gen_ai.tool.name`, `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`.
- An absent value, or a tool name that is not a string, becomes `null`.
- `hasArguments` and `hasResult` are `true` when the span has that attribute, also with the value `null`, so that a reader tells an absent attribute from a `null` one.
- Add `error: true` only for `status: "error"`.
- For `modelCallsOf` / `model_calls_of`, select `chat` and `generate_content` spans and return `{ name, model, spanId, index }`, where `name` is the span name and `model` is `gen_ai.request.model`, or `null` when it is absent or not a string.
- Other details, including parent and messages, remain available at `spans[index]`.
- Both projections are pure and do not sort.

`fixtures/spans/valid.json` is a span array; `projections.json` gives its projections. Each `invalid.json` row has a span list and the first invalid `ctx.span` message when appended in order. These rows also use:

- `{ "$spanList": { "count": n } }` makes `n` otherwise valid spans with names `chat`, ids `s-0` through `s-(n-1)`, empty attributes and status `ok`.
- `{ "$repeatString": { "text": s, "count": n } }` makes `s` repeated `n` times.
- `{ "$instance": "empty" }` makes a non-plain empty class instance. Its JSON description is `{}`: in Python its `repr` returns `"{}"`.

For an over-deep value, `problem` reports level 501, not the entire value.

## OpenTelemetry imports

`spansOf` in `@evalmany/core/otel` and `spans_of` in `evalmany.core.otel` import finished SDK spans through structural interfaces. They do not register a provider, read tracing globals or require an SDK dependency.

- One collection belongs to one trace. Trace and span ids must be nonzero, respectively 128-bit and 64-bit; TypeScript reads lowercase hexadecimal strings and Python reads integers. Reject mixed trace ids, duplicate span ids, cycles, invalid contexts and unfinished spans.
- Emit included parents before children. Among eligible spans, use source start time, then input position. A parent outside the collection is omitted, so a subtree can be imported without an invented parent.
- Preserve attributes and status. SDK error status maps to `error`; unset and OK map to `ok`. Resources, events and links are not core span fields and are not imported.
- Decode JSON strings only for `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.definitions`, `gen_ai.tool.call.arguments` and `gen_ai.tool.call.result`. Keep malformed JSON and all other strings unchanged. TypeScript omits top-level `undefined` attributes; Python converts mappings and tuples to JSON objects and arrays.
- Without an origin, omit `start` and `end`. With an explicit trial origin (`origin` in epoch milliseconds or `originNs`, a bigint in epoch nanoseconds, for TypeScript, not both; `origin_ns` in epoch nanoseconds for Python), convert source times to relative milliseconds, rounded once from the nanosecond difference in both languages. Reject an origin after a span's start; do not clamp or invent timestamps.
- Inspect fields of at most 1,000 spans. A Python iterable can yield one extra item to detect overflow. Reject that input without inspecting the extra span or requesting another item.
- Pass the complete normalized list through core's span validator. Its count, size, depth and snapshot rules still apply.

`fixtures/otel-spans.json` has equivalent SDK span inputs and their normalized core spans for the TypeScript and Python OpenTelemetry importers.

Its `encodedAttributes` rows build JSON strings before import: `arrays: n` means `n` opening brackets followed by `n` closing brackets and an optional `suffix`; `digits: n` means `n` copies of `1`. A `literal` row must remain text. Other rows name the refusal in `error`: valid JSON that exceeds the attribute depth is misuse, and an integer outside the finite double range reaches span validation as Infinity.

## AI SDK results

`spansOfAiSdk` from `@evalmany/core/ai-sdk` converts finished `generateText` or `streamText` results in TypeScript. Consume the stream before converting a `streamText` result.

- Supply `steps` as an array or a promise of an array. The converter makes one chat span per step and child spans for its tool calls. It generates span IDs and omits times; there are no trace IDs or origin to supply.
- The 1,000-span limit counts both chat and tool spans. The complete list passes the same core count, size, depth and snapshot checks as imported OpenTelemetry spans.
