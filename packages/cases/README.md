# @trialkit/cases

Read trialkit eval cases from YAML or TOML files, write drafts, and turn trace exports into cases. Case-file readers are synchronous, so a runner test can declare cases without top-level `await`.

## Install

Install the reader and the parser that its subpath uses:

```sh
npm install --save-dev @trialkit/cases @trialkit/core yaml
npm install --save-dev @trialkit/cases @trialkit/core smol-toml
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. `@trialkit/core` is a peer; `yaml` `^2.8.3` and `smol-toml` `^1.9.0` are optional peers. Your installed parser is used. `readYamlCases` names `npm i yaml` when YAML is absent; `readTomlCases` names `npm i smol-toml` when TOML is absent.

Case files allow at most 64 nested arrays and mappings. The top-level mapping is level 1.

## YAML

```ts
import { readYamlCases } from '@trialkit/cases/yaml';

const cases = readYamlCases('evals/cases.yaml');
```

A YAML file has exactly one `cases` key. Its value is an array of the same `id`, `input`, `expected`, `tags`, `metadata`, `skip`, and `xfail` case fields that [`@trialkit/core`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md) accepts. YAML uses the 1.2 core schema. Aliases, bare timestamps, tags, binary values, sets, non-string keys, non-finite numbers, duplicate keys, and multiple documents fail.

`skip` and `xfail` take a non-empty reason string, not a boolean. `no`, `off` and `N` are strings in YAML 1.2, so `skip: no` skips the case with the reason `no`; `skip: false` is refused.

Only `%YAML 1.2` is accepted. A plain scalar with a `YYYY-M-D` date prefix followed by its end, `T`, `t` or a space is a bare timestamp; quote it to keep text. LF and CRLF read as LF; lone CR, raw tabs, raw control characters (including DEL/C1), U+2028/U+2029 and U+FFFE/U+FFFF fail. Use quoted escapes for those characters. Paired `\u` surrogate escapes read as one Unicode character.

Use [`cases.schema.json`](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json) with YAML Language Server:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/lzehrung/trialkit/main/spec/schemas/cases.schema.json
cases:
  - id: refund
    input: |-
      The customer was charged twice.
      Find the duplicate invoice and refund it.
    expected: billing
```

### Another YAML file

```ts
import { readYamlMapping } from '@trialkit/cases/yaml';

const settings = readYamlMapping('evals/settings.yaml');
```

`readYamlMapping(path)` reads a YAML file whose root is a mapping, by the rules above, and returns plain data. It does not require a `cases` key or apply case rules. A root that is not a mapping, and an empty file, fail with `<path>:1: the document must be a mapping`. It needs the `yaml` peer. [`readTemplate`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#template-files) and [`readPrompt`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#replace-the-prompt) of `@trialkit/judge/yaml` use it.

Both YAML readers accept at most one initial UTF-8 BOM. They reject a second at line 1, before checking the directive. A BOM before a later directive is invalid; U+FEFF inside quoted text remains data. Lone-surrogate values and keys fail at the scalar's line. Duplicate keys take precedence over alias or tag errors.

Leading blank lines in block scalars use one scanner pass, including documents with many such blocks. Literal content and its indentation are preserved.

## TOML

```ts
import { readTomlCases } from '@trialkit/cases/toml';

const cases = readTomlCases('evals/cases.toml');
```

TOML 1.0 uses `[[cases]]` tables and supports multi-line strings; CRLF reads as LF. TOML 1.1 escapes, newlines or trailing commas in inline tables, and times without seconds are refused. It has the same case fields and JSON-value rules as YAML. Date and time values, non-finite numbers, and integers that are not exactly representable as an ECMAScript double fail. Taplo can use the same [`cases.schema.json`](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json).

An unreadable file throws an `Error` with the operating-system error as its `cause`. Invalid content throws `TypeError` instead.

## Write a draft

```ts
import { writeCases } from '@trialkit/cases/write';

await writeCases('draft.yaml', result.rows); // rows from generateCases in @trialkit/judge/generate
```

`writeCases(path, rows)` makes a file for a person to review, for example the rows of [`generateCases`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#generate-cases). The extension chooses the format: `.yaml` and `.yml` write one `cases` array (the optional `yaml` peer is required), and `.jsonl` writes the canonical JSON of each row on its own line, ended by LF.

- The writer validates the rows and the values it will emit before creating a draft. A problem names `writeCases rows: row <n>`. A YAML draft must fit in 64 levels. Metadata must be flat; the writer never calls a metadata `toJSON` method. It retains `input: null` and omits null optional fields, empty `tags` and empty `metadata` before converting input and expected. An `expected` hook can still produce `expected: null` in the draft.
- The directory must exist. The writer creates a new file and never changes an existing one. For cleanup on failure, see the [draft-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/generated-cases.md).
- YAML has no alias and no folded line. Text with several lines is a block, unless it starts with a space or a line break: a block of it would need an indentation indicator, which readers do not agree on, so it is double-quoted. A scalar that a reader could take for another type (a date, a number, `yes`) is double-quoted, and so is text with control characters.
- Numbers follow ECMAScript doubles. A whole number that is no safe integer (2^53 or more) is written in exponent notation, for example `1.152921504606847e+18` for 2^60, because the readers refuse an integer that is not exactly a double. The Python writer keeps an integer that a double holds exactly, so the text of a number can differ between the two drafts. Both readers recover the same numeric value.
- `readYamlCases` and `readCases` read the file back. Review and edit it, then copy the approved rows into your dataset.

## Cases from traces

```ts
import { readTraces, casesFromTraces, writeTraceEvidence } from '@trialkit/cases/traces';
import { writeCases } from '@trialkit/cases/write';

const found = await readTraces(['otel/']);
const draft = await casesFromTraces(found.traces, { redact: null, where: { error: true } });
if (draft.cases.length > 0) {
  await writeCases('draft.jsonl', draft.cases);
  await writeTraceEvidence('draft.evidence.jsonl', draft.evidence);
}
```

Review `found.problems` before using the draft. `readTraces(paths)` reads OTLP/JSON, Phoenix OTLP pages and Langfuse Observations rows from files and recursive `.jsonl` folders. It groups spans across files, reports malformed lines and traces, and refuses more than 128 MiB of input. Trace spans use core's `spansOf` converter.

Within a page or OTLP document, a malformed observation, resource, scope or span does not discard valid sibling traces. A malformed span with a known trace ID invalidates that trace. An invalid name or reversed time interval points to the first bad record's file and line in JSON Lines, or line 1 in a whole `.json` document. A trace with two roots is reported at its first source file without a line. Surviving traces keep source order.

In OTLP/JSON, null scope `spans` and null `values` in AnyValue arrays and key-value lists mean empty collections. Other non-array values are invalid.

OTLP span timestamps are read as exact integer nanoseconds. JSON number forms with a zero fractional part or exponent preserve the same precision as plain integers.

An AnyValue `intValue` must be a signed 64-bit integer. Exponent notation and zero fractional parts are accepted on strings and JSON numbers; use `doubleValue` for fractions.

For a JSON Lines draft, the redacted input permits up to 498 container levels and the evidence output 499. YAML has its own 64-level file limit. Span values must be canonical JSON too; invalid Unicode is refused as `redact.spans` misuse before either file is written.

Return provenance and evidence as own data fields. If reading the returned evidence throws, the diagnostic omits the original exception and the rejected value.

JSON MIME detection trims only HTTP space and tab, not U+FEFF or U+0085. Langfuse timestamp offsets need hours 00–23 and minutes 00–59; an invalid offset is a trace problem.

Folder discovery ignores pipes and links to them. A folder with a candidate it shares with another path is not empty; duplicate paths to one file are read once.

A path that ends in `.json` is read as one JSON document (an object, or an array of rows); every other file is read as JSON Lines. A folder gives its `.jsonl` files only, and a folder that has none is a problem (`no .jsonl file in <folder>`): pass `.json` exports as files. `found.problems` holds `TraceProblem` values with `file`, `reason`, and, when known, `line` and `traceId`. A malformed span can have both. A path that does not exist throws the file system error (`ENOENT`). A trace that starts in the year 10000 or later is a problem.

Each `Trace` has `traceId`, `rootSpanId`, `start`, `startUnixNano`, `file`, `resource`, `scores`, `spans` and `recordOrder`. Core spans are parent-first; `recordOrder` gives their IDs in source order. The file is a base name, and the start is UTC.

`redact` is required. Its `TraceContent` has `input`, optional `output`, `spans`, `scores`, `traceId`, `spanId`, `start`, `file` and optional `service`. Return those fields with production data removed: redact the provenance and score names as well as the input, output and spans. You may omit `service` or remove score entries, but the other provenance fields must be nonblank strings and `file` must remain a base name. Pass `null` only when retaining the data is intentional. A thrown or invalid redactor produces no result. Validation errors name the field and received type, not its value or a score key. The example opts out; do not commit its output without review.

Each returned input and output is a JSON snapshot. Reusing or changing a redactor's buffer cannot change an earlier case or its evidence; the stored input is the value hashed for its ID.

TypeScript redactors can return a promise or a compatible thenable. The synchronous Python API instead requires a plain callback and rejects async redactors before selecting traces, including an empty selection.

For example, `redact: (content) => ({ ...content, scores: {} })` drops scores; redact the other fields too.

- `where` defaults to all traces. Its `error`, `attributes` and `scoreBelow` clauses all must match. `scoreBelow` requires a present, finite score strictly below its threshold, including for hand-built traces. Scores come from `gen_ai.evaluation.result` events, not Langfuse's separate scores export.
- By default, use the first `input.value` and `output.value` in record order. Either picker also accepts an attribute name or a function. `null` is a value; a function returns `undefined` for absence. Missing input skips the trace and records its original ID in `skipped`; missing output omits the evidence field.
- `existing` defaults to no cases. A duplicate generated ID or canonical input is discarded once, with no evidence, so the new cases can be appended to `existing`. `limit` defaults to 50 cases, newest first. The result holds `cases`, `evidence`, `matched`, `discarded`, `skipped`, and `stoppedBy: 'limit'` only if the limit excluded a new case.

Case IDs hash the redacted input. Flat `trace.*` metadata records its source; the output and redacted spans are evidence, not `expected`. `writeTraceEvidence(path, evidence)` writes canonical JSON Lines to a new file and never overwrites it. The [trace contract](https://github.com/lzehrung/trialkit/blob/main/spec/traces.md) defines formats and limits.

## Reference

| Export                                                             | Behavior                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readYamlCases(path)` from `@trialkit/cases/yaml`                  | Synchronously reads one UTF-8 YAML file and returns ordered `EvalCase<unknown, unknown>[]`. It reports a parser or case problem as `TypeError` with path, source line when available, and reason.                                                                    |
| `readYamlMapping(path)` from `@trialkit/cases/yaml`                | Synchronously reads one UTF-8 YAML file whose root is a mapping and returns it as plain data, `Record<string, unknown>`, by the YAML rules of the case files. It reports a problem as `TypeError` with path, source line, and reason.                                |
| `readTomlCases(path)` from `@trialkit/cases/toml`                  | Synchronously reads one UTF-8 TOML file and returns ordered `EvalCase<unknown, unknown>[]`. It reports a parser problem as `TypeError` with path, source line, and reason. A TOML parser gives no line for a case, so it names the row: `<path>: row <n>: <reason>`. |
| `writeCases(path, rows)` from `@trialkit/cases/write`              | Asynchronously writes `rows` to a new `.yaml`, `.yml` or `.jsonl` file. It refuses an existing file, and an invalid row or a missing parser leaves no file. See [Write a draft](#write-a-draft).                                                                     |
| `readTraces(paths)` from `@trialkit/cases/traces`                  | Reads trace exports and returns valid traces and problems.                                                                                                                                                                                                           |
| `casesFromTraces(traces, options)` from `@trialkit/cases/traces`   | Selects and redacts traces into cases and evidence.                                                                                                                                                                                                                  |
| `writeTraceEvidence(path, evidence)` from `@trialkit/cases/traces` | Writes canonical evidence lines exclusively.                                                                                                                                                                                                                         |

The case readers accept optional input and expected type parameters, for example `readYamlCases<Ticket, string>(path)`. These state the caller's trust in the file; they do not validate its values against those types.

The shared [`read-case-files` corpus](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/read-case-files/) pins both readers, and the shared [`write-cases` fixture](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/write-cases/) pins both writers.
