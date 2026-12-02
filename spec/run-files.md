# Run files

The JSON Lines files that a reporter writes, and the readers that take them back: `readRuns` in TypeScript and `read_runs` in Python.

For a generated filename, the eval-name slug keeps letters and numbers of any script plus `_`, `.` and `-`, and replaces other runs of characters with `-`. The slug stops at a whole character within 200 UTF-8 bytes. Python also stops at 100 characters, so long ASCII slugs need not match TypeScript. The run id and extension follow the slug. `fixtures/run-file-slugs.json` pins both limits.

File reporters finish each UTF-8 event line before starting the next one. A short byte write is continued; a later write failure disables and closes that run's file and is reported as a reporter error.

After the reporter's drain deadline, JSON Lines does not dispatch queued lines or remaining chunks. An issued open, write or flush may finish; its owner then closes that run's file. An open that completes after abandonment does not start a write. The reporter does not roll back a terminal line already written. Readers can report `complete` even without a final newline if the terminal record is valid. A write error takes precedence over a subsequent close error.

The reader's `check` callback is synchronous. Async functions fail when the reader is created. TypeScript observes and refuses returned promises and thenables. Python refuses returned awaitables under the [disposal rule](scenarios.md#guards-late-work-and-late-reporters). An awaitable cannot be a problem reason.

Directory discovery ignores nonregular entries, including named pipes and links to them. A target that cannot be inspected, including a broken link, remains a candidate so the reader reports its file problem instead of silently losing it.

The directory contributions are counted before deduplication. A directory with a JSON Lines candidate is not empty merely because another path also reaches that file.

Files sort in UTF-16 path order and the reader reads each real path once.

An explicitly named path with `..` must first be traversable as supplied. For example, POSIX rejects a path through a regular file, even if collapsing `..` would reach a valid file. Report directory children relative to the traversed parent and explicit files under their traversed location. Other aliases keep their original spelling.

The JavaScript file reporter works in Node.js, Bun and Deno without a global Node `Buffer`. UTF-8 short-write offsets count bytes, not string characters.

## The corpus of odd files

`fixtures/read-runs/expected.json` lists the runs and problems that both readers must produce for each corpus file. The readers validate the envelope (`type`, `runId`, `schemaVersion`) and required-field presence for known types, not payload types. Future types are kept. In both languages, `check` can reject a non-attachment event after these checks.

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
- The files of a folder are the `.jsonl` files at any depth: a file, and a symlink to a file. Directory symlinks and Windows directory junctions found inside the folder are not entered. A symlink that leads nowhere is a file that cannot be read (`cannot read the file (<message>)`, where the message is the text of the operating system, so no fixture pins it).
- The files come in the order of their paths by UTF-16 code units. A language that sorts strings by code point must sort with a UTF-16 key: U+1F600 is `U+D83D U+DE00`, so it comes before U+FF01. The block `order` of `expected.json` lists the files of the corpus in this order, and `unicode-order-😀.jsonl` and `unicode-order-！.jsonl` are in the corpus for it.
- A file that two paths reach (a path that is named twice, a symlink and its target, two links to one file) is read once, under the first of its paths in that order. The later paths with the same real path are left out, without a problem. This rule also decides which of two files that hold one run gives the run. A repository cannot hold a symlink on every platform, so `read-folders.json` describes the folders that a test makes (see [Folders that a reader reads](#folders-that-a-reader-reads)).
- `FileRuns.status` is optional (`None` in Python). `unreadable` means reading failed; `empty` means the file has no nonblank lines; `unusable` means a nonempty file yielded no run because its content was rejected. It is absent for a usable file, including a duplicate-only file. Status is determined before cross-file deduplication. [read-status.json](fixtures/read-status.json) pins it.

## Folders that a reader reads

`fixtures/read-folders.json` has `description` and `cases`. A test makes a new folder for each case, reads it with `readRuns` or `read_runs`, and compares what the reader yields with `expected`. A case has these fields:

- `why`: what the case pins.
- `files`: a path in the folder (with `/` as separator) for each key, and a run id for each value. The file holds the run of `read-runs/clean.jsonl`, with that run id in place of the one of the file.
- `links`: optional. A symlink for each key, and the path in the folder that it points to for each value. The empty string is the folder itself. A test leaves out a case that has `links` where it cannot make a symlink (Windows asks for a privilege).
- `paths`: the paths to read, as paths in the folder. The empty string is the folder itself.
- `expected`: the files that the reader yields, in order. Each has `file` (a path in the folder), `runs` (the run ids) and `problems`. A problem is `{ "reason": ... }`, or `{ "reasonStartsWith": ... }` when the rest of the text comes from the operating system. `{file:NAME}` in a `reason` stands for the path of the file `NAME` in the folder, as the reader gives it.
- `windowsExpected`: optional replacement for `expected` when Windows resolves `..` before following a link.
- `posixError`: the operating-system error for an untraversable path on POSIX instead of `expected`. Windows uses `expected` when it accepts the path.

The TypeScript and Python tests make these folders because repository symlinks are not portable.

## Fixtures

- `python-run.jsonl`: a run that the Python implementation wrote with `jsonl_file`, without stack traces. The TypeScript test `scenarios.test.ts` reads it with `readRuns` and checks each line against the schema. The Python test `test_read.py` reads it with `read_runs` and expects no problem. A Python test writes the run again and compares it, except for the run id, the times and the durations.
- `read-runs/ts-run.jsonl`: a run that the TypeScript implementation wrote with `jsonlFile`, before the first publish (library version `0.0.0`). It is a file of the corpus: `expected.json` lists its events, and both readers read it. The TypeScript test `scenarios.test.ts` also checks each line against the schema. No test writes the run again.
