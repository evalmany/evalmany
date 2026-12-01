# trialkit-scorers

Deterministic scorers check outputs without a model call. They return named, versioned scores for trialkit runs.

`exact`'s `ignore_case` and `trim`, and the case flags of `includes` and `edit_distance`, require booleans (default `False`). Strings such as `"false"` are rejected when the scorer is created.

## Install

```sh
pip install trialkit-scorers
```

Requires Python 3.11 or later and `trialkit-core` only. `Scorer` is re-exported from `trialkit.core`.

## Example

```python
from trialkit.core import Dataset, EvalCase, EvalDefinition
from trialkit.scorers import exact, numeric


def answer(question: str) -> dict[str, str | int]:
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

- Every factory option is keyword-only. `output` picks what to score from the task output (default: all of it). `expected` is a fixed value, or a picker that gets the case's expected value (default: that value).
- A bad option or constant `expected` raises `TypeError` or `ValueError` when you create the scorer (`exact` checks its values when it scores). When the scorer uses the case expectation, a missing or rejected reference is an `error`; an output that the scorer refuses fails the score. `numeric`, `set_match`, `includes`, `edit_distance` and `membership` check the reference before selecting or validating output. A valid fixed `expected` option takes precedence over the case expectation and does not require one. `exact(expected=None)` compares with null, but `EvalCase.expected=None` means no reference.
- The twin is [`@trialkit/scorers`](https://github.com/lzehrung/trialkit/blob/main/packages/scorers/README.md); [`spec/scorers.md`](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md) pins the shared fixtures. Python differs in `snake_case` names (`in_order`), a compiled `re.Pattern` for `regex`, a validator function for `schema`, and `ValueError` where TypeScript throws `RangeError`.

## Scorers

Scorer versions are `exact: 5`, `numeric: 4`, `includes: 4`, `edit_distance: 4`, `bleu: 3`, `set_match: 4`, `rouge: 3`, `membership: 3`, `tool_calls: 7`, `schema: 2`, `tool_policy: 3`, `loop_check: 2` and `regex: 2`. All except `tool_policy` and `loop_check` take `output`; all except `regex`, `schema`, `tool_policy` and `loop_check` take `expected`.

Python accepts tuples as array sequences only where the TypeScript scorer accepts arrays. `exact` compares a tuple with a list element by element, including nested sequences.

Passing set-match, edit-distance, ROUGE and BLEU reasons retain three decimals. Failing reasons print the raw compared score, so they cannot round up to a missed threshold.

If an `expected` picker returns `None` for a present case reference, the error says `expected picker returned no value for case <id>`. A missing case reference still says `case <id> has no expected value`, and the picker is not called.

| Scorer          | Options and defaults                                                                                                  | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`         | `name="exact"`, `ignore_case=False`, `trim=False`                                                                     | Iterative JSON equality, at most 500 container levels. The string options apply to values, not keys; `trim` removes ECMAScript whitespace.                                                                                                                                                                                                                                                                                                                                                                       |
| `includes`      | `name="includes"`, `mode="all"`, `ignore_case=False`                                                                  | `expected` is a non-empty string or a non-empty list of them. `all` scores the fraction found; `any` passes on one.                                                                                                                                                                                                                                                                                                                                                                                              |
| `regex`         | `pattern` (required `re.Pattern`), `name="regex"`                                                                     | Passes on a match anywhere in the output.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `numeric`       | `name="numeric"`, `tolerance=0`, `scale=None`                                                                         | Passes when the difference is at most `tolerance`. With `scale`, the value is `max(0, 1 - difference / scale)` and the pass rule stays.                                                                                                                                                                                                                                                                                                                                                                          |
| `set_match`     | `name="set-match"`, `metric="f1"`, `threshold=1`                                                                      | Compares iterables of strings and finite numbers. `metric` is `f1`, `jaccard`, `precision` or `recall`; the score passes at `threshold` or more.                                                                                                                                                                                                                                                                                                                                                                 |
| `edit_distance` | `name="edit-distance"`, `threshold=0.8`, `ignore_case=False`                                                          | Passes when `1 - levenshtein / longest`, over code points, reaches `threshold`. A string has at most 10,000 code points.                                                                                                                                                                                                                                                                                                                                                                                         |
| `tool_calls`    | `name="tool-calls"`, `order="exact"`, `args_match="equal"`, `results_match="ignore"`                                  | Calls are mappings with a `name` and optional `args` and `result`. `order` is `exact` (the same list), `in_order` (the expected calls in order, extras allowed) or `any` (in any order, extras allowed). `args_match` and `results_match` are `equal`, `subset` or `ignore`. Each list has at most 2,000 calls, and at most 256 with `order="any"`, whose search grows with the cube of the lists; more raise `ValueError`. Two lists of 2,000 calls take about 2 s. Recorded spans take precedence over output. |
| `tool_policy`   | `name="tool-policy"`, `allowed=None`, `forbidden=()`, `max_calls=None`, `allow_repeated=True`, `max_consecutive=None` | Binary restrictions on recorded tool calls. See [Recorded tool policy](#recorded-tool-policy).                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `loop_check`    | `name="loop-check"`, `max_stagnant=None`, `max_recursion=None`                                                        | Pass or fail on stagnant model outputs, a repeated ancestor name, or both. See [Recorded loop checks](#recorded-loop-checks).                                                                                                                                                                                                                                                                                                                                                                                    |
| `schema`        | `schema` (required validator), `name="schema"`                                                                        | `schema` is a plain or async function of the output. Its result needs `issues` or `value`, read by shape (a dict, or an object with attributes). Issues that are not `None` are a list of objects with a string `message` and an optional `path`, and they fail the score. Any other result is misuse (`error`).                                                                                                                                                                                                 |

Numbers follow ECMAScript doubles, Python integers included. `exact` converts numeric leaves before comparison, also inside lists and objects, and keeps booleans distinct. `numeric` retains double `tolerance` and `scale` values, so its reason describes the values used.

`includes` copies a fixed expected list at creation. Later changes to the caller's list do not affect it.

`schema` runs a plain output picker off the event loop. A plain validator shares the same worker call; an async validator runs on the event loop after selection.

`exact` refuses a nonfinite expected number as misuse when it reaches that atom, also in a fixed or nested reference. A nonfinite output never passes. Earlier differences still end comparison before later atoms are read.

A throwing expected-value picker is reference-selection misuse with scorer and case context. An ordinary exception while validating a reference during a trial is also misuse and records no score. Infrastructure and cancellation retain their classification. An ordinary exception when selecting or validating output still fails the score.

Ignoring tool arguments does not read the `args` field, in fixed expectations or output. Lazy argument accessors can remain unmaterialized during name-only matching.

## Lexical similarity and membership

```python
from trialkit.scorers import bleu, membership, rouge

overlap = rouge(variant="rougeL", stem=True, threshold=0.5)
translation = bleu(weights=[0.25, 0.25, 0.25, 0.25], threshold=0.5)
category = membership(expected=["billing", "technical support"])
```

| Scorer       | Options and defaults                                                | Rule                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------ | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rouge`      | `name="rouge"`, `variant="rouge1"`, `stem=True`, `threshold=0.5`    | ROUGE-1, ROUGE-2 or ROUGE-L F-measure from 0 to 1. `variant` is `"rouge1"`, `"rouge2"` or `"rougeL"`. Lowercase ASCII-alphanumeric tokens, with optional NLTK-default Porter stemming of tokens longer than three characters. Either side without tokens scores 0.                                                                                                                              |
| `bleu`       | `name="bleu"`, `weights=None` (uniform orders 1–4), `threshold=0.5` | Sentence BLEU from 0 to 1, clipped counts, closest-reference brevity penalty (shorter wins ties), Chen and Cherry method 1 smoothing, epsilon 0.1. No unigram match scores 0. Weights are a list or tuple of one to four finite non-negative numbers, sum within 1e-9 of 1. Copy at most four entries from built-in storage; reject other sequence protocols. Tokens keep case and punctuation. |
| `membership` | `name="membership"`                                                 | Binary normalized equality against any reference, not substring search. Fold ASCII `A`–`Z` to `a`–`z`; preserve non-ASCII code points. Delete ASCII punctuation, remove articles `a`, `an`, `the` using only `a-z0-9_` as word characters, then collapse whitespace. Empty output fails; non-empty punctuation-only or article-only output can match an empty normalization.                    |

All three take `output=None` (the output itself) and `expected` (the case reference), as a fixed value or picker. ROUGE takes one string reference; BLEU and membership also take lists or tuples of 1 to 100 strings, copied at creation. Thresholds must be finite numbers from 0 through 1; equality passes. Unknown keyword options are rejected.

BLEU uses the same fixed double-arithmetic log/exp calculation in both languages. Unigram weights `[1]` without a brevity penalty return the precision directly: 3/10 passes at `0.3`, and 7/20 passes at `0.35`. The recorded value is the value compared to the threshold.

Membership validates all normalized alternatives before reading output, including the 1,000-token limit after article removal. A matching first alternative cannot hide an invalid later one.

ROUGE and BLEU validate references before selecting output. Edit-distance checks the reference's code-point limit after optional lowercasing at the same stage, so a dataset defect is an error, not a bad model answer.

BLEU and membership split only on ECMAScript whitespace: U+FEFF separates tokens, but U+0085 and U+001C–001F do not. Do not substitute `str.strip()` or `str.split()`. There is no Unicode normalization. Each string has at most 10,000 code points and 1,000 tokens; more raises `ValueError`. ROUGE-L uses two rows and at most 1,000,000 cell updates. Computation blocks timers. The [shared lexical contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#lexical-scorers) cites the reference implementations and pins the whitespace and smoothing differences from DeepEval.

## Tool call results

```python
from trialkit.scorers import tool_calls

required_result = tool_calls(
    args_match="ignore",
    results_match="subset",
    expected=[{"name": "lookup", "result": {"found": True}}],
)
```

With `results_match="equal"` or `"subset"`, every expected call needs a JSON `result` (`None` is valid); a missing one is a dataset error. The scorer reads `gen_ai.tool.call.result` from the recorded spans, or `result` from the calls of the output. A call with no result, or from a span with error status, never matches. Strings compare as recorded, without JSON parsing. A subset allows extra object fields at every depth; arrays need the same length and order. The default, `"ignore"`, checks neither results nor span status.

The scorer reads each compared result once through the mapping's item lookup. It does not read ignored results. A `KeyError` that is not an infrastructure error means the result is missing. The scorer checks a fixed `expected` at creation, before any trial. During a trial, infrastructure errors from reading a result end the trial in `error`, whether the result is in the reference or in the output.

## Recorded tool policy

```python
from trialkit.scorers import tool_calls, tool_policy

required = tool_calls(order="in_order", args_match="ignore", expected=[{"name": "lookup"}])
limits = tool_policy(
    allowed=["lookup", "fetch"], forbidden=["delete"], max_calls=3, allow_repeated=False
)
no_loops = tool_policy(max_consecutive=2)  # A, A, A and A, B, A, B, A, B fail
```

- Set at least one restriction. `allowed` and `forbidden` hold non-empty, case-sensitive names; `allowed=None` sets no allowlist, `allowed=[]` permits no call, and a name cannot be in both. The reason names the first disallowed call.
- `max_calls` is a finite integer ≥ 0 (an integral float is accepted), and `allow_repeated` is a boolean. Creation validates the options and copies the names. A repeat has the same name and canonical JSON arguments; missing arguments differ from `None` and `{}`.
- Spans with error status count as calls. Missing spans, or a tool operation with no name, are an `error`; spans of model calls only hold zero tool calls and can pass.
- `max_consecutive` finds a loop: a block of one or more tool calls that occurs more than that many times in a row, whatever the block length. It is a finite integer ≥ 1 (an integral float is accepted), unset by default, and counts as a restriction. Calls are the same by name and canonical JSON arguments, whatever their status, so failed retries count. Model spans between calls do not break a run, but another call does: `max_consecutive=2` passes `A, x1, A, x2, A` and `A, B, A, B, A`, and fails `A, A, A` with `calls 1-3 repeat tool "A" with identical arguments 3 times in a row (maximum 2)`. A longer block is named by the calls of its first occurrence. The checks run in this order: the allowlist, `max_calls`, then call by call a forbidden name, a repeat (`allow_repeated=False`) and a loop; the first violation is the reason. For polling, leave it unset or raise it. Version `3` added it; stored scores of version `2` have no loop rule.

## Recorded loop checks

`loop_check` fails a recorded trace, not the task output. Set `max_stagnant`, `max_recursion`, or both. Each limit is an integer of 1 or more; an integral float is accepted. Missing or empty spans are an error. The score is 1 or 0, version `2`. Repeated tool calls stay on `tool_policy`. Every message part needs a non-empty string `type`; malformed discriminators are invalid evidence, not a text-free model call.

Ancestor-name counts use one iterative forest traversal. Only the selected span's ancestor chain is materialized; the first violation still follows record order.

```python
from trialkit.scorers import loop_check

loops = loop_check(max_stagnant=2, max_recursion=2)
```

- `max_stagnant` fails when consecutive model calls repeat output text longer than the limit. A tool span between them does not break the run. A model call with no text ends the run, and a recorded empty string is not an absent attribute. Text is `gen_ai.output.messages`. Matching ignores case and ECMAScript whitespace, including U+FEFF and not U+0085. The reason names the model-call positions and the span ids.
- `max_recursion` fails when a span name occurs more than the limit on the chain from that span to the root. Siblings do not count. The reason names the span, the name and the chain.
- Both findings are recorded in `data`, including a check that passed. When both fail, the stagnant reason is the score reason. There is no weighted score.

## Whole-string and JSON checks

These checks need no extra option.

```python
import json
import re
from typing import Any

from trialkit.scorers import exact, regex, schema

# Exact match: ignore whitespace at both ends of each string.
same = exact(trim=True)

# Whole-string pattern: the pattern must cover all of the output.
code = regex(pattern=re.compile(r"\A(?:[A-Z]{3}-[0-9]{4})\Z"))


# JSON correctness: pass your validator function, and parse the output text first.
def validate_person(value: Any) -> dict[str, Any]:
    if isinstance(value, dict) and isinstance(value.get("name"), str):
        return {"value": value}
    return {"issues": [{"message": "expected an object with a string name"}]}


json_person = schema(schema=validate_person, output=json.loads)
```

- `regex` matches anywhere in the output. For a whole-string match write `\A(?:p)\Z`, not `^(?:p)$`: `$` also matches before a final newline (`"ABC-1234\n"` would pass), and with `re.MULTILINE` `^` and `$` match at every line. The group keeps `|` inside the anchors. `regex` does not trim: add `output=lambda text: text.strip()` to trim first.
- In a `str` pattern, `\d`, `\w` and `\s` match Unicode characters too: `\d{4}` accepts `"١٢٣٤"` (Arabic-Indic digits), where the TypeScript `\d` matches `0-9` only. Write `[0-9]`, or compile with `re.ASCII`, for the same check in both languages.
- `validate_person` is your own validator function. A `json.loads` error is a `fail` with its message as the reason, not an `error`. JSON that breaks the schema is a `fail` too. A validator exception is a `fail` unless it describes infrastructure: the [error rule](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md) is shared with TypeScript.
