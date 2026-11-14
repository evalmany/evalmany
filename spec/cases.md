# Cases

A case source gives ordered `EvalCase` values: a JSON Lines or CSV file (`readCases`, `read_cases`), a YAML or TOML file (`@trialkit/cases`, `trialkit.cases`), or rows that an app already has (`casesFromRows`, `cases_from_rows`). All three use one set of case rules.

## Cases from a file

`readCases(path)` in `@trialkit/core/node` and `read_cases(path)` in `trialkit.core` read one UTF-8 `.jsonl` or `.csv` file and return an ordered list of `EvalCase` values. They stream the file, then return its cases; a file with no cases fails. A dataset can use the list as its `cases`. The loader does not set a dataset id or change the dataset hash: the same cases have the same hash inline and from a file. The file extension chooses the format; there is no format option.

- JSON Lines has one case object per non-blank line. It requires `id` and `input` and allows `expected`, `tags`, `metadata`, `skip` and `xfail`. A `null` optional field is absent; `input: null` is a value. An id is a non-empty string, unique in the file. The JSON Lines rules of [the corpus of odd files](run-files.md#the-corpus-of-odd-files) for line ends, blank lines, BOM, UTF-8 replacement, 500 levels and numbers apply unchanged. The [JSON validity rule of the hash](values.md#values-that-are-not-json) also applies to each case, so a number that is not a finite double fails at its line.
- CSV follows RFC 4180 quoting: commas and line ends inside a quoted field are data; `""` is a quote. The first row names columns `id` and `input`, with optional `expected` and `tags`. Other columns become string-valued `metadata`. `input` is a string, including an empty cell; an empty `expected` is absent. Split non-empty `tags` on `;`; an empty cell gives no tags. UTF-8 may start with a BOM. A row must have as many fields as its header, and a duplicate header name is invalid. The readers impose no fixed CSV field-size limit; the returned cases still occupy memory.
- A bad line or row raises a `TypeError` with `<path>:<physical line>: <reason>`. The line is where a CSV row starts, even if a quoted cell spans several lines. Duplicate ids use the same dataset validator reason (`dataset "<path>" has two cases with id "<id>"`); a missing or empty id names `dataset.cases[<index>].id`. The corpus uses `{file}` in a reason for the path of the file.
- An unsupported extension raises `TypeError`; an unreadable file reports `<path>: cannot read the file`, with the operating-system error retained as its cause. `fixtures/read-cases/errors.json` pins extension and unreadable-file messages separately from corpus contents.
- The CSV corpus includes missing, duplicate and absent headers, a header without cases, field-count errors, misplaced and unclosed quotes, escaped quotes, and final rows without a line end.

## Cases from rows

`casesFromRows(rows, { source, lines? })` in `@trialkit/core` and `cases_from_rows(rows, *, source, lines=None)` in `trialkit.core` validate case rows that an app already has, for example from a database or an API. They read no file. They use the rules of the case files: the same fields, ids, metadata, JSON values and reasons. They return the cases in the order of the rows, and a field that is `null` is not given. They do not change `rows`, also when a call throws: a case is a new object, and the values inside it are shared with its row. Each language tests this. The file readers use the same check for each row.

- `source` is a non-empty string that says where the rows came from: a file path, `tickets-api` or a table name. It appears in messages only.
- `lines`, when given, has one positive safe integer for each row: the line of the row in its source. Integral floats such as `1.0` are accepted in Python. Without `lines`, a message names the row by its number.
- A problem is a `TypeError`. `<fn>` is `casesFromRows` or `cases_from_rows`. The checks run in this order, and the first problem wins:
  - `source`: `<fn>: source must be a non-empty string, got <value>`. `<value>` is `describeValue` or `describe_value` of the argument.
  - `rows` is an array (a list in Python): `<source>: cases must be an array`.
  - `rows` has a row: `<source>: no cases`.
  - `lines` has one positive integer for each row: `<fn>: lines must be one positive integer per row, got <value>`.
  - Each row, in order: `<source>:<line>: <reason>` with `lines`, and `<source>: row <n>: <reason>` without. `n` is the place of the row in `rows`, from 1. The reason is the reason of the case files, so the index in `dataset.cases[<index>]` starts at 0.

Within a row, the checks run in this order: object, id, tags, skip, xfail, unknown fields, required input, scalar metadata values, duplicate id, then JSON/hash validation. Python names an array of tags a “list or tuple of strings”; the rest of the row messages match.

`fixtures/case-rows.json` has `description` and `calls`. A call has `why`, `rows`, `options` (`source`, and `lines` when the call gives them) and either `cases`, what the call returns, or `error`, the whole message of the `TypeError`. `{fn}` in an error stands for the name of the function: `casesFromRows` or `cases_from_rows`. The TypeScript test is `packages/core/test/cases.test.ts`, and the Python test is `python/core/tests/test_case_rows.py`.

## YAML and TOML case files

`readYamlCases(path)` and `readTomlCases(path)` in `@trialkit/cases`, and `read_yaml_cases(path)` and `read_toml_cases(path)` in `trialkit.cases`, read one UTF-8 file into ordered cases. A document has exactly one top-level `cases` key. Its value is a non-empty array of the same case objects that a JSON Lines row accepts: `id`, `input`, optional `expected`, `tags`, `metadata`, `skip`, and `xfail`. Unknown top-level and case keys fail. Optional fields with `null` are absent.

YAML uses the 1.2 core schema. A `%YAML` directive must name 1.2. `no` and `on` are strings, `010` is decimal 10, and aliases are refused. A bare timestamp is a plain scalar that starts with an ASCII year (four digits), month and day (one or two digits each), separated by `-`, and then ends or continues with `T`, `t`, space or tab. Quote such text to keep it as a string. Explicit tags, binary values, sets, non-string mapping keys, non-finite numbers, and more than one document fail. A repeated mapping key is refused at the line of the repeat, before any other problem of the document.

LF and CRLF are accepted and read as LF; a lone CR is refused. Raw tabs, C0 controls other than LF/CR, DEL, C1 controls, U+2028, U+2029, U+FFFE and U+FFFF are refused. Use quoted escapes for tabs, controls and Unicode line breaks. A pair of `\u` surrogate escapes becomes one Unicode character; a lone surrogate is not JSON.

TOML uses version 1.0: `[[cases]]` tables and multi-line strings are accepted, with CRLF normalized to LF. TOML 1.1 escapes (`\e`, `\x`), newlines or trailing commas in inline tables, and times without seconds are refused. Dates, times, and non-finite numbers fail. A date or a time fails at the line where its value starts, also when a number is out of range (`1979-02-31`, `25:61:00`): the parsers disagree on those, and they give no line for a value that they accept. An integer must be exactly representable as an ECMAScript double. A case file may nest arrays and mappings at most 64 levels, counting the top-level mapping as level 1; a deeper document fails with `nested deeper than 64 levels`. A problem is a `TypeError` with `<path>:<line>: <reason>`; the reader uses a parser location when it has one. A YAML reader gives the line of each case and of an unknown top-level key. A TOML parser gives none, so a problem in a case reads `<path>: row <n>: <reason>`, with `n` from 1. A `cases` value that is not an array, or that is empty, has no row: the message is `<path>: cases must be an array` or `<path>: no cases` (see [Cases from rows](#cases-from-rows)). The shared `expected.json` uses `{file}` for the file path in a reason.

## Schema and fixtures

- `schemas/cases.schema.json`: the YAML and TOML case-file shape: one `cases` array of case objects. Editors can use its `$id` or a relative path with YAML Language Server and Taplo. The readers also enforce unique ids, JSON values, source locations, and the 64-level limit that JSON Schema cannot express.
- `read-cases/`: JSON Lines and CSV case files with BOMs, CRLF, quoted newlines, null marks and invalid rows. `expected.json` lists the cases or the first line and reason for each problem. Both case readers and the parity property use this corpus.
- `read-case-files/`: YAML and TOML case files, including block and multi-line strings, Unicode, CRLF, YAML 1.2 core scalar boundaries, every refused YAML or TOML value kind, and the `depth-64.yaml`, `depth-65.yaml`, `depth-2000.yaml`, `toml-depth-64.toml`, `toml-depth-65.toml`, and `toml-depth-2000.toml` boundaries. `expected.json` gives either `cases` or the first error: `{ line, reason }`, `{ row, reason }` for a TOML case (a TOML parser gives no line for a case), or `{ reason }` for `cases` that is empty or not an array. `@trialkit/cases`, `trialkit.cases`, and their tests use this corpus.
