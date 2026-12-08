# Reporter fixtures

[fixtures/junit/](fixtures/junit/) holds the events that a JUnit reporter reads and the XML that it writes. `junitFile` of `@trialkit/core/node` and `junit_file` of `trialkit-core` read the same files, and each writes the same bytes.

A case is two files with one name: `<name>.events.jsonl`, one event per line, and `<name>.xml`, the whole file. A test gives the events to a reporter that writes to `path`, in file order, and compares the bytes of the file with the XML. Both languages check the pairs against the [fixture inventory](fixtures/reporter-fixtures.json).

The cases pin these rules:

- A test suite for the run, with a `testcase` for each case, then one for each set check (`set checks > <name>`). Cases use classname `<eval>`; set checks use `<eval> [set checks]`, so their `(classname, name)` identities stay distinct even when their display names match. A set check has no `time`.
- Label properties follow ECMAScript property order: canonical array-index keys from `0` through `4294967294` numerically, then other keys in insertion order. `01` and `4294967295` are not array indices.
- `fail` is a `failure` and `error` an `error`. `skip` and `xfail` are `skipped`. `pass` and `xpass` have no child; `xpass` and the logs of a case go to `system-out`.
- A run that stopped early, or that did not pass with no failed or errored test case, adds the test case `run` as a `failure`, with the class `<eval> [run verdict]`.
- For a case's `time`, add trial durations in trial order, starting at 0. Use ordinary double-precision addition, not compensated summation. For the suite, use run duration. Convert milliseconds to seconds and format three decimals with `toFixed` rounding. Ties round up: 62.5 ms becomes `0.063`.

  Regression example: `[29.03, 61.61, 69.53, 173.52, 22.81]` gives `0.357`, not `0.356`.

- Diagnostic text and attributes drop the characters that XML 1.0 forbids, including lone surrogates. Testcase identity fields instead encode a forbidden code point as `_xhhhh_` with four lowercase hex digits. Encode a literal underscore before `x` and four ASCII hex digits as `_x005f_`, even when no closing underscore follows. This keeps the encoding reversible. Other identity text stays unchanged. An attribute writes a tab, a line break and a carriage return as references; text writes a carriage return as a reference.
  The `identity-characters` fixture reserves the underscore before mixed-case digits too: `_xAbCd` followed by U+0002 becomes `_x005f_xAbCd_x0002_`.
- A trial that did not pass writes its failing scores and its error. A cause chain writes one `caused by` line for each cause, then the stacks, from the innermost cause.
- At case completion, retain the projected JUnit testcase and its bounded per-trial log excerpt, including omitted counts and event order. Release raw logs and trial records. At check completion, retain only the testcase, not its `data`. Fail and error elements include the check value when present, including zero. A skipped check includes only its reason; a passing check has no child.
- The reporter builds the XML at `RunCompleted`, writes and closes a same-directory draft, then atomically publishes it with a hard link that cannot replace an existing destination. A render, write or close error leaves no final file. A failed publication removes its draft; a cleanup error names the remaining draft and keeps the first error as its cause. An unrelated file or concurrent winner stays unchanged. Filesystems without hard-link support report an error, not an unsafe fallback.

## OpenTelemetry export

[fixtures/otel-export/](fixtures/otel-export/) holds events and the spans that an OpenTelemetry reporter exports for them. `otelReporter` of `@trialkit/report-otel` and `otel_reporter` of `trialkit-report-otel` read the same files and export the same spans when their tracers have sufficient limits.

A case is two files with one name: `<name>.events.jsonl`, one event per line, and `<name>.spans.json`, `{ "genAi": <boolean>, "spans": [...] }`. A test gives the events in file order to a reporter that has a tracer with an in-memory exporter (`genAi` is the option of the reporter), then reads the finished spans in the order in which they ended. A span has:

- `name`, and `parent`: the names of its ancestors from the root, or `null`. No two spans of a case share a path.
- `startNs` and `endNs`: epoch nanoseconds as decimal text, because a JSON number cannot hold them.
- `attributes`: an object of JSON values. A list stays a list.
- `events`: `{ name, timeNs, attributes }` in the order in which they were added.
- `status`: `{ code }` with `UNSET`, `OK` or `ERROR`, and a `message` for an error that has one.

Both languages check the pairs against the [fixture inventory](fixtures/reporter-fixtures.json). The cases pin these rules:

- One span for the run (`trialkit.run <eval>`), one for each case (`trialkit.case <id>`) and one for each trial (`trialkit.trial <id> #<n>`). Event times set the start and the end. The run span is a child of the span that is active when the run starts; the others nest as their names say.
- A skipped case with no `CaseStarted` and zero trial counts gets a zero-duration case span at `CaseCompleted`, parented to the active run. Its reason is `trialkit.reason`. No trial span is invented. Orphan non-skip completions and events after run completion stay ignored.
- A trial span ends at its `TrialCompleted`. A trial without one ends at the `CaseCompleted` of its case with outcome `skip`, even when earlier trials already decided a `pass` or `fail` case verdict. The case keeps its own outcome. Spans that are open at `RunCompleted` end there, children first. Events of an unknown run, case or trial, and events after `RunCompleted`, do nothing. Runs that share a reporter keep their spans apart.
- A tracer error ends the run for the reporter: core sends it no more events, so no `RunCompleted` comes. The reporter tries to end the open spans of that run with status `ERROR`, children first, forgets the run and rethrows the error. A second tracer error while it ends them is ignored; if a tracer method used during cleanup also fails, later cleanup is best effort. A test in each language pins this: no events file can make a tracer throw.
- An `error` trial ends with status `ERROR` and its error message, or `trial ended in error`. Its case takes the message of its first trial in error, else its reason, else `case ended in error`. A trial that a retry made good leaves its case `UNSET`.
- A set check is the event `trialkit.check` of the run span, at its time: `name`, `outcome` and, when it has them, `value` (also 0) and `reason`. Its `data` is not exported. `ok` and `stopped_by` are attributes of the run span.
- A valid `trialkit.log.v1` attachment is the event `trialkit.log` of its open trial span, at the trial start plus `offsetMs`: `sequence`, `message` and, when it has data, `data` as JSON text. Other attachments and invalid entries do nothing.
- A recorded span is a child of its parent span, or of the trial span when the parent is unknown. Its start and end are offsets from the trial start: an absent start is 0, an absent end is the time of `TrialCompleted`, and an end before the start is the start. `ok` and `error` are its statuses. A string, a number, a boolean and a list of one of them are attributes; an object, a mixed list and `null` are JSON text, as `JSON.stringify` writes it (JavaScript key order, ECMAScript numbers). Spans start in record order and end in reverse order.
- Offsets keep their nanoseconds: split the epoch into seconds and milliseconds, add the offset to the milliseconds, round once and carry whole seconds. A half nanosecond goes up. A whole number of more than 53 bits is the double that it becomes.
- Event times follow the [event time](run-files.md#event-times) rule, and a time that is not one is refused like a time out of range. They truncate to whole milliseconds; relative recorded-span offsets keep their nanoseconds. A completion event dated before its start event ends the span at its start.
- OTLP timestamps are unsigned 64-bit epoch nanoseconds. Both reporters refuse an event time or a rounded span or log offset outside that range, including a nonfinite recorded offset read from JSON Lines. They check both times before starting a recorded span. After an error, an open span ends at the event time if valid and no earlier than its start, or at its start otherwise. The JSON Lines history stays unchanged. `otel-wire.json` pins these rules.
- Omitted or `null` trial `usage` and token counts emit no token attributes. Explicit zero counts still emit attributes. The `usageCases` in `otel-wire.json` pin both modes before the SDK can discard an invalid attribute.
- Python sends token counts and set-check integers with magnitude above $2^{53}$ as binary64 attributes, like recorded span attributes. This also keeps values outside signed 64-bit range on the OTLP wire. Smaller integer values stay integers, and the JSON Lines history stays unchanged.
- `genAi` adds attributes and changes nothing else: `gen_ai.operation.name` (`unknown`, and `invoke_agent` for a trial), `gen_ai.usage.*_tokens`, `error.type` and the JSON text `_dd.ml_obs.metadata`.

The parity check compares spans from in-memory exporters in the order the spans ended.

- It compares names, ancestor names, timestamps, attributes, events and status.
- It excludes generated span and trace IDs.
- If the reporter refuses an attribute key, the check compares the errors instead.

Both reporters replace lone surrogates with U+FFFD in span names, primitive string attributes, string-list elements, event text and status descriptions before calling the tracer.

- Supplementary Unicode characters stay intact.
- Source events and pre-serialized JSON-text attributes stay unchanged, including their escaped surrogates.
- `otel-wire.json` names the expected fields on each span and event; the SDK tests and both real OTLP encoders must preserve those fields and every sibling span.

Attribute keys must be lossless UTF-8 text.

- Both reporters refuse unpaired surrogates in label keys, scorer-name segments and recorded attribute keys.
- Python joins a valid native surrogate pair to its Unicode scalar spelling.
- It refuses two different native spellings of the same wire key while both are visible.
- Exact repeated scorer names still use the last value.
- A JSON reader can collapse alias keys or decode scorer names to identical text; a reporter cannot recover the original spellings from that result.

Recorded attribute keys must not be empty.

- TypeScript also refuses the literal recorded key `__proto__`, which the JavaScript SDK cannot retain.
- Python exports it.
- Label keys get a prefix, so an empty label key or a label key named `__proto__` does not have this limit.
- `otel-wire-keys.json` pins the refusals and the supported keys.

An invalid scorer key aborts the run before the reporter writes any trial-completion attributes.

- The error trial retains its starting attributes, including `gen_ai.operation.name` in GenAI mode, and earlier log events.
- Open spans end in `ERROR`; this does not undo earlier SDK calls.
- `otel-wire-keys.json` pins the diagnosis and finished spans.

SDK limits apply to span events, span attributes and event attributes.

- Default SDKs retain 128 events and 128 span attributes; logs, large check lists, scores and labels can be dropped without a reporter error.
- Pass a tracer from a provider with an exporter, or register such a provider and use the default tracer.
- The reporter does not bypass limits or register, flush or shut down a provider.
- The app owns those settings and actions.

`otel-span-limits.json` pins real-SDK tests in both languages: default limits drop one of 129 logs and checks, and explicit limits retain all 1000 supported trial logs plus the app's checks, labels and score attributes. Set the event limit to at least `max(1000, check count)`, the span attribute limit above all run labels, score attributes (two per scorer), recorded attributes and reporter metadata, and the event attribute limit to at least four. Account for app instrumentation that adds more events or attributes.
