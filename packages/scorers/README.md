# @evalmany/scorers

Check outputs, tool calls, and recordings without model calls.

## Install

```sh
npm install --save-dev @evalmany/scorers @evalmany/core
```

Requires Node.js 22.23.4+ and TypeScript 5.4+. `@evalmany/core` is the only peer. Before publication, [install from a clone](https://github.com/evalmany/evalmany/blob/main/README.md#before-the-first-release).

## Example

```ts
import { defineEval, runEval } from '@evalmany/core';
import { exact } from '@evalmany/scorers';

const result = await runEval(
  defineEval({
    name: 'uppercase',
    dataset: { cases: [{ id: 'yes', input: 'yes', expected: 'YES' }] },
    task: (text) => text.toUpperCase(),
    scorers: [exact()],
  }),
);
console.log(result.summary.ok); // true
```

## Reference

- `name` defaults to the name in the tables. Use unique names within an eval. Factories return a `Scorer`. Invalid thresholds, modes, and patterns throw at creation.
- `output` defaults to the whole task output. `expected` defaults to the case reference; pass a fixed value or a picker of that reference. Annotate picker parameters to infer their types. `regex` and `schema` do not take `expected`; `toolPolicy` and `loopCheck` take neither picker.
- Factories check fixed references at creation, except `exact`, which checks JSON during scoring. A missing or null case reference is misuse. Fixed `expected: null` is valid for `exact` and `jsonSimilarity`. Invalid output usually fails; invalid references and malformed evidence are errors. See the [selection and verdict rules](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md).

### Scorer families

| Scorer         | Default name    | Other options and defaults                             | What it checks                                                                                                                                                                                                                                   |
| -------------- | --------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exact`        | `exact`         | `ignoreCase: false`, `trim: false`                     | Binary equality of plain JSON. Arrays and objects differ. String options apply to values, not keys. Comparison validates reached reference values and caps nesting at 500 container levels.                                                      |
| `includes`     | `includes`      | `mode: 'all'`, `ignoreCase: false`                     | Find non-empty strings in the output. Use one string or a non-empty array. `all` scores the fraction found and requires all; `any` scores 1 if at least one is found.                                                                            |
| `regex`        | `regex`         | `pattern`: required `RegExp`                           | Scores 1 if a search finds a match. The scorer copies the pattern and starts each score at index 0; sticky patterns must match there.                                                                                                            |
| `editDistance` | `edit-distance` | `threshold: 0.8`, `ignoreCase: false`                  | One minus Levenshtein distance divided by the longer code-point length. Two empty strings score 1. Strings over 10,000 code points after optional lowercasing throw `RangeError`. Synchronous scoring blocks timers.                             |
| `numeric`      | `numeric`       | `tolerance: 0`, `relativeTolerance: 0`, `scale`: unset | Finite numbers pass within the larger of the absolute tolerance and the relative tolerance times the larger magnitude. The value is binary unless `scale` is a positive finite number or `'relative'`. Scale changes the value, not the verdict. |
| `setMatch`     | `set-match`     | `metric: 'f1'`, `threshold: 1`                         | Compare iterables of strings or finite numbers (`SetItem`). A bare string is invalid. Duplicates count once. Two empty sets score 1; one empty set scores 0.                                                                                     |
| `schema`       | `schema`        | `schema`: required `StandardSchemaV1`                  | Validate output with your own Standard Schema v1 validator, sync or async. Success scores 1, reported issues score 0. See [JSON checks](#whole-string-and-json-checks).                                                                          |

Thresholds must be finite and in [0, 1]. Set metrics (`SetMetric`) are `f1` (harmonic mean of precision and recall), `jaccard` (intersection over union), `precision` (intersection over output), and `recall` (intersection over reference). Reasons show up to 10 missing and 10 extra items.

Use a non-negative finite tolerance if floating-point noise should pass. See the [numeric formulas and Unicode rules](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#comparison): case-insensitive comparison in `exact`, `includes`, `editDistance`, and loop stagnation use Unicode 17.0.0 lowercase, not Unicode normalization.

### List matching

`listMatch` (`name: 'list-match'`, `threshold: 0.8`) finds the best one-to-one pairing of array items. It divides the sum of similarities by the longer length, or by the reference length with `allowExtra: true` (default `false`). Duplicates count separately. Two empty arrays score 1; one empty array scores 0.

`similarity` defaults to case-sensitive edit similarity for strings. A custom callback must return a number in [0, 1] synchronously. Each array holds at most 200 items. See the [work limits and pair diagnostics](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#list-matching).

### JSON similarity

`jsonSimilarity` (`name: 'json-similarity'`, `threshold: 0.8`) averages over object keys or array positions. Missing members and type mismatches score 0. Matching empty containers score 1. Strings use edit similarity, numbers use relative similarity, and booleans and null use exact equality. Both complete inputs must be plain JSON; invalid input on either side is misuse. See the [limits and path diagnostics](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#json-similarity).

### Tool call results

`toolCalls` (`name: 'tool-calls'`) compares `ToolCallSpec` lists with `name`, optional `args`, and optional `result`. It uses only recorded `execute_tool` calls when any exist. Otherwise it uses the `output` picker or a list returned by the task. With spans but no call list, it compares against an empty list. Without a tool span the scorer trusts the output, so record `execute_tool` spans or use `toolPolicy` when the agent must prove its calls ran.

| Option                           | Default    | Meaning                                                                                                                                                                                  |
| -------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `order` (`ToolCallOrder`)        | `'exact'`  | Same list; use `'inOrder'` for a subsequence or `'any'` for distinct matches in any order. Both alternatives allow extras and require a non-empty reference.                             |
| `argsMatch` (`ToolCallMatch`)    | `'equal'`  | Compare JSON objects by equality or `'subset'`, or use `'ignore'`. Subset allows extra object fields at any depth and keeps array lengths and order.                                     |
| `resultsMatch` (`ToolCallMatch`) | `'ignore'` | Same modes, applied to JSON results independently of arguments. When enabled, each expected call needs a result (null is valid). Missing results and failed recorded calls do not match. |

Ignored fields are not read. Strings are not parsed as JSON. Partial credit counts the longest matching subsequence or the best distinct matches, divided by the longer list in `exact` or the reference length otherwise. Two empty lists score 1 in `exact`. Each list can hold up to 2,000 calls, or 256 in `any`. A larger fixed reference throws `RangeError` at creation; a larger output list throws it when scored directly. See the [trajectory scorer rules](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#trajectory-scoring).

### Conversation tool calls

`conversationToolCalls` (`name: 'conversation-tool-calls'`) uses assistant `toolCalls` in a task's `{ turns }` output, not spans.

```ts
import { conversationToolCalls } from '@evalmany/scorers';

const bookingCalls = conversationToolCalls({
  expected: [{ name: 'search_flights' }, { name: 'book_flight', turn: 3 }],
  threshold: 1,
});
```

- `ConversationToolCallSpec` adds `turn` to `ToolCallSpec`. `turn: 3` means `turns[3]`, the fourth entry in the full list. It must be an assistant turn. Omit `turn` to match among assistant turns with no pinned expectations.
- `order: 'any'` allows extra calls and ignores order. Use `'inOrder'` for a subsequence or `'exact'` for the same list on each check. `argsMatch: 'ignore'` and `resultsMatch: 'ignore'` compare names alone. Use `'equal'` or `'subset'` to compare argument objects or linked tool result text.
- The score averages the checks and allows `1e-12` for rounding at the threshold. The default `threshold` is 0.5; `threshold: 1` requires every expected call to match. Empty expectations, invalid transcripts and pins that do not name an assistant turn are misuse. See the [conversation matching contract](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#conversation-tool-calls).

### Recorded tool policy

`toolPolicy` (`name: 'tool-policy'`) scores 1 when all restrictions hold, or 0 otherwise. Set at least one restriction. Missing or empty spans are misuse. Failed tool calls count; model spans do not.

| Option           | Default   | Meaning                                                                                                        |
| ---------------- | --------- | -------------------------------------------------------------------------------------------------------------- |
| `allowed`        | Unset     | Allowed names. `[]` permits no calls.                                                                          |
| `forbidden`      | `[]`      | Forbidden names. Names in both lists are invalid. Both lists are case-sensitive.                               |
| `maxCalls`       | Unlimited | Maximum call count (non-negative integer).                                                                     |
| `allowRepeated`  | `true`    | Allow repeats of a tool name with identical canonical JSON arguments.                                          |
| `maxConsecutive` | Unlimited | Limit adjacent repeats of a block of calls (positive integer). At 2, `A, B, A, B` passes; a third block fails. |

At creation, `toolPolicy` checks that both name lists contain non-empty strings and copies the lists. Later edits to the lists do not change the scorer. See [loop identity and check order](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#loops).

### Recorded loop checks

`loopCheck` (`name: 'loop-check'`) requires recorded spans and at least one limit. `maxStagnant` and `maxRecursion` both default to unset and take positive integers.

- `maxStagnant` limits consecutive model calls with the same output text after case and whitespace normalization. Tool spans do not break the run; a model call with no text does. A recorded empty string counts as text.
- `maxRecursion` limits occurrences of a span's name on its chain to the root, counting the span itself, not siblings.
- The score is binary. `data` (`LoopCheckData`) records each enabled finding, including a pass. If both fail, the reason describes stagnation. See the [span, normalization, and finding rules](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#stagnant-outputs-and-span-name-cycles).

### Lexical similarity and membership

`rouge` takes one string reference. `bleu` and `membership` also accept arrays of 1–100 references. See the [lexical limits and token rules](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#lexical-scorers).

| Scorer       | Default name | Other options and defaults                            | What it checks                                                                                                                                                                                                     |
| ------------ | ------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rouge`      | `rouge`      | `variant: 'rouge1'`, `stem: true`, `threshold: 0.5`   | ROUGE F-measure. `RougeVariant` is `'rouge1'`, `'rouge2'`, or `'rougeL'`.                                                                                                                                          |
| `bleu`       | `bleu`       | `weights: [0.25, 0.25, 0.25, 0.25]`, `threshold: 0.5` | Sentence BLEU with clipped counts, a brevity penalty, and method 1 smoothing. No shared unigram scores 0.                                                                                                          |
| `membership` | `membership` | None                                                  | Binary normalized whole-string match to any reference, not a substring check. Normalization folds ASCII case, drops ASCII punctuation and articles `a`, `an`, `the`, and collapses whitespace. Empty output fails. |

The package exports each factory's options type (`ExactOptions`, `IncludesOptions`, `RegexOptions`, `EditDistanceOptions`, `NumericOptions`, `SetMatchOptions`, `SchemaOptions`, `ListMatchOptions`, `JsonSimilarityOptions`, `ToolCallsOptions`, `ConversationToolCallsOptions`, `ToolPolicyOptions`, `LoopCheckOptions`, `RougeOptions`, `BleuOptions`, `MembershipOptions`). Loop finding types are `LoopFinding`, `StagnantFinding`, and `RecursionFinding`.

### Whole-string and JSON checks

- Use `exact({ trim: true })` to trim ECMAScript whitespace at the ends of string values, not keys.
- Use `regex({ pattern: /^(?:yes|no)$/ })` for a whole-string match. Group alternatives and omit the `m` flag. Set `output: (text: string) => text.trim()` to trim before matching.
- With `schema`, set `output: (text: string) => JSON.parse(text)` for JSON text. Parse errors and validation issues fail the score. A result with nullish `issues`, or with `value` and no `issues`, passes. Otherwise the result needs an issue array with string messages and optional paths. The scorer reads fields by shape, so class instances such as ArkType results work. Malformed results are misuse. See [schema results](https://github.com/evalmany/evalmany/blob/main/spec/scorers.md#schema-results).

### Local audio checks

Experimental; the API can change before 1.0. Import from `@evalmany/scorers/audio`, which also exports `Scorer`. Signal energy finds PCM defects, not speech. The checks are uncalibrated, except that `voiceConsistency` and `speechIntelligibility` ran on public recordings and are indicative. `voiceConsistency`: the pair-cosine step that it applies to each pair of a batch agreed with listeners on 70.0% of 200 VCC 2020 holdout pairs (ECAPA-TDNN at the cosine 0.37, a threshold that belongs to that model), and the run does not test the verdict of a batch of three or more clips. `speechIntelligibility`: at `maxWer` 0.15, the pick of development, it agreed with the word recognition of native-English listeners on 85.5% of 200 ALLSSTAR holdout stimuli (read speech in noise), and the clips are rebuilt, not the files that the listeners heard. The default `maxWer` stays 0.20, and 0.15 is a starting point, because the holdout does not show it better. On bank calls it showed no signal. `turnTakingNaturalness` also ran on public recordings and stays uncalibrated, because its development run showed no signal. The numbers of `turnTakingNaturalness` measure agreement with tagged interruptions and backchannels, not natural turn-taking. [The results](https://github.com/evalmany/evalmany/blob/main/examples/metric-recipes/results/README.md#voice-results) have the data and the limits.

The pair step is `calibrated` only for unanimous pairs with ResNet-TDNN at 0.43: 65/80 (81.3%), with 90.0% same-language and 72.5% cross-language agreement. `voiceConsistency` stays `indicative`. The follow-up does not show either model is better. ECAPA-TDNN at 0.37 was picked on ordinary pairs, including split votes. The clear-cut pairs gave ResNet-TDNN 0.43 and ECAPA-TDNN 0.45. These are model-specific starting points, not defaults. Tune on your own voices; `threshold` stays required.

Pass WAV bytes or `Pcm16` with `pcm`, `sampleRateHz`, and `channels`. Use signed little-endian 16-bit samples, interleaved left then right for stereo. `parseWav(bytes)` returns a view into the supplied bytes; the scorers snapshot supplied byte views.

The runner can record task input and output in a `run` attachment. Keep samples in an app-owned store and return a clip ID instead:

```ts
import { audioClipping } from '@evalmany/scorers/audio';

export function clippingCheck(clips: ReadonlyMap<string, Uint8Array>) {
  return audioClipping({
    output: (id: string) => {
      const audio = clips.get(id);
      return audio ? [{ id, audio }] : [];
    },
  });
}
```

`output` is synchronous and defaults to the whole task output. The first two scorers take 1–1,000 observations with unique IDs. `AudioReply` contains `id` and `audio`; `VoiceExchange` contains `id`, `callerSpeechEndMs`, and a `TimedAudioReply` with optional `startMs`, `audio`, and `speechSegments`. Malformed evidence is misuse.

| Scorer                | Default name           | Other options and defaults       | What it checks                                                                |
| --------------------- | ---------------------- | -------------------------------- | ----------------------------------------------------------------------------- |
| `audioClipping`       | `audio-clipping`       | `minRunFrames: 3`                | Same-rail run at or above the frame limit in an `AudioReply`.                 |
| `responseLatency`     | `response-latency`     | `maxLatencyMs: 1000`, no `model` | Late speech or known silent reply in a `VoiceExchange`. Overlap is not late.  |
| `deadStream`          | `dead-stream`          | None                             | Digital silence on all channels.                                              |
| `audioDropout`        | `audio-dropout`        | None                             | Short digital-zero gap between active windows.                                |
| `heldTone`            | `held-tone`            | None                             | Sustained periodic tone.                                                      |
| `abruptCutoff`        | `abrupt-cutoff`        | None                             | Active tail with timing or end-of-call evidence.                              |
| `audioLoop`           | `audio-loop`           | None                             | Three adjacent byte-identical repeats of a modulated segment.                 |
| `audioGlitch`         | `audio-glitch`         | None                             | Held tone, dead stream, cut-off, or clipping per reply.                       |
| `audioIntegrity`      | `audio-integrity`      | None                             | Cut-off, loop, dropout, clipping, wholly digital silence or non-delivery.     |
| `agentResponsiveness` | `agent-responsiveness` | No `model`                       | Missing or silent answer, unexpected end, or repeated caller text within 5 s. |
| `voiceReliability`    | `voice-reliability`    | No `model`                       | Responsiveness and audio integrity defects per exchange.                      |

The last nine scorers take `VoiceEvidence`: ordered `turns`, optional `callEndMs`, and optional `callEndReason`. Each `VoiceTurn` needs `id` and `role` (`caller`, `assistant`, or `system`). Optional fields are `startMs`, `endMs`, `interrupted`, `audio`, `transcript`, and `speechSegments`. Omit unavailable recordings; `audio: null` marks observed non-delivery.

For timing, supply `speechSegments` (`SpeechSegment` intervals on the call clock), including `[]` for known no speech. If the times are unknown, omit the field and pass a [transcription client](https://github.com/evalmany/evalmany/blob/main/spec/model-clients.md#audio-model-ports) as `model`. Only placed clips that need timing go to the model. Without either source, speech timing is unmeasured.

Audio Integrity does not use speech timing. It treats only digital zero or observed non-delivery as silent. It rejects `model` and `speechSegments` as scorer options.

The value is the share of eligible replies or exchanges that pass. With no eligible evidence, the score fails. `data` holds summary counts and up to 32 events, never samples or transcripts. See the [audio contract](https://github.com/evalmany/evalmany/blob/main/spec/audio.md) for limits and eligibility. Option types: `AudioClippingOptions`, `ResponseLatencyOptions`, `VoiceScorerOptions`, and `VoiceTimingScorerOptions`.

#### Turn-Taking Naturalness

`turnTakingNaturalness` (`turn-taking-naturalness`) flags long or uneven waits and interruptions by either speaker. Pass a `VoiceEvidence` timeline with speech intervals for both speakers, or supply your transcription client as `model` for missing timings (default: none). The scorer uses each speaker's speech across the call, not the boundaries of individual clips. Synchronous `output` defaults to the whole output. The share of eligible replies with no flag must meet `threshold` (default `0.5`); `name` overrides the scorer name. See the [timing rules](https://github.com/evalmany/evalmany/blob/main/spec/audio.md#turn-taking-naturalness) and `TurnTakingNaturalnessOptions`.

#### Speech Intelligibility

`speechIntelligibility` (`speech-intelligibility`) measures word error rate against intended text. It is a recognition proxy, not an acoustic quality check. Supply `model`, your transcription client. `output` defaults to the whole output (one `Pcm16` clip, WAV bytes or `null` for observed non-delivery). `expected` defaults to the case's `expected`. Both pickers are synchronous. `maxWer` defaults to `0.20`, and `name` overrides the scorer name. See the [WER rules](https://github.com/evalmany/evalmany/blob/main/spec/audio.md#speech-intelligibility) and `SpeechIntelligibilityOptions`.

#### Voice Consistency

`voiceConsistency` (`voice-consistency`) compares at least three assistant speech clips. Supply `model`, your audio embedding client, and a model-specific `threshold` from 0 to 1. The least similar pair must meet the threshold, with a rounding allowance for interior thresholds. Synchronous `output` selects `VoiceEvidence` (default: the whole output); `name` overrides the scorer name. See the [eligibility and scoring rules](https://github.com/evalmany/evalmany/blob/main/spec/audio.md#voice-consistency) and `VoiceConsistencyOptions`.
