# trialkit-scorers

Deterministic scorers check an output without a model call. They return named, versioned scores for trialkit runs.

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

- Install `trialkit-scorers` and import `trialkit.scorers`. The only package dependency is `trialkit-core`.
- Every option is keyword-only. Each `output` picker defaults to the whole task output. Each `expected` option defaults to the case's `expected`; it can instead be a fixed value or a picker of that field. A missing or invalid case `expected` ends the trial in `error`; invalid output fails the score. `None` on an `EvalCase` means no expected value. An explicit `expected=None` on `exact` compares with null.
- Every scorer returns `ScoreValue`; core validates it with the same validator as a custom scorer. `Scorer` is re-exported from `trialkit.core`.

`exact(trim=True)` trims ECMAScript whitespace in both languages, not Python's broader `str.strip()` set.

| Export          | Options and defaults                                                                              | Behavior                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`         | `name="exact"`, `ignore_case=False`, `trim=False`, `output=None`, `expected` from case            | Deep equality on JSON values; folding applies to strings at every depth. Version `1`.                                                                                                                                                  |
| `includes`      | `name="includes"`, `mode="all"`, `ignore_case=False`, `output=None`, `expected` from case         | `all` scores the fraction found; `any` passes if one is found. Needles must not be empty. Version `1`.                                                                                                                                 |
| `regex`         | `pattern` required (`re.Pattern`), `name="regex"`, `output=None`                                  | Passes if the compiled pattern finds a match in the output string. Version `1`.                                                                                                                                                        |
| `numeric`       | `name="numeric"`, `tolerance=0`, `scale=None`, `output=None`, `expected` from case                | Passes within the inclusive tolerance. With a scale, the value is `max(0, 1 - difference / scale)`. Version `1`.                                                                                                                       |
| `set_match`     | `name="set-match"`, `metric="f1"`, `threshold=1`, `output=None`, `expected` from case             | Compares iterables of strings and finite numbers, except bare strings, bytes and mappings; `metric` is `f1`, `jaccard`, `precision` or `recall`. Two empty sets score 1. Version `1`.                                                  |
| `edit_distance` | `name="edit-distance"`, `threshold=0.8`, `ignore_case=False`, `output=None`, `expected` from case | Levenshtein similarity over code points. Each string is limited to 10,000 code points. Version `1`.                                                                                                                                    |
| `tool_calls`    | `name="tool-calls"`, `order="exact"`, `args="equal"`, `output=None`, `expected` from case         | Checks calls `{ "name": ..., "args": ... }`; `order` is `exact`, `in_order` (also `inOrder`) or `any`; `args` is `equal`, `subset` or `ignore`. Uses recorded `ctx.spans` when non-empty, even if no span is a tool call. Version `2`. |
| `tool_policy`   | `name="tool-policy"`, `forbidden=()`, `max_calls=None`, `allow_repeated=True`                     | Binary restrictions on recorded tool calls only; no output or expected picker. Version `1`.                                                                                                                                            |
| `schema`        | `schema` required, `name="schema"`, `output=None`                                                 | A mapping with `"~standard": {"validate": callable}`. The callable returns `{"value": ...}` or `{"issues": [{"message": ..., "path": [...]}]}` and may be async. Version `1`.                                                          |

## Recorded tool policy

`tool_policy` enforces limits without duplicating `tool_calls` matching:

```python
from trialkit.scorers import tool_calls, tool_policy

required = tool_calls(order="in_order", args="ignore", expected=[{"name": "lookup"}])
limits = tool_policy(forbidden=["delete"], max_calls=3, allow_repeated=False)
```

- `name` defaults to `"tool-policy"` and must be non-empty. `forbidden` is a list or tuple of non-empty, case-sensitive tool names; default: `()`. `max_calls` is a finite nonnegative integer (an integral float is accepted); `None` means no maximum. `allow_repeated` is a boolean; default: `True`. Set at least one active restriction. Invalid options fail when the scorer is made; forbidden names are snapshotted.
- A repeated call has the same name and canonical JSON arguments. Object key order does not matter. Missing arguments differ from explicit `None` and `{}`. Named tool spans with error status still count toward every restriction. A violation scores 0 and fails; otherwise the score is 1.
- The scorer reads `ctx.spans`, never the task output or case expected value. Missing or empty recorded spans, or a tool operation without a non-empty name, end the trial in `error`. Model-only recorded spans contain zero tool calls and can pass. Use `tool_calls` for required tools and exact, in-order or unordered matching.
