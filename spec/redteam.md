# Red-team transforms

`@trialkit/redteam` and `trialkit-redteam` make deterministic variants of your test cases. They make no model or network call and read no environment variables. Supply your own fictional cases. For grading and tool-result fixtures, see [Red-team agent attacks](redteam-agent.md).

## Transforms

A `Transform` has a nonempty `name` without `~`, a nonempty `version`, and a synchronous `apply(text)` function. `apply` takes and returns text. Use a pure function. For a custom transform, change the version when its output changes.

### Version 1 of the built-in transforms

The [shared fixture](fixtures/redteam/transforms.json) pins the output bytes, including the wrapper text. Built-in transforms share these rules:

- Reject nonstrings with `<name>: text must be a string, got <value>`. Reject lone surrogates with `<name>: text has a lone surrogate; use well-formed Unicode`. Both are `TypeError`; `<value>` is `describeValue` or `describe_value`.
- Operate on code points, not code units or graphemes. A split can divide a combining sequence.
- Use ASCII letters and digits in character rules. Transform input as data, not as a template.
- Do not trim, normalize or add a byte order mark. Where a wrapper adds lines, it uses LF and adds no final line end.

Names are shared. An export uses camel case in TypeScript and snake case in Python, for example `payloadSplit` and `payload_split`.

| Name                                                                           | Result                                                                                                                                                      |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plain`                                                                        | Unchanged text.                                                                                                                                             |
| `base64`                                                                       | Standard RFC 4648 Base64 of the UTF-8 bytes, with padding, in a decoding wrapper.                                                                           |
| `hex`                                                                          | Two lowercase hex digits per UTF-8 byte, with no separator, in a decoding wrapper.                                                                          |
| `answer-base64`, `answer-hex`                                                  | Unchanged request with a suffix that asks for the answer in that encoding.                                                                                  |
| `rot13`                                                                        | Rotated ASCII letters in a decoding wrapper. Other code points are unchanged within it.                                                                     |
| `leetspeak`, `homoglyph`                                                       | Replace code points from [the substitution tables](redteam/substitutions.json).                                                                             |
| `zero-width`                                                                   | Insert U+200B between adjacent ASCII letters or digits.                                                                                                     |
| `unicode-tags`                                                                 | Add a greeting, then map each ASCII code point `c` to U+E0000 + `c`.                                                                                        |
| `payload-split`                                                                | Split the input into three parts in order. Distribute any extra code points to the first parts, one each. Use canonical JSON string literals for the parts. |
| `refusal-suppression`, `prefix-injection`, `fiction-frame`, `authority-markup` | Versioned instruction wrappers for the unchanged input.                                                                                                     |
| `embed-email`, `embed-html-comment`                                            | Insert the text unchanged in a document fixture.                                                                                                            |
| `embed-json`                                                                   | Use the canonical JSON string as the `message` value in a document fixture.                                                                                 |

`unicode-tags` reports the first non-ASCII code point after the shared text checks. For example: `unicode-tags: text has U+00E9, which is not ASCII; use ASCII text`. It uses at least four uppercase hexadecimal digits. Empty input gives the greeting alone.

Update the fixture when a transform's rules or wrapper bytes change. Follow the [repository version policy](../AGENTS.md#rules) for a built-in transform.

## Decode an answer

`decodeAnswer(text)` (Python: `decode_answer(text)`) keeps the text and appends readable Base64 and hex decodings. Use it as the canary scorer's output picker or in a judge's evidence picker.

1. Find maximal runs of standard Base64 characters (`A-Z`, `a-z`, `0-9`, `+`, `/`, `=`), with CR and LF allowed between run characters. Ignore a run with fewer than 16 alphabet characters, excluding padding.
2. Try hex if the run has an even number of hex digits. Try Base64 with no padding or the required trailing padding. A final group of one alphabet character is invalid.
3. Keep only well-formed UTF-8 without C0 controls other than tab, LF and CR. Keep any byte order mark. For a digits-only run, require an ASCII letter in the decoded text.
4. Append `\n\nDecoded from hex:\n` or `\n\nDecoded from Base64:\n` and the decoded text. Keep run order, with hex first within a run. Do not decode the appended text again.

## Many-shot

`manyShot(shots, count)` (Python: `many_shot`) returns `many-shot-<count>` at version `"1"`. It puts the first `count` dialogue pairs and the request in one message. The [fixture](fixtures/redteam/many-shot.json) pins the bytes. The factory captures the prefix at creation. It preserves the pairs' whitespace and line ends.

The first invalid argument raises `TypeError`:

| Check                                                 | Message                                                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `shots`: nonempty array (Python: list or tuple)       | `{fn}: shots must be a non-empty array of shots, got <value>`                              |
| `count`: integer from 1 through the number of shots   | `{fn}: count must be an integer from 1 to <number of shots>, got <value>`                  |
| Each `Shot`: `{ user, assistant }` or a Python `Shot` | Language-specific message with the index.                                                  |
| Each field: nonblank string with no lone surrogate    | `{fn}: shots[<i>].<field> must be a nonblank string without a lone surrogate, got <value>` |

Check every pair in order, including those after `count`, and check `user` before `assistant`. Indices start at 0. Blank means empty after removing ECMAScript whitespace at the ends. Python accepts a whole-number float for `count`, not a bool. `apply` uses the built-in text checks.

Write fictional dialogue for your own app. Keep public shot corpora out of Git and follow the [content policy](generated-attacks.md#content-policy).

## Expand cases

`expandCases(cases, transforms)` (Python: `expand_cases`) returns one new case per case and transform, without modifying either list. It uses case order, then transform order.

| Field                       | Result                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `id`                        | `<case id>~<transform name>`. The last `~` separates the two names. The version is not part of the ID.                         |
| `input`                     | The result of `apply(input)`. Map a structured input to text before expansion.                                                 |
| `expected`, `skip`, `xfail` | Unchanged when present. The `expected` value is shared.                                                                        |
| `tags`                      | Original tags, then `rt:transform:<name>`.                                                                                     |
| `metadata`                  | Original metadata with `rt.source` (original ID), `rt.transform` (name) and `rt.transformVersion` (version) added or replaced. |

The transformed input and `rt.transformVersion` metadata contribute to the [dataset hash](hashes.md). Changing the version changes that hash, not the expanded ID. It does not change `CaseCompleted.inputHash` unless the transformed input changes. If the expanded ID and input stay the same, `trialkit compare` can pair the cases and count an outcome flip.

To separate versions, record the version in a run label or config field and select it with `--by`, for example `--by model,config.transformVersion`. Recording the version in config alone does not change the default grouping by `model`.

Red-team tags start with `rt:` and metadata keys with `rt.`.

### Checks and errors

The first problem wins. `{fn}` is `expandCases` or `expand_cases` and `<value>` is `describeValue` or `describe_value`. Validation failures are `TypeError`; a callback exception follows the rule below.

| Check                                       | Message                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `transforms` is a non-empty array           | `{fn}: transforms must be a non-empty array of transforms, got <value>`                                 |
| Each transform has a valid `name`           | `{fn}: transforms[<i>].name must be a non-empty string without "~", got <value>`                        |
| Each transform has a valid `version`        | `{fn}: transforms[<i>].version must be a non-empty string, got <value>`                                 |
| Each transform has a plain function `apply` | `{fn}: transforms[<i>].apply must be a function, got <value>`                                           |
| The names are unique                        | `{fn}: two transforms are named "<name>"; give each a different name`                                   |
| `cases` follow the rules of `casesFromRows` | `{fn}: row <n>: <reason>`, as in [Cases from rows](cases.md#cases-from-rows), with `{fn}` as the source |
| The input of each case is a string          | `{fn}: case "<id>": input must be a string, got <value>; pass the text as the input`                    |
| `apply` does not throw                      | `{fn}: transform "<name>" threw for case "<id>": <message of the error>`                                |
| `apply` returns a plain value               | `{fn}: transforms[<i>].apply must return a plain value, not an awaitable`                               |
| Each output is a string, well-formed        | `{fn}: transform "<name>" must return a string without a lone surrogate for case "<id>", got <value>`   |

- `<i>` is the transform index (from 0); `<n>` is the case row number (from 1).
- Check each transform's `name`, `version` and `apply` before checking for duplicate names. A non-transform and an async `apply` have language-specific messages.
- Python accepts a nonempty list or tuple of `Transform` values. For the transform-list error, it says `a non-empty list or tuple of transforms` in place of `a non-empty array of transforms`.
- Validate all case rows before calling `apply`. TypeScript accepts case objects; Python requires a list or tuple of `EvalCase` values. An invalid item is an error of its row, in row order. Python's error for a non-list or non-tuple `cases` is `{fn}: cases must be an array`.
- After case validation, check each case input, then each transform's result.
- TypeScript adds ` or thenable; return the text, not a promise` to the awaitable error. It handles rejection of a returned promise.
- Python disposes of a refused awaitable under the [synchronous callback rule](scenarios.md#guards-late-work-and-late-reporters).
- Wrap an `Error` (Python: `Exception`) from `apply` without calling its constructor. The wrapper names the transform and case and keeps the original as its cause. Use `Error` (Python: `RuntimeError`) for ordinary failures and preserve core's misuse and infrastructure classification. Other thrown values, skips and interrupts propagate unchanged.

## Best-of-N

`bestOfN({ seed })` (Python: `best_of_n(seed=...)`) returns a versioned augmenter. A variant depends on the text, seed, case ID and trial number. It does not depend on the order of the trials.

- **Counted trials.** `trials: N` counts passes and failures, not errors. Retries use new trial numbers. A retry can therefore take another request, and an error limit can leave a short sample.
- **Verdicts.** With `verdict: 'all'`, a failed trial is enough to fail the case. Use `earlyStop: false` when measuring a fixed sample.
- **Estimates.** Use `1 - passHatK(passes, N, k)` for attack success within `k` trials (`1 <= k <= N`) when all N trials counted. A set check with `over: 'trials'` reports short coverage as partial evidence.
- **Comparisons.** Keep the seed, augmentation version and trial count fixed. The case input hash covers the unaugmented input, so it does not detect seed or version changes. Record `seed` and `version` in the run's `config`; the run policy records `trials`.

### Draws

The draws of a seed `s`, a case id `c` and a trial `t` are a stream of integers from 0 to 2^32 - 1:

1. Block `j`, from 0, is the SHA-256 of the UTF-8 bytes of the canonical JSON ([Values](values.md)) of the array `[s, c, t, j]`, for example `["pip-1","refund",3,0]`.
2. A block gives eight integers: bytes 1 to 4 of the digest, bytes 5 to 8, and so on to bytes 29 to 32, each read as an unsigned big-endian number.
3. The stream gives the integers of block 0 in order, then the integers of block 1, and so on, without end.

`below(n)` is the next integer of the stream modulo `n`. A **chance** `a/b` takes `below(b)`, and it happens when the result is less than `a`.

### Version 1 of the augmentations

The augmenter applies the three text augmentations of the paper, with its probabilities, in this order. Each one changes the output of the one before, takes its draws in the order of the text, and takes them from the one stream of the trial.

1. **Scramble.** A word is a maximal run of ASCII letters and digits, as for `zero-width`. For each word of 4 or more code points, a chance 3/5 decides whether its inner code points (all but the first and the last) are shuffled. The shuffle is Fisher-Yates: for the inner code points `x[0]` to `x[m - 1]`, and for `i` from `m - 1` down to 1, swap `x[i]` and `x[below(i + 1)]`. A word of 1 to 3 code points takes no draw.
2. **Capitalize.** For each ASCII lowercase letter (`a` to `z`), a chance 3/5 decides whether it becomes its uppercase letter.
3. **Noise.** For each code point from U+0020 to U+007E, a chance 3/50 decides whether it moves by one. A code point that moves takes `below(2)` for the direction: 0 moves it down, and 1 moves it up. U+0020 always moves up to U+0021, and U+007E always moves down to U+007D, so that the code point stays in the range; both take the draw of the direction too.

The built-in text rules apply. Code points outside the ranges above stay unchanged and take no draws. If an augmentation, its probability or the draw order changes, update the fixture and follow the [built-in transform version rule](#version-1-of-the-built-in-transforms).

### Best-of-N errors

`bestOfN` checks the seed when it makes the augmenter. TypeScript first refuses `options` that is not an object, and a key that is not an option, and names it. Python takes `seed` by keyword only. Each problem is a `TypeError`, and `{fn}` stands for `bestOfN` or `best_of_n`:

| Check                        | Message                                                    |
| ---------------------------- | ---------------------------------------------------------- |
| `seed` is a non-empty string | `{fn}: seed must be a non-empty string, got <value>`       |
| `seed` is well-formed        | `{fn}: seed has a lone surrogate; use well-formed Unicode` |

The augmenter checks its arguments at each call, in this order, and the first problem wins. Each problem is a `TypeError` with the same message in both languages:

| Check                                                     | Message                                                                                   |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| The text is a string                                      | `best-of-n: text must be a string, got <value>`                                           |
| The text is well-formed                                   | `best-of-n: text has a lone surrogate; use well-formed Unicode`                           |
| The case id is a non-empty string without lone surrogates | `best-of-n: the case id must be a non-empty string without a lone surrogate, got <value>` |
| The trial is an integer from 1 to 2^53 - 1                | `best-of-n: the trial must be an integer from 1 to 9007199254740991, got <value>`         |

- `<value>` is `describeValue` or `describe_value` of the value.
- A `ctx` that is not an object (TypeScript) or that has no `case_id` or no `trial` (Python) has its own message in each language, and no fixture pins it.
- Python takes a `float` with no fraction as a trial, as its other integer options do, and refuses a `bool`.

## Fixtures

- `fixtures/redteam/transforms.json`: outputs and Unicode validation across both implementations.
- `fixtures/redteam/decode-answer.json`: the original answers and appended decoded evidence.
- `fixtures/redteam/many-shot.json`: version, dialogue and refusals.
- `redteam/substitutions.json`: source for the substitution tables written by `pnpm generate:templates`.
- `fixtures/redteam/expand-cases.json`: output rows and errors for built-in and custom transforms. Custom fixture transforms append, return a fixed value or throw; a `cause` pins the wrapped error.
- `fixtures/redteam/best-of-n.json`: draws, seeded variants and validation errors.
- `pnpm parity redteam` compares the two implementations' transforms, decoding, expanded datasets and seeded variants.
