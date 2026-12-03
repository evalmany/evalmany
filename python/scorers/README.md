# trialkit-scorers

Deterministic scorers check outputs without a model call. They return named, versioned scores for trialkit runs.

## Install

```sh
pip install trialkit-scorers
```

Requires Python 3.11 or later and `trialkit-core` only. `Scorer` is re-exported from `trialkit.core`.

## Example

```python
from trialkit.core import Dataset, EvalCase, EvalDefinition
from trialkit.scorers import exact, numeric


def answer(question: str) -> dict[str, str | int]:
    return {"category": "billing", "priority": 2}


definition = EvalDefinition(
    name="triage",
    dataset=Dataset(
        cases=[EvalCase("invoice", "A duplicate charge", {"category": "billing", "priority": 2})]
    ),
    task=answer,
    scorers=[
        exact(
            name="category",
            output=lambda result: result["category"],
            expected=lambda value: value["category"],
        ),
        numeric(
            name="priority",
            output=lambda result: result["priority"],
            expected=lambda value: value["priority"],
            tolerance=1,
        ),
    ],
)
```

- Options are keyword-only. `output` selects from the task output; `expected` is fixed or a picker of the case reference. Both default to the whole value. `regex` and `schema` have no reference; `tool_policy` and `loop_check` use spans.
- A null or missing case reference is an error; fixed `exact(expected=None)` compares with null. Bad options fail at creation. Invalid references and evidence are errors; invalid output fails.
- See the [scorer contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md) or the [TypeScript package](https://github.com/lzehrung/trialkit/blob/main/packages/scorers/README.md).

## Scorers

| Scorer          | Options and defaults                                                                                                  | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`         | `name="exact"`, `ignore_case=False`, `trim=False`                                                                     | Iterative JSON equality, at most 500 container levels. The string options apply to values, not keys; `trim` removes ECMAScript whitespace.                                                                                                                                                                                                                                                                                             |
| `includes`      | `name="includes"`, `mode="all"`, `ignore_case=False`                                                                  | `expected` is a non-empty string or a non-empty list of them. `all` scores the fraction found; `any` passes on one.                                                                                                                                                                                                                                                                                                                    |
| `regex`         | `pattern` (required `re.Pattern`), `name="regex"`                                                                     | Passes on a match anywhere in the output.                                                                                                                                                                                                                                                                                                                                                                                              |
| `numeric`       | `name="numeric"`, `tolerance=0`, `scale=None`                                                                         | Passes when the difference is at most `tolerance`. With `scale`, the value is `max(0, 1 - difference / scale)` and the pass rule stays.                                                                                                                                                                                                                                                                                                |
| `set_match`     | `name="set-match"`, `metric="f1"`, `threshold=1`                                                                      | Compares iterables of strings and finite numbers. `metric` is `f1`, `jaccard`, `precision` or `recall`; the score passes at `threshold` or more.                                                                                                                                                                                                                                                                                       |
| `edit_distance` | `name="edit-distance"`, `threshold=0.8`, `ignore_case=False`                                                          | Passes when `1 - levenshtein / longest`, over code points, reaches `threshold`. A string has at most 10,000 code points.                                                                                                                                                                                                                                                                                                               |
| `tool_calls`    | `name="tool-calls"`, `order="exact"`, `args_match="equal"`, `results_match="ignore"`                                  | Calls are mappings with a `name` and optional `args` and `result`. `order` is `exact` (the same list), `in_order` (the expected calls in order, extras allowed) or `any` (in any order, extras allowed). `args_match` and `results_match` are `equal`, `subset` or `ignore`. Each list has at most 2,000 calls, or 256 for `any`; more raise `ValueError`. Ordered success needs one scan. Recorded spans take precedence over output. |
| `tool_policy`   | `name="tool-policy"`, `allowed=None`, `forbidden=()`, `max_calls=None`, `allow_repeated=True`, `max_consecutive=None` | Binary restrictions on recorded tool calls. See [Recorded tool policy](#recorded-tool-policy).                                                                                                                                                                                                                                                                                                                                         |
| `loop_check`    | `name="loop-check"`, `max_stagnant=None`, `max_recursion=None`                                                        | Pass or fail on stagnant model outputs, a repeated ancestor name, or both. See [Recorded loop checks](#recorded-loop-checks).                                                                                                                                                                                                                                                                                                          |
| `schema`        | `schema` (required validator), `name="schema"`                                                                        | `schema` is a plain or async function of the output. Its result needs `issues` or `value`, read by shape (a dict, or an object with attributes). Issues that are not `None` are a list of objects with a string `message` and an optional `path`, and they fail the score. Any other result is misuse (`error`).                                                                                                                       |

Case-insensitive `exact`, `includes`, `edit_distance` and loop stagnation use Unicode 17.0.0 lowercase. `exact` requires built-in reference types, including lists or tuples for arrays, and valid Unicode in reached reference strings and keys.

Plain scorers run in a worker thread so other trials can advance. For `schema`, a plain output picker, plain validator and synchronous result checks share one worker call. An async validator runs on the event loop; its result checks still run in a worker. A dict supplies only stored keys, without invoking a default factory. Other mappings supply fields by key, never by attribute; a plain, non-infrastructure `KeyError` means the key is absent. Other objects use normal attribute lookup, where `AttributeError` means absent. Other read exceptions are errors.

`includes` checks the needle snapshot that it scores. `tool_calls` bounds the number of calls it reads, even when a list subclass reports a shorter length.

## Lexical similarity and membership

ROUGE takes one string reference; BLEU and membership also take lists or tuples of 1 to 100 strings. The limit applies to the references actually read. At construction, a fixed reference with a custom `__len__` that returns a negative count raises Python's `ValueError` before reading any entry. Each text has at most 10,000 code points and 1,000 tokens. Thresholds are finite numbers from 0 to 1; equality passes.

See the [lexical contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#lexical-scorers) for tokenization, limits and exact threshold reasons.

| Scorer       | Options and defaults                                                | Rule                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------ | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rouge`      | `name="rouge"`, `variant="rouge1"`, `stem=True`, `threshold=0.5`    | ROUGE-1, ROUGE-2 or ROUGE-L F-measure from 0 to 1. `variant` is `"rouge1"`, `"rouge2"` or `"rougeL"`. Lowercase ASCII-alphanumeric tokens, with optional NLTK-default Porter stemming of tokens longer than three characters. Either side without tokens scores 0.                                                                                                                              |
| `bleu`       | `name="bleu"`, `weights=None` (uniform orders 1–4), `threshold=0.5` | Sentence BLEU from 0 to 1, clipped counts, closest-reference brevity penalty (shorter wins ties), Chen and Cherry method 1 smoothing, epsilon 0.1. No unigram match scores 0. Weights are a list or tuple of one to four finite non-negative numbers, sum within 1e-9 of 1. Copy at most four entries from built-in storage; reject other sequence protocols. Tokens keep case and punctuation. |
| `membership` | `name="membership"`                                                 | Binary normalized equality against any reference, not substring search. Fold ASCII `A`–`Z` to `a`–`z`; preserve non-ASCII code points. Delete ASCII punctuation, remove articles `a`, `an`, `the` using only `a-z0-9_` as word characters, then collapse whitespace. Empty output fails; non-empty punctuation-only or article-only output can match an empty normalization.                    |

## Tool call results

Compared arguments must be JSON objects. `results_match="equal"` or `"subset"` requires a JSON result on every expected call; `None` is valid. A missing or failed recorded result does not match. A subset allows extra object fields at every depth, but requires equal arrays. Strings compare without parsing. Each compared result is read once through the mapping, and ignored fields are not read.

## Recorded tool policy

Set at least one restriction. An empty allowlist permits no calls. Error-status spans still count, and model-only evidence proves zero tool calls. At `max_consecutive=2`, `A, B, A, B` passes, but a third adjacent block fails. Ignore model spans between calls; unset means unlimited.

## Recorded loop checks

Set `max_stagnant`, `max_recursion`, or both. Each defaults to `None` and takes a finite integer of 1 or more; integral floats are accepted. Missing or empty spans are an error.

- `max_stagnant` fails when consecutive model calls repeat output text longer than the limit. A tool span between them does not break the run. A model call with no text ends the run, and a recorded empty string is not an absent attribute. Text is `gen_ai.output.messages`. Matching ignores case and ECMAScript whitespace, including U+FEFF and not U+0085. The reason names the model-call positions and the span ids.
- `max_recursion` fails when a span name occurs more than the limit on the chain from that span to the root. Siblings do not count. The reason names the span, the name and the chain.
- Both findings are recorded in `data`, including a check that passed. When both fail, the stagnant reason is the score reason. There is no weighted score.

## Local audio checks

Import from `trialkit.scorers.audio`. These uncalibrated scorers analyze assistant recordings without model calls or audio dependencies. Pass WAV bytes or `Pcm16(pcm=..., sample_rate_hz=..., channels=...)`. Raw samples are signed, little-endian 16-bit values, interleaved left then right for stereo. `parse_wav(data)` returns a view without copying samples. Scoring snapshots supplied views and reuses immutable `bytes`.

Keep WAV bytes in an app-owned store, not in the task input or output. The runner automatically records both values in a `run` attachment. This scorer resolves the ID that the task returns:

```python
from collections.abc import Mapping

from trialkit.scorers.audio import AudioReply, Scorer, audio_clipping


def clipping_check(clips: Mapping[str, bytes]) -> Scorer[object, str, object]:
    def output(clip_id: str) -> list[AudioReply]:
        audio = clips.get(clip_id)
        return [] if audio is None else [AudioReply(id=clip_id, audio=audio)]

    return audio_clipping(output=output)
```

- `audio_clipping` defaults to `name="audio-clipping"` and `min_run_frames=3`. An `AudioReply` dict has `id` and `audio`. A reply fails if one channel has a run of at least `min_run_frames` equal samples at a digital rail.
- `response_latency` defaults to `name="response-latency"` and `max_latency_ms=1000`. A `VoiceExchange` dict has `id`, `caller_speech_end_ms`, and a `TimedAudioReply` dict with `start_ms` and `audio` on the same clock. It fails a late first nonzero frame or a wholly zero reply; noise can count as activity.
- The optional synchronous `output` picker defaults to the whole task output. It selects a list or tuple of 1–1,000 eligible observations with unique IDs. Malformed audio evidence is an error, not a failure. See the [audio contract](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md) for byte and time limits, score versions and event fields. The module also exports `Scorer`.

For a call timeline, use a `VoiceEvidence` dict with ordered `turns` (a built-in list or tuple) and optional `call_end_reason`. Each `VoiceTurn` dict has an `id` and a `role` (`"caller"`, `"assistant"` or `"system"`). All other fields are optional: call-relative `start_ms` and `end_ms`, `interrupted`, `audio` and `transcript`. Omit missing recordings; `audio=None` means the app observed no audio delivery.

`dead_stream`, `audio_dropout`, `held_tone`, `abrupt_cutoff` and `audio_loop` accept an optional synchronous `output` picker, which defaults to the whole task output. The default names are `dead-stream`, `audio-dropout`, `held-tone`, `abrupt-cutoff` and `audio-loop`. They score assistant clips, not caller or system audio. A cut-off needs timing or end-of-call evidence. No eligible clips means a failed score, not a pass.

`audio_glitch` (`name="audio-glitch"`) combines held tone, dead stream, cut-off and clipping. `audio_integrity` (`name="audio-integrity"`) combines cut-off, loop, dropout, clipping and silent reply. The synchronous `output` picker defaults to the whole task output. Each scores the share of eligible replies with no flags, counts a flagged reply only once, and fails on zero eligible replies. `data` contains counts and up to 32 events, not samples or transcripts. The checks are uncalibrated.

`agent_responsiveness` (`name="agent-responsiveness"`) flags missing answers, silent replies, unexpected call ends and exact caller repeats within five seconds. `voice_reliability` (`name="voice-reliability"`) adds Audio Integrity defects and counts each exchange once, even when several replies or checks flag it. Both have version `1`. The optional synchronous `output` picker defaults to the whole task output. Each caller turn owns the following replies until the next caller turn. The scorers are uncalibrated and fail if no exchange is eligible. See the [exchange rules](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md#agent-responsiveness-and-voice-reliability) for timestamps, transcript matching and what counts as evidence.

Set both timestamps on `system` hold turns. The missing-answer check subtracts only the part of each hold that overlaps the wait, whether it starts before or after the caller. Set `call_end_ms` to the call-relative end if known; otherwise the final exchange uses the last timeline tick. A silent reply remains a defect after an audible retry.

For a placed clip, only samples inside the exchange count as audible delivery. An unrecorded follow-up that starts after a measured answer cannot erase its wait.

## Whole-string and JSON checks

- To ignore surrounding whitespace, use `exact(trim=True)`. Keys do not change.
- `regex` finds a match anywhere. For the whole string, compile `\A(?:p)\Z` with alternatives inside the group. `$` can match before a final newline. Use `[0-9]` or `re.ASCII` if digits must be ASCII.
- To check JSON text, pass your validator to `schema` and select `output=json.loads`. Parse exceptions and schema rejection both fail; a malformed validator result is misuse. `json.loads` accepts `NaN`, `Infinity`, and `-Infinity` by default. A `parse_constant` callback that raises rejects those tokens. If you require finite values, check separately: even a valid JSON number like `1e400` can parse as infinity.
