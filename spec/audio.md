# Local audio scorers

`audioClipping` / `audio_clipping` and `responseLatency` / `response_latency` score recorded assistant audio locally. The audio checks are uncalibrated. They do not recognize words, use a model or load files.

## PCM16 and WAV

The PCM payload, whether raw or in a WAV `data` chunk, must be nonempty and its byte length must be an exact multiple of `2 × channels`. A partial trailing frame is invalid.

A `Pcm16` value has `pcm` (bytes), `sampleRateHz` / `sample_rate_hz` (integer from 1 through 192,000) and `channels` (1 or 2).

- Samples are signed little-endian 16-bit integers.
- Each frame contains one sample for mono or two interleaved samples in left, right order for stereo.
- No resampling or scaling takes place.
- TypeScript uses `Uint8Array`; Python uses `bytes` or a contiguous one-dimensional unsigned-byte `memoryview`.

`parseWav` / `parse_wav` takes a RIFF/WAVE byte view, not a path or URL.

- It accepts format tag 1 (PCM), 16 bits, one or two channels, and the sample rates above.
- The block alignment must equal the frame size and the byte rate must equal that size times the sample rate.
- The RIFF size must describe the entire supplied view.
- A single `fmt ` chunk of at least 16 bytes must precede the single `data` chunk.
- The decoder skips unknown chunks, honors word padding, and rejects duplicate required chunks and truncated headers, payloads or padding.
- The standalone decoder returns a `Pcm16` view into the original data, not a sample copy.

A scorer accepts `Pcm16` or WAV bytes wherever it needs audio.

- WAV input, PCM input and the sum of input bytes per scorer evaluation are each limited to 8 MiB (including WAV headers and non-audio chunks).
- The scorer snapshots each supplied byte view before analysis and reuses immutable Python `bytes`.
- Keep the input bytes unchanged while the scorer reads them.
- Detached TypeScript buffers and released Python memoryviews are misuse.

## Clip evidence and scores

The scorer reads the task output unless you set the optional `output` picker.

- The selected value must contain 1 to 1,000 eligible observations in report order (a TypeScript array or a Python list or tuple of dicts).
- Observations have unique `id` values of 1 to 64 printable ASCII characters other than space.
- Use only channels that record the assistant, not mixed caller and assistant audio.
- Exclude inapplicable turns before scoring.
- An empty list or malformed audio evidence is a misuse error, not a quality failure.
- Exceptions thrown by the picker follow the normal trial error rules.
- Invalid factory options throw at creation.
- Python accepts integral floats for integer limits.

Like other [scorer output pickers](scorers.md#selection), `output` is synchronous.

- Resolve promises and futures in the task; the scorer does not await, cancel, or observe rejected asynchronous work returned in violation of this contract.
- The automatic `run` attachment can record task input and output.
- Keep samples out of both: return a safe clip ID and look up the bytes from `output` in an app-owned store.
- Do not attach the bytes yourself.

The score value is `passed / eligible`, and the score passes only when all observations pass.

- `data` contains `eligible`, `passed`, `eventCount`, `events` (the first 32 events in report order), and the detector's limit. The event count includes omitted events.
- Reasons are `<passed>/<eligible> replies without clipping` or `<passed>/<eligible> exchanges within latency limit and not silent`.
- `data` contains neither samples nor transcripts.

The scorer version includes its effective limit.

- The CLI reports a version change when the limit changes.
- Overriding `name` does not change the version rule.
- Use the same recording and placement rules across compared runs.
- To keep eval-level pass rates separate too, record the settings in run `config` and group with `--by config`.

### Clipping

`audioClipping` / `audio_clipping` scores `AudioReply` observations with `id` and `audio`. `minRunFrames` / `min_run_frames` is an integer from 1 through 4,194,304 (default 3). The default name is `audio-clipping`; version is `1:minRunFrames=<limit>`.

A `clipping` event marks a maximal run of equal samples at either digital rail (`32767` or `-32768`) on one channel.

- Runs qualify at the limit, not only above it.
- Changing rail ends the run.
- Channels do not contribute samples to each other's runs.
- A reply fails if any channel has a qualifying run.
- An event records `id`, zero-based `channel`, signed `rail`, `startFrame`, `endFrame` (exclusive) and `sampleRateHz`.
- Events are ordered by reply, channel, then frame.
- Digital rails do not prove that the analogue signal clipped; near-rail samples and isolated peaks shorter than the limit do not trigger the check.

### Response latency and digital silence

`responseLatency` / `response_latency` scores `VoiceExchange` observations with `id`, a caller speech endpoint `callerSpeechEndMs` / `caller_speech_end_ms`, and a `reply` with the assistant audio and its first-frame timestamp `startMs` / `start_ms`.

- Both timestamps are non-negative, safe integer milliseconds on the same call-relative clock.
- The caller supplies exchange alignment and the speech endpoint.
- `maxLatencyMs` / `max_latency_ms` is a non-negative safe integer (default 1,000).
- The default name is `response-latency`; version is `1:maxLatencyMs=<limit>`.

The response starts at the first frame with a nonzero sample on any channel.

- Its timestamp is the clip start plus `floor(frameIndex * 1000 / sampleRateHz)`.
- Latency is the difference from the caller's speech endpoint. A negative difference is an overlap, not a late reply.
- A `late-response` event records `id`, `startMs` (caller endpoint), `endMs` (first signal) and `latencyMs` only when latency exceeds the limit.
- A wholly zero clip fails with one `silent-reply` event instead, with `id`, `startMs` (clip start), and `endMs` (clip start plus `ceil(frameCount * 1000 / sampleRateHz)`).
- The clip end must be a safe integer for every reply.
- Events are ordered by exchange.
- Trailing and internal silence do not change onset.
- A missing recording is not an observed silent reply.

This is time to digital activity, not speech-to-speech or time to a network response. An app with an explicit assistant speech interval can use its start and the corresponding audio slice; otherwise noise or music can end the measured wait. This version does not infer turn order, interruptions, unexpected endings, or internal dropouts.

## Call timeline

`VoiceEvidence` describes one call. `turns` is an array (TypeScript) or a built-in list or tuple of dicts (Python), with 0 to 1,000 `VoiceTurn` entries in call order. Python snapshots the entries before validating any turn and rejects list and tuple subclasses. IDs obey the same uniqueness and ASCII rules as observations. The `role` is `caller`, `assistant` or `system` (for example, hold music). Supply only one speaker's audio per clip.

`startMs` / `start_ms` and `endMs` / `end_ms` are optional nonnegative safe integer milliseconds on one call-relative clock. Known starts are nondecreasing; ties and overlap are allowed. Start places the first frame when a clip is present. End is the timeline's turn boundary, not an assertion that the clip has that duration. End cannot precede start. The placed clip end (`start + ceil(frames * 1000 / sampleRateHz)`) must also be a safe integer.

`audio` may be PCM16 or WAV bytes. Omit it if the recording is unavailable. An explicit `null` / `None` means the app observed that no audio was delivered for this turn. An optional `interrupted` is a boolean indicating an observed interruption. An optional `transcript` is a string used only for the exchange reprompt rule. Optional `callEndReason` / `call_end_reason` is `completed`, `caller-hangup`, `assistant-hangup`, `unexpected` or `unknown`; omission leaves the reason unknown. Malformed fields and clips are misuse, including clips on caller and system turns. The 8 MiB score budget covers every supplied clip.

### Energy activity

For a simple speech proxy, partition a clip from its first frame into nonoverlapping windows of `max(1, floor(sampleRateHz / 50))` frames (about 20 ms), including a short final window.

- A window is active when the sum of squared signed samples on **either** channel is at least `frameCount × 512²`.
- A nonactive window is digitally zero only when both channel sums are zero.
- No square root, channel mixing or floating point tolerance is needed.
- This distinguishes quiet noise from activity, not speech from loud noise or music.

`responseLatency` stays a first-nonzero check. It measures time to signal on an explicitly paired exchange, including clips shorter than a speech window; changing it to the energy proxy would turn some audible responses into silent replies and change the existing latency series.

`fixtures/voice-evidence.json` pins timeline validation and energy windows in both languages. Its PCM cases repeat short sample patterns instead of storing audio files.

### Defect detectors

Use `deadStream` / `dead_stream`, `audioDropout` / `audio_dropout`, `heldTone` / `held_tone`, `abruptCutoff` / `abrupt_cutoff` or `audioLoop` / `audio_loop` with a `VoiceEvidence` value.

- Each defaults to its kebab-case name (`dead-stream`, `audio-dropout`, `held-tone`, `abrupt-cutoff`, `audio-loop`), version `1`, and the task output.
- Use the synchronous `output` picker to select a timeline and `name` to override the name.
- There are no detector tuning options in version 1.

- **Dead stream (`dead-stream`):** every sample on every channel is digitally zero. The event spans the whole clip. Quiet but nonzero audio or silence inside otherwise active audio is not a dead stream.
- **Dropout (`dropout`):** the first maximal run of 2–10 complete digitally zero energy windows, with at least two consecutive complete active windows on each side. The event spans the zero windows. Partial windows, leading or trailing silence, quiet nonzero gaps and longer deliberate pauses do not qualify.
- **Held tone (`held-tone`):** on one channel, consecutive complete cycles from one nonpositive-to-positive crossing to the next. Each cycle has a period in the 70–1,200 Hz range and positive and negative peaks of magnitude at least 512. From the first cycle of any run, later periods can differ by at most one frame and each peak magnitude by `max(16, floor(firstPeak / 20))`. Report the earliest cycle boundary that confirms at least 400 ms, with the lower channel index on a tie across channels. A mix of notes or varying levels can break the run. A deliberate steady tone can still match: put known hold music in a `system` turn.
- **Abrupt cut-off (`abrupt-cutoff`):** the last two full energy windows, counted back from the end of the clip, are both active. Require either a placed clip at least 40 ms shorter than the timeline turn, or an `unexpected` end on the last nonsystem turn. A recorded interruption, an immediately following caller starting at or before the clip end, or an immediately following assistant's first active window starting within 0–500 ms of the clip end cancels the flag. Place that active window at the next clip's start plus `floor(startFrame × 1000 / sampleRateHz)`. Ignore intervening system turns for this context; an intervening caller prevents a resumption. A quiet tail or normal hangup without a placement shortfall is not a cut-off.
- **Loop (`loop`):** at 1,000 Hz or higher, three adjacent byte-identical copies of a 10–50 full energy-window segment (about 200 ms–1 second), aligned to those windows on all channels. The segment must include both active and nonactive windows. This excludes steady tones and short or merely similar cadence. Report the first three copies with the earliest end, then the shortest period on a tie. Lossy or time-shifted repetitions may not match.

Only assistant turns with clips are eligible for these detectors.

- Cut-off also needs a placed clip with a turn end, an explicit interruption, or a known end reason on the last nonsystem turn.
- An assistant turn with no recording is not evidence for these five checks.
- With no eligible replies the score is 0 and fails; a malformed timeline is still misuse.

Each detector emits at most one event per reply.

- Signal events contain `code`, `id`, `startFrame`, `endFrame` (exclusive) and `sampleRateHz`, with `channel` also present on a held tone.
- `data` contains `eligible`, `passed`, `componentEligible` (counts by event code), `eventCount`, and the first 32 `events` in turn order. `eventCount` includes omitted events.
- `value` is `passed / eligible` when eligible replies exist.
- `pass` requires all eligible replies to pass and at least one eligible reply.

`fixtures/voice-defects.json` pins detector ranges and false-alarm controls.

### Audio Glitch and Audio Integrity

`audioGlitch` / `audio_glitch` (`audio-glitch`) and `audioIntegrity` / `audio_integrity` (`audio-integrity`) take the same `VoiceEvidence`, `output` and `name` options as the detectors. Both have version `1`. They use the same detector rules:

- **Audio Glitch:** held tone, dead stream, abrupt cut-off and clipping, in that event order within each reply.
- **Audio Integrity:** abrupt cut-off, loop, dropout, clipping and silent reply, in that event order within each reply.

Clipping uses the same three-frame rail limit as `audioClipping` / `audio_clipping`. Silent reply is eligible for a supplied assistant clip or explicit no delivery (`audio: null` / `audio=None`); missing recordings are not eligible. It flags a clip with no active energy window or an explicitly undelivered reply. For a clip the event spans the clip in frames; for no delivery it contains the ID and any supplied `startMs` and `endMs`. This is not the digital-zero rule of `responseLatency`.

The denominator counts each assistant turn eligible for **any** listed detector once. The numerator counts those turns with **no** flags from any eligible detector. Multiple flags on one turn do not count as multiple failed replies or change the denominator. A well-formed timeline with no eligible replies scores `0` and does not pass. Read `componentEligible` to see where evidence was available. Counters cover all replies; `events` holds only the first 32. Scores contain no PCM, encoded audio or transcript data.

`fixtures/voice-composites.json` pins component membership, overlapping flags, missing evidence and empty denominators. These checks have parity of the composite definition, not of detector thresholds or measured accuracy. They are uncalibrated on labeled calls.

### Agent Responsiveness and Voice Reliability

`agentResponsiveness` / `agent_responsiveness` (`agent-responsiveness`) and `voiceReliability` / `voice_reliability` (`voice-reliability`) take the same `VoiceEvidence`, `output` and `name` options as Audio Integrity. Both have version `1`. They take no tuning options and are uncalibrated on labeled calls.

Each caller turn starts an exchange.

- Its timing window is from the caller's `endMs` / `end_ms` to the next caller's `startMs` / `start_ms`.
- For the last caller, use the optional `VoiceEvidence.callEndMs` / `call_end_ms`, a nonnegative safe integer on the call clock.
- If omitted, use the greatest known turn start, turn end or placed clip end.
- Assign each assistant turn to the most recent caller in input order.
- Assistant turns before the first caller do not belong to an exchange.
- Present caller turns that expect a response; the scorer does not infer intent.

Agent Responsiveness checks:

- **Missing answer (`missing-answer`):** measure from the caller's end to the first active energy window in the exchange, or to the exchange end if there is no active window. For a placed clip, use only samples whose frame start is at or after the caller's end and strictly before the exchange end. Keep the clip's energy-window grid and measure only the retained samples at each boundary. Place the first retained frame of an active window at `floor(frame × 1000 / sampleRateHz)` plus the clip start. Count the total elapsed time less the union of placed `system` turns that overlap it. A hold with either endpoint missing subtracts no time. Flag only when the remaining time exceeds 1,000 ms. Silence and canceled attempts do not stop the wait. A reply without a recording or with unplaced active audio makes the wait unmeasured only if it could precede the measured onset or exchange end.
- **Silent answer (`silent-reply`):** flag a recorded reply with samples in the exchange but no active window, or explicit no delivery. If timing is unavailable, check the available clip. A placed clip entirely outside the exchange is unmeasured. An inactive clip is canceled if the next caller starts strictly before that clip's placed end. A caller starting at the clip end does not cancel it. A canceled inactive clip and an unavailable recording are unmeasured. A later audible or unrecorded reply does not erase a silent-reply flag.
- **Unexpected call end (`unexpected-call-end`):** check the call-end reason on the final exchange only. `unexpected` flags, the other known reasons do not, and an unknown reason is unmeasured. No caller means no exchange to flag.
- **Reprompt (`reprompt`):** compare the caller with the next caller in call order. Require both transcripts and a gap from this caller's turn end to the next caller's start in the inclusive range 0–5,000 ms. A transcript is usable if it has at most 1,024 UTF-16 code units and is nonempty after normalization. Trim and collapse ASCII whitespace (space, tab, LF, CR, FF and VT), fold ASCII `A`–`Z` to lowercase, and preserve punctuation and all other characters. Flag the earlier exchange when these texts match, even if it has a recorded reply. Different wording, different punctuation and assistant repetition do not match. This is a local exact-repeat heuristic, not a semantic or decision-client check.

Voice Reliability adds the other Audio Integrity flags on the original clips of measured replies, not cropped copies.

- Both scorers count an exchange once if at least one reply supplies measured delivery evidence or an exchange-level defect is present.
- A short unanswered wait, a normal call end or dissimilar text alone does not qualify.
- An eligible exchange passes if it has no flags.
- The value is `passed / eligible`, not a mean of responsiveness and integrity rates.
- No eligible exchanges means `value: 0` and a failed score; otherwise all eligible exchanges must pass for the score to pass.

`data` contains `eligible`, `passed`, `componentEligible` (counts of eligible exchanges measured by each code), `eventCount`, and at most 32 `events`.

- Order events by exchange, then reply and detector as in Audio Integrity, then missing answer, unexpected call end and reprompt.
- A reply event has the reply `id` and `exchangeId` (the caller's ID).
- Other events use the caller's ID as `id`.
- Missing answers report `startMs` and `endMs` around the measured wait, before subtracting holds.
- Unexpected call ends have no event timestamp.
- Reprompt events add `repeatedBy`, `startMs` (earlier caller's end), and `endMs` (next caller's start).
- Counters include omitted events.
- No PCM, encoded audio or transcript text appears in `data`.

`fixtures/voice-exchanges.json` pins exchange assignment, eligibility and exact events for both scorers.

## Fixtures

`fixtures/audio.json` generates PCM from runs of explicit frames and contains RIFF/WAVE byte cases. Both languages assert the same decoder results, versioned scores and exact event ranges.
