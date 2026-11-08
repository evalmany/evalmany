# @trialkit/cases

Read trialkit eval cases from YAML or TOML files. The readers are synchronous, so a runner test can declare cases without top-level `await`.

## Install

Install the reader and the parser that its subpath uses:

```sh
npm install --save-dev @trialkit/cases @trialkit/core yaml
npm install --save-dev @trialkit/cases @trialkit/core smol-toml
```

`yaml` `^2.8.3` and `smol-toml` `^1.9.0` are optional peers. No other dependencies: your installed parser is used. CI runs the shared corpus with the floor and current version of each parser. `readYamlCases` names `npm i yaml` when YAML is absent; `readTomlCases` names `npm i smol-toml` when TOML is absent. Node.js 22.23.4+ is required.

Case files allow at most 64 nested arrays and mappings. The top-level mapping is level 1.

## YAML

```ts
import { readYamlCases } from '@trialkit/cases/yaml';

const cases = readYamlCases('evals/cases.yaml');
```

A YAML file has exactly one `cases` key. Its value is an array of the same `id`, `input`, `expected`, `tags`, `metadata`, `skip`, and `xfail` case fields that [`@trialkit/core`](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md) accepts. YAML uses the 1.2 core schema. Aliases, bare timestamps, tags, binary values, sets, non-string keys, non-finite numbers, duplicate keys, and multiple documents fail.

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

## TOML

```ts
import { readTomlCases } from '@trialkit/cases/toml';

const cases = readTomlCases('evals/cases.toml');
```

TOML uses `[[cases]]` tables and supports multi-line strings. It has the same case fields and JSON-value rules as YAML. Date and time values, non-finite numbers, and integers that are not exactly representable as an ECMAScript double fail. Taplo can use the same [`cases.schema.json`](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json).

## Reference

| Export                                            | Behavior                                                                                                                                                                                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `readYamlCases(path)` from `@trialkit/cases/yaml` | Synchronously reads one UTF-8 YAML file and returns ordered `EvalCase<unknown, unknown>[]`. It reports a parser or case problem as `TypeError` with path, source line when available, and reason.                                                                    |
| `readTomlCases(path)` from `@trialkit/cases/toml` | Synchronously reads one UTF-8 TOML file and returns ordered `EvalCase<unknown, unknown>[]`. It reports a parser problem as `TypeError` with path, source line, and reason. A TOML parser gives no line for a case, so it names the row: `<path>: row <n>: <reason>`. |

The shared [`read-case-files` corpus](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/read-case-files/) pins both readers.
