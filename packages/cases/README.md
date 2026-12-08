# @trialkit/cases

Read trialkit eval cases from YAML or TOML files, write drafts, and turn trace exports into cases. Case-file readers are synchronous, so a runner test can declare cases without top-level `await`.

## Install

Install the reader and the parser that its subpath uses (`yaml` to read YAML or write `.yaml`/`.yml` drafts, `smol-toml` for TOML; `.jsonl` drafts need neither):

```sh
npm install --save-dev @trialkit/cases @trialkit/core yaml
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. `@trialkit/core` is a peer; `yaml` `^2.8.3` and `smol-toml` `^1.9.0` are optional peers. Case files allow at most 64 nested arrays and mappings (top-level mapping is level 1).

| Feature           | Subpath                  | Main exports                                          | Section                                 |
| ----------------- | ------------------------ | ----------------------------------------------------- | --------------------------------------- |
| Read YAML         | `@trialkit/cases/yaml`   | `readYamlCases`, `readYamlMapping`                    | [YAML](#yaml)                           |
| Read TOML         | `@trialkit/cases/toml`   | `readTomlCases`                                       | [TOML](#toml)                           |
| Write drafts      | `@trialkit/cases/write`  | `writeCases`, `requireCaseWriter`                     | [Write a draft](#write-a-draft)         |
| Cases from traces | `@trialkit/cases/traces` | `readTraces`, `casesFromTraces`, `writeTraceEvidence` | [Cases from traces](#cases-from-traces) |

- `readYamlCases` names `npm i yaml` when `yaml` is missing; `readTomlCases` names `npm i smol-toml` when `smol-toml` is missing.

## YAML

```ts
import { readYamlCases } from '@trialkit/cases/yaml';

const cases = readYamlCases('evals/cases.yaml');
```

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

- **Structure:** Requires one `cases` key holding an array of case objects (`id`, `input`, `expected`, `tags`, `metadata`, `skip`, `xfail`). See [`@trialkit/core`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md).
- **Schema:** Uses YAML 1.2 core schema and accepts only `%YAML 1.2`.
- **Rejected features:** Fails on aliases, bare timestamps, tags, binary values, sets, non-string keys, non-finite numbers, duplicate keys, and multiple documents.
- **Skip & xfail:** Require a non-empty reason string, not a boolean (`skip: no` skips with reason `no`; `skip: false` fails).
- **Bare timestamps:** Any plain scalar starting with `YYYY-M-D` followed by end, `T`, `t`, or space fails. Quote dates to keep text.
- **Line endings & characters:** LF and CRLF read as LF. Lone CR, raw tabs, raw control characters (including DEL/C1), U+2028/U+2029, and U+FFFE/U+FFFF fail (use quoted escapes). Paired `\u` surrogate escapes read as one Unicode character.

### Another YAML file

```ts
import { readYamlMapping } from '@trialkit/cases/yaml';

const settings = readYamlMapping('evals/settings.yaml');
```

- **Mapping root:** Reads a YAML file whose root is a mapping and returns plain data without requiring `cases` or applying case rules.
- **Callers:** Requires the `yaml` peer. Used by [`readTemplate`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#template-files) and [`readPrompt`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#replace-the-prompt) in `@trialkit/judge/yaml`.
- **Root check:** Empty files or non-mapping roots fail with `<path>:1: the document must be a mapping`.
- **BOM & surrogates:** Accepts at most one initial UTF-8 BOM (rejects a second at line 1 before directives, or before a later directive; preserves U+FEFF inside quoted text). Lone-surrogate values and keys fail at the scalar line; duplicate keys take precedence over alias or tag errors.
- **Block scalars:** Leading blank lines use one scanner pass, even across many blocks, and preserve literal content and indentation.

## TOML

```ts
import { readTomlCases } from '@trialkit/cases/toml';

const cases = readTomlCases('evals/cases.toml');
```

- **Format:** TOML 1.0 uses `[[cases]]` tables and supports multi-line strings; CRLF reads as LF. Taplo supports [`cases.schema.json`](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json).
- **Rejected features:** Refuses TOML 1.1 escapes, newlines or trailing commas in inline tables, and times without seconds.
- **Values:** Enforces YAML case-field and JSON-value rules. Fails on date/time values, non-finite numbers, and integers outside exact ECMAScript double precision.
- **Errors:** Unreadable files throw `Error` with the OS error as `cause`. Invalid content throws `TypeError`.

## Write a draft

Pass case rows you wrote or `.rows` from [`generateCases`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#generate-cases).

```ts
import { writeCases } from '@trialkit/cases/write';

await writeCases('draft.yaml', [
  { id: 'refund', input: 'How do I get a refund?', expected: 'billing' },
]);
```

- **Output formats:** Writes rows (such as from [`generateCases`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#generate-cases)) based on file extension: `.yaml`/`.yml` write one `cases` array (requires `yaml` peer); `.jsonl` writes canonical JSON lines ending with LF.
- **Draft rules:** Validates rows (`writeCases rows: row <n>`, YAML max 64 levels, flat metadata without calling `toJSON`), retains `input: null`, omits `null` optional fields and empty `tags`/`metadata` (an `expected` hook can still produce `expected: null`), and writes exclusively to a new file in an existing directory.
- **YAML formatting:** Omits aliases and folded lines. Double-quotes date/number/boolean lookalikes, control characters, and multiline text starting with a space or line break. Integers `>= 2^53` use exponent notation (Python keeps exact ECMAScript-double integers); both readers recover exact values ([draft-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/generated-cases.md)).
- **Next step:** Read the draft back with `readYamlCases` or `readCases`, review and edit it, then copy approved rows into your dataset.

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

### How it works

- `readTraces(paths)` reads OTLP/JSON, Phoenix OTLP pages, and Langfuse Observations rows, grouping spans across files.
- Always check `found.problems` before using drafts. Spans convert via core's `spansOf`.
- Each `Trace` has `traceId`, `rootSpanId`, `start` (UTC), `startUnixNano`, `file` (base name), `resource`, `scores`, `spans` (parent-first), and `recordOrder` (IDs in source order).
- Generated case IDs use `trace-` plus the redacted input hash. Cases get tag `'trace'` and flat `trace.*` provenance metadata.
- Observed outputs and redacted spans go into `evidence` (never `expected`). `writeTraceEvidence(path, evidence)` writes canonical JSON Lines exclusively to a new file without overwriting.
- See the [trace contract](https://github.com/lzehrung/trialkit/blob/main/spec/traces.md).

### Options of `casesFromTraces`

| Option     | Default          | Meaning                                                                                   |
| ---------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `redact`   | Required         | `(content: TraceContent) => TraceContent` (may return a promise), or `null` to keep data. |
| `where`    | All traces       | `TraceWhere`: `error`, `attributes`, `scoreBelow`.                                        |
| `input`    | `'input.value'`  | Span attribute name or `(trace) => unknown` for the case input.                           |
| `output`   | `'output.value'` | Span attribute name or `(trace) => unknown` for the observed output evidence.             |
| `existing` | None             | Cases whose inputs new candidates are checked against.                                    |
| `limit`    | `50`             | Maximum new cases, newest first; a positive safe integer.                                 |

### Filtering and redaction

- **`where` clause:** All specified `error`, `attributes`, and `scoreBelow` clauses must match. `scoreBelow` requires a present, finite score strictly below the threshold (including hand-built traces). Scores come from `gen_ai.evaluation.result` events, not Langfuse's separate scores export.
- **Pickers:** An attribute name takes the first matching span attribute in record order. A function receives the trace and returns its own value; `null` is a value and `undefined` means absent.
- **Missing fields:** Missing input skips the trace and logs its original ID in `skipped`. Missing output omits the evidence field. `skipped` trace IDs are **not** passed through `redact`: scrub them before logging or exporting.
- **Deduplication and limit:** Duplicate generated IDs or canonical inputs are discarded once with no evidence so new cases can append. The result holds `cases`, `evidence`, `matched`, `discarded`, `skipped`, and `stoppedBy: 'limit'` only if the limit excluded a new case.
- **Required `redact`:** Its `TraceContent` holds `input`, optional `output`, `spans`, `scores`, `traceId`, `spanId`, `start`, `file`, and optional `service`. Return those fields with production data removed (including provenance and score names).
- **Provenance rules:** You may omit `service` or remove score entries, but other provenance fields must remain nonblank strings and `file` must remain a base name. Return provenance and evidence as own data fields.
- **Opt-out & example:** Pass `null` only when keeping original data intentionally (do not commit the opt-out example without review). For example, `redact: (content) => ({ ...content, scores: {} })` drops scores; redact the other fields too.
- **Async & errors:** TypeScript redactors accept promises or thenables (Python's synchronous API rejects async redactors before selection, even on empty trace lists). Thrown or invalid redactors produce no result; validation errors name the field and type, never its value or score key. If reading returned evidence throws, diagnostics omit the exception and value.
- **Snapshots:** Each returned input and output is a JSON snapshot. Mutating a redactor buffer cannot affect earlier cases or evidence; the stored input is hashed for its ID.

### Input formats and limits

- **File discovery & cap:** Reads up to 128 MiB across files and recursive `.jsonl` folders. Missing paths throw `ENOENT`. Folders ignore pipes and links to them; shared files read once.
- **Extensions:** `.json` files read as one JSON document (object or row array); all other files read as JSON Lines. Folders read `.jsonl` files only; empty folders report `no .jsonl file in <folder>` (pass `.json` exports as files).
- **Problems:** `found.problems` holds `TraceProblem` objects with `file`, `reason`, and optional `line` and `traceId` (malformed spans can have both).
- **Isolation:** Within a page or OTLP document, malformed observations, resources, scopes, or spans keep valid sibling traces. A malformed span with a known trace ID invalidates that trace. Surviving traces keep source order.
- **Locations:** Invalid names or reversed intervals report the first bad JSONL file/line, or line 1 in `.json`. Two-root traces report at their first file without a line.
- **OTLP/JSON details:** Null scope `spans` and null `values` in AnyValue arrays/key-value lists mean empty collections; other non-arrays fail. Span timestamps read as exact integer nanoseconds (zero fractions and exponents keep precision). AnyValue `intValue` requires a signed 64-bit integer (use `doubleValue` for fractions).
- **Dates & MIME:** JSON MIME detection trims only HTTP space and tab (not U+FEFF or U+0085). Langfuse offsets need hours 00–23 and minutes 00–59; traces that start or end in year 10000+ fail.
- **Container & Unicode limits:** JSONL drafts allow 498 container levels for redacted input and 499 for evidence; YAML caps at 64. Span values must be canonical JSON without invalid Unicode (refused as `redact.spans` misuse before writing).

## Reference

| Export                                                             | Behavior                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readYamlCases(path)` from `@trialkit/cases/yaml`                  | Synchronously reads one UTF-8 YAML file and returns ordered `EvalCase<unknown, unknown>[]`. It reports a parser or case problem as `TypeError` with path, source line when available, and reason.                                                                    |
| `readYamlMapping(path)` from `@trialkit/cases/yaml`                | Synchronously reads one UTF-8 YAML file whose root is a mapping and returns it as plain data, `Record<string, unknown>`, by the YAML rules of the case files. It reports a problem as `TypeError` with path, source line, and reason.                                |
| `readTomlCases(path)` from `@trialkit/cases/toml`                  | Synchronously reads one UTF-8 TOML file and returns ordered `EvalCase<unknown, unknown>[]`. It reports a parser problem as `TypeError` with path, source line, and reason. A TOML parser gives no line for a case, so it names the row: `<path>: row <n>: <reason>`. |
| `writeCases(path, rows)` from `@trialkit/cases/write`              | Asynchronously writes `rows` to a new `.yaml`, `.yml` or `.jsonl` file. It refuses an existing file, and an invalid row or a missing parser leaves no file. See [Write a draft](#write-a-draft).                                                                     |
| `requireCaseWriter(path)` from `@trialkit/cases/write`             | Checks the file extension and loads `yaml` for `.yaml` or `.yml`. Call it before work that needs to save a draft. It does not open the draft or check whether the file exists.                                                                                       |
| `readTraces(paths)` from `@trialkit/cases/traces`                  | Reads trace exports and returns `ReadTracesResult` (`traces`, `problems`).                                                                                                                                                                                           |
| `casesFromTraces(traces, options)` from `@trialkit/cases/traces`   | Selects and redacts traces (`CasesFromTracesOptions`, `TraceWhere`) into `TraceCasesResult` (`cases`, `evidence`, `matched`, `discarded`, `skipped`, optional `stoppedBy`).                                                                                          |
| `writeTraceEvidence(path, evidence)` from `@trialkit/cases/traces` | Writes canonical `TraceEvidence` JSON Lines exclusively.                                                                                                                                                                                                             |

Exported `@trialkit/cases/traces` types: `CasesFromTracesOptions`, `ReadTracesResult`, `Trace`, `TraceCasesResult`, `TraceContent`, `TraceEvidence`, `TraceProblem`, and `TraceWhere`.

The case readers accept optional input and expected type parameters, for example `readYamlCases<Ticket, string>(path)`. These state the caller's trust in the file; they do not validate its values against those types.

The shared [`read-case-files` corpus](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/read-case-files/) pins both readers, and the shared [`write-cases` fixture](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/write-cases/) pins both writers.
