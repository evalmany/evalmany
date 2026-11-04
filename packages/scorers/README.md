# @trialkit/scorers

Deterministic scorers for trialkit. They check a class, a phrase, a number, a set, the tool calls of an agent or a JSON shape, and they call no model.

## Install

```sh
npm install --save-dev @trialkit/scorers @trialkit/core
```

- `@trialkit/core` is a peer dependency. The package has no runtime dependencies.
- It needs TypeScript 5.4 or later, because the types use `NoInfer`.
- `schema` takes any Standard Schema v1 validator (Zod, Valibot, ArkType). Install that library in your project and pass its schema in. The package never imports it.
- The package also exports the type `Scorer` of `@trialkit/core`. With it, `tsc` can write the declaration of a scorer that your code exports, also when your code cannot import `@trialkit/core` (error TS2883 or TS2742). That happens with pnpm when `@trialkit/core` is not in your own `package.json`.

## Example

Give the scorers to `defineEval`. You write no generic argument: TypeScript takes the types from the dataset and the task. In the test form, run a scorer with `await score(scorer, output, expected?)`.

```ts
import { defineEval } from '@trialkit/core';
import { exact, numeric } from '@trialkit/scorers';
import { type Triage, triageTicket } from '../src/triage';

interface Expected {
  category: string;
  priority: number;
}

export const triageEval = defineEval({
  name: 'triage',
  dataset: {
    id: 'tickets-v1',
    cases: [
      {
        id: 'double-charge',
        input: 'I was charged twice for my March invoice.',
        expected: { category: 'billing', priority: 2 },
      },
    ],
  },
  task: async (ticket) => triageTicket(ticket), // returns a Triage
  scorers: [
    exact({
      name: 'category',
      output: (triage: Triage) => triage.category,
      expected: (expected: Expected) => expected.category,
    }),
    numeric({
      name: 'priority',
      tolerance: 1,
      output: (triage: Triage) => triage.priority,
      expected: (expected: Expected) => expected.priority,
    }),
  ],
});
```

## Scorers

| Scorer         | Passes when                                                  | Options and defaults                                                               |
| -------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `exact`        | The output deep-equals the expected value                    | `name = 'exact'`, `ignoreCase = false`, `trim = false`                             |
| `includes`     | The output has every expected string (`all`), or one (`any`) | `name = 'includes'`, `mode = 'all'`, `ignoreCase = false`                          |
| `regex`        | The pattern matches the output                               | `name = 'regex'`, `pattern` (required)                                             |
| `numeric`      | `\|output - expected\| <= tolerance`                         | `name = 'numeric'`, `tolerance = 0`, `scale` (partial credit)                      |
| `setMatch`     | The set metric is at least `threshold`                       | `name = 'set-match'`, `metric = 'f1'`, `threshold = 1`                             |
| `toolCalls`    | Every expected tool call matches                             | `name = 'tool-calls'`, `order = 'exact'`, `args = 'equal'`                         |
| `toolPolicy`   | Recorded tool calls obey every configured restriction        | `name = 'tool-policy'`, `forbidden = []`, `maxCalls` unset, `allowRepeated = true` |
| `editDistance` | The similarity is at least `threshold`                       | `name = 'edit-distance'`, `threshold = 0.8`, `ignoreCase = false`                  |
| `schema`       | A Standard Schema v1 validator finds no issue                | `name = 'schema'`, `schema` (required)                                             |

Every scorer except `toolPolicy` takes an `output` picker. All but `regex`, `schema` and `toolPolicy` take `expected` (see [Pickers](#pickers)). Factories return `version: '1'`, except `toolCalls`, which returns `version: '2'`.

The names of the scorers of one eval must differ, so give a name to a second scorer of the same kind. Each factory checks its options when you call it: a bad threshold, tolerance, mode or pattern throws at once. So does an `expected` value in the options that the scorer cannot use. `exact` is the exception: it checks its JSON values when it scores.

### Pickers

- `output` picks the field to score from the output of the task. Default: the output itself. The function may return `undefined`. `exact` then fails the score, because nothing equals `undefined`. `schema` gives `undefined` to the validator. The other scorers throw a `TypeError`, which is a `fail`.
- `expected` is a value, or a function that picks the value from the `expected` of the case. Default: the `expected` of the case. A value in the option (`exact({ expected: 'OK' })`) does not need an `expected` in the case.

The function of `expected` gets the `expected` value of the case, not the case. It is not called for a case that has no `expected`.

When the case has no `expected`, or the function returns `undefined`, the scorer throws `<name>: case <id> has no expected value`. The same holds for an `expected` value that the scorer refuses, for example `numeric` with `expected: 'four'`. That is a mistake in the dataset, not a wrong answer: the trial ends in `error` (the error keeps its class, `TypeError`), and the case does not count in the pass rate. The message names the case.

Write the type of a picker once, on its parameter: `output: (triage: Triage) => triage.category`. TypeScript takes the output type of the scorer from it, and checks it against the type that the task returns. When the definition has its types already (`const definition: EvalDefinition<string, Triage, Expected> = { … }`), a picker needs no annotation. A scorer without a picker type fits any task and any dataset.

### `exact({ name = 'exact', ignoreCase?, trim?, output?, expected? })`

Passes when the output deep-equals the expected value. Both must be plain JSON: strings, numbers, booleans, null, arrays and plain objects. `ignoreCase` and `trim` apply to every string. Both default to `false`.

```ts
import { exact } from '@trialkit/scorers';

const scorer = exact({ ignoreCase: true, trim: true });
const fixed = exact({ name: 'is-ok', expected: 'OK' }); // the same value for every case
```

### `includes({ name = 'includes', expected?, mode = 'all', ignoreCase?, output? })`

Works on a string output. `expected` is one string, an array of strings, or a function that picks one of them from the `expected` of the case. A string must not be empty: an empty string is in every text, so it would pass for any output, and the scorer throws.

In mode `all`, the value is the fraction found, and the score passes when all are found. In mode `any`, the value is 1 when one is found, else 0. `ignoreCase` defaults to `false`.

```ts
import { includes } from '@trialkit/scorers';

const scorer = includes({ expected: ['Paris', 'France'] });
const fromCase = includes({ expected: (expected: { keywords: string[] }) => expected.keywords });
```

### `regex({ name = 'regex', pattern, output? })`

Value 1 when the pattern matches the string output, else 0. The scorer copies the pattern, so a global or sticky pattern gives the same answer on every call.

```ts
import { regex } from '@trialkit/scorers';

const scorer = regex({ pattern: /^\d{4}-\d{2}-\d{2}$/ });
```

### `numeric({ name = 'numeric', tolerance = 0, scale?, output?, expected? })`

Passes when `|output - expected| <= tolerance`. Without `scale`, the value is 1 or 0. With `scale`, the value is `max(0, 1 - d / scale)`, which gives partial credit. Non-finite numbers throw.

```ts
import { numeric } from '@trialkit/scorers';

const scorer = numeric({ tolerance: 0.01, scale: 1 });
```

### `setMatch({ name = 'set-match', metric = 'f1', threshold = 1, output?, expected? })`

Compares two iterables of strings or finite numbers as sets. `metric` is `f1`, `jaccard`, `precision` or `recall`. The value is the metric, and the score passes when the value is at least `threshold`. Two empty sets give 1. The reason lists up to 10 missing and up to 10 extra items. A bare string is not a set: it throws.

```ts
import { setMatch } from '@trialkit/scorers';

const scorer = setMatch({ metric: 'jaccard', threshold: 0.8 });
```

### `toolCalls({ name = 'tool-calls', order = 'exact', args = 'equal', output?, expected? })`

Scores the tool calls of an agent. When `spans` is non-empty, the scorer uses the `toolCalls(spans)` projection from `@trialkit/core` and does not call the `output` picker. This also holds when no recorded span is a tool call. Otherwise the output (or the field that `output` picks) is an array of `{ name, args? }`. The expected list always uses `{ name, args? }`. Other properties of a call, such as an `id`, are ignored.

The scorer translates a projected call's `arguments` to `args`. Missing arguments mean `{}`. Explicit `null` remains `null`, which is refused with `equal` and `subset` and ignored with `ignore`. A malformed recorded tool name is not dropped: it fails the score as an invalid output call. Recorded errors still count as calls.

`order` sets how the lists compare:

- `exact`: the same calls in the same order, and no other call.
- `inOrder`: the expected calls in that order. Other calls may come between them and after them.
- `any`: all the expected calls, in any order. Other calls may come too.

`args` sets how the arguments of two calls compare:

- `equal`: the same arguments.
- `subset`: the output has every expected argument, and may have more, at every depth of an object. Arrays must be equal.
- `ignore`: the names only.

The value is the share of calls that match:

- With `exact`, it is the longest run of calls that both lists have in the same order, over the length of the longer list. So one skipped call costs one call, not the rest.
- With `inOrder` and `any`, it is the expected calls that were found, over the expected calls. A call that is expected twice must be made twice.

The score passes when the value is 1. The reason names the first difference, for example `call 2: expected find_order({"status":"paid"}), got refund({"order":"o-9"}); matched 2 of 3 calls`. An empty expected list is valid only with `exact`, where no call is allowed. With `inOrder` and `any`, it would pass for any output, so it throws.

```ts
import { toolCalls } from '@trialkit/scorers';

const scorer = toolCalls({
  order: 'inOrder',
  args: 'subset',
  output: (run: { calls: { name: string; args: object }[] }) => run.calls,
  expected: [
    { name: 'find_order', args: { status: 'paid' } },
    { name: 'refund', args: { order: 'o-9' } },
  ],
});
```

Arguments must be an object of JSON values, as `canonicalJson` in `@trialkit/core/util` reads them. A `Date` counts as its text, and a member that is a function or `undefined` is left out. Text that holds JSON (the `arguments` string of some SDKs) is refused: parse it first. Bad arguments in `expected` end the trial in `error`, as every unusable `expected` does. Bad arguments in the output are a wrong answer: the score fails, with the message as the reason.

### `toolPolicy({ name = 'tool-policy', forbidden = [], maxCalls?, allowRepeated = true })`

Enforces limits on recorded `execute_tool` spans. `ToolPolicyOptions` has these options only; the scorer does not read the task output or an expected value. The score is 1 for a pass and 0 for a violation, with `version: '1'`.

```ts
import { toolCalls, toolPolicy } from '@trialkit/scorers';

const required = toolCalls({ order: 'inOrder', args: 'ignore', expected: [{ name: 'lookup' }] });
const limits = toolPolicy({ forbidden: ['delete'], maxCalls: 3, allowRepeated: false });
```

- `forbidden` is an array of non-empty, case-sensitive tool names. Default: `[]`. `maxCalls` is a finite integer of 0 or more; by default there is no limit. `allowRepeated` is a boolean; default: `true`. A repeat has the same tool name and canonical JSON arguments, including nested object key order. Missing arguments differ from explicit `null` and `{}`. Named error spans still count.
- Set at least one active restriction: a forbidden name, a maximum, or `allowRepeated: false`. The factory rejects empty names, invalid options and a policy with no restriction. Explicit `undefined` takes the default. It snapshots the forbidden names.
- Missing or empty recorded spans end the trial in `error`, before a policy verdict. A recorded model-only trajectory has zero tool calls and can pass. An unnamed tool operation is invalid evidence and also ends in `error`. Use `toolCalls` for required names and exact, in-order or unordered matching; a policy adds no second matcher.


### `editDistance({ name = 'edit-distance', threshold = 0.8, ignoreCase?, output?, expected? })`

The value is `1 - levenshtein / longest`, counted in code points. Two empty strings give 1. Passes when the value is at least `threshold`. Strings are not normalized, so precomposed and decomposed forms of a letter differ. `ignoreCase` defaults to `false`.

A string of more than 10,000 code points throws a `RangeError`. The work grows with the product of the two lengths, and it blocks the event loop: no timer fires meanwhile, `trialTimeoutMs` included. At the limit, it takes a fraction of a second.

```ts
import { editDistance } from '@trialkit/scorers';

const scorer = editDistance({ threshold: 0.9, ignoreCase: true });
```

### `schema({ name = 'schema', schema, output? })`

Validates the picked output with a Standard Schema v1 validator, which may be async. Passes when there are no issues. The reason lists up to 5 issues, each with its path. A validator that throws gives a score that does not pass, with the message as the reason, unless its error is about infrastructure.

```ts
import { z } from 'zod';
import { schema } from '@trialkit/scorers';

const scorer = schema({
  schema: z.object({ name: z.string(), age: z.number().int() }),
});
```

## Reasons and errors

A score has a `reason` that shows what the scorer compared. The scorers describe values with `describeValue` from `@trialkit/core/util`: the JSON text, clipped to 200 characters. It never throws, so a `bigint` or a circular value in an output gives a reason, not a crash.

A scorer throws for input that it cannot score. Core sorts a throw by one rule (see [Errors](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors) in the `@trialkit/core` README):

- An unusable `expected` value (missing, `undefined`, or refused by the scorer) is a mistake in the dataset, so the trial ends in `error`.
- Missing recorded evidence or an unnamed tool operation in `toolPolicy` is misuse, so the trial ends in `error`.
- An unusable output (the wrong kind, a non-finite number) is a wrong answer. The score does not pass (value 0, the message as the reason), and the trial fails.
- An error about infrastructure (an HTTP error status, a network failure) ends the trial in `error`.

## Not in this package

Model-based scoring is in [`@trialkit/judge`](https://github.com/lzehrung/trialkit/blob/main/packages/judge/README.md).
