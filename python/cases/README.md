# trialkit-cases

Read eval cases from YAML or TOML, write drafts, and turn trace exports into cases. TOML needs no extra dependency; YAML needs the optional `ruamel.yaml` parser.

## Install

```sh
pip install trialkit-cases
pip install 'trialkit-cases[yaml]'  # also install the YAML parser
```

Requires Python 3.11 or later and `trialkit-core`. The optional `yaml` extra adds `ruamel.yaml>=0.17.11,<0.20`; your installed parser is used (CI tests 0.17.11 and the locked version).

| Feature           | Module           | Main exports                                                          | Section                                                                      |
| ----------------- | ---------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Read YAML         | `trialkit.cases` | `read_yaml_cases`, `read_yaml_mapping`                                | [Read cases](#read-cases), [Read another YAML file](#read-another-yaml-file) |
| Read TOML         | `trialkit.cases` | `read_toml_cases`                                                     | [Read cases](#read-cases)                                                    |
| Write drafts      | `trialkit.cases` | `write_cases`                                                         | [Write a draft](#write-a-draft)                                              |
| Cases from traces | `trialkit.cases` | `read_traces`, `cases_from_traces`, `write_trace_evidence`, `MISSING` | [Cases from traces](#cases-from-traces)                                      |

## Read cases

```python
from trialkit.cases import read_toml_cases, read_yaml_cases
from trialkit.core import Dataset

yaml_cases = read_yaml_cases("cases.yaml")
toml_cases = read_toml_cases("cases.toml")
dataset = Dataset(id="support-v1", cases=yaml_cases)
```

Both functions read a UTF-8 file synchronously from a string or path-like object and return ordered `EvalCase` values.

- **YAML (`read_yaml_cases`):** Reads one YAML 1.2 document and loads `ruamel.yaml` only when called. Missing parser raises `ImportError` with the install command.
- **TOML (`read_toml_cases`):** Reads one TOML 1.0 document using the standard library `tomllib`.

A file requires a top-level `cases` array and no other top-level key. In YAML:

```yaml
cases:
  - id: refund
    input: |
      Please refund my order.
      It arrived damaged.
    expected: refund
    tags: [support]
```

The same case in TOML:

```toml
[[cases]]
id = "refund"
input = """
Please refund my order.
It arrived damaged.
"""
expected = "refund"
tags = ["support"]
```

- **Fields & nesting:** Each case supports `id`, `input`, `expected`, `tags`, `metadata`, `skip`, and `xfail` with [`cases_from_rows`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#cases-from-rows) checks. Inputs and expected values must be JSON; files nest at most 64 arrays and mappings (top-level mapping is level 1).
- **Skip & xfail:** Require a non-empty reason string, not a boolean (`skip: no` skips with reason `no`; `skip: false` fails).
- **Rejected values (both):** Rejects YAML timestamps, TOML dates/times (quote dates to keep text), non-finite numbers, and integers outside exact double precision.
- **Rejected in YAML:** Rejects non-string keys, aliases, explicit tags, binary values, sets, repeated keys, multiple documents, and any `%YAML` directive except 1.2.
- **Bare timestamps & escapes (YAML):** Bare scalars starting with `YYYY-M-D` followed by end, `T`, `t`, or space fail. Lone CR, raw tab, raw control characters, U+2028, U+2029, U+FFFE, and U+FFFF fail; use quoted escapes.
- **Rejected in TOML:** Refuses TOML 1.1 escapes, newlines or trailing commas in inline tables, and times without seconds.
- **Schema & errors:** See the [case-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#yaml-and-toml-case-files) and [case document schema](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json) (supports YAML language servers and Taplo). Content errors raise `TypeError` with path, line, and reason (`<path>: row <n>: <reason>` for TOML cases); unreadable files raise `OSError` with `__cause__`.

## Read another YAML file

```python
from trialkit.cases import read_yaml_mapping

settings = read_yaml_mapping("evals/settings.yaml")
```

- **Mapping root:** Reads any YAML file whose root is a mapping (including `cases` without validating it) and returns `dict[str, Any]`.
- **Callers:** Requires `ruamel.yaml`. Used by [`read_template`](https://github.com/lzehrung/trialkit/blob/main/python/judge/README.md#template-files) and [`read_prompt`](https://github.com/lzehrung/trialkit/blob/main/python/judge/README.md#replace-the-prompt) in `trialkit.judge.yaml`.
- **Root check:** Empty files or non-mapping roots raise `TypeError` with `<path>:1: the document must be a mapping`.
- **BOM & surrogates:** Accepts at most one initial UTF-8 BOM (rejects a second at line 1 before directives, or before a later directive; preserves U+FEFF inside quoted text). Lone-surrogate values and keys fail at the scalar line; duplicate keys take precedence over alias or tag errors.
- **Block scalars:** Leading blank lines use one scanner pass, even across many blocks, and preserve literal content and indentation.

## Write a draft

Pass case rows you wrote or `.rows` from [`generate_cases`](https://github.com/lzehrung/trialkit/blob/main/python/judge/README.md#generate-cases).

```python
from trialkit.cases import write_cases

write_cases(
    "draft.yaml", [{"id": "refund", "input": "How do I get a refund?", "expected": "billing"}]
)
```

- **Output formats:** Writes `EvalCase` values or case rows to a new file. `.yaml`/`.yml` write one `cases` array (requires `ruamel.yaml`; missing parser raises `ImportError`); `.jsonl` writes canonical JSON lines.
- **Metadata:** Metadata values must be strings, finite numbers, or booleans. Invalid nested values fail without conversion.
- **Draft rules:** Validates values before creating the file (built-in types, `list`/`tuple` for arrays, `TypeError` names `write_cases rows: row <n>`, YAML max 64 levels). Keeps `input: null`; omits `None` optional fields, empty `tags`, and empty `metadata`.
- **Exclusive write & cleanup:** Fails with `FileExistsError` if the file exists; invalid rows or missing parsers leave no file. On write failure, deletes only the created file; a delete failure raises `OSError` naming the leftover draft with the write error as `__cause__` (`KeyboardInterrupt`/`SystemExit` carry it as a note).
- **YAML formatting:** Omits aliases and folded lines. Double-quotes date, number, or `yes` lookalikes, control characters, and multiline text starting with a space or line break; other multiline text uses a literal block. Exact ECMAScript-double integers (`2**60`) stay integers; others (`2**63 - 1`) serialize as rounded floats ([draft-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/generated-cases.md)).
- **Next step:** Read the draft back with `trialkit.cases.read_yaml_cases` or `trialkit.core.read_cases`. Review it before adding rows to your dataset.

## Cases from traces

```python
from trialkit.cases import cases_from_traces, read_traces, write_cases, write_trace_evidence

found = read_traces(["otel/"])
draft = cases_from_traces(found.traces, redact=None, where={"error": True})
if draft.cases:
    write_cases("draft.jsonl", draft.cases)
    write_trace_evidence("draft.evidence.jsonl", draft.evidence)
```

### How it works

- `read_traces(paths)` reads OTLP/JSON, Phoenix OTLP pages, and Langfuse Observations rows, grouping spans across files.
- Always review `found.problems` before using drafts. Spans convert with `spans_of`.
- Each `Trace` has `trace_id`, `root_span_id`, `start` (UTC), `start_unix_nano`, `file` (base name), `resource`, `scores`, `spans` (parent-first), and `record_order` (IDs in source order).
- Generated case IDs use `trace-` plus the redacted input hash. Cases get tag `"trace"` and flat `trace.*` provenance metadata.
- Observed outputs and redacted spans go into `evidence` (never `expected`). `write_trace_evidence(path, evidence)` writes canonical JSON Lines exclusively to a new file without overwriting.
- Exported types: `ReadTracesResult`, `SkippedTrace`, `Trace`, `TraceCasesResult`, `TraceContent`, `TraceEvidence`, `TraceProblem`, `TraceWhere`. See the [trace contract](https://github.com/lzehrung/trialkit/blob/main/spec/traces.md).

### Options of `cases_from_traces`

| Option     | Default          | Meaning                                                                                 |
| ---------- | ---------------- | --------------------------------------------------------------------------------------- |
| `redact`   | Required keyword | Synchronous `(content: TraceContent) -> TraceContent`, or `None` to keep original data. |
| `where`    | All traces       | `TraceWhere`: `error`, `attributes`, `score_below`.                                     |
| `input`    | `"input.value"`  | Span attribute name or `(trace) -> value` for the case input.                           |
| `output`   | `"output.value"` | Span attribute name or `(trace) -> value` for the observed output evidence.             |
| `existing` | `()`             | Cases whose inputs new candidates are checked against.                                  |
| `limit`    | `50`             | Maximum new cases, newest first.                                                        |

### Filtering and redaction

- **`where` clause:** All specified `error`, `attributes`, and `score_below` clauses must match. `score_below` requires a present, finite score strictly below the threshold (including hand-built traces). Scores come from `gen_ai.evaluation.result` events, not Langfuse's separate scores export.
- **Pickers:** An attribute name takes the first matching span attribute in record order. A function receives the trace and returns its own value; `None` is JSON null, and `MISSING` (from `trialkit.cases`) means absent.
- **Missing fields:** Missing input skips the trace and logs its original ID in `skipped`. Missing output omits the evidence field. `skipped` trace IDs are **not** passed through `redact`: scrub them before logging or exporting.
- **Deduplication and limit:** Duplicate generated IDs or canonical inputs are discarded once with no evidence so new cases can append. The result holds `cases`, `evidence`, `matched`, `discarded`, `skipped`, and `stopped_by` (`"limit"` only if the limit excluded a new case).
- **Required `redact`:** Its `TraceContent` holds `input`, optional `output`, `spans`, `scores`, `traceId`, `spanId`, `start`, `file`, and optional `service`. Return an ordinary `dict` with built-in string keys and production data removed (including provenance and score names).
- **Provenance rules:** You may omit `service` or remove score entries, but other provenance fields must remain nonblank strings and `file` must remain a base name.
- **Opt-out & example:** Pass `None` only to retain original data (do not commit the opt-out example without review). For example, `redact=lambda content: {**content, "scores": {}}` drops scores; redact the other fields too.
- **Async & errors:** Async functions and async callable objects fail before selection, even on empty trace lists. Plain callbacks returning a coroutine close it and report `redact` misuse without a coroutine warning. Thrown or invalid redactors produce no result; validation errors name field and type, never value or score key. If reading returned evidence raises, diagnostics omit the exception and value.
- **Snapshots:** Each returned input and output is a JSON snapshot. Mutating a redactor buffer cannot alter earlier cases or evidence; stored input is hashed for its ID.

### Input formats and limits

- **File discovery & cap:** Reads up to 128 MiB across files and recursive `.jsonl` folders. Missing paths raise `FileNotFoundError`. Folders ignore pipes and links to them; shared files read once.
- **Extensions:** `.json` files read as one JSON document (object or row array); all other files read as JSON Lines. Folders read `.jsonl` files only; empty folders report `no .jsonl file in <folder>` (pass `.json` exports as files).
- **Problems:** `found.problems` holds `TraceProblem` values with `file`, `reason`, and optional `line` and `trace_id` (malformed spans can have both).
- **Isolation:** Within a page or OTLP document, malformed observations, resources, scopes, or spans keep valid sibling traces. A malformed span with a known trace ID invalidates that trace. Surviving traces keep source order.
- **Locations:** Invalid names or reversed intervals report the first bad JSONL file/line, or line 1 in `.json`. Two-root traces report at their first file without a line.
- **OTLP/JSON details:** Null scope `spans` and null `values` in AnyValue arrays/key-value lists mean empty collections; other non-arrays fail. Span timestamps read as exact integer nanoseconds (zero fractions and exponents keep precision). AnyValue `int_value` requires a signed 64-bit integer (use `double_value` for fractions).
- **Dates & MIME:** JSON MIME detection trims only HTTP space and tab (not U+FEFF or U+0085). Langfuse offsets need hours 00–23 and minutes 00–59; traces that start or end in year 10000+ fail.
- **Container & Unicode limits:** JSONL drafts allow 498 container levels for redacted input and 499 for evidence; YAML caps at 64. Span values must be canonical JSON without invalid Unicode (refused as `redact.spans` misuse before writing).

## Differences from TypeScript

The twin is [`@trialkit/cases`](https://github.com/lzehrung/trialkit/blob/main/packages/cases/README.md); both follow the [case-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md).

- One module, `trialkit.cases`, replaces the subpaths `/yaml`, `/toml`, `/write`, and `/traces`.
- TOML comes from the standard library (`tomllib`), and YAML from `ruamel.yaml`. TypeScript uses the optional peers `smol-toml` and `yaml`.
- `write_cases`, `read_traces`, `cases_from_traces`, and `write_trace_evidence` are synchronous in Python (`async` in TypeScript). Draft number text can differ (`>= 2^53` uses exponent notation in TypeScript); both readers recover the same value.
