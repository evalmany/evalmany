# Run redaction

Set `redact` on the run in either eval form.

- It is off by default.
- `withDefaults` and `with_defaults` take trial policy fields only.
- Tasks, scorers, judges and set checks read original data.
- Redaction covers recorded events and diagnostics that core hands to the runner, not cassettes or the programmatic result.

Native runner assertion reports, such as an `expect(output)` diff, are outside core; assert through `ctx.score` or set checks to send the values through the hook.

## Records

`redact(record)` is synchronous and must not block.

- Core calls it once per applicable event or diagnostic, outside recording locks and before using its evidence in reporter or runner output.
- Core calls it for a suite even with `reporters: []`.
- A programmatic run without reporters does not call it.
- The hook receives detached plain JSON data.
- Return that record or a replacement with the same `type`.

| `type`            | Fields that the hook can replace                                                                                            | Context                                                                                  |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `RunStarted`      | `labels` (string values; keep the same keys), `config` (JSON object when configured)                                        | —                                                                                        |
| `AttachmentAdded` | `value` (JSON)                                                                                                              | `name`; `outcome` for `run` attachments only                                             |
| `TrialCompleted`  | Score `reason` and `data`, `spans`, `metrics`, `error` (including `name`, `message`, `stack` and nested `cause`), `traceId` | `outcome`, `scores` (keep the same count, order, names, versions, values and pass flags) |
| `CaseCompleted`   | `reason`                                                                                                                    | `expected`, `metadata` when present on the case; never emitted                           |
| `CheckCompleted`  | `reason`, `data`                                                                                                            | —                                                                                        |
| `Diagnostic`      | `error` (required)                                                                                                          | —                                                                                        |

The field names are the same in both languages.

- Keep the event type and required context.
- Core provides case `expected` and `metadata` from the registered data used to identify the dataset, without reading caller getters or calling serializers at hook time.
- These fields are read-only context: the hook can omit them, and core ignores replacements and never emits them.
- Keep private data out of eval names, case ids, tags, runner selectors, label keys, attachment names and scorer names.
- The `run` attachment carries its usual `input` and `output`, and `evalmany.log.v1` carries its usual log value.
- Core spans have no separate events field; the hook sees span events that your app stores in attributes.

Return finite, plain JSON data within the [event limits](values.md#values-in-events).

- Python accepts only exact built-in JSON types.
- Core rejects promises, thenables and awaitables in replacement evidence.
- It silently observes native promises that are thrown or returned, without invoking a supplied `then`.
- Optional evidence fields can be removed.
- Keep `config` present if and only if it was supplied.
- A reason, stack or trace id that is present must be a string.
- Metric values must be finite numbers.
- Core records the validated span snapshot.

Core calls the hook on each attachment when the attachment is recorded, except for `run` attachments.

- In both forms, core holds those attachments until the trial settles so the hook can read its original `outcome` (`skip` for a skipped trial).
- It sends them in order just before `TrialCompleted`, or at settlement if the trial skipped.
- They keep their original timestamps.
- A held `run` attachment may move past other events of the same or a concurrent trial.
- If the run closes first, core discards the held attachments.

Core builds case reasons and runner diagnostics from the recorded trial scores, errors and logs.

- The case hook can also replace independent reasons, such as a skip or xfail mark.
- The `Diagnostic` record covers errors from a filter that core hands to a runner.
- Core keeps the original error classification.
- Pytest receives a fresh exception without task frames or exception chains.
- With redaction enabled, core gives the runner a fixed message for reporter-owned delivery errors, which can occur after `RunCompleted`, and keeps the raw details only in the in-memory result.

For a pytest duplicate-suite diagnostic, core applies the `RunStarted` policy to the labels it displays. Collection still checks identity using original labels. This diagnostic occurs before a run starts.

## Invalid policies

If the hook raises or returns invalid data, core replaces that record's user data with `[redaction failed]` or a field-compatible marker.

- A Python hook-raised `CancelledError` is a policy failure; `KeyboardInterrupt` and `SystemExit` propagate.
- The event keeps its type, original outcome and structural fields.
- For example, a failed log replacement keeps the log sequence and offset, and an empty trace id prevents routing to the original trace.
- Core does not retry a policy or change a verdict because of it.

The run has `summary.ok: false` and `summary.error: {"errorClass":"misuse","message":"[redaction failed]"}`.

- The error includes no rejected data or exception details.
- It is not a stop cause: work and retries still follow the original trial outcomes.
- An identity policy preserves event content apart from run identity and timing.
- Only held `run` attachments can change position.
- Set-check input does not change.

Dataset, case input and config hashes always use the original data. A run with a different redaction policy can still compare by those identities. Grouping or filtering explicitly by redacted label values or config fields uses the recorded values instead.

## Omit passing outputs

Use `omitPassingOutputs({ maxChars? })` in TypeScript or `omit_passing_outputs(max_chars=None)` in Python as the `redact` hook.

- It changes only an `output` in a `run` attachment.
- For a passing trial it replaces the output with the string `[output omitted]`.
- Failing, errored and skipped trials keep their output unless the optional cap clips it.
- An absent output stays absent.

`maxChars` / `max_chars` is a non-negative safe integer when supplied.

- The default is no cap.
- For a non-passing trial, count Unicode code points in a string as it is, or in the compact event JSON of another value.
- Values at or below the cap stay unchanged.
- For a longer value record a string: the first `maxChars` code points followed by `… [original length: N]`, where `N` is the original count.
- The suffix does not count toward the cap.

[fixtures/redaction.json](fixtures/redaction.json) gives cases, recorded evidence, a policy expressed as a string replacement, `caseContext` given to the hook, and expected event fields. The `events` omit run identity, clocks and durations. The `capCases` pin passing, unchanged and clipped outputs independently of the eval form.
