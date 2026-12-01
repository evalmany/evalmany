# @trialkit/scorers

Deterministic scorers for values, strings, sets, tool calls, and schemas. They make no model calls.

`exact`'s `ignoreCase` and `trim`, and the case flags of `includes` and `editDistance`, require booleans (default `false`). Strings such as `"false"` are rejected when the scorer is created.

## Install

```sh
npm install --save-dev @trialkit/scorers @trialkit/core
```

Requires Node.js 22.23.4 or later and TypeScript 5.4 or later. Peer: `@trialkit/core`; no other dependencies. Install your own Standard Schema v1 validator for `schema`.

## Example

```ts
import { defineEval } from '@trialkit/core';
import { exact, numeric } from '@trialkit/scorers';

const evaluation = defineEval({
  name: 'answer',
  dataset: { cases: [{ id: 'one', input: 'one', expected: 1 }] },
  task: (input) => (input === 'one' ? 1 : 0),
  scorers: [exact(), numeric({ name: 'near', tolerance: 0.1 })],
});
```

- Give scorers unique names within an eval; in the test form use `await score(scorer, output, expected?)`.
- Invalid thresholds, modes, patterns, and most constant expected values throw at creation; `exact` checks JSON when scoring.
- For model-based judges see [`@trialkit/judge`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md).

## Reference

Exports: `exact`, `includes`, `regex`, `numeric`, `setMatch`, `toolCalls`, `toolPolicy`, `loopCheck`, `editDistance`, `schema`, `rouge`, `bleu`, `membership`, and the core `Scorer` type. Types: `ExactOptions`, `IncludesOptions`, `RegexOptions`, `NumericOptions`, `SetMatchOptions`, `SetMetric`, `SetItem`, `ToolCallsOptions`, `ToolCallSpec`, `ToolCallMatch`, `ToolCallOrder`, `ToolPolicyOptions`, `LoopCheckOptions`, `LoopCheckData`, `StagnantFinding`, `RecursionFinding`, `EditDistanceOptions`, `SchemaOptions`, `StandardSchemaV1`, `RougeOptions`, `RougeVariant`, `BleuOptions`, `MembershipOptions`.

Scorer versions are `exact: '5'`, `numeric: '4'`, `includes: '4'`, `editDistance: '4'`, `bleu: '3'`, `setMatch: '4'`, `rouge: '3'`, `membership: '3'`, `toolCalls: '7'`, `schema: '2'`, `toolPolicy: '3'`, `loopCheck: '2'` and `regex: '2'`. All except `toolPolicy` and `loopCheck` accept an `output` picker (default: the output); all except `regex`, `schema`, `toolPolicy` and `loopCheck` accept `expected` (default: the case's expected value). `expected` may be a constant or a picker called with the case's expected value, not the case; it is not called when that value is absent or null. A fixed `exact({ expected: null })` still compares with null. Picker types can be inferred from an annotated parameter.

An unannotated picker parameter is `unknown`, including inside `defineEval`. Annotate the picker's parameter to infer its input and output types.

| Option                           | Default            | Meaning                                                                                                                               |
| -------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                           | Factory name below | Scorer name; override for uniqueness.                                                                                                 |
| `exact.ignoreCase`, `exact.trim` | `false`, `false`   | Apply to every string value at any depth; object keys compare as written.                                                             |
| `includes.mode`                  | `'all'`            | `'all'` requires all expected strings; `'any'` requires one.                                                                          |
| `includes.ignoreCase`            | `false`            | Compare without case.                                                                                                                 |
| `regex.pattern`                  | Required           | `RegExp` to match; a copy resets global/sticky state on each call.                                                                    |
| `numeric.tolerance`              | `0`                | Maximum absolute difference; finite and >= 0.                                                                                         |
| `numeric.scale`                  | None               | Finite positive number for partial credit `max(0, 1 - difference / scale)`; otherwise value is 0 or 1.                                |
| `setMatch.metric`                | `'f1'`             | `SetMetric`: `'f1'`, `'jaccard'`, `'precision'`, or `'recall'`.                                                                       |
| `setMatch.threshold`             | `1`                | Minimum metric, from 0 through 1.                                                                                                     |
| `toolCalls.order`                | `'exact'`          | `ToolCallOrder`: exact list, expected calls in order (`'inOrder'`), or in any order (`'any'`).                                        |
| `toolCalls.argsMatch`            | `'equal'`          | `ToolCallMatch`: `'equal'`, recursive object `'subset'` with equal arrays, or `'ignore'`.                                             |
| `toolCalls.resultsMatch`         | `'ignore'`         | `'equal'` or recursive object `'subset'` compares JSON results, independent of `argsMatch`; `'ignore'` skips results.                 |
| `toolPolicy.allowed`             | No allowlist       | Case-sensitive non-empty names that may be called; `[]` permits no calls.                                                             |
| `toolPolicy.forbidden`           | `[]`               | Case-sensitive non-empty names that must not be called.                                                                               |
| `toolPolicy.maxCalls`            | No limit           | Maximum calls, a non-negative integer.                                                                                                |
| `toolPolicy.allowRepeated`       | `true`             | Allow repeated tool names with identical canonical JSON arguments.                                                                    |
| `toolPolicy.maxConsecutive`      | No limit           | Most times in a row a block of one or more tool calls may occur, an integer of 1 or more. `2` fails `A, A, A` and `A, B, A, B, A, B`. |
| `editDistance.threshold`         | `0.8`              | Minimum similarity, from 0 through 1.                                                                                                 |
| `editDistance.ignoreCase`        | `false`            | Compare without case.                                                                                                                 |
| `schema.schema`                  | Required           | A `StandardSchemaV1` validator, including async validators.                                                                           |

| Scorer (default name)              | Result and limits                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact` (`'exact'`)                | Iterative equality of plain JSON values, at most 500 container levels. `undefined` output does not match.                                                                                                                                                                                                                                                                                           |
| `includes` (`'includes'`)          | String output and one non-empty expected string or non-empty array of them. `all` returns the fraction found; `any` returns 0 or 1.                                                                                                                                                                                                                                                                 |
| `regex` (`'regex'`)                | String output; value is 1 on a match, otherwise 0.                                                                                                                                                                                                                                                                                                                                                  |
| `numeric` (`'numeric'`)            | Finite numbers pass when absolute difference <= `tolerance`; `scale` changes the value, not the pass rule.                                                                                                                                                                                                                                                                                          |
| `setMatch` (`'set-match'`)         | Compares sets of `SetItem` (strings or finite numbers); duplicates count once, bare strings are invalid, two empty sets score 1, and reasons list up to 10 missing and 10 extra items.                                                                                                                                                                                                              |
| `toolCalls` (`'tool-calls'`)       | Compares lists of `ToolCallSpec`, `{ name, args?, result? }`: at most 2000 calls in each, and at most 256 with `order: 'any'`, whose search for an assignment grows with the cube of the lists; more throw `RangeError`. Computation blocks timers: about 0.5 s for two lists of 2000 calls. Non-empty recorded spans take precedence over output; error spans match only when results are ignored. |
| `toolPolicy` (`'tool-policy'`)     | Applies restrictions to recorded `execute_tool` spans, not output or expected values; value is 1 or 0.                                                                                                                                                                                                                                                                                              |
| `editDistance` (`'edit-distance'`) | Similarity is `1 - levenshtein / longest` in code points, or 1 for two empty strings. No Unicode normalization; strings over 10000 code points throw `RangeError`. Computation blocks timers.                                                                                                                                                                                                       |
| `schema` (`'schema'`)              | Reads the result by its shape, so a class instance works, as ArkType's does. It needs `issues` or `value`. Issues that are not null are an array of objects with a string `message` and a valid `path`, and they fail the score. Any other result is misuse (`error`).                                                                                                                              |

`toolCalls` requires the same list with `exact`; `inOrder` and `any` allow extras and require a non-empty expected list. Repeated expected calls require repeated matches. The score is matched calls divided by the longer list for `exact` (using their longest common subsequence), or by expected calls otherwise. Missing `args` means `{}`; explicit `null` is refused unless arguments are ignored. Arguments must be JSON objects, not JSON-encoded strings. Bad expected calls are errors; bad output calls fail. A recorded tool span without a name is invalid evidence, so it is an error, as it is for `toolPolicy`.

With `resultsMatch: 'equal'` or `'subset'`, every expected call needs a JSON `result`; `null` is valid. A missing expected result is a dataset error. The scorer reads `gen_ai.tool.call.result` from spans, or `result` from output calls. A class getter can provide `result` on a reference or output call. The scorer reads it once per call and never reads it in `'ignore'` mode. A missing result or an error-status span never matches. Strings compare as recorded, without JSON parsing. Subsets use the same rules as `args`: object fields may have extras at every depth, but arrays must have the same length and order.

The scorer checks a fixed `expected` at creation. If reading its result throws, the scorer is not created and no trial runs. During a trial, infrastructure errors from reading a result end the trial in `error`, whether the result is in the reference or in the output.

```ts
import { toolCalls } from '@trialkit/scorers';

const requiredResult = toolCalls({
  argsMatch: 'ignore',
  resultsMatch: 'subset',
  expected: [{ name: 'lookup', result: { found: true } }],
});
```

`toolPolicy` requires at least one active restriction and snapshots allowed and forbidden names. A name cannot be both allowed and forbidden. A call outside `allowed` fails and the reason names the first such call. Repetition distinguishes missing arguments from `null` and `{}`; named error spans count. Missing/empty spans or an unnamed tool operation are errors; a model-only trajectory has zero tool calls and can pass.

`maxConsecutive` finds a loop: a block of one or more tool calls (a call is the same by name and canonical JSON arguments, whatever its status, so failed retries count) that occurs more than that many times in a row, whatever the block length. Model spans between calls do not break a run, but another call does: `maxConsecutive: 2` passes `A, x1, A, x2, A` and `A, B, A, B, A`, and fails `A, A, A` with `calls 1-3 repeat tool "A" with identical arguments 3 times in a row (maximum 2)`. A longer block is named by the calls of its first occurrence. Check order is the allowlist, `maxCalls`, then call by call a forbidden name, a repeat (`allowRepeated: false`) and a loop; the first violation is the reason. The option is unset by default; for polling, leave it unset or raise it. Version `'3'` added it; stored scores of version `'2'` have no loop rule.

When a scorer uses the case expectation, a missing or null value, or one rejected by its expected-value check, ends the trial in `error`. `numeric`, `setMatch`, `includes`, `editDistance` and `membership` check the reference before selecting or checking output, so invalid output cannot hide a dataset error. A valid fixed `expected` option takes precedence over the case expectation and does not require one. `schema` passes undefined output to its validator; other invalid output ordinarily fails the trial. Validator throws follow the shared [error rule](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors): infrastructure is `error`, other throws are `fail`. Reasons use safely described values, clipped to 200 characters. Numeric inputs follow ECMAScript doubles in both languages. Passing set-match, edit-distance, ROUGE and BLEU reasons retain three decimals; failing reasons print the raw compared score.

`exact` compares numeric leaves as finite doubles, including nested Python integers. `numeric` also converts `tolerance` and `scale` to doubles before using them. The displayed numbers and comparison use the same values around the integer precision boundary.

`includes` copies a fixed expected list at creation. Later changes to the caller's list do not affect it, and sparse list entries are refused as invalid needles.

Python `schema` runs a plain output picker in a worker, with a plain validator in the same call. Async validators stay on the event loop.

`exact` treats a nonfinite number, `bigint`, `undefined`, symbol or function in the reference as misuse when comparison reaches it, including in a fixed or nested reference. A non-JSON atom in the output cannot match a valid reference. Earlier differences still end comparison.

If an `expected` picker returns `null` or `undefined` for a present case reference, the error says `expected picker returned no value for case <id>`. A missing case reference still says `case <id> has no expected value`, and the picker is not called.

A throwing expected-value picker is reference-selection misuse with scorer and case context. An ordinary exception while validating a reference during a trial is also misuse and records no score. Infrastructure and cancellation retain their classification. An ordinary exception when selecting or validating output still fails the score.

Ignoring tool arguments does not read the `args` field, in fixed expectations or output. Lazy argument accessors can remain unmaterialized during name-only matching.

## Recorded loop checks

`loopCheck` fails a recorded trace, not the task output. Set `maxStagnant`, `maxRecursion`, or both. Each limit is an integer of 1 or more. Missing or empty spans are an error. The score is 1 or 0, version `'2'`. Repeated tool calls stay on `toolPolicy`. Every message part needs a non-empty string `type`; malformed discriminators are invalid evidence, not a text-free model call.

Ancestor-name counts use one iterative forest traversal. Only the selected span's ancestor chain is materialized; the first violation still follows record order.

```ts
import { loopCheck } from '@trialkit/scorers';

export const loops = loopCheck({ maxStagnant: 2, maxRecursion: 2 });
```

- `maxStagnant` fails when consecutive `chat` or `generate_content` spans repeat output text longer than the limit. A tool span between them does not break the run. A model call with no text ends the run, and a recorded empty string is not an absent attribute. Text is `gen_ai.output.messages`. Matching ignores case and ECMAScript whitespace, including U+FEFF and not U+0085. The reason names the model-call positions and the span ids.
- `maxRecursion` fails when a span name occurs more than the limit on the chain from that span to the root. Siblings do not count. The reason names the span, the name and the chain.
- Both findings are recorded in `data`, including a check that passed. When both fail, the stagnant reason is the score reason. There is no weighted score.

## Lexical similarity and membership

```ts
import { bleu, membership, rouge } from '@trialkit/scorers';

const overlap = rouge({ variant: 'rougeL', stem: true, threshold: 0.5 });
const translation = bleu({ weights: [0.25, 0.25, 0.25, 0.25], threshold: 0.5 });
const category = membership({ expected: ['billing', 'technical support'] });
```

| Scorer       | Options and defaults                                                  | Rule                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rouge`      | `name: 'rouge'`, `variant: 'rouge1'`, `stem: true`, `threshold: 0.5`  | ROUGE-1, ROUGE-2 or ROUGE-L F-measure, from 0 to 1. `RougeVariant` is `'rouge1'`, `'rouge2'` or `'rougeL'`. Lowercase ASCII-alphanumeric tokens; optional NLTK-default Porter stemming of tokens longer than three characters. An empty token list scores 0.                                                                                                                  |
| `bleu`       | `name: 'bleu'`, `weights: [0.25, 0.25, 0.25, 0.25]`, `threshold: 0.5` | Sentence BLEU from 0 to 1, clipped n-gram counts, closest-reference brevity penalty (shorter wins ties), Chen and Cherry method 1 smoothing with epsilon 0.1. No unigram match scores 0. Weights cover orders 1 through their length: one to four finite non-negative numbers, sum within 1e-9 of 1. Case and punctuation remain in tokens.                                   |
| `membership` | `name: 'membership'`                                                  | Binary normalized equality against any reference, not a substring check. Fold ASCII `A`–`Z` to `a`–`z`; preserve non-ASCII code points. Delete ASCII punctuation, remove articles `a`, `an`, `the` using only `a-z0-9_` as word characters, then collapse whitespace. Empty output fails; non-empty article-only or punctuation-only output can match an empty normalization. |

All three take `output` (default: output itself) and `expected` (default: the case reference), as a fixed value or a picker. ROUGE takes one reference string; BLEU and membership also take arrays of 1 to 100 strings, copied at creation. Thresholds must be finite numbers from 0 through 1; passing includes equality. Unknown options are rejected.

BLEU uses the same fixed double-arithmetic log/exp calculation in both languages. Unigram weights `[1]` without a brevity penalty return the precision directly: 3/10 passes at `0.3`, and 7/20 passes at `0.35`. The recorded value is the value compared to the threshold.

Membership validates all normalized alternatives before reading output, including the 1,000-token limit after article removal. A matching first alternative cannot hide an invalid later one.

ROUGE and BLEU validate references before selecting output. Edit-distance checks the reference's code-point limit after optional lowercasing at the same stage, so a dataset defect is an error, not a bad model answer.

BLEU and membership share an ECMAScript-whitespace tokenizer: BOM separates tokens, but NEXT LINE (U+0085) and U+001C–001F do not. There is no Unicode normalization. Each string has at most 10,000 code points and 1,000 tokens; more throws `RangeError`. ROUGE-L uses at most 1,000,000 cell updates and two rows. Computation blocks timers. See the shared [lexical contract and reference implementations](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#lexical-scorers). BLEU pins whitespace tokenization and smoothing, not DeepEval's `word_tokenize` and unsmoothed default.

## Whole-string and JSON checks

These checks need no extra option. Each snippet runs in `test/recipes.test.ts`.

```ts
import { exact, regex, schema } from '@trialkit/scorers';

// Exact match: ignore whitespace at both ends of each string.
const same = exact({ trim: true });

// Whole-string pattern: the pattern must cover all of the output.
const code = regex({ pattern: /^(?:[A-Z]{3}-\d{4})$/ });

// JSON correctness: parse the output text, then check the value against a schema.
const json = schema({ schema: person, output: (text: string) => JSON.parse(text) });
```

- `regex` finds a match anywhere in the output. Write `^(?:p)$` and keep the `m` flag off: with `m`, a match on one line of several passes. The group keeps `|` inside the anchors. `regex` does not trim; to trim first, add `output: (text: string) => text.trim()`.
- `person` is any Standard Schema v1 validator. A `JSON.parse` error is a `fail` with its message as the reason, not an `error`. JSON that breaks the schema is a `fail` too.
