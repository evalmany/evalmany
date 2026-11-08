# trialkit-cases

Read eval cases from YAML or TOML and use them with [`trialkit-core`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md). TOML needs no extra dependency; YAML uses the optional `ruamel.yaml` parser.

## Install

```sh
pip install trialkit-cases
pip install 'trialkit-cases[yaml]'  # also install the YAML parser
```

The `yaml` extra accepts `ruamel.yaml>=0.17.11,<0.20`. No other dependencies: your installed parser is used. CI runs the case-file tests with ruamel.yaml 0.17.11 and the locked version.

## Read cases

```python
from trialkit.cases import read_toml_cases, read_yaml_cases
from trialkit.core import Dataset

yaml_cases = read_yaml_cases("cases.yaml")
toml_cases = read_toml_cases("cases.toml")
dataset = Dataset(id="support-v1", cases=yaml_cases)
```

Both functions read UTF-8 files synchronously and return ordered `EvalCase` values. `read_yaml_cases(path)` reads one YAML 1.2 document; `read_toml_cases(path)` reads a TOML document. The path can be a string or a path-like object. The YAML parser is loaded only when `read_yaml_cases` is called.

Each file has a top-level `cases` array and no other top-level keys. For example, `cases.yaml` can contain:

```yaml
cases:
  - id: refund
    input: |
      Please refund my order.
      It arrived damaged.
    expected: refund
    tags: [support]
```

The same case in `cases.toml`:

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

Case fields and their validation match [`read_cases`](https://github.com/lzehrung/trialkit/blob/main/python/core/README.md#cases-from-a-file). Inputs and expected values must be JSON values. Quote dates when they are text: YAML timestamps, TOML dates and times, binary values, sets, non-string keys, non-finite numbers and integers that a double cannot represent exactly are rejected. YAML aliases, explicit tags, duplicate keys and multiple YAML documents are rejected. A document permits at most 64 nested arrays and mappings, counting the top-level mapping as level 1.

Invalid documents or cases raise `TypeError` with the path and reason. Parser errors include a location when available. A problem in a case of a TOML file names the row: `<path>: row <n>: <reason>`. A missing YAML parser raises `ImportError` with the install command. The [case document schema](https://github.com/lzehrung/trialkit/blob/main/spec/schemas/cases.schema.json) supports YAML language servers and Taplo.
