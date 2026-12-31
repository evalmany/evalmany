# Run files

The JSON Lines files that a reporter writes, and the readers that take them back: `readRuns` in TypeScript and `read_runs` in Python.

Set [`redact`](redaction.md) to replace private evidence before it reaches any reporter. The dataset, case input and config hashes still identify the original values.

For a generated filename, the eval-name slug keeps letters and numbers of any script plus `_`, `.` and `-`, and replaces other runs of characters with `-`.

- The slug stops at a whole character within 200 UTF-8 bytes.
- Python also stops at 100 characters, so long ASCII slugs need not match TypeScript.
- The run id and extension follow the slug.
- `fixtures/run-file-slugs.json` pins both limits.

File reporters finish each UTF-8 event line before starting the next one. A short byte write is continued; a later write failure disables and closes that run's file and is reported as a reporter error.

After the reporter's drain deadline, JSON Lines does not dispatch queued lines or remaining chunks. An issued open, write or flush may finish; its owner then closes that run's file. An open that completes after abandonment does not start a write. The reporter does not roll back a terminal line already written. Readers can report `complete` even without a final newline if the terminal record is valid. A write error takes precedence over a subsequent close error.

`RunCompleted.openCaseIds`, when present, lists the cases with a recorded `CaseStarted` but no `CaseCompleted` when `finish()` closed the run.

- Core omits the field when there are no such cases.
- Already published trial evidence stays in the file, but the open cases do not enter the summary case counts.
- `finish()` neither waits for those trials nor admits later work events.

`RunStarted.form` is `definition` when the eval passes the task output to its scorers, and `test` when a test body calls the task and scorers. Older run files may omit it. The field is not part of case or dataset identity.

`RunStarted.sample`, when present, records `{cases, seed, total, ids}` from the [case sampling rule](sampling.md).

- `total` equals `dataset.size`.
- `ids` lists the selected case ids in dataset order and contains exactly the smaller of `cases` and `total` distinct non-empty strings.
- The dataset size and hash still identify the full dataset.
- `ids` is a plan, not evidence that every selected case ran.
- Sampled-out cases have no events.
- Without the option, `RunStarted` omits `sample`.

When a case with tags completes without `CaseStarted`, `CaseCompleted.tags`
records its tags for reports and comparisons, with or without sampling. A reader
uses completion tags when it has no `CaseStarted` tags. Older run files may omit
completion tags.

`CaseCompleted.test`, when present, identifies the original runner test: `runner` (`vitest`, `jest`, `node-test`, or `pytest`), `file` (relative to the runner's working directory or pytest root), and `name` (the full runner name in Jest and Vitest, the pytest node id, or the leaf test name in node:test).

- For node:test, `ancestors` lists the suite names outermost first.
- The adapter omits the target if its runner exposes only a flattened name that it cannot split reliably.
- Jest records `exact: true` only when no case-only name or unrelated test would match its filter.
- `selectorMatches`, when present, counts the tests with the same selector in the recorded file, including the test that produced the result.
- Programmatic runs and older files may omit these fields.
- They are not part of case or dataset identity.

`attachmentNamesForCase` / `attachment_names_for_case` selects attachment headers for one
nonempty case id, without retaining the attachment values. Attachments explicitly requested
by name still retain their values. This option does not change file problems.
Both readers reject empty strings and non-string values in this option. Python accepts `None`
as omitted; TypeScript omits it with `undefined`, not `null`.

The reader's `check` callback is synchronous.

- Async functions fail when the reader is created.
- TypeScript observes and refuses returned promises and thenables.
- Python refuses returned awaitables under the [disposal rule](scenarios.md#guards-late-work-and-late-reporters).
- A result other than a reason string or no reason is a `TypeError` of misuse, not a problem line. No reason is `undefined` or `null` in TypeScript and `None` in Python. `false` is misuse.
- An awaitable cannot be a problem reason.

Path selection follows [Folders that a reader reads](#folders-that-a-reader-reads).

The JavaScript file reporter works in Node.js, Bun and Deno without a global Node `Buffer`. UTF-8 short-write offsets count bytes, not string characters.

## Event times

The `time` of an event is an RFC 3339 date-time with an explicit zone:

```text
YYYY-MM-DD ("T" | "t") HH:MM:SS ["." digit+] ("Z" | "z" | ("+" | "-") HH:MM)
```

- The digits are ASCII digits `0-9`.
- The date is a real date of the proleptic Gregorian calendar, years `0000` to `9999`.
- The hour is 00 to 23, the minute and the second 00 to 59 (no `24:00:00`, no leap second), the offset hour 00 to 23 and the offset minute 00 to 59.
- Seconds and a zone are required. A date without a time, a time without a zone and a zone without a colon (`+0530`) are not times.
- The fraction has any number of digits. A reader keeps the first three, so a time has whole milliseconds.
- The value is the instant in UTC, in milliseconds since the epoch. `-00:00` is `Z`. The instant must fall in the years `0000` to `9999` of UTC, so `9999-12-31T23:59:59-23:59` is not a time.

Core writes `YYYY-MM-DDTHH:MM:SS.mmmZ`. One parser in each language reads the other forms: `parseTime` in `@evalmany/core/internal` and `parse_time` in `evalmany.core.internal`. It returns `undefined` or `None` for text that is not a time. The command line (event `time`, `--since`), the MLflow upload and the OpenTelemetry reporter use it, and no package keeps its own parser. [times.json](fixtures/times.json) pins the rule: each row has the text and its milliseconds, or `null`.

## The corpus of odd files

`fixtures/read-runs/expected.json` lists the runs and problems that both readers must produce for each corpus file.

- The readers validate the envelope (`type`, `runId`, `schemaVersion`) and required-field presence for known types, not payload types.
- Future types are kept.
- In both languages, `check` may reject a selected non-attachment event after these validations.

### What the corpus pins

- A line ends with `\n`, `\r\n` or `\r`. U+2028, U+2029 and U+0085 do not end a line: JSON allows them in a string.
- A line is blank when it holds only spaces and tabs. A non-blank line must pass JSON parsing and the reader's event checks; a line containing only a no-break space or a byte order mark after the file start is a problem.
- A byte order mark at the start of the file is not part of the first line. A byte that is not UTF-8 becomes U+FFFD.
- `AttachmentAdded` events are excluded from `events`. The `attachments` option names those to return in file order, only while their run has started and not completed. The reader validates the envelope and matches a string `name`, but does not check the other attachment fields. With or without this option, it returns the same runs and problems.
- The optional `runIds` / `run_ids` list selects runs by id. It defaults to all runs; an empty list selects none. Each id is a non-empty string; another option value raises `TypeError` when called. After parsing JSON, the reader silently omits a line whose non-empty string `runId` is not selected, including its attachments, before checking the event fields. It still reports invalid JSON and lines without a usable run id. Selected runs keep the normal event, attachment, duplicate and problem rules.
- The JSON must be valid: `NaN` and `Infinity` are not.
- A run is kept only if its first event is `RunStarted`. An event after `RunCompleted`, a later `RunStarted`, or a run found in a later file is reported as a problem and omitted.
- `complete` means the run has the `RunCompleted` tag; it does not certify the summary. `raw-payload.jsonl` is complete: its future event, numeric summary and selected attachment with a string trial number are retained as raw payloads.
- A line nests arrays and objects at most 500 levels deep, and the event itself is the first level. A line with more levels is a problem, with the reason `invalid JSON: nested deeper than 500 levels`. It is a problem also for an `AttachmentAdded` line, and for a line that is not valid JSON but opens more than 500 levels. The parser does not decide this, and a bracket or a brace in a string is no level. See [Values that are not JSON](values.md#values-that-are-not-json).
- A number is a double, as `JSON.parse` reads it. An integer literal that no double holds is `Infinity` (or `-Infinity`), also when it has more than 4300 digits, which the `int` conversion of Python refuses. `huge-integer.jsonl` has such integers in a field of an event (the event is kept) and in `schemaVersion` (`schemaVersion Infinity is not supported`). A literal such as `1e400` reads the same way.
- `FileRuns.status` is optional (`None` in Python). `unreadable` means reading failed; `empty` means the file has no nonblank lines; `unusable` means a nonempty file yielded no run because its content was rejected. It is absent for a usable file, including a duplicate-only file. Status is determined before cross-file deduplication. [read-status.json](fixtures/read-status.json) pins it.
- `FileRuns.unreadTail` (`unread_tail` in Python) is the first invalid JSON or unsupported schema problem after the last accepted `RunCompleted` in that file. A completion counts only when the reader also kept that run's `RunStarted`. The tail has the same reason and line number as the problem in `problems`. The reader determines it before cross-file deduplication, and omits it (`None` in Python) if there is no such problem. If the file has no accepted completion, this check covers the whole file.

These are the core reader's checks. The CLI projects the raw records into report and comparison evidence. For example, core can retain a malformed `RunStarted.sample` as raw data; the CLI report then skips that run, and the comparison reader refuses it. See [CLI history validation](cli.md#history-validation).

## Folders that a reader reads

Discover `.jsonl` files at any depth under a named folder.

- Include links to files but do not enter directory symlinks or Windows junctions found inside it.
- Ignore nonregular targets such as named pipes, including links to them.
- A target that cannot be inspected, including a broken link, remains a candidate so the reader reports its file problem.
- Count each directory's candidates before deduplication.

Sort candidate paths in UTF-16 code-unit order.

- For example, U+1F600 sorts as `U+D83D U+DE00`, before U+FF01.
- The corpus's `order` and `unicode-order-*.jsonl` files pin the order.
- Read each **resolved path** once, under its first spelling in that order.
- Skip later spellings of the same resolved path without a problem.

Two hard links can have distinct resolved paths. Read both; if they contain the same run, the first yields it and the later reports a duplicate run. This discovery rule is separate from the CLI's [output-alias check](cli.md#output-paths), which refuses a destination hard linked to an input.

An explicitly named path with `..` must first be traversable as supplied.

- POSIX rejects a path through a regular file even if collapsing `..` would reach a readable file.
- Report directory children relative to the traversed parent and an explicit file under its traversed location.
- Other aliases keep their original spelling.

`fixtures/read-folders.json` has `description` and `cases`. A test makes a new folder for each case, reads it with `readRuns` or `read_runs`, and compares what the reader yields with `expected`. A case has these fields:

- `why`: what the case pins.
- `files`: a path in the folder (with `/` as separator) for each key, and a run id for each value. The file holds the run of `read-runs/clean.jsonl`, with that run id in place of the one of the file.
- `links`: optional. A symlink name for each key, and its target path for each value. The empty string is the folder itself.
- `hardLinks`: optional. A hard-link name for each key, and an existing file path in `files` for each value. Both names are on the same volume.
- `paths`: the paths to read, as paths in the folder. The empty string is the folder itself.
- `expected`: the files that the reader yields, in order. Each has `file` (a path in the folder), `runs` (the run ids) and `problems`. A problem is `{ "reason": ... }`, or `{ "reasonStartsWith": ... }` when the rest of the text comes from the operating system. `{file:NAME}` in a `reason` stands for the path of the file `NAME` in the folder, as the reader gives it.
- `windowsExpected`: optional replacement for `expected` when Windows resolves `..` before following a link.
- `posixError`: the operating-system error for an untraversable path on POSIX instead of `expected`. Windows uses `expected` when it accepts the path.

The tests create both kinds of link. If the host cannot create one, local tests announce the skip and CI fails.

## Fixtures

- `python-run.jsonl`: a run that the Python implementation wrote with `jsonl_file`, without stack traces. The TypeScript test `scenarios.test.ts` reads it with `readRuns` and checks each line against the schema. The Python test `test_read.py` reads it with `read_runs` and expects no problem. A Python test writes the run again and compares it, except for the run id, the times and the durations.
- `read-runs/ts-run.jsonl`: a run that the TypeScript implementation wrote with `jsonlFile`, before the first publish (library version `0.0.0`). It is a file of the corpus: `expected.json` lists its events, and both readers read it. The TypeScript test `scenarios.test.ts` also checks each line against the schema. No test writes the run again.
