# @trialkit/cases

Read trialkit eval cases from YAML or TOML files, and write draft cases to YAML or JSON Lines. The readers are synchronous, so a runner test can declare cases without top-level `await`.

## Install

Install the reader and the parser that its subpath uses:

```sh
npm install --save-dev @trialkit/cases @trialkit/core yaml
npm install --save-dev @trialkit/cases @trialkit/core smol-toml
```

`@trialkit/core` is a peer. `yaml` `^2.8.3` and `smol-toml` `^1.9.0` are optional peers; your installed parser is used. `readYamlCases` names `npm i yaml` when YAML is absent; `readTomlCases` names `npm i smol-toml` when TOML is absent. Node.js 22.23.4+ is required.

Case files allow at most 64 nested arrays and mappings. The top-level mapping is level 1.

## YAML

```ts
import { readYamlCases } from '@trialkit/cases/yaml';

const cases = readYamlCases('evals/cases.yaml');
```

A YAML file has exactly one `cases` key. Its value is an array of the same `id`, `input`, `expected`, `tags`, `metadata`, `skip`, and `xfail` case fields that [`@trialkit/core`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md) accepts. YAML uses the 1.2 core schema. Aliases, bare timestamps, tags, binary values, sets, non-string keys, non-finite numbers, duplicate keys, and multiple documents fail.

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

- The rows pass `casesFromRows`, so a problem names `writeCases rows: row <n>`. A YAML draft must also fit in 64 levels. A row has only the fields that have a value: `null` fields, empty `tags` and empty `metadata` are left out.
- The whole text is made before the file is, and the file is created exclusively: an existing file is never overwritten or extended, and the call throws. A failed write deletes the file that it created, and no other. A draft that is gone already is no failure, and the write error is thrown as it is. When the delete fails for another reason, the call throws an `Error` that names the draft that stays, with the write error as its `cause`. The directory must exist.
- YAML has no alias and no folded line. Text with several lines is a block, unless it starts with a space or a line break: a block of it would need an indentation indicator, which readers do not agree on, so it is double-quoted. A scalar that a reader could take for another type (a date, a number, `yes`) is double-quoted, and so is text with control characters.
- Numbers follow ECMAScript doubles. A whole number that is no safe integer (2^53 or more) is written in exponent notation, for example `1.152921504606847e+18` for 2^60, because the readers refuse an integer that is not exactly a double. The Python writer keeps an integer that a double holds exactly, so the text of a number can differ between the two drafts. Both readers recover the same numeric value.
- `readYamlCases` and `readCases` read the file back. Review and edit it, then copy the approved rows into your dataset.

## Reference

| Export                                                | Behavior                                                                                                                                                                                                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readYamlCases(path)` from `@trialkit/cases/yaml`     | Synchronously reads one UTF-8 YAML file and returns ordered `EvalCase<unknown, unknown>[]`. It reports a parser or case problem as `TypeError` with path, source line when available, and reason.                                                                    |
| `readYamlMapping(path)` from `@trialkit/cases/yaml`   | Synchronously reads one UTF-8 YAML file whose root is a mapping and returns it as plain data, `Record<string, unknown>`, by the YAML rules of the case files. It reports a problem as `TypeError` with path, source line, and reason.                                |
| `readTomlCases(path)` from `@trialkit/cases/toml`     | Synchronously reads one UTF-8 TOML file and returns ordered `EvalCase<unknown, unknown>[]`. It reports a parser problem as `TypeError` with path, source line, and reason. A TOML parser gives no line for a case, so it names the row: `<path>: row <n>: <reason>`. |
| `writeCases(path, rows)` from `@trialkit/cases/write` | Asynchronously writes `rows` to a new `.yaml`, `.yml` or `.jsonl` file. It refuses an existing file, and an invalid row or a missing parser leaves no file. See [Write a draft](#write-a-draft).                                                                     |

The case readers accept optional input and expected type parameters, for example `readYamlCases<Ticket, string>(path)`. These state the caller's trust in the file; they do not validate its values against those types.

The shared [`read-case-files` corpus](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/read-case-files/) pins both readers, and the shared [`write-cases` fixture](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/write-cases/) pins both writers.
