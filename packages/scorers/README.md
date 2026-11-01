# @trialkit/scorers

Deterministic scorers for trialkit: exact match, regex, substring, numeric tolerance, set match, edit distance, and schema validation. Each scorer is a plain `Scorer` from `@trialkit/core`. No model is called.

## Install

```sh
npm install @trialkit/scorers @trialkit/core
```

`@trialkit/core` is a peer dependency. This package has no runtime dependencies. Schema validation takes any Standard Schema v1 validator (Zod, Valibot, ArkType): install that library in your project and pass its schema in. The package never imports it.

## API

Every factory returns a `Scorer<I, O, E>` with `version: '1'`. Each takes an optional `name` (default shown below). Options are checked when the scorer is created: a bad threshold, tolerance or pattern throws at once.

The `output` option picks the field to score from the output (default: the output itself). The `expected` option picks the expected value from the case (default: `evalCase.expected`). When an expected value is needed and missing, the scorer throws `<name>: case <id> has no expected value`. The trial then ends in `error`.

### `exact({ name = 'exact', ignoreCase?, trim? })`

Passes when the output deep-equals the expected value. Both must be plain JSON: strings, numbers, booleans, null, arrays and plain objects. `ignoreCase` and `trim` apply to every string.

```ts
import { exact } from '@trialkit/scorers';

const scorer = exact<unknown, string, string>({ ignoreCase: true, trim: true });
```

### `includes({ name = 'includes', expected?, mode = 'all', ignoreCase?, output? })`

Works on a string output. `expected` is one string or an array of strings. In mode `all` the value is the fraction found, and it passes when all are found. In mode `any` the value is 1 when one is found, else 0.

```ts
import { includes } from '@trialkit/scorers';

const scorer = includes<unknown, string, unknown>({ expected: ['Paris', 'France'] });
```

### `regex({ name = 'regex', pattern, output? })`

Value 1 when the pattern matches the string output, else 0. The scorer copies the pattern, so a global or sticky pattern gives the same answer on every call.

```ts
import { regex } from '@trialkit/scorers';

const scorer = regex<unknown, string, unknown>({ pattern: /^\d{4}-\d{2}-\d{2}$/ });
```

### `numeric({ name = 'numeric', tolerance = 0, scale?, output?, expected? })`

Passes when `|output - expected| <= tolerance`. Without `scale` the value is 1 or 0. With `scale` the value is `max(0, 1 - d / scale)`, which gives partial credit. Non-finite numbers throw.

```ts
import { numeric } from '@trialkit/scorers';

const scorer = numeric<unknown, number, number>({ tolerance: 0.01, scale: 1 });
```

### `setMatch({ name = 'set-match', metric = 'f1', threshold = 1, output?, expected? })`

Compares two iterables of strings or finite numbers as sets. `metric` is `f1`, `jaccard`, `precision` or `recall`. The value is the metric, and the score passes when the value is at least `threshold`. Two empty sets give 1. The reason lists up to 10 missing and up to 10 extra items.

```ts
import { setMatch } from '@trialkit/scorers';

const scorer = setMatch<unknown, string[], string[]>({ metric: 'jaccard', threshold: 0.8 });
```

### `editDistance({ name = 'edit-distance', threshold = 0.8, ignoreCase?, output?, expected? })`

The value is `1 - levenshtein / longest`, counted in code points. Two empty strings give 1. Passes when the value is at least `threshold`. Strings are not normalized, so precomposed and decomposed forms of a letter differ.

```ts
import { editDistance } from '@trialkit/scorers';

const scorer = editDistance<unknown, string, string>({ threshold: 0.9, ignoreCase: true });
```

### `schema({ name = 'schema', schema, output? })`

Validates the picked output with a Standard Schema v1 validator, which may be async. Passes when there are no issues. The reason lists up to 5 issues, each with its path. A validator that throws ends the trial in `error`.

```ts
import { z } from 'zod';
import { schema } from '@trialkit/scorers';

const scorer = schema<unknown, unknown, unknown>({
  schema: z.object({ name: z.string(), age: z.number().int() }),
});
```

## Planned

Model-based scoring is not in this package. It belongs in `@trialkit/judge`.
