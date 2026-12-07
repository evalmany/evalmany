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

### Scorer families

- **Text & JSON:** `exact`, `includes`, `regex`, `editDistance`, [JSON similarity](#json-similarity) (`jsonSimilarity`)
- **Numeric & sets:** `numeric`, `setMatch`, [List matching](#list-matching) (`listMatch`)
- **Schema & structure:** `schema`
- **Agent tools & loops:** `toolCalls`, `toolPolicy`, [Recorded loop checks](#recorded-loop-checks) (`loopCheck`)
- **Lexical & local audio:** [Lexical similarity and membership](#lexical-similarity-and-membership) (`rouge`, `bleu`, `membership`), [Local audio checks](#local-audio-checks) (`@trialkit/scorers/audio`)

- Most scorers accept an `output` picker (default: whole output) and an `expected` fixed value or reference picker.
- `regex` and `schema` take no reference. `toolPolicy` and `loopCheck` read recorded spans instead.
- Annotate a picker parameter to infer its input and output types. Unannotated parameters default to `unknown`.
- A `null` or missing case reference causes an error. Fixed `exact({ expected: null })` compares against `null`.
- **Option types:** `Scorer`, `ExactOptions`, `IncludesOptions`, `RegexOptions`, `NumericOptions`, `SetMatchOptions`, `ListMatchOptions`, `JsonSimilarityOptions`, `ToolCallsOptions`, `ToolPolicyOptions`, `LoopCheckOptions`, `EditDistanceOptions`, `SchemaOptions`, `RougeOptions`, `BleuOptions`, `MembershipOptions`.
- **Helper types:** `SetMetric`, `SetItem`, `ToolCallSpec`, `ToolCallMatch`, `ToolCallOrder`, `LoopCheckData`, `LoopFinding`, `StagnantFinding`, `RecursionFinding`, `StandardSchemaV1`, `RougeVariant`.

| Option                           | Default            | Meaning                                                                                                                                                         |
| -------------------------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                           | Factory name below | Scorer name; override for uniqueness.                                                                                                                           |
| `exact.ignoreCase`, `exact.trim` | `false`, `false`   | Apply to every string value at any depth; object keys compare as written.                                                                                       |
| `includes.mode`                  | `'all'`            | `'all'` requires all expected strings; `'any'` requires one.                                                                                                    |
| `includes.ignoreCase`            | `false`            | Compare without case.                                                                                                                                           |
| `regex.pattern`                  | Required           | `RegExp` to match; a copy resets global/sticky state on each call.                                                                                              |
| `numeric.tolerance`              | `0`                | Allowed absolute difference; finite and non-negative.                                                                                                           |
| `numeric.relativeTolerance`      | `0`                | Allowed fraction of the larger magnitude; finite and non-negative.                                                                                              |
| `numeric.scale`                  | None               | A positive finite number or `'relative'` gives partial credit; unset gives a binary value.                                                                      |
| `setMatch.metric`                | `'f1'`             | `SetMetric`: `'f1'`, `'jaccard'`, `'precision'`, or `'recall'`.                                                                                                 |
| `setMatch.threshold`             | `1`                | Minimum metric, from 0 through 1.                                                                                                                               |
| `toolCalls.order`                | `'exact'`          | `ToolCallOrder`: exact list, expected calls in order (`'inOrder'`), or in any order (`'any'`).                                                                  |
| `toolCalls.argsMatch`            | `'equal'`          | `ToolCallMatch`: `'equal'`, recursive object `'subset'` with equal arrays, or `'ignore'`.                                                                       |
| `toolCalls.resultsMatch`         | `'ignore'`         | `'equal'` or recursive object `'subset'` compares JSON results, independent of `argsMatch`; `'ignore'` skips results.                                           |
| `toolPolicy.allowed`             | No allowlist       | Case-sensitive non-empty names that may be called; `[]` permits no calls.                                                                                       |
| `toolPolicy.forbidden`           | `[]`               | Case-sensitive non-empty names that must not be called.                                                                                                         |
| `toolPolicy.maxCalls`            | No limit           | Maximum calls, a non-negative integer.                                                                                                                          |
| `toolPolicy.allowRepeated`       | `true`             | Allow repeated tool names with identical canonical JSON arguments.                                                                                              |
| `toolPolicy.maxConsecutive`      | No limit           | Most adjacent repeats of any block of tool calls. A finite integer of 1 or more.                                                                                |
| `editDistance.threshold`         | `0.8`              | Minimum similarity, from 0 through 1.                                                                                                                           |
| `editDistance.ignoreCase`        | `false`            | Compare without case.                                                                                                                                           |
| `schema.schema`                  | Required           | A `StandardSchemaV1` validator, including async validators.                                                                                                     |
| `listMatch.threshold`            | `0.8`              | Minimum score, from 0 through 1.                                                                                                                                |
| `listMatch.allowExtra`           | `false`            | Divide by the expected length instead of the longer length, so extra output items do not lower the score. An empty reference scores 1 only for an empty output. |
| `listMatch.similarity`           | Edit similarity    | Synchronous `(output, expected) => number` from 0 to 1.                                                                                                         |
| `jsonSimilarity.threshold`       | `0.8`              | Minimum similarity, from 0 through 1.                                                                                                                           |
| `loopCheck.maxStagnant`          | Unset              | Most consecutive model calls with the same output text; an integer of 1 or more.                                                                                |
| `loopCheck.maxRecursion`         | Unset              | Most times one span name may occur on a chain to the root, counting the span; an integer of 1 or more.                                                          |

| Scorer (default name)              | Result and limits                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact` (`'exact'`)                | Iterative equality of plain JSON values, at most 500 container levels. `undefined` output does not match.                                                                                                                                                                                                                               |
| `includes` (`'includes'`)          | String output and one non-empty expected string or non-empty array of them.                                                                                                                                                                                                                                                             |
| `regex` (`'regex'`)                | String output.                                                                                                                                                                                                                                                                                                                          |
| `numeric` (`'numeric'`)            | Finite numbers pass if their difference is within the larger of the absolute and relative limits.                                                                                                                                                                                                                                       |
| `setMatch` (`'set-match'`)         | Compares sets of `SetItem` (strings or finite numbers); duplicates count once, bare strings are invalid, two empty sets score 1, and reasons list up to 10 missing and 10 extra items.                                                                                                                                                  |
| `toolCalls` (`'tool-calls'`)       | Compares lists of `ToolCallSpec`, `{ name, args?, result? }`: at most 2000 calls in each, or 256 with `order: 'any'`; more throw `RangeError`. Ordered success is a single scan; only mismatch needs partial-credit calculation. Non-empty recorded spans take precedence over output; error spans match only when results are ignored. |
| `toolPolicy` (`'tool-policy'`)     | Applies restrictions to recorded `execute_tool` spans, not output or expected values; value is 1 or 0.                                                                                                                                                                                                                                  |
| `loopCheck` (`'loop-check'`)       | Fails a recorded trace on stagnant model outputs (`maxStagnant`) or repeated ancestor span names (`maxRecursion`). See [Recorded loop checks](#recorded-loop-checks).                                                                                                                                                                   |
| `editDistance` (`'edit-distance'`) | Strings over 10000 code points throw `RangeError`. Computation blocks timers.                                                                                                                                                                                                                                                           |
| `schema` (`'schema'`)              | Reads the result by its shape, so a class instance works, as ArkType's does. It needs `issues` or `value`. Issues that are not null are an array of objects with a string `message` and a valid `path`, and they fail the score. Any other result is misuse (`error`).                                                                  |

- **Floating-point noise:** `0.1 + 0.2` differs from `0.3` in binary floating point. Set a tolerance if that noise should pass.
- **`exact` rules:** Never matches an array to an object. Reached reference strings and keys must hold valid Unicode.
- **`exact` arrays:** An invalid array length causes a reference error on `expected` and a failure on `output`.
- **`schema` errors:** An invalid issue or path length is misuse. The reason names the field, not the rejected count.
- **`toolCalls` inputs:** Compared arguments must be objects after JSON conversion. Strings are not parsed.
- **`toolCalls` results:** `resultsMatch` requires a JSON result on each expected call unless set to `'ignore'` (getters allowed). Missing results and failed recorded calls fail to match when checked. Ignored arguments and results are not read.
- **`toolCalls` lists:** Lists must have a valid array length. Infrastructure errors while reading arguments or results stay infrastructure errors.
- **`toolPolicy` rules:** Requires at least one restriction and copies `allowed` and `forbidden` names. Error-status spans count; model spans are ignored.
- **`toolPolicy` limits:** Unset limits mean unlimited. At `maxConsecutive: 2`, `A, B, A, B` passes, but a third adjacent block fails.
- **Case folding & contract:** Case-insensitive `exact`, `includes`, `editDistance`, and loop stagnation use Unicode 17.0.0 lowercase.
- **Verdict rules:** Invalid references and evidence are errors; invalid outputs fail. See the [scorer contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md).

### List matching

- The default name is `list-match`.
- Sums an optimal assignment of distinct pairs, divided by the longer length (or expected length with `allowExtra: true`).
- Two empty lists score `1`. One empty list scores `0`. Duplicates count separately.
- The default `similarity(output, expected)` uses case-sensitive edit similarity over code points.
- Custom callbacks must synchronously return a number from `0` to `1`. Returning a promise is misuse.
- Lists hold at most 200 items. Default text work caps at 10,000 code points per string and 2,000,000 edit cells per score.
- Reasons show up to 5 matched pairs and 5 unmatched indices per side. `data.pairs` records the first 5 `[outputIndex, expectedIndex, similarity]` triples. Both languages share one fixture.

### JSON similarity

- The default name is `json-similarity`.
- Averages scores over object keys or array positions. Missing members and type mismatches score `0`. Matching empty containers score `1`.
- Strings use code-point edit similarity; numbers use relative similarity; booleans and `null` compare exactly.
- Both inputs must be plain JSON. Invalid input is misuse, including inside unmatched branches. Fixed `expected: null` compares against `null`.
- Each input caps at 64 container levels, 10,000 nodes, and 100,000 UTF-16 code units. Scoring caps at 2,000,000 edit cells.
- Reasons show up to 5 lowest-scoring paths.

## How values are computed

| Scorer                | Value and edges                                                                                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`               | 1 for equal plain JSON, otherwise 0. Arrays and objects differ; string options affect values, not keys.                                                                                                                                                       |
| `includes`            | `all`: fraction of needles found; `any`: 1 if at least one was found. Needles must be non-empty.                                                                                                                                                              |
| `regex`               | 1 when the pattern matches, otherwise 0. The scorer starts each match at index 0; a sticky pattern must match there.                                                                                                                                          |
| `editDistance`        | `1 - distance / maxLength` in code points; two empty strings score 1. No Unicode normalization.                                                                                                                                                               |
| `setMatch`            | With intersection size `h` and set sizes `a`, `b`: F1 `2h/(a+b)`, Jaccard `h/(a+b-h)`, precision `h/a`, or recall `h/b`. Duplicates count once; two empty sets score 1, one scores 0.                                                                         |
| `numeric`             | Binary tolerance verdict by default; a numeric scale gives `max(0, 1 - d/scale)`, and relative scale gives `1 - d/sumOfMagnitudes`. Two zeros score 1 on a relative scale; one zero or opposite signs score 0.                                                |
| `listMatch`           | Sum of optimal pair weights divided by the longer length, or expected length with extras allowed. Duplicates count separately; two empty lists score 1, one scores 0.                                                                                         |
| `jsonSimilarity`      | Local means over the key union or all positions; strings and numbers use the formulas above. Missing members and type mismatches score 0; matching empty containers score 1.                                                                                  |
| `rouge`               | F-measure (harmonic mean of precision and recall) over clipped n-grams or longest common subsequence. Either side without tokens scores 0.                                                                                                                    |
| `bleu`                | Weighted geometric mean of clipped n-gram precisions with method 1 smoothing, times a brevity penalty. No shared unigram scores 0.                                                                                                                            |
| `membership`          | 1 for a normalized whole-string match to any reference, otherwise 0. Empty output fails.                                                                                                                                                                      |
| `schema`              | 1 for validator success, 0 for reported issues. An invalid result is misuse, not a score.                                                                                                                                                                     |
| `toolCalls`           | Ordered modes divide longest common subsequence length by the longer list (`exact`) or expected length (`inOrder`); `any` divides maximum distinct matches by expected length. Two empty lists score 1 in `exact`; other modes require a non-empty reference. |
| `toolPolicy`          | 1 when all configured tool restrictions hold, otherwise 0. Missing spans are misuse; failed calls count.                                                                                                                                                      |
| `loopCheck`           | 1 when every enabled stagnation or ancestor-name check passes, otherwise 0. Missing spans are misuse.                                                                                                                                                         |
| `audioClipping`       | Share of replies without a same-rail run at or beyond the frame limit; an empty list is misuse.                                                                                                                                                               |
| `responseLatency`     | Share of exchanges with first nonzero audio within the latency limit. Overlap is not late; a wholly zero reply fails.                                                                                                                                         |
| `deadStream`          | Share of eligible replies that are not digitally zero on all channels; no eligible replies scores 0.                                                                                                                                                          |
| `audioDropout`        | Share of eligible replies without a short digital-zero gap between active windows; leading and trailing silence do not count.                                                                                                                                 |
| `heldTone`            | Share of eligible replies without a sustained periodic tone; no eligible replies scores 0.                                                                                                                                                                    |
| `abruptCutoff`        | Share of eligible replies without an active tail and cut-off evidence; interruptions and quick resumptions suppress the flag.                                                                                                                                 |
| `audioLoop`           | Share of eligible replies without three adjacent byte-identical repeats of a modulated segment; steady tones do not count.                                                                                                                                    |
| `audioGlitch`         | Share of eligible replies clear of held tone, dead stream, cut-off and clipping; count each reply once.                                                                                                                                                       |
| `audioIntegrity`      | Share of eligible replies clear of cut-off, loop, dropout, clipping and silence; count each reply once.                                                                                                                                                       |
| `agentResponsiveness` | Share of eligible exchanges without missing or silent answers, unexpected call ends or repeated caller text; no eligible exchanges scores 0.                                                                                                                  |
| `voiceReliability`    | Share of eligible exchanges clear of responsiveness and audio integrity defects; count each exchange once.                                                                                                                                                    |

## Recorded loop checks

Set `maxStagnant`, `maxRecursion`, or both; each defaults to unset and takes a finite integer of 1 or more. Missing or empty spans are an error.

- `maxStagnant` fails when consecutive `chat` or `generate_content` spans repeat output text longer than the limit. A tool span between them does not break the run. A model call with no text ends the run, and a recorded empty string is not an absent attribute. Text is `gen_ai.output.messages`. Matching ignores case and ECMAScript whitespace, including U+FEFF and not U+0085. The reason names the model-call positions and the span ids.
- `maxRecursion` fails when a span name occurs more than the limit on the chain from that span to the root. Siblings do not count. The reason names the span, the name and the chain.
- Both findings are recorded in `data`, including a check that passed. When both fail, the stagnant reason is the score reason. There is no weighted score.

## Lexical similarity and membership

- `rouge` takes one string reference. `bleu` and `membership` also take arrays of 1 to 100 strings (both declared length and read count).
- Each text caps at 10,000 code points and 1,000 tokens. Thresholds are finite numbers from `0` to `1`; equality passes.
- See the [lexical contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#lexical-scorers) for tokenization, limits, and exact threshold reasons.

| Scorer       | Options and defaults                                                  | Rule                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rouge`      | `name: 'rouge'`, `variant: 'rouge1'`, `stem: true`, `threshold: 0.5`  | ROUGE-1, ROUGE-2 or ROUGE-L F-measure, from 0 to 1. `RougeVariant` is `'rouge1'`, `'rouge2'` or `'rougeL'`. Lowercase ASCII-alphanumeric tokens; optional NLTK-default Porter stemming of tokens longer than three characters. An empty token list scores 0.                                                                                                                  |
| `bleu`       | `name: 'bleu'`, `weights: [0.25, 0.25, 0.25, 0.25]`, `threshold: 0.5` | Sentence BLEU from 0 to 1, clipped n-gram counts, closest-reference brevity penalty (shorter wins ties), Chen and Cherry method 1 smoothing with epsilon 0.1. No unigram match scores 0. Weights cover orders 1 through their length: one to four finite non-negative numbers, sum within 1e-9 of 1. Case and punctuation remain in tokens.                                   |
| `membership` | `name: 'membership'`                                                  | Binary normalized equality against any reference, not a substring check. Fold ASCII `A`–`Z` to `a`–`z`; preserve non-ASCII code points. Delete ASCII punctuation, remove articles `a`, `an`, `the` using only `a-z0-9_` as word characters, then collapse whitespace. Empty output fails; non-empty article-only or punctuation-only output can match an empty normalization. |

BLEU copies the indexed weights it validates. A custom array iterator does not change their number or order.

## Local audio checks

Experimental: uncalibrated; its API may change before 1.0.

Import from `@trialkit/scorers/audio` (also exports `Scorer`). These uncalibrated scorers analyze assistant recordings without model calls or audio dependencies.

- **Audio formats:** Pass WAV bytes or `Pcm16` (`pcm: Uint8Array`, `sampleRateHz`, `channels`). Raw samples are signed, little-endian 16-bit values, interleaved left then right for stereo.
- **Zero-copy view:** `parseWav(bytes)` returns a view without copying samples. Scoring snapshots the supplied byte view.
- **Storage pattern:** Keep WAV bytes in an app-owned store, not in task input or output (the runner records both in a `run` attachment). Resolve the ID that the task returns:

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

- **Common options:** The optional synchronous `output` picker defaults to the whole task output. `audioClipping` and `responseLatency` take 1–1,000 observations with unique IDs. Malformed audio evidence is an error, not a failure.
- **Timeline input (`VoiceEvidence`):** Pass ordered `turns` and optional `callEndReason`. Each `VoiceTurn` requires `id` and `role` (`'caller'`, `'assistant'`, or `'system'`), plus optional call-relative `startMs`, `endMs`, `interrupted`, `audio`, and `transcript`. Omit missing recordings; `audio: null` marks observed non-delivery.
- **Contract:** See the [audio contract](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md) for byte and time limits, versions, and event fields, plus [exchange rules](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md#agent-responsiveness-and-voice-reliability).

| Scorer                | Checks                                                                   | Key options                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audioClipping`       | Same-rail run >= `minRunFrames` on any channel                           | `AudioClippingOptions` (`name: 'audio-clipping'`, `minRunFrames: 3`); takes `AudioReply` (`{ id, audio }`)                                                  |
| `responseLatency`     | Late first nonzero frame or wholly zero reply (noise counts as activity) | `ResponseLatencyOptions` (`name: 'response-latency'`, `maxLatencyMs: 1000`); takes `VoiceExchange` (`{ id, callerSpeechEndMs, reply: { startMs, audio } }`) |
| `deadStream`          | Assistant clips that are digitally zero on all channels                  | `VoiceScorerOptions` (`name: 'dead-stream'`)                                                                                                                |
| `audioDropout`        | Short digital-zero gaps between active windows                           | `VoiceScorerOptions` (`name: 'audio-dropout'`)                                                                                                              |
| `heldTone`            | Sustained periodic tones in assistant clips                              | `VoiceScorerOptions` (`name: 'held-tone'`)                                                                                                                  |
| `abruptCutoff`        | Active tail with timing or end-of-call cutoff evidence                   | `VoiceScorerOptions` (`name: 'abrupt-cutoff'`)                                                                                                              |
| `audioLoop`           | Three adjacent byte-identical repeats of a modulated segment             | `VoiceScorerOptions` (`name: 'audio-loop'`)                                                                                                                 |
| `audioGlitch`         | Share of replies clear of held tone, dead stream, cutoff, clipping       | `VoiceScorerOptions` (`name: 'audio-glitch'`)                                                                                                               |
| `audioIntegrity`      | Share of replies clear of cutoff, loop, dropout, clipping, silent reply  | `VoiceScorerOptions` (`name: 'audio-integrity'`)                                                                                                            |
| `agentResponsiveness` | Missing answers, silent replies, unexpected ends, 5s caller repeats      | `VoiceScorerOptions` (`name: 'agent-responsiveness'`, version `1`)                                                                                          |
| `voiceReliability`    | Responsiveness plus `audioIntegrity` defects per exchange                | `VoiceScorerOptions` (`name: 'voice-reliability'`, version `1`)                                                                                             |

- **Scope & eligibility:** Timeline scorers analyze assistant clips only (not caller or system audio) and fail when zero clips or exchanges are eligible.
- **Diagnostics:** `audioGlitch` and `audioIntegrity` count each flagged reply once. `data` holds counts and up to 32 events, never samples or transcripts.
- **Exchange ownership:** Each caller turn owns following replies until the next caller turn. `voiceReliability` counts each exchange once across all checks.
- **Hold turns & call end:** Set both timestamps on `system` hold turns; the missing-answer check subtracts only the overlapping hold duration. Set `callEndMs` when known, or the final exchange uses the last timeline tick.
- **Retries & placed clips:** A silent reply remains a defect after an audible retry. Only samples inside the exchange count as audible delivery; later unrecorded follow-ups do not erase wait time.

## Whole-string and JSON checks

- To ignore surrounding whitespace, use `exact({ trim: true })`. Keys do not change.
- `regex` finds a match anywhere. For the whole string, use `^(?:p)$` without the `m` flag. Put alternatives inside the group. To trim first, set `output: (text: string) => text.trim()`.
- For JSON text, pass a Standard Schema v1 validator to `schema` and select `output: (text: string) => JSON.parse(text)`. Invalid JSON and schema rejection both fail; a malformed validator result is misuse.
