# @trialkit/scorers

Deterministic scorers for trialkit: exact match, regex, substring, numeric tolerance, set match, agent tool calls, edit distance, and schema validation. Each scorer is a plain `Scorer` from `@trialkit/core`. No model is called.

## Install

```sh
npm install --save-dev @trialkit/scorers @trialkit/core
```

`@trialkit/core` is a peer dependency. This package has no runtime dependencies. TypeScript 5.4 or later, because the types use `NoInfer`. Schema validation takes any Standard Schema v1 validator (Zod, Valibot, ArkType): install that library in your project and pass its schema in. The package never imports it.

The package also exports the type `Scorer` of `@trialkit/core`. With it, `tsc` can write the declaration of a scorer that your code exports, also when your code cannot import `@trialkit/core` (error TS2883 or TS2742). That happens with pnpm when `@trialkit/core` is not in your own `package.json`.

## Use

Give the scorers to `defineEval`. You write no generic argument: TypeScript takes the types from the dataset and the task.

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

## API

Every factory returns a `Scorer` with `version: '1'`. Each takes an optional `name` (default shown below). The names of the scorers of one eval must differ, so give a name to a second scorer of the same kind. Options are checked when the scorer is created: a bad threshold, tolerance, mode or pattern throws at once. So does an `expected` value in the options that the scorer cannot use, except for `exact`, which checks its JSON values when it scores.

### Pickers

Most scorers take the same two options, `output` and `expected`.

- `output` picks the field to score from the output of the task. Default: the output itself. The function may return `undefined`. `exact` then fails the score, because nothing equals `undefined`. `schema` gives `undefined` to the validator. The other scorers throw a `TypeError`, which is a `fail`.
- `expected` is a value, or a function that picks the value from the `expected` of the case. Default: the `expected` of the case. A value in the option (`exact({ expected: 'OK' })`) does not need an `expected` in the case.

The function of `expected` gets the `expected` value of the case, not the case. It is not called for a case that has no `expected`. When the case has no `expected`, or the function returns `undefined`, the scorer throws `<name>: case <id> has no expected value`. The same holds for an `expected` value that the scorer refuses, for example `numeric` with `expected: 'four'`. An unusable `expected` is a mistake in the dataset, not a wrong answer, so the trial ends in `error` (the error keeps its class, `TypeError`) and the case does not count in the pass rate. The message names the case: fix the dataset. An unusable output is different: it is a wrong answer, so the score does not pass and the trial fails.

Write the type of a picker once, on its parameter: `output: (triage: Triage) => triage.category`. TypeScript takes the output type of the scorer from it, and checks it against the type that the task returns. When the definition has its types already (`const definition: EvalDefinition<string, Triage, Expected> = { … }`), a picker needs no annotation. A scorer without a picker type fits any task and any dataset.

### `exact({ name = 'exact', ignoreCase?, trim?, output?, expected? })`

Passes when the output deep-equals the expected value. Both must be plain JSON: strings, numbers, booleans, null, arrays and plain objects. `ignoreCase` and `trim` apply to every string. Both default to `false`.

```ts
import { exact } from '@trialkit/scorers';

const scorer = exact({ ignoreCase: true, trim: true });
const fixed = exact({ name: 'is-ok', expected: 'OK' }); // the same value for every case
```

### `includes({ name = 'includes', expected?, mode = 'all', ignoreCase?, output? })`

Works on a string output. `expected` is one string, an array of strings, or a function that picks one of them from the `expected` of the case. A string must not be empty: an empty string is in every text, so it would pass for any output, and the scorer throws. In mode `all` the value is the fraction found, and it passes when all are found. In mode `any` the value is 1 when one is found, else 0. `ignoreCase` defaults to `false`.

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

Passes when `|output - expected| <= tolerance`. Without `scale` the value is 1 or 0. With `scale` the value is `max(0, 1 - d / scale)`, which gives partial credit. Non-finite numbers throw.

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

Scores the tool calls of an agent. The output (or the field that `output` picks) is an array of `{ name, args? }`, and so is `expected`. Other properties of a call, such as an `id`, are ignored. A call without `args` has no arguments.

`order` sets how the lists compare:

- `exact`: the same calls in the same order, and no other call.
- `inOrder`: the expected calls in that order. Other calls may come between them and after them.
- `any`: all the expected calls, in any order. Other calls may come too.

`args` sets how the arguments of two calls compare: `equal` (the same arguments), `subset` (the output has every expected argument, and may have more, at every depth of an object; arrays must be equal), or `ignore` (the names only).

The value is the share of calls that match. With `exact` it is the longest run of calls that both lists have in the same order, over the length of the longer list, so one skipped call costs one call, not the rest. With `inOrder` and `any` it is the expected calls that were found, over the expected calls. A call that is expected twice must be made twice. The score passes when the value is 1. The reason names the first difference, for example `call 2: expected find_order({"status":"paid"}), got refund({"order":"o-9"}); matched 2 of 3 calls`. An empty expected list is valid only with `exact` (no call is allowed); with `inOrder` and `any` it would pass for any output, so it throws.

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

Arguments must be an object of JSON values, as `canonicalJson` in `@trialkit/core/util` reads them: a `Date` counts as its text, and a member that is a function or `undefined` is left out. Text that holds JSON (the `arguments` string of some SDKs) is refused: parse it first. Bad arguments in `expected` end the trial in `error`, as every unusable `expected` does. Bad arguments in the output are a wrong answer: the score fails with the message as the reason.

### `editDistance({ name = 'edit-distance', threshold = 0.8, ignoreCase?, output?, expected? })`

The value is `1 - levenshtein / longest`, counted in code points. Two empty strings give 1. Passes when the value is at least `threshold`. Strings are not normalized, so precomposed and decomposed forms of a letter differ. `ignoreCase` defaults to `false`.

A string of more than 10,000 code points throws a `RangeError`. The work grows with the product of the two lengths, and it blocks the event loop: no timer fires meanwhile, `trialTimeoutMs` included. At the limit it takes a fraction of a second.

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

A scorer throws for input that it cannot score. Core sorts a throw by its rule (see the Errors section of the [`@trialkit/core` README](https://github.com/lzehrung/trialkit/blob/main/packages/core/README.md#errors)). An unusable `expected` value (missing, `undefined`, or refused by the scorer) is a mistake in the dataset, so the trial ends in `error`. An unusable output (the wrong kind, a non-finite number) is a wrong answer: the score of the scorer does not pass (value 0, the message as the reason), and the trial fails. A scorer that throws an error about infrastructure (an HTTP error status, a network failure) ends the trial in `error`. A wrong answer is a failed score.

## Not in this package

Model-based scoring is not in this package. It belongs in `@trialkit/judge`.
