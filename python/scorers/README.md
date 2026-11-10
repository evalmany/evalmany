# trialkit-scorers

Deterministic scorers check outputs without a model call. They return named, versioned scores for trialkit runs.

## Install

```sh
pip install trialkit-scorers
```

## Example

```python
from trialkit.core import Dataset, EvalCase, EvalDefinition
from trialkit.scorers import exact, numeric


def answer(question):
    return {"category": "billing", "priority": 2}


definition = EvalDefinition(
    name="triage",
    dataset=Dataset(
        cases=[EvalCase("invoice", "A duplicate charge", {"category": "billing", "priority": 2})]
    ),
    task=answer,
    scorers=[
        exact(
            name="category",
            output=lambda result: result["category"],
            expected=lambda value: value["category"],
        ),
        numeric(
            name="priority",
            output=lambda result: result["priority"],
            expected=lambda value: value["priority"],
            tolerance=1,
        ),
    ],
)
```

- Import `trialkit.scorers`. The only package dependency is `trialkit-core`.
- Every factory option is keyword-only. `output=None` selects the whole task output; an omitted `expected` selects the case's expected value. A fixed value or picker can override it.
- A missing or invalid case `expected` is `error`; invalid output fails the score. `EvalCase.expected=None` means no reference, but explicit `expected=None` on `exact` compares with null. `Scorer` is re-exported from `trialkit.core`.

## Scorers

These follow the shared [TypeScript scorer behavior](https://github.com/lzehrung/trialkit/blob/main/packages/scorers/README.md), with Python keyword names. Core validates every returned `ScoreValue`.

| Export          | Options and defaults                                                                                          | Meaning                                                                                                                                                                                                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`         | `name="exact"`, `ignore_case=False`, `trim=False`, `output=None`, `expected` from case                        | Deep JSON equality. String options apply at every depth. `trim=True` uses ECMAScript whitespace, not Python `str.strip()`. Version `1`.                                                                                                                                                            |
| `includes`      | `name="includes"`, `mode="all"`, `ignore_case=False`, `output=None`, `expected` from case                     | `all` scores the fraction of non-empty needles found; `any` passes if one is found. Version `1`.                                                                                                                                                                                                   |
| `regex`         | `pattern` required (`re.Pattern`), `name="regex"`, `output=None`                                              | Pass if the compiled pattern finds a match in the output string. Version `1`.                                                                                                                                                                                                                      |
| `numeric`       | `name="numeric"`, `tolerance=0`, `scale=None`, `output=None`, `expected` from case                            | Pass within the inclusive tolerance. With a scale, value is `max(0, 1 - difference / scale)`. Version `1`.                                                                                                                                                                                         |
| `set_match`     | `name="set-match"`, `metric="f1"`, `threshold=1`, `output=None`, `expected` from case                         | Compare iterables of strings and finite numbers, except bare strings, bytes and mappings. Metrics: `f1`, `jaccard`, `precision`, `recall`. Two empty sets score 1. Version `1`.                                                                                                                    |
| `edit_distance` | `name="edit-distance"`, `threshold=0.8`, `ignore_case=False`, `output=None`, `expected` from case             | Levenshtein similarity over code points; each string is limited to 10,000 code points. Version `1`.                                                                                                                                                                                                |
| `tool_calls`    | `name="tool-calls"`, `order="exact"`, `args="equal"`, `results="ignore"`, `output=None`, `expected` from case | Check calls with `name`, optional `args` and optional `result`. Order: `exact`, `in_order` (also `inOrder`) or `any`; args and results: `equal`, `subset` or `ignore`, set independently. Non-empty recorded spans take precedence over output, even when they contain no tool calls. Version `2`. |
| `tool_policy`   | `name="tool-policy"`, `allowed=None`, `forbidden=()`, `max_calls=None`, `allow_repeated=True`                 | Binary restrictions on recorded tool calls; no output or expected picker. Version `1`.                                                                                                                                                                                                             |
| `schema`        | `schema` required, `name="schema"`, `output=None`                                                             | `schema["~standard"]["validate"]` is a plain or async callable returning `{"value": ...}` or `{"issues": [{"message": ..., "path": [...]}]}`. Version `1`.                                                                                                                                         |

## Tool call results

```python
from trialkit.scorers import tool_calls

required_result = tool_calls(
    args="ignore",
    results="subset",
    expected=[{"name": "lookup", "result": {"found": True}}],
)
```

With `results="equal"` or `"subset"`, every expected call needs a JSON `result`; `None` is valid. A missing expected result is a dataset error. The scorer reads `gen_ai.tool.call.result` from spans, or `result` from output calls. A missing result or an error-status span never matches. Strings compare as recorded, without JSON parsing. Subsets allow extra object fields at every depth; arrays must have the same length and order. The default `"ignore"` does not check results or span status.

## Recorded tool policy

```python
from trialkit.scorers import tool_calls, tool_policy

required = tool_calls(order="in_order", args="ignore", expected=[{"name": "lookup"}])
limits = tool_policy(
    allowed=["lookup", "fetch"], forbidden=["delete"], max_calls=3, allow_repeated=False
)
```

Set at least one active restriction. `allowed` and `forbidden` are lists or tuples of non-empty, case-sensitive names. `allowed=None` sets no allowlist; `allowed=[]` permits no calls and is an active restriction. A name cannot be both allowed and forbidden. A call outside `allowed` fails and the reason names the first such call. `max_calls` is a finite non-negative integer or integral float; `allow_repeated` is boolean. Options are validated when the scorer is made, and allowed and forbidden names are snapshotted. A repeat has the same name and canonical JSON arguments; missing arguments differ from `None` and `{}`. Error-status tool spans count. Missing spans or an unnamed tool operation are `error`; model-only spans contain zero calls and can pass.

## Whole-string and JSON checks

These checks need no extra option. Each snippet runs in `tests/test_recipes.py`.

```python
import json
import re
from typing import Any

from trialkit.scorers import exact, regex, schema

# Exact match: ignore whitespace at both ends of each string.
same = exact(trim=True)

# Whole-string pattern: the pattern must cover all of the output.
code = regex(pattern=re.compile(r"\A(?:[A-Z]{3}-\d{4})\Z"))


# JSON correctness: wrap any validator in a `~standard` object, and parse the output text first.
def validate_person(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("name"), str):
        return {"value": value}
    return {"issues": [{"message": "expected an object with a string name"}]}


json_person = schema(schema={"~standard": {"validate": validate_person}}, output=json.loads)
```

- `regex` finds a match anywhere in the output. Write `\A(?:p)\Z`, not `^(?:p)$`. `$` also matches before a final newline, so `"ABC-1234\n"` would pass. With `re.MULTILINE`, `^` and `$` match at each line, so a match on one line of several would pass. `\A` and `\Z` match only at the ends of the string, with or without that flag. The group keeps `|` inside the anchors. `regex` does not trim; to trim first, add `output=lambda text: text.strip()`.
- `validate_person` is your own validator function. A `json.loads` error is a `fail` with its message as the reason, not an `error`. JSON that breaks the schema is a `fail` too.
