# @trialkit/scorers

Deterministic scorers for values, strings, sets, tool calls, and schemas. They make no model calls.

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

Most scorers accept an `output` picker (default: the whole output) and an `expected` fixed value or a picker of the case reference. `regex` and `schema` take no reference; `toolPolicy` and `loopCheck` use spans. Annotate a picker's parameter to infer its input and output types; without an annotation it is `unknown`. A null or absent case reference is an error. Fixed `exact({ expected: null })` compares with null.

Import `Scorer` and the option types from this package: `ExactOptions`, `IncludesOptions`, `RegexOptions`, `NumericOptions`, `SetMatchOptions`, `ToolCallsOptions`, `ToolPolicyOptions`, `LoopCheckOptions`, `EditDistanceOptions`, `SchemaOptions`, `RougeOptions`, `BleuOptions`, `MembershipOptions`. Other types: `SetMetric`, `SetItem`, `ToolCallSpec`, `ToolCallMatch`, `ToolCallOrder`, `LoopCheckData`, `StagnantFinding`, `RecursionFinding`, `StandardSchemaV1`, `RougeVariant`.

| Option                           | Default            | Meaning                                                                                                               |
| -------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------- |
| `name`                           | Factory name below | Scorer name; override for uniqueness.                                                                                 |
| `exact.ignoreCase`, `exact.trim` | `false`, `false`   | Apply to every string value at any depth; object keys compare as written.                                             |
| `includes.mode`                  | `'all'`            | `'all'` requires all expected strings; `'any'` requires one.                                                          |
| `includes.ignoreCase`            | `false`            | Compare without case.                                                                                                 |
| `regex.pattern`                  | Required           | `RegExp` to match; a copy resets global/sticky state on each call.                                                    |
| `numeric.tolerance`              | `0`                | Maximum absolute difference; finite and >= 0.                                                                         |
| `numeric.scale`                  | None               | Finite positive number for partial credit `max(0, 1 - difference / scale)`; otherwise value is 0 or 1.                |
| `setMatch.metric`                | `'f1'`             | `SetMetric`: `'f1'`, `'jaccard'`, `'precision'`, or `'recall'`.                                                       |
| `setMatch.threshold`             | `1`                | Minimum metric, from 0 through 1.                                                                                     |
| `toolCalls.order`                | `'exact'`          | `ToolCallOrder`: exact list, expected calls in order (`'inOrder'`), or in any order (`'any'`).                        |
| `toolCalls.argsMatch`            | `'equal'`          | `ToolCallMatch`: `'equal'`, recursive object `'subset'` with equal arrays, or `'ignore'`.                             |
| `toolCalls.resultsMatch`         | `'ignore'`         | `'equal'` or recursive object `'subset'` compares JSON results, independent of `argsMatch`; `'ignore'` skips results. |
| `toolPolicy.allowed`             | No allowlist       | Case-sensitive non-empty names that may be called; `[]` permits no calls.                                             |
| `toolPolicy.forbidden`           | `[]`               | Case-sensitive non-empty names that must not be called.                                                               |
| `toolPolicy.maxCalls`            | No limit           | Maximum calls, a non-negative integer.                                                                                |
| `toolPolicy.allowRepeated`       | `true`             | Allow repeated tool names with identical canonical JSON arguments.                                                    |
| `toolPolicy.maxConsecutive`      | No limit           | Most adjacent repeats of any block of tool calls. A finite integer of 1 or more.                                      |
| `editDistance.threshold`         | `0.8`              | Minimum similarity, from 0 through 1.                                                                                 |
| `editDistance.ignoreCase`        | `false`            | Compare without case.                                                                                                 |
| `schema.schema`                  | Required           | A `StandardSchemaV1` validator, including async validators.                                                           |

| Scorer (default name)              | Result and limits                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact` (`'exact'`)                | Iterative equality of plain JSON values, at most 500 container levels. `undefined` output does not match.                                                                                                                                                                                                                               |
| `includes` (`'includes'`)          | String output and one non-empty expected string or non-empty array of them. `all` returns the fraction found; `any` returns 0 or 1.                                                                                                                                                                                                     |
| `regex` (`'regex'`)                | String output; value is 1 on a match, otherwise 0.                                                                                                                                                                                                                                                                                      |
| `numeric` (`'numeric'`)            | Finite numbers pass when absolute difference <= `tolerance`; `scale` changes the value, not the pass rule.                                                                                                                                                                                                                              |
| `setMatch` (`'set-match'`)         | Compares sets of `SetItem` (strings or finite numbers); duplicates count once, bare strings are invalid, two empty sets score 1, and reasons list up to 10 missing and 10 extra items.                                                                                                                                                  |
| `toolCalls` (`'tool-calls'`)       | Compares lists of `ToolCallSpec`, `{ name, args?, result? }`: at most 2000 calls in each, or 256 with `order: 'any'`; more throw `RangeError`. Ordered success is a single scan; only mismatch needs partial-credit calculation. Non-empty recorded spans take precedence over output; error spans match only when results are ignored. |
| `toolPolicy` (`'tool-policy'`)     | Applies restrictions to recorded `execute_tool` spans, not output or expected values; value is 1 or 0.                                                                                                                                                                                                                                  |
| `editDistance` (`'edit-distance'`) | Similarity is `1 - levenshtein / longest` in code points, or 1 for two empty strings. No Unicode normalization; strings over 10000 code points throw `RangeError`. Computation blocks timers.                                                                                                                                           |
| `schema` (`'schema'`)              | Reads the result by its shape, so a class instance works, as ArkType's does. It needs `issues` or `value`. Issues that are not null are an array of objects with a string `message` and a valid `path`, and they fail the score. Any other result is misuse (`error`).                                                                  |

`exact` never matches an array to an object. Reached reference strings and keys must have valid Unicode. An invalid array length is a reference error on the expected side and a failure on the output side.

For `schema`, an invalid issue or path length is misuse; the reason names the field, not the rejected count.

Compared arguments must be objects after JSON conversion. `resultsMatch` requires a JSON result on each expected call unless set to `'ignore'`; a getter is allowed. Missing results and failed recorded calls do not match when results are checked. Strings are not parsed. Ignored arguments and results are not read.

Tool-call lists must have a valid array length. Infrastructure errors while reading arguments or results remain infrastructure errors.

`toolPolicy` requires at least one restriction and copies the allowed and forbidden names. An error-status span still counts. At `maxConsecutive: 2`, `A, B, A, B` passes, but a third adjacent block fails. Model spans are ignored; unset means unlimited.

The [scorer contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md) describes comparison, verdicts and reasons. Invalid references and evidence are errors; invalid outputs fail. Case-insensitive `exact`, `includes`, `editDistance` and loop stagnation use Unicode 17.0.0 lowercase.

## Recorded loop checks

Set `maxStagnant`, `maxRecursion`, or both; each defaults to unset and takes a finite integer of 1 or more. Missing or empty spans are an error.

- `maxStagnant` fails when consecutive `chat` or `generate_content` spans repeat output text longer than the limit. A tool span between them does not break the run. A model call with no text ends the run, and a recorded empty string is not an absent attribute. Text is `gen_ai.output.messages`. Matching ignores case and ECMAScript whitespace, including U+FEFF and not U+0085. The reason names the model-call positions and the span ids.
- `maxRecursion` fails when a span name occurs more than the limit on the chain from that span to the root. Siblings do not count. The reason names the span, the name and the chain.
- Both findings are recorded in `data`, including a check that passed. When both fail, the stagnant reason is the score reason. There is no weighted score.

## Lexical similarity and membership

ROUGE takes one string reference. BLEU and membership also take arrays of strings: both the declared length and the number of entries read must be integers from 1 to 100. Each text has at most 10,000 code points and 1,000 tokens. Thresholds are finite numbers from 0 to 1; equality passes.

See the [lexical contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#lexical-scorers) for tokenization, limits and exact threshold reasons.

| Scorer       | Options and defaults                                                  | Rule                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rouge`      | `name: 'rouge'`, `variant: 'rouge1'`, `stem: true`, `threshold: 0.5`  | ROUGE-1, ROUGE-2 or ROUGE-L F-measure, from 0 to 1. `RougeVariant` is `'rouge1'`, `'rouge2'` or `'rougeL'`. Lowercase ASCII-alphanumeric tokens; optional NLTK-default Porter stemming of tokens longer than three characters. An empty token list scores 0.                                                                                                                  |
| `bleu`       | `name: 'bleu'`, `weights: [0.25, 0.25, 0.25, 0.25]`, `threshold: 0.5` | Sentence BLEU from 0 to 1, clipped n-gram counts, closest-reference brevity penalty (shorter wins ties), Chen and Cherry method 1 smoothing with epsilon 0.1. No unigram match scores 0. Weights cover orders 1 through their length: one to four finite non-negative numbers, sum within 1e-9 of 1. Case and punctuation remain in tokens.                                   |
| `membership` | `name: 'membership'`                                                  | Binary normalized equality against any reference, not a substring check. Fold ASCII `A`–`Z` to `a`–`z`; preserve non-ASCII code points. Delete ASCII punctuation, remove articles `a`, `an`, `the` using only `a-z0-9_` as word characters, then collapse whitespace. Empty output fails; non-empty article-only or punctuation-only output can match an empty normalization. |

BLEU copies the indexed weights it validates. A custom array iterator does not change their number or order.

## Local audio checks

Import from `@trialkit/scorers/audio`. These uncalibrated scorers analyze assistant recordings without model calls or audio dependencies. Pass WAV bytes or `Pcm16` (`pcm: Uint8Array`, `sampleRateHz`, `channels`). Raw samples are signed, little-endian 16-bit values, interleaved left then right for stereo. `parseWav(bytes)` returns a view without copying samples. Scoring takes a snapshot of the supplied byte view.

Keep WAV bytes in an app-owned store, not in the task input or output. The runner automatically records both values in a `run` attachment. This scorer resolves the ID that the task returns:

```ts
import { audioClipping } from '@trialkit/scorers/audio';

export function clippingCheck(clips: ReadonlyMap<string, Uint8Array>) {
  return audioClipping({
    output: (id: string) => {
      const audio = clips.get(id);
      return audio ? [{ id, audio }] : [];
    },
  });
}
```

- `audioClipping` (`AudioClippingOptions`) defaults to `name: 'audio-clipping'` and `minRunFrames: 3`. `AudioReply` has `id` and `audio`. A reply fails if one channel has a run of at least `minRunFrames` equal samples at a digital rail.
- `responseLatency` (`ResponseLatencyOptions`) defaults to `name: 'response-latency'` and `maxLatencyMs: 1000`. `VoiceExchange` has `id`, `callerSpeechEndMs`, and `reply: { startMs, audio }` on the same clock. It fails a late first nonzero frame or a wholly zero reply; noise can count as activity.
- The optional synchronous `output` picker defaults to the whole task output. It selects 1–1,000 eligible observations with unique IDs. Malformed audio evidence is an error, not a failure. See the [audio contract](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md) for byte and time limits, score versions and event fields. The subpath also exports `Scorer`.

For a call timeline, use `VoiceEvidence` with ordered `turns` and optional `callEndReason`. Each `VoiceTurn` has an `id` and a `role` (`caller`, `assistant` or `system`). All other fields are optional: call-relative `startMs` and `endMs`, `interrupted`, `audio` and `transcript`. Omit missing recordings; `audio: null` means the app observed no audio delivery.

`deadStream`, `audioDropout`, `heldTone`, `abruptCutoff` and `audioLoop` take `VoiceScorerOptions`. The synchronous `output` picker defaults to the whole task output. The default names are `dead-stream`, `audio-dropout`, `held-tone`, `abrupt-cutoff` and `audio-loop`. They score assistant clips, not caller or system audio. A cut-off needs timing or end-of-call evidence. No eligible clips means a failed score, not a pass.

`audioGlitch` (`name: 'audio-glitch'`) combines held tone, dead stream, cut-off and clipping. `audioIntegrity` (`name: 'audio-integrity'`) combines cut-off, loop, dropout, clipping and silent reply. Both use `VoiceScorerOptions`. Each scores the share of eligible replies with no flags, counts a flagged reply only once, and fails on zero eligible replies. `data` contains counts and up to 32 events, not samples or transcripts. The checks are uncalibrated.

`agentResponsiveness` (`name: 'agent-responsiveness'`) flags missing answers, silent replies, unexpected call ends and exact caller repeats within five seconds. `voiceReliability` (`name: 'voice-reliability'`) adds Audio Integrity defects and counts each exchange once, even when several replies or checks flag it. Both use `VoiceScorerOptions` and version `1`. Each caller turn owns the following replies until the next caller turn. The scorers are uncalibrated and fail if no exchange is eligible. See the [exchange rules](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md#agent-responsiveness-and-voice-reliability) for timestamps, transcript matching and what counts as evidence.

Set both timestamps on `system` hold turns. The missing-answer check subtracts only the part of each hold that overlaps the wait, whether it starts before or after the caller. Set `callEndMs` to the call-relative end if known; otherwise the final exchange uses the last timeline tick. A silent reply remains a defect after an audible retry.

For a placed clip, only samples inside the exchange count as audible delivery. An unrecorded follow-up that starts after a measured answer cannot erase its wait.

## Whole-string and JSON checks

- To ignore surrounding whitespace, use `exact({ trim: true })`. Keys do not change.
- `regex` finds a match anywhere. For the whole string, use `^(?:p)$` without the `m` flag. Put alternatives inside the group. To trim first, set `output: (text: string) => text.trim()`.
- For JSON text, pass a Standard Schema v1 validator to `schema` and select `output: (text: string) => JSON.parse(text)`. Invalid JSON and schema rejection both fail; a malformed validator result is misuse.
