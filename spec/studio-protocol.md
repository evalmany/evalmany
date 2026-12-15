# Studio protocol

`schemas/studio-protocol.schema.json` is protocol version 1 for Studio requests, aborts, timeouts, events and results. Its event line references `schemas/events.schema.json`.

The first stdin line is a version 1 `load`, `run` or `save` request; unknown fields are refused.

- A run takes an object `config`, a `cases` array of row objects, a positive integer `trials`, a non-empty `dir` for the run directory, and an absolute `tempDir` on the server's host.
- The server supplies an absolute `dir` and creates and removes `tempDir`, including after forced termination.
- A test-file child writes its draft there but does not own the directory.
- A run may include `allCases` and `casesFromRun: true` for test-file discovery.
- The shared case validator checks rows after the protocol checks their shape.
- An empty selection is refused before a task runs, except when `casesFromRun: true` discovers cases from a test file.
- A save takes `target: "config"` with object `next` and `loaded` values, or `target: "cases"` with arrays of row objects.

## Lifecycle of an action

| Action | Server deadline at action start |
| ------ | ------------------------------- |
| `load` | 60 seconds by default           |
| `run`  | 10 minutes                      |
| `save` | 60 seconds by default           |

`actionTimeoutMs` sets the load and save deadline. At a deadline or on Stop, the server asks the child to abort.

- A later `{"action":"abort"}` line or stdin EOF aborts a run.
- Before any events, a run may announce its resolved limit as `{"type":"timeout","ms":600000}`, with a positive integer at most 2147483647.
- An announcement replaces it with `min(ms + 5000, 2147483647)` milliseconds from the announcement; the first `RunStarted` after it re-arms that deadline.
- Later events do not extend the deadline.
- A timeout for a non-run action, a duplicate timeout or one after an event is rejected.
- The child writes zero or more event lines, then exactly one result line.
- Event payloads follow the event schema.
- A successful result holds a load value, a run id and file, or `{ "saved": true }`; a failed result holds an error name and message.
- Load results include scorer names and versions.
- The server checks the value against the requested action.
- The child redirects user stdout to stderr.

A stdout line is a protocol line only when it is a JSON object whose `type` is `"timeout"`, `"event"` or `"result"`.

- Other stdout lines are program output: the server retains them with stderr, including output from a loader that runs before the child redirects stdout.
- The supervisor requires exact key sets on every envelope and on an error result's `error` object.
- It requires object event payloads, but trusts the child to emit event-schema contents; the server validates result values for the requested action.
- A tagged line that fails these checks is an error, as are a duplicate result and a missing result.
- A stdout line over 2 MiB is an error.
- More than 10,000 events, or more than 16 MiB of event lines in all, is an error too.
- The server retains at most 64 KiB of combined output, including the start and end when output was omitted.

A save succeeds if the child returns a valid `{ "saved": true }` result, exits 0 and has no protocol problem, even when Stop or the deadline raced with its completion. Without this acknowledgment, interruption does not prove the save rolled back. Reload to check the saved state before retrying. If only the reload after an acknowledged save is interrupted, the save has already succeeded.

An action ends on child exit, after a short drain of buffered output, not when inherited pipes close.

- On POSIX the supervisor kills the remaining process group on exit.
- After a test runner records `RunCompleted`, the child allows one second for teardown, then forcibly stops a lingering runner and keeps the validated run.
- On POSIX this cleanup uses `SIGKILL`, so a runner's `SIGTERM` handler cannot turn cleanup into a normal exit failure.
- Only termination caused by Studio cleanup is ignored: the runner's own exit code still applies when an inherited pipe delays close.
- A run with no case in `pass` or `fail` cannot enable Save or complete a comparison.

After the test runner closes, the child drains its event file one last time. Only complete JSON Lines records are forwarded; a final line without its newline makes the run invalid.

A test-file runner exit code of 1 is accepted only when a recorded case or check failed or errored, a skipped check's reason starts with `partial: `, or the run stopped by `tokenBudget`, `maxErrors` or `runTimeout`.

- An `xpass` is a pass with a warning, not a failure, and cannot explain a nonzero exit.
- Other nonzero or missing exit codes are errors.
- `fixtures/studio-protocol/runner-exits.json` pins this mapping without a limit stop.

## Editor forms

Editor posts identify JSON controls independently of the latest parsed values. Until the controls are replaced, repeated Draft, Run and Save posts use that format, even when JSON becomes a string, number or boolean.

Case-id controls preserve accepted line breaks. If a browser changes only textarea line endings, the server retains the original id, including CRLF.

The editor uses a marked JSON string control for a string containing `U+0000`, including a case ID.

- Form size checks count the escaped text and its marker.
- Reset decodes a posted ID before matching it against the saved rows.
- When the editor shows a rejected submission, a posted text value stays a string.
- If it contains `U+0000`, the editor escapes that text and adds the JSON marker together.

The editor parses each submitted form once.

- For an ordinary field, the first value wins; selection keeps all submitted case indices in order, and a duplicate version is stale.
- A checked box is present; an unmarked number needs finite text.
- Blank JSON `expected` and `tags` fields mean absent, but blank text remains the empty string.
- Size checks count URL-encoded field values, normalized textarea line endings, JSON markers and the full selection.

## Load, saved runs and Save

Load keeps an unchanged snapshot of `config.load()` for the editor, saved-side requests and the config save precondition. It gives `runOptions` and `eval` a separate working copy to discover run settings.

Load resolves the saved config's run labels, including `studio: "true"`.

- The test runner must record the same string map as the draft, and saved-run reuse requires the same string map as the saved settings.
- Key order does not matter and lone surrogate strings are compared as written.
- An absent or malformed map is not evidence.
- The fresh load before reuse rechecks the saved labels; draft-side labels can differ.
- If load cannot resolve run options, it omits label identity and cannot authorize reuse; the run action reports the options error.
- Studio captures each supported own `runOptions` field once before validation, including non-enumerable fields.
- Inherited fields do not set run options.

A saved run must still exist and be complete when Studio reads its trial details. If the run is missing or incomplete at that read, Studio runs the saved side again. Malformed optional trial details alone do not prevent reuse.

In the workspace, `null` optional case fields have the same meaning as absent fields. Only a test file waiting to discover its cases can have an empty workspace dataset.

The config recorded by a completed run must match the config requested for that side before the run can authorize Save or a comparison.

- Compare the canonical JSON values, independent of object key order.
- Save requires the current version of every changed or new editable row to have a counted trial in the completed draft run.
- An unchanged row need not run to save config assessed on a subset.
- Explicitly removed rows need no trial.

Read-only discovered rows carry `inputHashes` separately from display attachments: each case id maps to its observed first-input hash, or `null` when no task input was observed. Subsequent `casesFromRun` selections match that identity, not the attachment's possibly mutated input. Editable caller-supplied rows cannot supply `inputHashes`.

## Page display

A pending trial display ends on `CaseCompleted`, `RunCompleted` or a terminal run state. A skipped attempt shows the case reason without inventing a `TrialCompleted` event or score; an active attempt remains running.

The page can show a bound for the selected cases if run with the loaded saved settings: selected cases × (form trials + saved error retries).

- A prior run does not predict the policy of a test file.
- The page gives no draft or combined bound before the draft policy is resolved.
- Trial attempts are not provider calls.

## Fixtures

`fixtures/studio-protocol/requests.json` gives the text of each valid request line and the exact `TypeError` message for each invalid line.

- Both the schema and `parseRequest` check the request shape; invalid JSON is refused before schema validation.
- `fixtures/studio-protocol/stdout.json` gives program-output lines and malformed tagged lines for a supervisor to check.
- `fixtures/studio-protocol/results.json` pins the result value for each action: valid and invalid load, run and save values for the schema and for the server-side action-result validators.
