# trialkit-cases

Load eval cases from YAML or TOML at test declaration. Write case drafts or derive them from trace exports.

## Install

```sh
pip install 'trialkit-cases[yaml]'
```

Requires Python 3.11+ and `trialkit-core`. The `yaml` extra adds `ruamel.yaml>=0.17.11,<0.20`. Install `trialkit-cases` without the extra for TOML, JSON Lines drafts, or trace imports. Before publication, [install from a clone](https://github.com/lzehrung/trialkit/blob/main/README.md#before-the-first-release).

## Example

Save this as `cases.yaml`:

```yaml
# yaml-language-server: $schema=https://raw.githubusercontent.com/lzehrung/trialkit/main/spec/schemas/cases.schema.json
cases:
  - id: refund
    input: How do I get a refund?
    expected: billing
```

```python
from trialkit.cases import read_yaml_cases

cases = read_yaml_cases("cases.yaml")
print(cases[0].id)  # refund
```

Use the returned list as your [dataset's `cases`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#definitions).

## Reference

All functions are synchronous and come from `trialkit.cases`. Paths can be strings or path-like objects.

### Read cases

The readers return ordered `EvalCase` values. Files use UTF-8 and have one top-level `cases` key with a non-empty list. Each case needs `id` and `input`; `expected`, `tags`, `metadata`, `skip`, and `xfail` are optional. `skip` and `xfail` need a non-empty reason string, not a boolean.

#### YAML

`read_yaml_cases(path)` reads one YAML 1.2 document. Quote dates to keep them as text. The reader rejects aliases, duplicate keys, and explicit tags. A missing `ruamel.yaml` parser gives an `ImportError` with the install command.

#### TOML

`read_toml_cases(path)` reads TOML 1.0 with the standard library. Save the equivalent case as `cases.toml` and pass that path to the reader:

```toml
[[cases]]
id = "refund"
input = "How do I get a refund?"
expected = "billing"
```

Both formats cap nesting at 64 levels, including the root. Use the [case schema](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json) with YAML Language Server or Taplo. See the [case-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/cases.md#yaml-and-toml-case-files) for accepted values, encodings, and parser limits.

Invalid content gives a `TypeError` with the path and a line when available (TOML case errors give a row number). An unreadable file gives an `OSError` with the original OS error as `__cause__`.

### Read another YAML file

`read_yaml_mapping(path)` returns a `dict[str, Any]` under the same YAML rules. It requires a mapping but does not check case fields. Empty files and non-mapping roots give a `TypeError`. The judge's [template reader](https://github.com/lzehrung/trialkit/blob/main/python/judge/README.md#template-files) uses it.

### Write a draft

Pass `EvalCase` values, case rows you wrote, or `.rows` from [`generate_cases`](https://github.com/lzehrung/trialkit/blob/main/python/judge/README.md#generate-cases) to `write_cases(path, rows)`.

```python
from trialkit.cases import write_cases

write_cases(
    "draft.yaml", [{"id": "refund", "input": "How do I get a refund?", "expected": "billing"}]
)
```

- `.yaml` and `.yml` write a `cases` array and need the `yaml` extra; `.jsonl` writes canonical JSON Lines. The directory must exist. Rows are validated before the writer creates a new file; an existing draft raises `FileExistsError`.
- A failed write removes its incomplete file. If cleanup fails, an `OSError` names the leftover path and retains the write error as its cause. `KeyboardInterrupt` and `SystemExit` carry the cleanup report as a note instead.
- Read the draft with `read_yaml_cases` or [`read_cases`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#cases-from-a-file), then review it before adding cases to a dataset. See the [draft-file contract](https://github.com/lzehrung/trialkit/blob/main/spec/generated-cases.md) for row rules, null handling, and YAML formatting.

If `ruamel.yaml` is missing, a YAML write raises `ImportError` with the install command and creates no file. YAML keeps integers a double can represent exactly (such as `2**60`) and writes others as rounded floats (such as `2**63 - 1`).

### Cases from traces

`read_traces(paths)` reads OTLP/JSON, Phoenix OTLP pages, and Langfuse Observations API v2 rows. Pass export files or folders of `.jsonl` files. Review `problems` before using `traces`: a bad trace can leave valid siblings. The [trace contract](https://github.com/lzehrung/trialkit/blob/main/spec/traces.md) defines formats, limits, and diagnostics.

For this offline example, save the [synthetic export](https://github.com/lzehrung/trialkit/blob/main/spec/fixtures/traces/otel.jsonl) as `otel.jsonl`. Redact production data before writing either file.

```python
from trialkit.cases import cases_from_traces, read_traces, write_cases, write_trace_evidence

found = read_traces(["otel.jsonl"])
if found.problems:
    raise ValueError("Review trace import problems before drafting cases.")
draft = cases_from_traces(found.traces, redact=None, where={"error": True})
if draft.cases:
    write_cases("draft.jsonl", draft.cases)
    write_trace_evidence("draft.evidence.jsonl", draft.evidence)
```

`cases_from_traces(traces, ...)` hashes the redacted input for the case ID, adds a `trace` tag and flat `trace.*` metadata, and drops duplicate IDs or inputs. Observed output and spans go into `evidence`, not the case's `expected`. `write_trace_evidence(path, evidence)` writes canonical JSON Lines to a new file.

#### Options

| Option     | Default            | Meaning                                                                                                                                                                                                                |
| ---------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redact`   | Required keyword   | Return a redacted `TraceContent` dict synchronously. Use `None` to keep original data intentionally.                                                                                                                   |
| `where`    | `None` (no filter) | `TraceWhere`: `error=True` requires an error span, `attributes` matches resource or span values, and `score_below` requires present, finite scores strictly below the given thresholds. All active clauses must match. |
| `input`    | `"input.value"`    | First span attribute of this name in source order, or a synchronous picker of a `Trace`.                                                                                                                               |
| `output`   | `"output.value"`   | Selects observed output the same way as `input`.                                                                                                                                                                       |
| `existing` | `()`               | Existing cases whose IDs and canonical inputs rule out duplicates.                                                                                                                                                     |
| `limit`    | `50`               | Maximum new cases, newest first. Must be a positive safe integer.                                                                                                                                                      |

- `redact` covers all trace data in the result, including skipped trace IDs and reasons. See the [trace contract](https://github.com/lzehrung/trialkit/blob/main/spec/traces.md) for the callback fields and limits.
- A picker returns `MISSING` (from `trialkit.cases`) for absence; `None` is JSON null. Missing input skips the trace; missing output omits that evidence field.
- `TraceCasesResult` holds `cases`, `evidence`, `matched`, `discarded`, `skipped`, and `stopped_by` (`"limit"` only if the limit excluded a new case; `None` otherwise).
- After the first excluded new case, projection stops calling pickers and `redact`. `matched` still counts all traces that pass the filter.

The module exports `ReadTracesResult`, `SkippedTrace`, `Trace`, `TraceCasesResult`, `TraceContent`, `TraceEvidence`, `TraceProblem`, and `TraceWhere`.
