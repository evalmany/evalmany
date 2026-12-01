# Reporter fixtures

[fixtures/junit/](fixtures/junit/) holds the events that a JUnit reporter reads and the XML that it writes. `junitFile` of `@trialkit/report-junit` and `junit_file` of `trialkit-core` read the same files, and each writes the same bytes.

A case is two files with one name: `<name>.events.jsonl`, one event per line, and `<name>.xml`, the whole file. A test gives the events to a reporter that writes to `path`, in file order, and compares the bytes of the file with the XML. The cases are `attributes`, `causes`, `characters`, `identities`, `logs`, `mixed`, `stopped`, `times` and `verdict`.

The cases pin these rules:

- A test suite for the run, with a `testcase` for each case, then one for each set check (`set checks > <name>`). Cases use classname `<eval>`; set checks use `<eval> [set checks]`, so their `(classname, name)` identities stay distinct even when their display names match. A set check has no `time`.
- `fail` is a `failure` and `error` an `error`. `skip` and `xfail` are `skipped`. `pass` and `xpass` have no child; `xpass` and the logs of a case go to `system-out`.
- A run that stopped early, or that did not pass with no failed or errored test case, adds the test case `run` as a `failure`, with the class `<eval> [run verdict]`.
- For a case's `time`, add trial durations in trial order, starting at 0. Use ordinary double-precision addition, not compensated summation. For the suite, use run duration. Convert milliseconds to seconds and format three decimals with `toFixed` rounding. Ties round up: 62.5 ms becomes `0.063`.

  Regression example: `[29.03, 61.61, 69.53, 173.52, 22.81]` gives `0.357`, not `0.356`.

- Text and attributes drop the characters that XML 1.0 forbids, including lone surrogates. An attribute writes a tab, a line break and a carriage return as references; text writes a carriage return as a reference.
- A trial that did not pass writes its failing scores and its error. A cause chain writes one `caused by` line for each cause, then the stacks, from the innermost cause.
- The reporter builds the XML at `RunCompleted` and then creates the file, so an error while it builds leaves no file (with `path`, an empty file would stop the next run).

## OpenTelemetry export

[fixtures/otel-export/](fixtures/otel-export/) holds events and the spans that an OpenTelemetry reporter exports for them. `otelReporter` of `@trialkit/report-otel` and `otel_reporter` of `trialkit-report-otel` read the same files and export the same spans when their tracers have sufficient limits.

A case is two files with one name: `<name>.events.jsonl`, one event per line, and `<name>.spans.json`, `{ "genAi": <boolean>, "spans": [...] }`. A test gives the events in file order to a reporter that has a tracer with an in-memory exporter (`genAi` is the option of the reporter), then reads the finished spans in the order in which they ended. A span has:

- `name`, and `parent`: the names of its ancestors from the root, or `null`. No two spans of a case share a path.
- `startNs` and `endNs`: epoch nanoseconds as decimal text, because a JSON number cannot hold them.
- `attributes`: an object of JSON values. A list stays a list.
- `events`: `{ name, timeNs, attributes }` in the order in which they were added.
- `status`: `{ code }` with `UNSET`, `OK` or `ERROR`, and a `message` for an error that has one.

The cases are `checks`, `concurrent`, `errors`, `gen-ai`, `logs`, `nanoseconds`, `outcomes`, `pass`, `recorded-spans`, `timestamp-spellings` and `unfinished`. They pin these rules:

- One span for the run (`trialkit.run <eval>`), one for each case (`trialkit.case <id>`) and one for each trial (`trialkit.trial <id> #<n>`). Event times set the start and the end. The run span is a child of the span that is active when the run starts; the others nest as their names say.
- A trial span ends at its `TrialCompleted`. A trial without one ends at the `CaseCompleted` of its case, with that outcome (a skip). Spans that are open at `RunCompleted` end there, children first. Events of an unknown run, case or trial, and events after `RunCompleted`, do nothing. Runs that share a reporter keep their spans apart.
- A tracer error ends the run for the reporter: core sends it no more events, so no `RunCompleted` comes. The reporter tries to end the open spans of that run with status `ERROR`, children first, forgets the run and rethrows the error. A second tracer error while it ends them is ignored; if a tracer method used during cleanup also fails, later cleanup is best effort. A test in each language pins this: no events file can make a tracer throw.
- An `error` trial ends with status `ERROR` and its error message, or `trial ended in error`. Its case takes the message of its first trial in error, else its reason, else `case ended in error`. A trial that a retry made good leaves its case `UNSET`.
- A set check is the event `trialkit.check` of the run span, at its time: `name`, `outcome` and, when it has them, `value` (also 0) and `reason`. Its `data` is not exported. `ok` and `stopped_by` are attributes of the run span.
- A valid `trialkit.log.v1` attachment is the event `trialkit.log` of its open trial span, at the trial start plus `offsetMs`: `sequence`, `message` and, when it has data, `data` as JSON text. Other attachments and invalid entries do nothing.
- A recorded span is a child of its parent span, or of the trial span when the parent is unknown. Its start and end are offsets from the trial start: an absent start is 0, an absent end is the time of `TrialCompleted`, and an end before the start is the start. `ok` and `error` are its statuses. A string, a number, a boolean and a list of one of them are attributes; an object, a mixed list and `null` are JSON text, as `JSON.stringify` writes it (JavaScript key order, ECMAScript numbers). Spans start in record order and end in reverse order.
- Offsets keep their nanoseconds: split the epoch into seconds and milliseconds, add the offset to the milliseconds, round once and carry whole seconds. A half nanosecond goes up. A whole number of more than 53 bits is the double that it becomes.
- RFC 3339 timestamps accept lowercase `t` and `z` and numeric timezone offsets. Event times truncate to whole milliseconds; relative recorded-span offsets keep their nanoseconds.
- `genAi` adds attributes and changes nothing else: `gen_ai.operation.name` (`unknown`, and `invoke_agent` for a trial), `gen_ai.usage.*_tokens`, `error.type` and the JSON text `_dd.ml_obs.metadata`.

The parity check compares spans from in-memory exporters in the order the spans ended. It compares names, ancestor names, timestamps, attributes, events and status. It excludes generated span and trace IDs.

SDK limits apply to span events, span attributes and event attributes. Default SDKs retain 128 events and 128 span attributes; logs, large check lists, scores and labels can be dropped without a reporter error. The reporter does not bypass these limits, register a provider or flush it. The app owns provider limits and flushing.

`otel-span-limits.json` pins real-SDK tests in both languages: default limits drop one of 129 logs and checks, and explicit limits retain all 1000 supported trial logs plus the app's checks, labels and score attributes. Set the event limit to at least `max(1000, check count)`, the span attribute limit above all run labels, score attributes (two per scorer), recorded attributes and reporter metadata, and the event attribute limit to at least four. Account for app instrumentation that adds more events or attributes.
