# trialkit-scorers

Check outputs, tool calls, and recordings without model calls.

## Install

```sh
pip install trialkit-scorers
```

Requires Python 3.11+ and `trialkit-core`. Before publication, [install from a clone](https://github.com/lzehrung/trialkit/blob/main/README.md#before-the-first-release).

## Example

```python
import asyncio

from trialkit.core import Dataset, EvalCase, EvalDefinition, run_eval
from trialkit.scorers import exact


def answer(text: str) -> str:
    return text.upper()


definition = EvalDefinition(
    name="uppercase",
    dataset=Dataset(cases=[EvalCase("yes", "yes", "YES")]),
    task=answer,
    scorers=[exact()],
)
result = asyncio.run(run_eval(definition))
print(result.summary.ok)  # True
```

## Scorers

- `name` defaults to the name in the tables. Use unique names within an eval. Factories take keyword-only options and return a `Scorer`, re-exported from `trialkit.core`. Invalid thresholds, modes, and patterns raise at creation.
- `output` defaults to the whole task output. `expected` defaults to the case reference; pass a fixed value or a picker of that reference. `regex` and `schema` do not take `expected`; `tool_policy` and `loop_check` take neither picker.
- Factories check fixed references at creation, except `exact`, which checks JSON during scoring. A missing or null case reference is misuse. Fixed `expected=None` is valid for `exact` and `json_similarity`. Invalid output usually fails; invalid references and malformed evidence are errors. See the [selection and verdict rules](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md).

### Scorer families

| Scorer          | Default name    | Other options and defaults                          | What it checks                                                                                                                                                                                                                                   |
| --------------- | --------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exact`         | `exact`         | `ignore_case=False`, `trim=False`                   | Binary equality of plain JSON. Arrays and objects differ. String options apply to values, not keys. Comparison checks reached reference values (built-in types, including tuples for arrays) and caps nesting at 500 container levels.           |
| `includes`      | `includes`      | `mode="all"`, `ignore_case=False`                   | Find non-empty strings in the output. Use one string or a non-empty list or tuple. `all` scores the fraction found and requires all; `any` scores 1 if at least one is found.                                                                    |
| `regex`         | `regex`         | `pattern`: required `re.Pattern[str]`               | Scores 1 if a search finds a match anywhere in the output.                                                                                                                                                                                       |
| `edit_distance` | `edit-distance` | `threshold=0.8`, `ignore_case=False`                | One minus Levenshtein distance divided by the longer code-point length. Two empty strings score 1. The 10,000-code-point limit applies after lowercasing.                                                                                        |
| `numeric`       | `numeric`       | `tolerance=0`, `relative_tolerance=0`, `scale=None` | Finite numbers pass within the larger of the absolute tolerance and the relative tolerance times the larger magnitude. The value is binary unless `scale` is a positive finite number or `"relative"`. Scale changes the value, not the verdict. |
| `set_match`     | `set-match`     | `metric="f1"`, `threshold=1`                        | Compare iterables of strings or finite numbers. A bare string is invalid. Duplicates count once. Two empty sets score 1; one empty set scores 0.                                                                                                 |
| `schema`        | `schema`        | `schema`: required validator                        | Validate output with a Pydantic v2 model class or `TypeAdapter`, or a sync or async function. Success scores 1, reported issues score 0. See [JSON checks](#whole-string-and-json-checks).                                                       |

Thresholds must be finite and in [0, 1]. Set metrics are `f1` (harmonic mean of precision and recall), `jaccard` (intersection over union), `precision` (intersection over output), and `recall` (intersection over reference). Reasons show up to 10 missing and 10 extra items.

Use a non-negative finite tolerance if floating-point noise should pass. See the [numeric formulas and Unicode rules](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#comparison): case-insensitive comparison in `exact`, `includes`, `edit_distance`, and loop stagnation use Unicode 17.0.0 lowercase, not Unicode normalization.

### List matching

`list_match` (`name="list-match"`, `threshold=0.8`) finds the best one-to-one pairing of list or tuple items. It divides the sum of similarities by the longer length, or by the reference length with `allow_extra=True` (default `False`). Duplicates count separately. Two empty lists score 1; one empty list scores 0.

`similarity=None` uses case-sensitive edit similarity for strings. A custom callback must return a number in [0, 1] synchronously. Each list holds at most 200 items. See the [work limits and pair diagnostics](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#list-matching).

### JSON similarity

`json_similarity` (`name="json-similarity"`, `threshold=0.8`) averages over object keys or array positions. Missing members and type mismatches score 0. Matching empty containers score 1. Strings use edit similarity, numbers use relative similarity, and booleans and null use exact equality. Both complete inputs must be plain JSON; invalid input on either side is misuse. See the [limits and path diagnostics](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#json-similarity).

### Tool call results

`tool_calls` (`name="tool-calls"`) compares lists of mappings with `name`, optional `args`, and optional `result`. It uses only recorded `execute_tool` calls when any exist. Otherwise it uses the `output` picker or a list returned by the task. With spans but no call list, it compares against an empty list. Without a tool span the scorer trusts the output, so record `execute_tool` spans or use `tool_policy` when the agent must prove its calls ran.

| Option          | Default    | Meaning                                                                                                                                                                                    |
| --------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `order`         | `"exact"`  | Same list; use `"in_order"` for a subsequence or `"any"` for distinct matches in any order. Both alternatives allow extras and require a non-empty reference.                              |
| `args_match`    | `"equal"`  | Compare JSON objects by equality or `"subset"`, or use `"ignore"`. Subset allows extra object fields at any depth and keeps array lengths and order.                                       |
| `results_match` | `"ignore"` | Same modes, applied to JSON results independently of arguments. When enabled, each expected call needs a result (`None` is valid). Missing results and failed recorded calls do not match. |

Ignored fields are not read. Strings are not parsed as JSON. Partial credit counts the longest matching subsequence or the best distinct matches, divided by the longer list in `exact` or the reference length otherwise. Two empty lists score 1 in `exact`. Each list can hold up to 2,000 calls, or 256 in `any`. A larger fixed reference raises `ValueError` at creation; a larger output list raises it when scored directly. See the [trajectory scorer rules](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#trajectory-scoring).

### Conversation tool calls

`conversation_tool_calls` (`name="conversation-tool-calls"`) uses assistant `toolCalls` in a task's `{"turns": ...}` output, not spans.

```python
from trialkit.scorers import conversation_tool_calls

booking_calls = conversation_tool_calls(
    expected=[{"name": "search_flights"}, {"name": "book_flight", "turn": 3}],
    threshold=1,
)
```

- `"turn": 3` in an expected call means `turns[3]`, the fourth entry in the full list. It must be an assistant turn. Omit `turn` to match among assistant turns with no pinned expectations.
- `order="any"` allows extra calls and ignores order. Use `"in_order"` for a subsequence or `"exact"` for the same list on each check. `args_match="ignore"` and `results_match="ignore"` compare names alone. Use `"equal"` or `"subset"` to compare argument objects or linked tool result text.
- The score averages the checks and allows `1e-12` for rounding at the threshold. The default `threshold` is 0.5; `threshold=1` requires every expected call to match. Empty expectations, invalid transcripts and pins that do not name an assistant turn are misuse. See the [conversation matching contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#conversation-tool-calls).

### Recorded tool policy

`tool_policy` (`name="tool-policy"`) scores 1 when all restrictions hold, or 0 otherwise. Set at least one restriction. Missing or empty spans are misuse. Failed tool calls count; model spans do not.

| Option            | Default            | Meaning                                                                                                        |
| ----------------- | ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `allowed`         | `None`             | Allowed names. An empty list permits no calls.                                                                 |
| `forbidden`       | `()`               | Forbidden names. Names in both lists are invalid. Both lists are case-sensitive.                               |
| `max_calls`       | `None` (unlimited) | Maximum call count (non-negative integer).                                                                     |
| `allow_repeated`  | `True`             | Allow repeats of a tool name with identical canonical JSON arguments.                                          |
| `max_consecutive` | `None` (unlimited) | Limit adjacent repeats of a block of calls (positive integer). At 2, `A, B, A, B` passes; a third block fails. |

See [loop identity and check order](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#loops).

### Recorded loop checks

`loop_check` (`name="loop-check"`) requires recorded spans and at least one limit. `max_stagnant` and `max_recursion` both default to `None` and take positive integers, including integral floats.

- `max_stagnant` limits consecutive model calls with the same output text after case and whitespace normalization. Tool spans do not break the run; a model call with no text does. A recorded empty string counts as text.
- `max_recursion` limits occurrences of a span's name on its chain to the root, counting the span itself, not siblings.
- The score is binary. `data` records each enabled finding, including a pass. If both fail, the reason describes stagnation. See the [span, normalization, and finding rules](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#stagnant-outputs-and-span-name-cycles).

### Lexical similarity and membership

`rouge` takes one string reference. `bleu` and `membership` also accept lists or tuples of 1–100 references. See the [lexical limits and token rules](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#lexical-scorers).

| Scorer       | Default name | Other options and defaults                           | What it checks                                                                                                                                                                                                     |
| ------------ | ------------ | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `rouge`      | `rouge`      | `variant="rouge1"`, `stem=True`, `threshold=0.5`     | ROUGE F-measure. Variants are `"rouge1"`, `"rouge2"`, or `"rougeL"`.                                                                                                                                               |
| `bleu`       | `bleu`       | `weights=None` (uniform orders 1–4), `threshold=0.5` | Sentence BLEU with clipped counts, a brevity penalty, and method 1 smoothing. No shared unigram scores 0.                                                                                                          |
| `membership` | `membership` | None                                                 | Binary normalized whole-string match to any reference, not a substring check. Normalization folds ASCII case, drops ASCII punctuation and articles `a`, `an`, `the`, and collapses whitespace. Empty output fails. |

### Whole-string and JSON checks

- Use `exact(trim=True)` to trim ECMAScript whitespace at the ends of string values, not keys.
- With `re` imported, use `regex(pattern=re.compile(r"\A(?:yes|no)\Z"))` for a whole-string match. Group alternatives. `$` can match before a final newline. Use `[0-9]` or `re.ASCII` for ASCII digits.
- With `json` imported, set `output=json.loads` on `schema` for JSON text. Parse errors and validation issues fail the score. To reject non-JSON constants, pass a `parse_constant` callback that raises; check for infinity separately if finite numbers are required (for example, `1e400` can parse as infinity).

#### Validate with Pydantic or a function

Install Pydantic v2 to use this example. The scorer does not import it.

```python
from pydantic import BaseModel
from trialkit.scorers import schema


class Ticket(BaseModel):
    category: str
    priority: int


valid_ticket = schema(schema=Ticket)
```

Pydantic uses its default validation settings. A `ValidationError` fails with up to five `path: message` entries, followed by `and N more` if issues remain. A plain validator exception fails; an infrastructure exception retains its classification. A Pydantic validation method must return a plain value, not an awaitable.

A function result with `issues=None`, or with `value` and no `issues`, passes. Otherwise the result needs an issue list or tuple with string messages and optional paths. The scorer reads mapping keys or attributes; a malformed result is misuse. See [schema results](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#schema-results).

Plain scorers run in worker threads. The `output` picker runs in a worker thread even with an async validator. A plain validator that returns a plain result shares the picker's worker call with the result checks. Async validation runs on the event loop, with result checks in a worker thread.

### Local audio checks

Experimental; the API can change before 1.0. Import from `trialkit.scorers.audio`, which also exports `Scorer`. Signal energy finds PCM defects, not speech. The checks are uncalibrated, except that `voice_consistency` and `speech_intelligibility` ran on public recordings and are indicative. `voice_consistency`: the pair-cosine step that it applies to each pair of a batch agreed with listeners on 70.0% of 200 VCC 2020 holdout pairs (ECAPA-TDNN at the cosine 0.37, a threshold that belongs to that model), and the run does not test the verdict of a batch of three or more clips. `speech_intelligibility`: at `max_wer` 0.15, the pick of development, it agreed with the word recognition of native-English listeners on 85.5% of 200 ALLSSTAR holdout stimuli (read speech in noise), and the clips are rebuilt, not the files that the listeners heard. The default `max_wer` stays 0.20, and 0.15 is a starting point, because the holdout does not show it better. On bank calls it showed no signal. `turn_taking_naturalness` also ran on public recordings and stays uncalibrated, because its development run showed no signal. The numbers of `turn_taking_naturalness` measure agreement with tagged interruptions and backchannels, not natural turn-taking. [The results](https://github.com/lzehrung/trialkit/blob/main/examples/metric-recipes/results/README.md#voice-results) have the data and the limits.

The pair step is `calibrated` only for unanimous pairs with ResNet-TDNN at 0.43: 65/80 (81.3%), with 90.0% same-language and 72.5% cross-language agreement. `voice_consistency` stays `indicative`. The follow-up does not show either model is better. ECAPA-TDNN at 0.37 was picked on ordinary pairs, including split votes. The clear-cut pairs gave ResNet-TDNN 0.43 and ECAPA-TDNN 0.45. These are model-specific starting points, not defaults. Tune on your own voices; `threshold` stays required.

Pass WAV bytes or `Pcm16` with `pcm`, `sample_rate_hz`, and `channels`. Use signed little-endian 16-bit samples, interleaved left then right for stereo. `parse_wav(data)` returns a view into the supplied bytes; the scorers snapshot mutable views and reuse immutable `bytes`.

The runner can record task input and output in a `run` attachment. Keep samples in an app-owned store and return a clip ID instead:

```python
from collections.abc import Mapping

from trialkit.scorers.audio import AudioReply, Scorer, audio_clipping


def clipping_check(clips: Mapping[str, bytes]) -> Scorer[object, str, object]:
    def output(clip_id: str) -> list[AudioReply]:
        audio = clips.get(clip_id)
        return [] if audio is None else [AudioReply(id=clip_id, audio=audio)]

    return audio_clipping(output=output)
```

`output` is synchronous and defaults to the whole task output. The first two scorers take a list or tuple of 1–1,000 observations with unique IDs. An `AudioReply` dict contains `id` and `audio`; a `VoiceExchange` dict contains `id`, `caller_speech_end_ms`, and a `TimedAudioReply` with optional `start_ms`, `audio`, and `speech_segments`. Malformed evidence is misuse.

| Scorer                 | Default name           | Other options and defaults          | What it checks                                                                |
| ---------------------- | ---------------------- | ----------------------------------- | ----------------------------------------------------------------------------- |
| `audio_clipping`       | `audio-clipping`       | `min_run_frames=3`                  | Same-rail run at or above the frame limit in an `AudioReply`.                 |
| `response_latency`     | `response-latency`     | `max_latency_ms=1000`, `model=None` | Late speech or known silent reply in a `VoiceExchange`. Overlap is not late.  |
| `dead_stream`          | `dead-stream`          | None                                | Digital silence on all channels.                                              |
| `audio_dropout`        | `audio-dropout`        | None                                | Short digital-zero gap between active windows.                                |
| `held_tone`            | `held-tone`            | None                                | Sustained periodic tone.                                                      |
| `abrupt_cutoff`        | `abrupt-cutoff`        | None                                | Active tail with timing or end-of-call evidence.                              |
| `audio_loop`           | `audio-loop`           | None                                | Three adjacent byte-identical repeats of a modulated segment.                 |
| `audio_glitch`         | `audio-glitch`         | None                                | Held tone, dead stream, cut-off, or clipping per reply.                       |
| `audio_integrity`      | `audio-integrity`      | None                                | Cut-off, loop, dropout, clipping, wholly digital silence or non-delivery.     |
| `agent_responsiveness` | `agent-responsiveness` | `model=None`                        | Missing or silent answer, unexpected end, or repeated caller text within 5 s. |
| `voice_reliability`    | `voice-reliability`    | `model=None`                        | Responsiveness and audio integrity defects per exchange.                      |

The last nine scorers take a `VoiceEvidence` dict: ordered `turns` (built-in list or tuple), optional `call_end_ms`, and optional `call_end_reason`. Each `VoiceTurn` dict needs `id` and `role` (`caller`, `assistant`, or `system`). Optional fields are `start_ms`, `end_ms`, `interrupted`, `audio`, `transcript`, and `speech_segments`. Omit unavailable recordings; `audio=None` marks observed non-delivery.

For timing, supply `speech_segments` (`SpeechSegment` intervals on the call clock), including `[]` for known no speech. If the times are unknown, omit the field and pass a [transcription client](https://github.com/lzehrung/trialkit/blob/main/spec/model-clients.md#audio-model-ports) as `model`. Only placed clips that need timing go to the model. Without either source, speech timing is unmeasured.

Audio Integrity does not use speech timing. It treats only digital zero or observed non-delivery as silent. It rejects `model` and `speech_segments` as scorer options.

The value is the share of eligible replies or exchanges that pass. With no eligible evidence, the score fails. `data` holds summary counts and up to 32 events, never samples or transcripts. See the [audio contract](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md) for limits and eligibility.

#### Turn-Taking Naturalness

`turn_taking_naturalness` (`turn-taking-naturalness`) flags long or uneven waits and interruptions by either speaker. Pass a `VoiceEvidence` timeline with speech intervals for both speakers, or supply your transcription client as `model` for missing timings (default: `None`). The scorer uses each speaker's speech across the call, not the boundaries of individual clips. Synchronous `output` defaults to the whole output. The share of eligible replies with no flag must meet `threshold` (default `0.5`); `name` overrides the scorer name. See the [timing rules](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md#turn-taking-naturalness).

#### Speech Intelligibility

`speech_intelligibility` (`speech-intelligibility`) measures word error rate against intended text. It is a recognition proxy, not an acoustic quality check. Supply `model`, your transcription client. `output` defaults to the whole output (one `Pcm16` clip, WAV bytes or `None` for observed non-delivery). `expected` defaults to the case's `expected`. Both pickers are synchronous. `max_wer` defaults to `0.20`, and `name` overrides the scorer name. See the [WER rules](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md#speech-intelligibility).

#### Voice Consistency

`voice_consistency` (`voice-consistency`) compares at least three assistant speech clips. Supply `model`, your audio embedding client, and a model-specific `threshold` from 0 to 1. The least similar pair must meet the threshold, with a rounding allowance for interior thresholds. Synchronous `output` selects `VoiceEvidence` (default: the whole output); `name` overrides the scorer name. See the [eligibility and scoring rules](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md#voice-consistency).
