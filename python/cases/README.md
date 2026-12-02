# trialkit-cases

Read eval cases from YAML or TOML, write drafts, and turn trace exports into cases. TOML needs no extra dependency; YAML needs the optional `ruamel.yaml` parser.

## Install

```sh
pip install trialkit-cases
pip install 'trialkit-cases[yaml]'  # also install the YAML parser
```

Requires Python 3.11 or later and `trialkit-core`. The optional `yaml` extra adds `ruamel.yaml>=0.17.11,<0.20`; your installed parser is used. CI tests ruamel.yaml 0.17.11 and the locked version.

## Read cases

```python
from trialkit.cases import read_toml_cases, read_yaml_cases
from trialkit.core import Dataset

yaml_cases = read_yaml_cases("cases.yaml")
toml_cases = read_toml_cases("cases.toml")
dataset = Dataset(id="support-v1", cases=yaml_cases)
```

Both functions read a UTF-8 file synchronously and return ordered `EvalCase` values. `read_yaml_cases(path)` reads one YAML 1.2 document and loads the parser only when called; `read_toml_cases(path)` reads one TOML 1.0 document. The path is a string or a path-like object.

A file has a top-level `cases` array and no other top-level key. In YAML:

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

A case has the fields `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail`, with the checks of [`cases_from_rows`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#cases-from-rows). Inputs and expected values must be JSON, and a file nests at most 64 arrays and mappings (the top-level mapping is level 1).

`skip` and `xfail` take a non-empty reason string, not a boolean. `no`, `off` and `N` are strings in YAML 1.2, so `skip: no` skips the case with the reason `no`; `skip: false` is refused.

The readers refuse YAML timestamps, TOML dates and times (quote a date to keep it as text), non-finite numbers, and integers that a double cannot hold exactly. In YAML they also refuse non-string keys, aliases, explicit tags, binary values, sets, repeated keys, more than one document and any `%YAML` directive but 1.2. A bare timestamp is a plain scalar that starts with a date (`YYYY-M-D`) and ends there or continues with `T`, `t` or a space. A lone CR, a raw tab, a raw control character, U+2028, U+2029, U+FFFE and U+FFFF fail in YAML: write them as quoted escapes. TOML 1.1 escapes, newlines or trailing commas in inline tables, and times without seconds are refused. The [case-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#yaml-and-toml-case-files) has the full rules, and the [case document schema](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json) supports YAML language servers and Taplo.

A problem raises `TypeError` with the path, the line when the parser has one, and the reason. A TOML parser gives no line for a case, so its message names the row: `<path>: row <n>: <reason>`. A file that cannot be read raises `OSError` with the operating-system error as `__cause__`. A missing YAML parser raises `ImportError` with the install command.

## Read another YAML file

```python
from trialkit.cases import read_yaml_mapping

settings = read_yaml_mapping("evals/settings.yaml")
```

`read_yaml_mapping(path)` reads any YAML file whose root is a mapping, by the rules above, and returns it as plain data (`dict[str, Any]`). The mapping may contain `cases`. This reader does not require or validate that key. A root that is not a mapping, or an empty file, raises `TypeError` with `<path>:1: the document must be a mapping`. It needs `ruamel.yaml` too. [`read_template`](https://github.com/lzehrung/trialkit/blob/main/python/judge/README.md#template-files) and [`read_prompt`](https://github.com/lzehrung/trialkit/blob/main/python/judge/README.md#replace-the-prompt) of `trialkit.judge.yaml` use it.

Both YAML readers accept at most one initial UTF-8 BOM. They reject a second at line 1, before checking the directive. A BOM before a later directive is invalid; U+FEFF inside quoted text remains data. Lone-surrogate values and keys fail at the scalar's line. Duplicate keys take precedence over alias or tag errors.

Leading blank lines in block scalars use one scanner pass, including documents with many such blocks. Literal content and its indentation are preserved.

## Write a draft

```python
from trialkit.cases import write_cases

write_cases("draft.yaml", result.rows)  # rows from generate_cases in trialkit.judge.generate
```

`write_cases(path, rows)` makes a new file for a person to review. `rows` are `EvalCase` values or case rows. The extension chooses the format: `.yaml` and `.yml` write one `cases` array (this needs `ruamel.yaml`; a missing parser raises `ImportError`), and `.jsonl` writes the canonical JSON of each row on its own line. Read the file back with `read_yaml_cases` or `read_cases`, review and edit it, then copy the approved rows into your dataset.

Metadata values must be strings, finite numbers or booleans. Invalid nested values are rejected without converting them.

- The writer validates the values it emits before creating a draft. Use exact built-in types for case values; lists and tuples represent arrays. A problem raises `TypeError` that names `write_cases rows: row <n>`. A YAML draft must fit in 64 levels. The writer keeps `input: null` and omits `None` optional fields, empty `tags` and empty `metadata`.
- The directory must exist. The writer creates a new file and never changes an existing one. An existing file raises `FileExistsError`; an invalid row or a missing parser leaves no file.
- A failed write deletes the file that it created, and no other. When the delete fails for another reason, the call raises an `OSError` that names the draft that stays, with the write error as its cause (a `KeyboardInterrupt` or a `SystemExit` goes on as it is, with that report as a note).
- A YAML draft has no aliases and no folded lines. Text that a reader could take for another type (a date, a number, `yes`), text with control characters, and multi-line text that starts with a space or a line break are double-quoted; other multi-line text is a literal block. A whole number that a double holds exactly (`2**60`) stays an integer, and one that no double holds (`2**63 - 1`) is written as the float it rounds to. The [draft-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/generated-cases.md) has the rules.

## Cases from traces

```python
from trialkit.cases import cases_from_traces, read_traces, write_cases, write_trace_evidence

found = read_traces(["otel/"])
draft = cases_from_traces(found.traces, redact=None, where={"error": True})
if draft.cases:
    write_cases("draft.jsonl", draft.cases)
    write_trace_evidence("draft.evidence.jsonl", draft.evidence)
```

Review `found.problems` before using the draft. `read_traces(paths)` reads OTLP/JSON, Phoenix OTLP pages and Langfuse Observations rows from files and recursive `.jsonl` folders. It groups spans across files, reports malformed lines and traces, and refuses more than 128 MiB of input. It converts spans with `spans_of`.

Within a page or OTLP document, a malformed observation, resource, scope or span does not discard valid sibling traces. A malformed span with a known trace ID invalidates that trace. An invalid name or reversed time interval points to the first bad record's file and line in JSON Lines, or line 1 in a whole `.json` document. A trace with two roots is reported at its first source file without a line. Surviving traces keep source order.

In OTLP/JSON, null scope `spans` and null `values` in AnyValue arrays and key-value lists mean empty collections. Other non-array values are invalid.

OTLP span timestamps are read as exact integer nanoseconds. JSON number forms with a zero fractional part or exponent preserve the same precision as plain integers.

An AnyValue `int_value` must be a signed 64-bit integer. Exponent notation and zero fractional parts are accepted on strings and JSON numbers; use `double_value` for fractions.

For a JSON Lines draft, the redacted input permits up to 498 container levels and the evidence output 499. YAML has its own 64-level file limit. Span values must be canonical JSON too; invalid Unicode is refused as `redact.spans` misuse before either file is written.

Return an ordinary dict with built-in string keys from a redactor. If reading the returned evidence raises, the diagnostic omits the original exception and the rejected value.

JSON MIME detection trims only HTTP space and tab, not U+FEFF or U+0085. Langfuse timestamp offsets need hours 00–23 and minutes 00–59; an invalid offset is a trace problem.

Folder discovery ignores pipes and links to them. A folder with a candidate it shares with another path is not empty; duplicate paths to one file are read once.

A path that ends in `.json` is read as one JSON document (an object, or an array of rows); every other file is read as JSON Lines. A folder gives its `.jsonl` files only, and a folder that has none is a problem (`no .jsonl file in <folder>`): pass `.json` exports as files. `found.problems` holds `TraceProblem` values with `file`, `reason`, and, when known, `line` and `trace_id`. A malformed span can have both. A path that does not exist raises `FileNotFoundError`. A trace that starts in the year 10000 or later is a problem.

Each `Trace` has `trace_id`, `root_span_id`, `start`, `start_unix_nano`, `file`, `resource`, `scores`, `spans` and `record_order`. Core spans are parent-first; `record_order` gives their IDs in source order. The file is a base name, and the start is UTC.

`redact` is a required keyword. Its `TraceContent` has `input`, optional `output`, `spans`, `scores`, `traceId`, `spanId`, `start`, `file` and optional `service`. Return those fields with production data removed: redact the provenance and score names as well as the input, output and spans. You may omit `service` or remove score entries, but the other provenance fields must be nonblank strings and `file` must remain a base name. Pass `None` only to retain the original. A thrown or invalid redactor produces no result. Validation errors name the field and received type, not its value or a score key. The example opts out; do not commit its output without review.

Each returned input and output is a JSON snapshot. Reusing or changing a redactor's buffer cannot change an earlier case or its evidence; the stored input is the value hashed for its ID.

Async functions and async callable objects are rejected before selection, even for an empty trace list. If a plain callback returns a coroutine, projection closes it and reports `redact` misuse without a coroutine warning; return the content directly.

For example, `redact=lambda content: {**content, "scores": {}}` drops scores; redact the other fields too.

- `where` defaults to all traces. `error`, `attributes` and `score_below` clauses all must match. `score_below` requires a present, finite score strictly below its threshold, including for hand-built traces. Scores come from `gen_ai.evaluation.result` events, not the separate Langfuse scores export.
- By default, use the first `input.value` and `output.value` in record order. Either picker also accepts an attribute name or a function. `None` is JSON null; a function returns `MISSING` (from `trialkit.cases`) for absence. Missing input skips the trace and records its original ID in `skipped`; missing output omits the evidence field.
- `existing` defaults to no cases. A duplicate generated ID or canonical input is discarded once, with no evidence, so the new cases can be appended to `existing`. `limit` defaults to 50 cases, newest first. The result holds `cases`, `evidence`, `matched`, `discarded`, `skipped`, and `stopped_by` (`"limit"` only if the limit excluded a new case).

Case IDs hash the redacted input. Flat `trace.*` metadata records its source; the output and redacted spans are evidence, not `expected`. `write_trace_evidence(path, evidence)` writes canonical JSON Lines to a new file and never overwrites it. See the [trace contract](https://github.com/lzehrung/trialkit/blob/main/spec/traces.md).

## Differences from TypeScript

The twin is [`@trialkit/cases`](https://github.com/lzehrung/trialkit/blob/main/packages/cases/README.md); both follow the [case-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md).

- One module, `trialkit.cases`, replaces the subpaths `/yaml`, `/toml`, `/write` and `/traces`.
- TOML comes from the standard library (`tomllib`), and YAML from `ruamel.yaml`. TypeScript uses the optional peers `smol-toml` and `yaml`.
- `write_cases` is synchronous. The text of a number can differ in a draft: TypeScript writes a whole number from 2^53 on in exponent notation. Both readers recover the same value.
