# trialkit-core

The Python side of [`@trialkit/core`](../../packages/core/README.md). It has the shared building blocks of trialkit: canonical JSON, the dataset hash, the Wilson interval and the rate difference. The runner, the events and the reporters are not built yet.

Pre-release: nothing is published yet.

## Install

```sh
pip install trialkit-core
```

Python 3.11 or later. No dependencies. The distribution is `trialkit-core`. You import it as `trialkit.core`: `trialkit` is a PEP 420 namespace package, so other trialkit distributions can add `trialkit.scorers` and so on.

## Example

```python
from trialkit.core import Rate, dataset_hash, rate_difference, wilson

print(wilson(19, 20))  # Interval(low=0.763868806553258, high=0.9911185511992047)
print(rate_difference(Rate(18, 20), Rate(12, 20)))
# RateDifference(difference=0.30000000000000004, low=0.029360758158362643, high=0.5252791609301132)

cases = [
    {"id": "france", "input": "France", "expected": "Paris"},
    {"id": "japan", "input": "Japan", "expected": "Tokyo"},
]
print(dataset_hash(cases))  # sha256:...
```

## API

Everything below is exported from `trialkit.core`.

### `canonical_json(value) -> str`

JSON with object keys sorted by UTF-16 code units and ECMAScript number formatting, as in RFC 8785. It gives the same bytes as the TypeScript `canonicalJson` in `@trialkit/core/util`.

It accepts JSON values only: dicts with string keys, lists and tuples, strings, finite numbers, booleans and `None`. Anything else raises a `TypeError`: a lone surrogate, an object key that is not a string, a `NaN` or infinite number, a number that is too large, `bytes`, a `set`, or an object of another type.

### `dataset_hash(cases) -> str`

Returns `sha256:<hex>` of the canonical JSON of the cases. `cases` is a sequence of mappings. Each case contributes the fields `id`, `input`, `expected`, `tags`, `metadata`, `skip` and `xfail` that it has. The dataset id is not part of the hash. The result equals `RunResult.datasetHash` in `@trialkit/core` for the same cases.

### `wilson(passes, n) -> Interval`

The 95% Wilson score interval of a pass rate. With `n = 0` the interval is `Interval(0.0, 1.0)`. It raises a `ValueError` unless `passes` and `n` are integers with `0 <= passes <= n`. A `bool` is not an integer here.

### `rate_difference(a, b) -> RateDifference`

The difference `a - b` of two independent pass rates, with its 95% interval (Newcombe's hybrid score method, from the two Wilson intervals). `a` and `b` are `Rate` values. It raises a `ValueError` when `a.n` or `b.n` is `0`, or when the counts are not valid for `wilson`.

### Types

- `Interval(low, high)`.
- `Rate(passes, n)`.
- `RateDifference(difference, low, high)`.

All three are frozen dataclasses with `slots`.

## Parity with TypeScript

The two languages must give the same results. The files in [`spec/fixtures`](../../spec/fixtures) hold the expected values, and the tests of both languages read them:

| Fixture                | What it checks                                                           |
| ---------------------- | ------------------------------------------------------------------------ |
| `numbers.json`         | The canonical JSON of numbers.                                           |
| `canonical-json.json`  | The canonical JSON of strings and objects, and strings that are invalid. |
| `dataset-hash.json`    | A dataset and its hash.                                                  |
| `wilson.json`          | Wilson intervals, to 1e-12.                                              |
| `rate-difference.json` | The difference of two rates, to 1e-4.                                    |

The Python tests are in `python/core/tests`. The module also has `py.typed`, so type checkers use its annotations.

The TypeScript package exports `canonicalJson` from its `@trialkit/core/util` subpath. It does not export `datasetHash`: the dataset hash appears there as `RunResult.datasetHash`.

## Planned

Not built yet: the types, the runner (trials, policies, outcomes, set checks), the events, the reporters and the pytest adapter. They are planned for milestone M5 (see [docs/design.md](../../docs/design.md), section 14). When they exist, they will follow the same event schema (`spec/schemas/events.schema.json`) and the same file names as `@trialkit/core`.
