# Cases

A case source gives ordered `EvalCase` values: a JSON Lines or CSV file (`readCases`, `read_cases`), a YAML or TOML file (`@trialkit/cases`, `trialkit.cases`), or rows that an app already has (`casesFromRows`, `cases_from_rows`). All three use one set of case rules.

## Cases from a file

`readCases(path)` in `@trialkit/core/node` and `read_cases(path)` in `trialkit.core` synchronously read one UTF-8 `.jsonl` or `.csv` file and return an ordered list of `EvalCase` values; a file with no cases fails. A dataset can use the list as its `cases`. The loader does not set a dataset id or change the dataset hash: the same cases have the same hash inline and from a file. The file extension chooses the format; there is no format option.

- JSON Lines has one case object per non-blank line. It requires `id` and `input` and allows `expected`, `tags`, `metadata`, `skip` and `xfail`. A `null` optional field is absent; `input: null` is a value. An id is a non-empty string, unique in the file. The JSON Lines rules of [the corpus of odd files](run-files.md#the-corpus-of-odd-files) for line ends, blank lines, BOM, UTF-8 replacement, 500 levels and numbers apply unchanged. The [JSON validity rule of the hash](values.md#values-that-are-not-json) also applies to each case, so a number that is not a finite double fails at its line.
- CSV follows RFC 4180 quoting: commas and line ends inside a quoted field are data; `""` is a quote. The first row names columns `id` and `input`, with optional `expected` and `tags`. Other columns become string-valued `metadata`. `input` is a string, including an empty cell; an empty `expected` is absent. Split non-empty `tags` on `;`; an empty cell gives no tags. UTF-8 may start with a BOM. A row must have as many fields as its header, and a duplicate header name is invalid. The readers impose no fixed CSV field-size limit; the returned cases still occupy memory.
- A bad line or row raises a `TypeError` with `<path>:<physical line>: <reason>`. The line is where a CSV row starts, even if a quoted cell spans several lines. Duplicate ids use the same dataset validator reason (`dataset "<path>" has two cases with id "<id>"`); a missing or empty id names `dataset.cases[<index>].id`. The corpus uses `{file}` in a reason for the path of the file.
- An unsupported extension raises `TypeError`; an unreadable file reports `<path>: cannot read the file`, with the operating-system error retained as its cause. `fixtures/read-cases/errors.json` pins extension and unreadable-file messages separately from corpus contents.
- The CSV corpus includes missing, duplicate and absent headers, a header without cases, field-count errors, misplaced and unclosed quotes, escaped quotes, and final rows without a line end.

## Cases from rows

`casesFromRows(rows, { source, lines? })` in `@trialkit/core` and `cases_from_rows(rows, *, source, lines=None)` in `trialkit.core` validate rows without reading a file. They use the case-file rules and return cases in row order. A null optional field is absent; null `input` remains a value. Each case is a new object, but its values are shared with the row. The call does not change `rows`, even when it throws.

- `source` is a non-empty string that says where the rows came from: a file path, `tickets-api` or a table name. It appears in messages only.
- `lines`, when given, has one positive safe integer for each row: the line of the row in its source. Integral floats such as `1.0` are accepted in Python. Without `lines`, a message names the row by its number.
- A problem is a `TypeError`. `<fn>` is `casesFromRows` or `cases_from_rows`. The checks run in this order, and the first problem wins:
  - `source`: `<fn>: source must be a non-empty string, got <value>`. `<value>` is `describeValue` or `describe_value` of the argument.
  - `rows` is an array (a list in Python): `<source>: cases must be an array`.
  - `rows` has a row: `<source>: no cases`.
  - `lines` has one positive integer for each row: `<fn>: lines must be one positive integer per row, got <value>`.
  - Each row, in order: `<source>:<line>: <reason>` with `lines`, and `<source>: row <n>: <reason>` without. `n` is the place of the row in `rows`, from 1. The reason is the reason of the case files, so the index in `dataset.cases[<index>]` starts at 0.

Within a row, the checks run in this order: object, id, tags, skip, xfail, metadata, unknown fields, required input, duplicate id, then JSON/hash validation. Python names an array of tags a “list or tuple of strings”; the rest of the row messages match.

The definition form, test form and case rows use the same mark validator. Metadata is an object whose values are strings, finite numbers or booleans; nested values are not accepted. `fixtures/case-marks.json` gives the shared acceptance verdicts, including null marks and invalid metadata.

`fixtures/case-rows.json` has `description` and `calls`. A call has `why`, `rows`, `options` (`source`, and `lines` when the call gives them) and either `cases`, what the call returns, or `error`, the whole message of the `TypeError`. `{fn}` in an error stands for the name of the function: `casesFromRows` or `cases_from_rows`. The TypeScript test is `packages/core/test/cases.test.ts`, and the Python test is `python/core/tests/test_case_rows.py`.

## YAML and TOML case files

`readYamlCases(path)` and `readTomlCases(path)` in `@trialkit/cases`, and `read_yaml_cases(path)` and `read_toml_cases(path)` in `trialkit.cases`, read one UTF-8 file into ordered cases. A document has exactly one top-level `cases` key. Its value is a non-empty array of the same case objects that a JSON Lines row accepts: `id`, `input`, optional `expected`, `tags`, `metadata`, `skip`, and `xfail`. Unknown top-level and case keys fail. Optional fields with `null` are absent.

YAML uses the 1.2 core schema. A `%YAML` directive must name 1.2. `no` and `on` are strings, `010` is decimal 10, and aliases are refused. A bare timestamp starts with an ASCII year (four digits), month and day (one or two digits each), separated by `-`, then ends or continues with `T`, `t`, space or tab. Quote it to keep it as a string. Explicit tags, binary values, sets, non-string mapping keys, non-finite numbers, integers not exactly representable as doubles, and multiple documents fail. A repeated mapping key is refused at the repeat, before any other document problem. Keys repeat when they resolve to the same value: `1` and `0x1`, `true` and `True`, `null` and `~`, escaped and literal characters, and `1` and `1.0` each match. `1` and `true` are different; `.nan` equals nothing, including another `.nan`.

Both readers read three forms the same way, although the parsers they use differ on them. A block scalar whose first line holds only spaces reads that line as empty. A quoted scalar that wraps to a line that is not indented more than its parent collection (a mapping value needs more spaces than its key has before it, a sequence item more than its dash) is refused at the line where the scalar starts. In a flow collection, `?` before a character that is no space belongs to a plain scalar: `[?x]` is `["?x"]`, and `{?a: b}` has the key `"?a"`. The corpus pins each form (`block-scalar-blank-first-line.yaml`, `quoted-scalar-under-indented.yaml`, `quoted-scalar-wrapped.yaml`, `flow-question-mark.yaml`). The readers promise no reading for other flow items that YAML 1.2 forbids or YAML 1.1 reads differently: an item that is only `-` or `:`, a plain item that ends with `:` before a comma or a closing bracket, a `#` right after a closing bracket, and a directive other than `%YAML` or `%TAG`. Write such items in quotes.

`skip` and `xfail` each take a non-empty reason string, not a boolean. Under the YAML 1.2 core schema `no`, `off` and `N` are strings, so `skip: no` skips the case with the reason `no` (`marks-take-a-reason.yaml` pins it), and `skip: false` is refused.

LF and CRLF are accepted and read as LF; a lone CR is refused. Raw tabs, C0 controls other than LF/CR, DEL, C1 controls, U+2028, U+2029, U+FFFE and U+FFFF are refused. Use quoted escapes for tabs, controls and Unicode line breaks. A pair of `\u` surrogate escapes becomes one Unicode character; a lone surrogate is not JSON.

`readYamlMapping(path)` in `@trialkit/cases/yaml` and `read_yaml_mapping(path)` in `trialkit.cases` use the same YAML and depth rules. They return a root mapping without requiring a `cases` key or checking case fields. A non-mapping root or a file with no document fails with `<path>:1: the document must be a mapping`. The judge YAML readers use them: see [Template files](judge-templates/README.md#template-files).

TOML uses version 1.0: `[[cases]]` tables and multi-line strings are accepted, with CRLF normalized to LF. TOML 1.1 escapes (`\e`, `\x`), newlines or trailing commas in inline tables, and times without seconds are refused. Dates, times, and non-finite numbers fail. A date or time fails at the line where its value starts, even if out of range. An integer must be exactly representable as an ECMAScript double.

Both formats allow at most 64 levels of arrays and mappings, counting the root mapping as level 1; a deeper document fails with `nested deeper than 64 levels`. A problem is a `TypeError` with `<path>:<line>: <reason>` when the parser supplies a line. YAML supplies the line of each case and unknown top-level key. TOML does not, so a case problem reads `<path>: row <n>: <reason>`, with `n` from 1. A non-array or empty `cases` has no row: its message is `<path>: cases must be an array` or `<path>: no cases`.

An unreadable YAML or TOML file has the same message as an unreadable JSON Lines or CSV file: `<path>: cannot read the file`. TypeScript throws `Error` with the system error as `cause`; Python raises `OSError` with the system error as `__cause__`. `fixtures/read-case-files/errors.json` pins the message and the cause for the case and mapping readers.

## Schema and fixtures

- `schemas/cases.schema.json`: the YAML and TOML case-file shape: one `cases` array of case objects. Editors can use its `$id` or a relative path with YAML Language Server and Taplo. The readers also enforce unique ids, JSON values, source locations, and the 64-level limit that JSON Schema cannot express. The test `packages/cases/test/schema.test.ts` checks the schema against `read-case-files/`: it accepts each file that the readers accept, and rejects each file that they refuse for its shape (no `cases`, an empty or non-array `cases`, an unknown key, or no `input`).
- `read-cases/`: JSON Lines and CSV files. `expected.json` gives cases or the first error's line and reason.
- `read-case-files/`: YAML and TOML files. `expected.json` gives cases or the first error: `{ line, reason }`, `{ row, reason }` for a TOML case, or `{ reason }` for an empty or non-array `cases`. The YAML mapping readers use the same files; they reject YAML problems but not case-specific problems. Both corpora use `{file}` for the path. The parity runner also generates YAML and TOML source text: scalars, values that wrap over several lines, and line ends.
