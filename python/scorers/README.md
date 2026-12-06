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

### Scorer families

- **Text & JSON:** `exact`, `includes`, `regex`, `edit_distance`, [JSON similarity](#json-similarity) (`json_similarity`)
- **Numeric & sets:** `numeric`, `set_match`, [List matching](#list-matching) (`list_match`)
- **Schema & structure:** [`schema`](#validate-with-pydantic-or-a-function)
- **Agent tools & loops:** `tool_calls`, [Recorded tool policy](#recorded-tool-policy) (`tool_policy`), [Recorded loop checks](#recorded-loop-checks) (`loop_check`)
- **Lexical & local audio:** [Lexical similarity and membership](#lexical-similarity-and-membership) (`rouge`, `bleu`, `membership`), [Local audio checks](#local-audio-checks) (`trialkit.scorers.audio`)

| Scorer          | Options and defaults                                                                                                  | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`         | `name="exact"`, `ignore_case=False`, `trim=False`                                                                     | Iterative JSON equality, at most 500 container levels. The string options apply to values, not keys; `trim` removes ECMAScript whitespace.                                                                                                                                                                                                                                                                                             |
| `includes`      | `name="includes"`, `mode="all"`, `ignore_case=False`                                                                  | `expected` is a non-empty string or a non-empty list of them. `all` scores the fraction found; `any` passes on one.                                                                                                                                                                                                                                                                                                                    |
| `regex`         | `pattern` (required `re.Pattern`), `name="regex"`                                                                     | Passes on a match anywhere in the output.                                                                                                                                                                                                                                                                                                                                                                                              |
| `numeric`       | `name="numeric"`, `tolerance=0`, `relative_tolerance=0`, `scale=None`                                                 | Finite numbers pass if their difference is within the larger of the absolute limit and `relative_tolerance` times the larger magnitude. A positive finite scale gives `max(0, 1 - difference / scale)`; `"relative"` gives `1 - difference / sum of magnitudes`, with two zeros scoring 1.                                                                                                                                             |
| `set_match`     | `name="set-match"`, `metric="f1"`, `threshold=1`                                                                      | Compares iterables of strings and finite numbers. `metric` is `f1`, `jaccard`, `precision` or `recall`; the score passes at `threshold` or more.                                                                                                                                                                                                                                                                                       |
| `edit_distance` | `name="edit-distance"`, `threshold=0.8`, `ignore_case=False`                                                          | Passes when `1 - levenshtein / longest`, over code points, reaches `threshold`. A string has at most 10,000 code points.                                                                                                                                                                                                                                                                                                               |
| `tool_calls`    | `name="tool-calls"`, `order="exact"`, `args_match="equal"`, `results_match="ignore"`                                  | Calls are mappings with a `name` and optional `args` and `result`. `order` is `exact` (the same list), `in_order` (the expected calls in order, extras allowed) or `any` (in any order, extras allowed). `args_match` and `results_match` are `equal`, `subset` or `ignore`. Each list has at most 2,000 calls, or 256 for `any`; more raise `ValueError`. Ordered success needs one scan. Recorded spans take precedence over output. |
| `tool_policy`   | `name="tool-policy"`, `allowed=None`, `forbidden=()`, `max_calls=None`, `allow_repeated=True`, `max_consecutive=None` | Binary restrictions on recorded tool calls. See [Recorded tool policy](#recorded-tool-policy).                                                                                                                                                                                                                                                                                                                                         |
| `loop_check`    | `name="loop-check"`, `max_stagnant=None`, `max_recursion=None`                                                        | Pass or fail on stagnant model outputs, a repeated ancestor name, or both. See [Recorded loop checks](#recorded-loop-checks).                                                                                                                                                                                                                                                                                                          |
| `schema`        | `schema` (required), `name="schema"`                                                                                  | `schema` is a Pydantic v2 model class or `TypeAdapter`, or a plain or async function of the output. A function's result needs `issues` or `value`, read by shape (a dict, or an object with attributes). Issues that are not `None` are a list of objects with a string `message` and an optional `path`, and they fail the score. Any other result is misuse (`error`).                                                               |

- **Floating-point noise:** `0.1 + 0.2` differs from `0.3` in binary floating point. Set a tolerance if that noise should pass.
- **Case folding & `exact`:** Case-insensitive `exact`, `includes`, `edit_distance`, and loop stagnation use Unicode 17.0.0 lowercase. `exact` requires built-in reference types (including `list` or `tuple` for arrays) and valid Unicode in reached reference strings and keys.
- **Worker threads:** Plain scorers run in a worker thread so other trials advance.
- **Async `schema`:** A plain `output` picker, plain validator, and synchronous result checks share one worker call. An async validator runs on the event loop; its result checks still run in a worker thread.
- **Attribute & key lookup:** A `dict` supplies only stored keys without calling a default factory. Other mappings supply fields by key only (plain, non-infrastructure `KeyError` means absent). Other objects use attribute lookup (`AttributeError` means absent); other read exceptions are errors.
- **Snapshots & bounds:** `includes` checks its needle snapshot. `tool_calls` bounds the number of calls it reads, even when a `list` subclass reports a shorter length.

### List matching

- `list_match` defaults to `name="list-match"`, `threshold=0.8`, and `allow_extra=False`.
- Sums an optimal assignment of distinct pairs, divided by the longer length (or expected length with `allow_extra=True`).
- Two empty lists score `1`. One empty list scores `0`. Duplicates count separately.
- The default `similarity(output, expected)` uses case-sensitive edit similarity over code points.
- Custom callbacks must synchronously return a number from `0` to `1`. Returning an awaitable is misuse.
- Lists or tuples hold at most 200 items. Default text work caps at 10,000 code points per string and 2,000,000 edit cells per score.
- Reasons show up to 5 matched pairs and 5 unmatched indices per side. `data["pairs"]` records the first 5 `[output_index, expected_index, similarity]` triples. Both languages share one fixture.

### JSON similarity

- `json_similarity` defaults to `name="json-similarity"` and `threshold=0.8`.
- Averages scores over object keys or array positions. Missing members and type mismatches score `0`. Matching empty containers score `1`.
- Strings use code-point edit similarity; numbers use relative similarity; booleans and `None` compare exactly.
- Both inputs must be plain JSON. Invalid input is misuse, including inside unmatched branches. Fixed `expected=None` compares against null.
- Each input caps at 64 container levels, 10,000 nodes, and 100,000 UTF-16 code units. Scoring caps at 2,000,000 edit cells.
- Reasons show up to 5 lowest-scoring paths.

## How values are computed

| Scorer                 | Value and edges                                                                                                                                                                                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exact`                | 1 for equal plain JSON, otherwise 0. Arrays and objects differ; string options affect values, not keys.                                                                                                                                                        |
| `includes`             | `all`: fraction of needles found; `any`: 1 if at least one was found. Needles must be non-empty.                                                                                                                                                               |
| `regex`                | 1 when `re.Pattern.search` finds a match, otherwise 0; explicit anchors still constrain the match.                                                                                                                                                             |
| `edit_distance`        | `1 - distance / max_length` in code points; two empty strings score 1. No Unicode normalization.                                                                                                                                                               |
| `set_match`            | With intersection size `h` and set sizes `a`, `b`: F1 `2h/(a+b)`, Jaccard `h/(a+b-h)`, precision `h/a`, or recall `h/b`. Duplicates count once; two empty sets score 1, one scores 0.                                                                          |
| `numeric`              | Binary tolerance verdict by default; a numeric scale gives `max(0, 1 - d/scale)`, and relative scale gives `1 - d/sum_of_magnitudes`. Two zeros score 1 on a relative scale; one zero or opposite signs score 0.                                               |
| `list_match`           | Sum of optimal pair weights divided by the longer length, or expected length with extras allowed. Duplicates count separately; two empty lists score 1, one scores 0.                                                                                          |
| `json_similarity`      | Local means over the key union or all positions; strings and numbers use the formulas above. Missing members and type mismatches score 0; matching empty containers score 1.                                                                                   |
| `rouge`                | F-measure (harmonic mean of precision and recall) over clipped n-grams or longest common subsequence. Either side without tokens scores 0.                                                                                                                     |
| `bleu`                 | Weighted geometric mean of clipped n-gram precisions with method 1 smoothing, times a brevity penalty. No shared unigram scores 0.                                                                                                                             |
| `membership`           | 1 for a normalized whole-string match to any reference, otherwise 0. Empty output fails.                                                                                                                                                                       |
| `schema`               | 1 for validator success, 0 for reported issues. An invalid result is misuse, not a score.                                                                                                                                                                      |
| `tool_calls`           | Ordered modes divide longest common subsequence length by the longer list (`exact`) or expected length (`in_order`); `any` divides maximum distinct matches by expected length. Two empty lists score 1 in `exact`; other modes require a non-empty reference. |
| `tool_policy`          | 1 when all configured tool restrictions hold, otherwise 0. Missing spans are misuse; failed calls count.                                                                                                                                                       |
| `loop_check`           | 1 when every enabled stagnation or ancestor-name check passes, otherwise 0. Missing spans are misuse.                                                                                                                                                          |
| `audio_clipping`       | Share of replies without a same-rail run at or beyond the frame limit; an empty list is misuse.                                                                                                                                                                |
| `response_latency`     | Share of exchanges with first nonzero audio within the latency limit. Overlap is not late; a wholly zero reply fails.                                                                                                                                          |
| `dead_stream`          | Share of eligible replies that are not digitally zero on all channels; no eligible replies scores 0.                                                                                                                                                           |
| `audio_dropout`        | Share of eligible replies without a short digital-zero gap between active windows; leading and trailing silence do not count.                                                                                                                                  |
| `held_tone`            | Share of eligible replies without a sustained periodic tone; no eligible replies scores 0.                                                                                                                                                                     |
| `abrupt_cutoff`        | Share of eligible replies without an active tail and cut-off evidence; interruptions and quick resumptions suppress the flag.                                                                                                                                  |
| `audio_loop`           | Share of eligible replies without three adjacent byte-identical repeats of a modulated segment; steady tones do not count.                                                                                                                                     |
| `audio_glitch`         | Share of eligible replies clear of held tone, dead stream, cut-off and clipping; count each reply once.                                                                                                                                                        |
| `audio_integrity`      | Share of eligible replies clear of cut-off, loop, dropout, clipping and silence; count each reply once.                                                                                                                                                        |
| `agent_responsiveness` | Share of eligible exchanges without missing or silent answers, unexpected call ends or repeated caller text; no eligible exchanges scores 0.                                                                                                                   |
| `voice_reliability`    | Share of eligible exchanges clear of responsiveness and audio integrity defects; count each exchange once.                                                                                                                                                     |

## Lexical similarity and membership

- `rouge` takes one string reference. `bleu` and `membership` also take lists or tuples of 1 to 100 strings.
- The reference limit applies to entries actually read. A fixed reference with a negative custom `__len__` raises `ValueError` at creation before reading entries.
- Each text caps at 10,000 code points and 1,000 tokens. Thresholds are finite numbers from `0` to `1`; equality passes.
- See the [lexical contract](https://github.com/lzehrung/trialkit/blob/main/spec/scorers.md#lexical-scorers) for tokenization, limits, and exact threshold reasons.

| Scorer       | Options and defaults                                                | Rule                                                                                                                                                                                                                                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rouge`      | `name="rouge"`, `variant="rouge1"`, `stem=True`, `threshold=0.5`    | ROUGE-1, ROUGE-2 or ROUGE-L F-measure from 0 to 1. `variant` is `"rouge1"`, `"rouge2"` or `"rougeL"`. Lowercase ASCII-alphanumeric tokens, with optional NLTK-default Porter stemming of tokens longer than three characters. Either side without tokens scores 0.                                                                                                           |
| `bleu`       | `name="bleu"`, `weights=None` (uniform orders 1–4), `threshold=0.5` | Sentence BLEU from 0 to 1 with clipped counts, closest-reference brevity penalty (shorter wins ties), and Chen–Cherry method 1 smoothing (epsilon 0.1). No unigram match scores 0. `weights` is a list or tuple of 1–4 finite non-negative numbers summing within `1e-9` of 1. Tokens keep case and punctuation.                                                             |
| `membership` | `name="membership"`                                                 | Binary normalized equality against any reference, not substring search. Fold ASCII `A`–`Z` to `a`–`z`; preserve non-ASCII code points. Delete ASCII punctuation, remove articles `a`, `an`, `the` using only `a-z0-9_` as word characters, then collapse whitespace. Empty output fails; non-empty punctuation-only or article-only output can match an empty normalization. |

## Tool call results

- Compared arguments must be JSON objects. `results_match="equal"` or `"subset"` requires a JSON result on every expected call (`None` is valid).
- Missing or failed recorded results fail to match. `subset` allows extra object fields at every depth, but requires equal arrays.
- Strings compare without parsing. Each compared result is read once through the mapping; ignored fields are not read.

## Recorded tool policy

- Set at least one restriction. An empty allowlist permits no calls.
- Error-status spans still count, and model-only evidence proves zero tool calls.
- Ignore model spans between calls; unset limits mean unlimited. At `max_consecutive=2`, `A, B, A, B` passes, but a third adjacent block fails.

## Recorded loop checks

Set `max_stagnant`, `max_recursion`, or both. Each defaults to `None` and takes a finite integer of 1 or more; integral floats are accepted. Missing or empty spans are an error.

- `max_stagnant` fails when consecutive model calls repeat output text longer than the limit. A tool span between them does not break the run. A model call with no text ends the run, and a recorded empty string is not an absent attribute. Text is `gen_ai.output.messages`. Matching ignores case and ECMAScript whitespace, including U+FEFF and not U+0085. The reason names the model-call positions and the span ids.
- `max_recursion` fails when a span name occurs more than the limit on the chain from that span to the root. Siblings do not count. The reason names the span, the name and the chain.
- Both findings are recorded in `data`, including a check that passed. When both fail, the stagnant reason is the score reason. There is no weighted score.

## Local audio checks

Experimental: uncalibrated; its API may change before 1.0.

Import from `trialkit.scorers.audio` (also exports `Scorer`). These uncalibrated scorers analyze assistant recordings without model calls or audio dependencies.

- **Audio formats:** Pass WAV bytes or `Pcm16(pcm=..., sample_rate_hz=..., channels=...)`. Raw samples are signed, little-endian 16-bit values, interleaved left then right for stereo.
- **Zero-copy view:** `parse_wav(data)` returns a view without copying samples. Scoring snapshots supplied views and reuses immutable `bytes`.
- **Storage pattern:** Keep WAV bytes in an app-owned store, not in task input or output (the runner records both in a `run` attachment). Resolve the ID that the task returns:

```python
from collections.abc import Mapping

from trialkit.scorers.audio import AudioReply, Scorer, audio_clipping


def clipping_check(clips: Mapping[str, bytes]) -> Scorer[object, str, object]:
    def output(clip_id: str) -> list[AudioReply]:
        audio = clips.get(clip_id)
        return [] if audio is None else [AudioReply(id=clip_id, audio=audio)]

    return audio_clipping(output=output)
```

- **Common options:** The optional synchronous `output` picker defaults to the whole task output. `audio_clipping` and `response_latency` take a `list` or `tuple` of 1–1,000 observations with unique IDs. Malformed audio evidence is an error, not a failure.
- **Timeline input (`VoiceEvidence` dict):** Pass ordered `turns` (built-in `list` or `tuple`) and optional `call_end_reason`. Each `VoiceTurn` dict requires `id` and `role` (`"caller"`, `"assistant"`, or `"system"`), plus optional call-relative `start_ms`, `end_ms`, `interrupted`, `audio`, and `transcript`. Omit missing recordings; `audio=None` marks observed non-delivery.
- **Contract:** See the [audio contract](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md) for byte and time limits, versions, and event fields, plus [exchange rules](https://github.com/lzehrung/trialkit/blob/main/spec/audio.md#agent-responsiveness-and-voice-reliability).

| Scorer                 | Checks                                                                   | Key options                                                                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audio_clipping`       | Same-rail run >= `min_run_frames` on any channel                         | `name="audio-clipping"`, `min_run_frames=3`, `output`; takes `AudioReply` dict (`id`, `audio`)                                                                       |
| `response_latency`     | Late first nonzero frame or wholly zero reply (noise counts as activity) | `name="response-latency"`, `max_latency_ms=1000`, `output`; takes `VoiceExchange` dict (`id`, `caller_speech_end_ms`, `TimedAudioReply` with `start_ms` and `audio`) |
| `dead_stream`          | Assistant clips that are digitally zero on all channels                  | `name="dead-stream"`, `output`                                                                                                                                       |
| `audio_dropout`        | Short digital-zero gaps between active windows                           | `name="audio-dropout"`, `output`                                                                                                                                     |
| `held_tone`            | Sustained periodic tones in assistant clips                              | `name="held-tone"`, `output`                                                                                                                                         |
| `abrupt_cutoff`        | Active tail with timing or end-of-call cutoff evidence                   | `name="abrupt-cutoff"`, `output`                                                                                                                                     |
| `audio_loop`           | Three adjacent byte-identical repeats of a modulated segment             | `name="audio-loop"`, `output`                                                                                                                                        |
| `audio_glitch`         | Share of replies clear of held tone, dead stream, cutoff, clipping       | `name="audio-glitch"`, `output`                                                                                                                                      |
| `audio_integrity`      | Share of replies clear of cutoff, loop, dropout, clipping, silent reply  | `name="audio-integrity"`, `output`                                                                                                                                   |
| `agent_responsiveness` | Missing answers, silent replies, unexpected ends, 5s caller repeats      | `name="agent-responsiveness"`, `output`, version `1`                                                                                                                 |
| `voice_reliability`    | Responsiveness plus Audio Integrity defects per exchange                 | `name="voice-reliability"`, `output`, version `1`                                                                                                                    |

- **Scope & eligibility:** Timeline scorers analyze assistant clips only (not caller or system audio) and fail when zero clips or exchanges are eligible.
- **Diagnostics:** `audio_glitch` and `audio_integrity` count each flagged reply once. `data` holds counts and up to 32 events, never samples or transcripts.
- **Exchange ownership:** Each caller turn owns following replies until the next caller turn. `voice_reliability` counts each exchange once across all checks.
- **Hold turns & call end:** Set both timestamps on `system` hold turns; the missing-answer check subtracts only the overlapping hold duration. Set `call_end_ms` when known, or the final exchange uses the last timeline tick.
- **Retries & placed clips:** A silent reply remains a defect after an audible retry. Only samples inside the exchange count as audible delivery; later unrecorded follow-ups do not erase wait time.

## Validate with Pydantic or a function

`schema` takes a Pydantic v2 model class or `TypeAdapter`. Pydantic is your dependency: this package never imports it. It treats a class with `model_validate`, or an object that is no class with `validate_python`, as Pydantic. Any other callable is a function validator, even when it has such an attribute.

```python
from pydantic import BaseModel
from trialkit.scorers import schema


class Ticket(BaseModel):
    category: str
    priority: int


valid_ticket = schema(schema=Ticket)
```

- The output passes when the model validates it, in Pydantic's default (lax) mode.
- A `ValidationError` fails the score. The reason lists up to five errors, each as `path: message` from `errors()` (`priority: Input should be a valid integer`), then `and N more`.
- The validator runs once. A Pydantic method that returns an awaitable is misuse.
- Any other exception from the model follows the [error contract](https://github.com/lzehrung/trialkit/blob/main/spec/errors.md): a plain exception fails the score, and an infrastructure error ends the trial in `error`.
- To validate JSON text, add `output=json.loads`.
- A function validator returns `{"issues": [...]}` or `{"value": ...}`; the table row has its result rules.

## Whole-string and JSON checks

- To ignore surrounding whitespace, use `exact(trim=True)`. Keys do not change.
- `regex` finds a match anywhere. For the whole string, compile `\A(?:p)\Z` with alternatives inside the group. `$` can match before a final newline. Use `[0-9]` or `re.ASCII` if digits must be ASCII.
- To check JSON text, pass your validator or Pydantic model to `schema` and select `output=json.loads`. Parse exceptions and schema rejection both fail; a malformed validator result is misuse. `json.loads` accepts `NaN`, `Infinity`, and `-Infinity` by default. A `parse_constant` callback that raises rejects those tokens. If you require finite values, check separately: even a valid JSON number like `1e400` can parse as infinity.
