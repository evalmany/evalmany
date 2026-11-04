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
| `schema`        | `schema` required, `name="schema"`, `output=None`                                                 | A mapping with `"~standard": {"validate": callable}`. The callable returns `{"value": ...}` or `{"issues": [{"message": ..., "path": [...]}]}` and may be async. Version `1`.                                                          |
