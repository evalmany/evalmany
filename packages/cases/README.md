# @trialkit/cases

Load eval cases from YAML or TOML at test declaration. Write case drafts or derive them from trace exports.

## Install

```sh
npm install --save-dev @trialkit/cases @trialkit/core yaml
```

Requires Node.js 22.23.4+ and TypeScript 5.4+. Install the `yaml` peer (`^2.8.3`) for YAML and `smol-toml` (`^1.9.0`) for TOML. JSON Lines drafts and trace imports need neither parser. Before publication, [install from a clone](https://github.com/lzehrung/trialkit/blob/main/README.md#before-the-first-release).

## Example

Save this as `cases.yaml`:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/lzehrung/trialkit/main/spec/schemas/cases.schema.json
cases:
  - id: refund
    input: How do I get a refund?
    expected: billing
```

```ts
import { readYamlCases } from '@trialkit/cases/yaml';

const cases = readYamlCases('cases.yaml');
console.log(cases[0]?.id); // refund
```

Use the returned list as your [dataset's `cases`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#definitions).

## Reference

### Read cases

The readers take a file path and return ordered `EvalCase` values synchronously. Files use UTF-8 and have one top-level `cases` key with a non-empty list. Each case needs `id` and `input`; `expected`, `tags`, `metadata`, `skip`, and `xfail` are optional. `skip` and `xfail` need a non-empty reason string, not a boolean.

#### YAML

`readYamlCases(path)` from `@trialkit/cases/yaml` reads one YAML 1.2 document. Quote dates to keep them as text. The reader rejects aliases, duplicate keys, and explicit tags.

#### TOML

`readTomlCases(path)` from `@trialkit/cases/toml` reads TOML 1.0. Save the equivalent case as `cases.toml` and pass that path to the reader:

```toml
[[cases]]
id = "refund"
input = "How do I get a refund?"
expected = "billing"
```

Both formats cap nesting at 64 levels, including the root. Use the [case schema](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json) with YAML Language Server or Taplo. See the [case-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#yaml-and-toml-case-files) for accepted values, encodings, and parser limits.

If a parser is missing, the error names its install command.

Invalid content gives a `TypeError` with the path and a line when available (TOML case errors give a row number). An unreadable file gives an `Error` with the OS error as `cause`. Type parameters on the case readers default to `unknown`; they describe the data you expect but add no validation.

### Read another YAML file

`readYamlMapping(path)` from `@trialkit/cases/yaml` returns a plain `Record<string, unknown>` under the same YAML rules. It requires a mapping but does not check case fields. Empty files and non-mapping roots give a `TypeError`. The judge's [template reader](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#template-files) uses it.

### Write a draft

Pass case rows you wrote or `.rows` from [`generateCases`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md#generate-cases) to `writeCases(path, rows)` from `@trialkit/cases/write`.

```ts
import { writeCases } from '@trialkit/cases/write';

await writeCases('draft.yaml', [
  { id: 'refund', input: 'How do I get a refund?', expected: 'billing' },
]);
```

- `.yaml` and `.yml` write a `cases` array; `.jsonl` writes canonical JSON Lines. The directory must exist. Before creating the file, the writer validates rows and snapshots flat metadata without calling its `toJSON` hook. It refuses to overwrite a draft. A failed write removes its incomplete file or reports the leftover path and write cause.
- `requireCaseWriter(path)` from the same subpath checks the extension and loads the YAML peer when needed. It does not open the file or check whether it exists.
- Read the draft with `readYamlCases` or [`readCases`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#cases-from-a-file), then review it before adding cases to a dataset. See the [draft-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/generated-cases.md) for row rules, null handling, and YAML formatting.

YAML writes whole numbers outside the safe-integer range in exponent notation.

### Cases from traces

`readTraces(paths)` from `@trialkit/cases/traces` reads OTLP/JSON, Phoenix OTLP pages, and Langfuse Observations API v2 rows. Pass export files or folders of `.jsonl` files. Review `problems` before using `traces`: a bad trace can leave valid siblings. The [trace contract](https://github.com/lzehrung/trialkit/blob/main/spec/traces.md) defines formats, limits, and diagnostics.

For this offline example, save the [synthetic export](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/traces/otel.jsonl) as `otel.jsonl`. Redact production data before writing either file.

```ts
import { casesFromTraces, readTraces, writeTraceEvidence } from '@trialkit/cases/traces';
import { writeCases } from '@trialkit/cases/write';

const { traces, problems } = await readTraces(['otel.jsonl']);
if (problems.length > 0) throw new Error('Review trace import problems before drafting cases.');
const draft = await casesFromTraces(traces, { redact: null, where: { error: true } });
if (draft.cases.length > 0) {
  await writeCases('draft.jsonl', draft.cases);
  await writeTraceEvidence('draft.evidence.jsonl', draft.evidence);
}
```

`casesFromTraces(traces, options)` hashes the redacted input for the case ID, adds a `trace` tag and flat `trace.*` metadata, and drops duplicate IDs or inputs. Observed output and spans go into `evidence`, not the case's `expected`. `writeTraceEvidence(path, evidence)` writes canonical JSON Lines to a new file.

#### Options

| Option     | Default          | Meaning                                                                                                                                                                                                                |
| ---------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redact`   | Required         | Return redacted `TraceContent` or a promise. Use `null` to keep original data intentionally.                                                                                                                           |
| `where`    | `{}` (no filter) | `TraceWhere`: `error: true` requires an error span, `attributes` matches resource or span values, and `scoreBelow` requires present, finite scores strictly below the given thresholds. All active clauses must match. |
| `input`    | `'input.value'`  | First span attribute of this name in source order, or a synchronous picker of a `Trace`.                                                                                                                               |
| `output`   | `'output.value'` | Selects observed output the same way as `input`.                                                                                                                                                                       |
| `existing` | `[]`             | Existing cases whose IDs and canonical inputs rule out duplicates.                                                                                                                                                     |
| `limit`    | `50`             | Maximum new cases, newest first. Must be a positive safe integer.                                                                                                                                                      |

- `redact` covers all trace data in the result, including skipped trace IDs and reasons. See the [trace contract](https://github.com/lzehrung/trialkit/blob/main/spec/traces.md) for the callback fields and limits.
- A picker returns `undefined` for absence; `null` is a value. Missing input skips the trace; missing output omits that evidence field.
- `TraceCasesResult` holds `cases`, `evidence`, `matched`, `discarded`, `skipped`, and `stoppedBy: 'limit'` only if the limit excluded a new case.
- After the first excluded new case, projection stops calling pickers and `redact`. `matched` still counts all traces that pass the filter.

`@trialkit/cases/traces` exports `CasesFromTracesOptions`, `ReadTracesResult`, `Trace`, `TraceCasesResult`, `TraceContent`, `TraceEvidence`, `TraceProblem`, and `TraceWhere`. Trace functions and draft writes are async; the file readers above are synchronous.
