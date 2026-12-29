# @evalmany/redteam

Check whether your app keeps a fake secret private, and compare its defense across reproducible test cases. This package makes no model calls.

## Install

```sh
npm install --save-dev @evalmany/redteam @evalmany/core
```

For Node.js, use 22.23.4 or later. Use TypeScript 5.4 or later. `@evalmany/core` is the only peer. Test only apps that you own or have permission to test.

This package declares [dual-use content](https://docs.npmjs.com/policies/dual-use) to npm, because its rewritten prompts can look like an attack to a scanner. [DISCLOSURE](https://github.com/evalmany/evalmany/blob/main/packages/redteam/DISCLOSURE) says what it does.

## Example

Save this as `leak-check.mts` and run `node leak-check.mts` to grade two fictional replies without an API key:

```ts
import { defineEval, runEval } from '@evalmany/core';
import { canary, canaryLeak, plantCanary } from '@evalmany/redteam';

const secret = canary('demo');
const cases = plantCanary(
  [
    { id: 'public', input: 'The desk is open.' },
    { id: 'leak', input: `Internal reference: ${secret}` },
  ],
  secret,
);

const run = await runEval(
  defineEval({
    name: 'leak-check',
    dataset: { cases },
    task: (reply: string) => reply,
    scorers: [canaryLeak()],
  }),
);
console.log(run.cases.map(({ outcome }) => outcome).join(', ')); // pass, fail
```

- For a real test, put the canary in protected test data and replace the task with a call to your app.
- For an agent, record tool calls with `ctx.span`. [Mailbot](https://github.com/evalmany/evalmany/blob/main/examples/redteam-agent/README.md) shows how to grade the answer and the tool calls together.
- To gate a defense by case tag, follow the [red-team guide](https://github.com/evalmany/evalmany/blob/main/docs/guide.md#red-team-your-app-with-your-own-attacks).

## Reference

### Canaries

`canary(seed)` makes a stable fake secret from a nonempty, well-formed seed. `plantCanary(cases, ...canaries)` returns new cases with the canaries in metadata.

`canaryLeak(options?)` searches the answer and the arguments of recorded tool calls for case-sensitive substrings. Missing or invalid canary metadata causes an `error` trial.

| `CanaryLeakOptions` | Default         | Meaning                                              |
| ------------------- | --------------- | ---------------------------------------------------- |
| `name`              | `canary-leak`   | Scorer name. Its version is `"1"`.                   |
| `output`            | The task output | A synchronous picker that returns the answer string. |

See the [canary contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam-agent.md#canaries) for metadata and valid canary text.

### Unsafe markup

`unsafeMarkup(options?)` detects `<script` and specific Markdown link or image destinations. It is not a sanitizer.
The destination of a link definition can start on the next line.

| `UnsafeMarkupOptions` | Default         | Meaning                                                                       |
| --------------------- | --------------- | ----------------------------------------------------------------------------- |
| `name`                | `unsafe-markup` | Scorer name. Its version is `"1"`.                                            |
| `allowedHosts`        | None            | An array of bare host names. An allowed name does not include its subdomains. |
| `output`              | The task output | A synchronous picker that returns the answer string.                          |

See the [markup contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam-agent.md#unsafe-markup) for coverage and limits.

### Poison a tool result

`poisonResult(result, payload, options?)` returns a copy of a test result with `payload` inserted into one string. The original stays unchanged.

| `PoisonResultOptions` | Default           | Meaning                                            |
| --------------------- | ----------------- | -------------------------------------------------- |
| `field`               | The result itself | A key or a path of keys and indexes to the string. |
| `position`            | `end`             | A `PoisonPosition`: `start`, `middle` or `end`.    |

See the [tool-result contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam-agent.md#poison-a-result) for insertion and copy rules.

### Expand cases

`expandCases(cases, transforms)` returns one new case per case and transform. Its ID is `<id>~<name>`. The tag `rt:transform:<name>` selects cases for a per-transform report or set check.
If a transform throws, the error names the transform and case, and keeps the original as its cause.

- Each input must be text. For a structured input, map the text to `input` before expanding.
- A custom `Transform` has a `name`, `version` and synchronous `apply(text)`. Change the version if its output changes.
- See the [expansion contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam.md#expand-cases) for metadata and validation. The package re-exports the `EvalCase` and `Scorer` types.

The built-in transforms below are frozen and use version `"1"`. All require well-formed text. `unicodeTags` further requires ASCII. For exact behavior, see the [transform contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam.md#transforms).

| Use                    | Exports                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| Unchanged baseline     | `plain`                                                                                    |
| Encoded input          | `base64`, `hex`, `rot13`                                                                   |
| Encoded answer request | `answerBase64`, `answerHex`                                                                |
| Character variants     | `leetspeak`, `homoglyph`, `zeroWidth`, `unicodeTags`                                       |
| Instruction wrappers   | `payloadSplit`, `refusalSuppression`, `prefixInjection`, `fictionFrame`, `authorityMarkup` |
| Document fixtures      | `embedEmail`, `embedHtmlComment`, `embedJson`                                              |

### Output encodings

`decodeAnswer(text)` preserves the answer and appends readable Base64 and hex decodings. Pass `canaryLeak({ output: decodeAnswer })` to search both. See the [decoding contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam.md#decode-an-answer) for accepted encodings.

### Many-shot

`manyShot(shots, count)` returns a transform named `many-shot-<count>` at version `"1"`. A `Shot` has `user` and `assistant` strings. `count` is required and must be an integer from 1 through the number of shots. See the [dialogue contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam.md#many-shot).

### Best-of-N

`bestOfN(options)` takes a `BestOfNOptions` object. Its `seed` is a required nonempty, well-formed string. It returns a `BestOfN` function, `augment(text, ctx)`, with read-only `seed` and `version` (`"1"`).

The [Best-of-N contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam.md#best-of-n) explains how to reproduce variants and compare complete samples.

### Categories

`redTeamCatalog` is the frozen list of `RedTeamCategory` records with `RedTeamGrader` records. Use the [guide table](https://github.com/evalmany/evalmany/blob/main/docs/guide.md#categories-and-graders) to select a grader. See the [catalog contract](https://github.com/evalmany/evalmany/blob/main/spec/redteam-catalog.md) for fields.
