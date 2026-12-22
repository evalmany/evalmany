# Local audio scorers

Audio scorers check recorded calls. Signal checks run locally without a model. Speech timing comes from the app's timings or transcription client. Both are experimental and uncalibrated. No scorer loads an audio file or a model.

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

- The selected value must contain 1 to 1,000 observations in report order (a TypeScript array or a Python list or tuple of dicts).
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

The score value is `passed / eligible`, or 0 with no eligible observations. The score passes only when it has at least one eligible observation and all eligible observations pass.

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

### Response latency

`responseLatency` / `response_latency` scores `VoiceExchange` observations with `id`, a caller speech endpoint `callerSpeechEndMs` / `caller_speech_end_ms`, and a `reply`. The reply uses the optional `audio`, `startMs` / `start_ms`, and `speechSegments` / `speech_segments` fields from the [call timeline](#call-timeline). A `model` option, absent by default, lets the app supply a transcription client.

- The caller supplies the speech endpoint on the call clock. `maxLatencyMs` / `max_latency_ms` is a nonnegative safe integer (default 1,000).
- The default name is `response-latency`; version is `1:maxLatencyMs=<limit>`.
- Measure from the endpoint to the first placed assistant speech span. A negative difference is an overlap, not a late reply.
- A delay above the limit emits `late-response` with `id`, `startMs` (caller endpoint), `endMs` (speech onset), and `latencyMs`.
- Known no speech, including explicit no delivery, fails with `silent-reply`. It records `id`, the clip start if known, and the placed clip end if known.
- Unknown assistant timing is unmeasured, not silence or a clean reply. Noise or music does not count as speech. Events are ordered by exchange.

## Call timeline

`VoiceEvidence` describes one call. `turns` is an array (TypeScript) or a built-in list or tuple of dicts (Python), with 0 to 1,000 `VoiceTurn` entries in call order. Python snapshots the entries before validating any turn and rejects list and tuple subclasses. IDs obey the same uniqueness and ASCII rules as observations. The `role` is `caller`, `assistant` or `system` (for example, hold music). Supply only one speaker's audio per clip.

`startMs` / `start_ms` and `endMs` / `end_ms` are optional nonnegative safe integer milliseconds on one call-relative clock. Known starts are nondecreasing; ties and overlap are allowed. Start places the first frame when a clip is present. End is the timeline's turn boundary, not an assertion that the clip has that duration. End cannot precede start. The placed clip end (`start + ceil(frames * 1000 / sampleRateHz)`) must also be a safe integer.

`audio` may be PCM16 or WAV bytes. Omit it if the recording is unavailable. An explicit `null` / `None` means the app observed that no audio was delivered for this turn. An optional `interrupted` is a boolean indicating an observed interruption. An optional `transcript` is a string used only for the exchange reprompt rule. Optional `callEndReason` / `call_end_reason` is `completed`, `caller-hangup`, `assistant-hangup`, `unexpected` or `unknown`; omission leaves the reason unknown. Malformed fields and clips are misuse, including clips on caller and system turns. The 8 MiB score budget covers every supplied clip.

### Speech timings

Caller and assistant turns can have `speechSegments` / `speech_segments`: up to 4,096 `SpeechSegment` intervals per turn, on the call clock. The end is exclusive and greater than the start. Starts are nondecreasing, and overlapping intervals coalesce. Each interval must lie within its placed clip when one exists. With no placed clip, only the clock and interval rules apply. A system turn and a turn marked with no delivered audio cannot have nonempty speech spans.

- Use the same field for the timestamps from a transcript. Put plain text in `transcript` only when you need the reprompt rule.
- A supplied list takes precedence over the model. An empty list means the app observed no speech. Explicit no delivery also means no speech. Omit the field when speech is unknown.
- When a timing scorer has a `model` and needs a turn's timing, send its placed clip to the app's [transcription port](model-clients.md#audio-model-ports). Add the clip start to the clip-relative times. A clip without placement supplies no timing. Do not send system turns, explicit non-delivery or turns with supplied spans to the model.
- An exchange scorer resolves its caller first. It only sends a placed assistant clip if the clip can intersect the exchange window. Each turn needs at most one model call per scorer.
- Validate the selected input before calling the port. Malformed evidence is misuse; invalid model replies and call failures are infrastructure errors.

### Signal energy

Partition a clip from its first frame into nonoverlapping windows of `max(1, floor(sampleRateHz / 50))` frames (about 20 ms), including a short final window.

- A window is active when the sum of squared signed samples on **either** channel is at least `frameCount × 512²`.
- A nonactive window is digitally zero only when both channel sums are zero.
- No square root, channel mixing or floating point tolerance is needed.
- These windows describe signal activity, not speech. This is not a voice activity detector.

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

Clipping uses the same three-frame rail limit as `audioClipping` / `audio_clipping`. Silent reply is eligible for a supplied assistant clip or explicit no delivery (`audio: null` / `audio=None`); missing recordings are not eligible. It flags wholly digitally zero clips or explicit non-delivery. For a clip the event spans the clip in frames; for no delivery it contains the ID and any supplied `startMs` and `endMs`. Quiet nonzero signals are not digital silence.

Audio Integrity does not use speech timing, including spans supplied in a timeline. Its only silent-reply evidence is digital zero or observed non-delivery. It rejects `model` and `speechSegments` / `speech_segments` as unknown scorer options.

The denominator counts each assistant turn eligible for **any** listed detector once. The numerator counts those turns with **no** flags from any eligible detector. Multiple flags on one turn do not count as multiple failed replies or change the denominator. A well-formed timeline with no eligible replies scores `0` and does not pass. Read `componentEligible` to see where evidence was available. Counters cover all replies; `events` holds only the first 32. Scores contain no PCM, encoded audio or transcript data.

`fixtures/voice-composites.json` pins component membership, overlapping flags, missing evidence and empty denominators. These checks have parity of the composite definition, not of detector thresholds or measured accuracy. They are uncalibrated on labeled calls.

### Agent Responsiveness and Voice Reliability

`agentResponsiveness` / `agent_responsiveness` (`agent-responsiveness`) and `voiceReliability` / `voice_reliability` (`voice-reliability`) take `VoiceEvidence`, `output` and `name`, and can take an app's transcription client as `model` (default: absent). Both have version `1`. They take no tuning options and are uncalibrated on labeled calls.

Each caller turn starts an exchange.

- Its timing window starts at the end of the caller's last speech span. It ends at the next caller turn's `startMs` / `start_ms`. The next caller's placement delimits the exchange; it does not assert when that caller spoke.
- For the last caller, use the optional `VoiceEvidence.callEndMs` / `call_end_ms`, a nonnegative safe integer on the call clock.
- If omitted, use the greatest known turn start, turn end, speech end or placed clip end. If none is known, leave the end unmeasured.
- Assign each assistant turn to the most recent caller in input order.
- Assistant turns before the first caller do not belong to an exchange.
- Present caller turns that expect a response; the scorer does not infer intent.

Agent Responsiveness checks:

- **Missing answer (`missing-answer`):** measure from the caller's speech endpoint to the first assistant speech in the exchange, or to the known end of the exchange if the assistant did not speak. Intersect spans with any known bounds before taking the first start. An unknown end does not invalidate a known onset. Subtract the union of placed `system` holds over that interval. Flag only when the remaining time exceeds 1,000 ms. A reply whose unknown speech could precede the measured onset or end makes this wait unmeasured. An unavailable caller endpoint also leaves the wait unmeasured.
- **Silent answer (`silent-reply`):** flag explicit non-delivery or a supplied or model-reported empty speech list, even when the exchange window has zero or unknown length. For nonempty speech lists, flag a placed recording with no speech in the exchange only if it intersects the window and the next caller did not cut it short. Unknown speech timing does not prove a silent answer. A later spoken reply does not erase a silent-answer flag.
- **Unexpected call end (`unexpected-call-end`):** check the call-end reason on the final exchange only. `unexpected` flags, the other known reasons do not, and an unknown reason is unmeasured. No caller means no exchange to flag.
- **Reprompt (`reprompt`):** compare the caller with the next caller in call order. Require both transcripts and a gap from this caller's turn end to the next caller's start in the inclusive range 0–5,000 ms. A transcript is usable if it has at most 1,024 UTF-16 code units and is nonempty after normalization. Trim and collapse ASCII whitespace (space, tab, LF, CR, FF and VT), fold ASCII `A`–`Z` to lowercase, and preserve punctuation and all other characters. Flag the earlier exchange when these texts match, even if it has a recorded reply. Different wording, different punctuation and assistant repetition do not match. This is a local exact-repeat heuristic, not a semantic or decision-client check.

Voice Reliability also checks the local Audio Integrity defects on original clips in the exchange, not cropped copies. Count a silent-reply event once if both speech and digital-silence rules flag it.
An unplaced clip can still show a signal defect.

- Count an exchange once if a reply supplies measured speech or observed non-delivery, or if any eligible component finds a defect. A clean signal without speech timing does not prove a response.
- A short unanswered wait, a normal call end or dissimilar text alone does not qualify.
- An eligible exchange passes if it has no flags.
- The value is `passed / eligible`, not a mean of responsiveness and integrity rates.
- No eligible exchanges means `value: 0` and a failed score; otherwise all eligible exchanges must pass for the score to pass.

`data` contains `eligible`, `passed`, `componentEligible` (counts of eligible exchanges measured by each code), `eventCount`, and at most 32 `events`.

- Order events by exchange, then reply and detector as in Audio Integrity, then missing answer, unexpected call end and reprompt.
- A reply event has the reply `id` and `exchangeId` (the caller's ID).
- A recorded silent reply identifies the whole clip in frames, not a sample-level silence range. Without a clip, the event reports any supplied turn times.
- Other events use the caller's ID as `id`.
- Missing answers report `startMs` and `endMs` around the measured wait, before subtracting holds.
- Unexpected call ends have no event timestamp.
- Reprompt events add `repeatedBy`, `startMs` (earlier caller's end), and `endMs` (next caller's start).
- Counters include omitted events.
- No PCM, encoded audio or transcript text appears in `data`.

`fixtures/voice-exchanges.json` pins exchange assignment, eligibility and exact events for both scorers.

`fixtures/voice-timing.json` pins supplied and model timing, observed no speech, model calls, and invalid interval handling in both languages.

## Turn-Taking Naturalness

`turnTakingNaturalness` / `turn_taking_naturalness` (`turn-taking-naturalness`) measures waits and interruptions from speech intervals on a `VoiceEvidence` timeline. It uses declared turns, not a mixed recording or automatic turn detection. It is experimental and uncalibrated: on 40 development cases from ICSI meetings its verdicts did not follow the interruptions and backchannels that people tagged, and agreement with those tags is not a measure of natural turn-taking ([results](../examples/metric-recipes/results/README.md#turn-taking-naturalness-on-icsi-and-mrda)).

- Use `output` to select the timeline synchronously (default: the task output). `name` overrides the scorer name. Optional `model` resolves missing timings for placed caller and assistant clips if both roles can supply speech evidence. It has no default. Supply intervals directly to score without a model. The [speech timing rules](#speech-timings) still apply. Validate all evidence before making a call.
- Within each caller's declared exchange, measure one wait: from the last caller speech to the earliest assistant speech onset in that exchange. An opening, a negative wait, or unknown timing that could hide a strictly earlier reply supplies no wait. An untimed clip at or after a known reply onset cannot hide it. Exclude a reply that starts strictly after the first caller speech at or after the exchange's caller endpoint. Known no-speech turns supply no onset. System turns do not reset the exchange or subtract time. Flag waits over 4,000 ms. With at least three measured waits, also flag waits more than 2,000 ms from their median.
- Build one call-clock speech timeline per speaker. Merge overlapping and touching intervals. Use these timelines for the next caller onset, floor, shared speech and preceding silence. Use declared turns for event attribution and to set each interruption's first and last speech times. A clip's start, end or padding is not speech.
- Check interruptions in speech onset order, with declared order breaking ties. Attribute each event to the other turn already speaking, or the latest earlier timed turn if none is speaking. Use the most recent onset if more than one turn is speaking. A caller start at most 500 ms after the assistant starts is a collision and belongs to the assistant check only.
- A speaker has the floor if it spoke for at least 200 of the 300 ms before the other speaker's onset. A false start has positive shared speech and ends within 1,500 ms of the interrupting speaker's onset. A talk-over has at least 1,000 ms of shared speech. Flag either rule when the interrupting speaker starts into the other speaker's floor. Ignore caller turns with less than 1,000 ms of speech for the caller check.
- A collision flags only a false start by the assistant. Measure overlap from the caller's onset to the end of the assistant's speech. Excuse the collision if the assistant started more than 4,000 ms after the last observed caller speech ended. Use the assistant onset for this test even when the caller starts again. It does not excuse an assistant starting into the caller's floor.
- These limits follow DeepEval's [timing composite](https://deepeval.com/docs/metrics-turn-taking-naturalness), [agent interruption](https://deepeval.com/docs/metrics-agent-interruption), and [user interruption](https://deepeval.com/docs/metrics-user-interruption). This scorer uses declared turns rather than automatic segmentation.
- Count an assistant reply once if any part can judge it. Missing timings do not count as a clean result for a part. A reply with one or more flags fails that reply. `value` is the share of eligible replies with no flags. Pass when at least one reply is eligible and `value` meets `threshold`, a finite number in `[0, 1]` (default `0.5`). Version `1:threshold=<threshold>` includes the effective threshold.
- `data` records `threshold`, optional `modelId`, `eligible`, `passed`, `componentEligible`, and `timingSources` (`supplied`, `model`, `nonDelivery`, `unknown` on non-system turns). It also records `eventCount` and the first 32 `events` in reply order, then `late-response`, `delay-shift`, `agent-interruption`, `caller-interruption` order. Keep the first flag per reply and part. Events identify the reply and caller and report measured times. Interruption events also give `kind` (`false-start`, `talk-over`, or `collision`) and `overlapMs`. No samples, encoded audio or transcript text are stored.

`fixtures/turn-taking-naturalness.json` pins the timing boundaries, attribution, model dispatch, and verdicts.

## Speech Intelligibility

`speechIntelligibility` / `speech_intelligibility` (`speech-intelligibility`) uses word error rate (WER) as a proxy for how much of an assistant reply a transcription model recognizes. It is experimental. On read speech in noise (ALLSSTAR) it is `indicative`: at `maxWer` 0.15, the pick of development, it agreed with the word recognition of native-English listeners on 85.5% of 200 holdout stimuli, and the clips are rebuilt, not the files that the listeners heard ([results](../examples/metric-recipes/results/README.md#speech-intelligibility-on-allsstar)). The default `maxWer` / `max_wer` stays 0.20, and 0.15 is a starting point, because the holdout does not show it better. On bank calls it is uncalibrated: on 60 development calls of HarperValleyBank, WER did not separate the calls rated 5 from the calls rated 3 ([results](../examples/metric-recipes/results/README.md#speech-intelligibility-on-harper-valley-bank)). It does not measure noise, loudness, clipping or dropout; it measures what the transcription model recognizes.

- Supply the app's [transcription client](model-clients.md#audio-model-ports) as `model`. There is no default model.
- Pass one single-speaker PCM16 clip or WAV byte buffer as the output, or select it with `output`. Pass `null` / `None` only for observed non-delivery. Missing or malformed recordings are misuse. Apply the 8 MiB limit to the selected clip.
- Supply the intended text as the case's `expected`, or select it with `expected`. The pickers are synchronous. A missing reference or one with no words after normalization is misuse. Validate the reference and audio before the call.
- Fold ASCII `A`–`Z` to lowercase, remove ASCII punctuation except `'`, and split at ASCII whitespace (space, tab, LF, CR, FF and VT). Ignore empty tokens. Keep numbers, fillers, Unicode characters and non-ASCII whitespace. Each text can have at most 65,536 UTF-16 code units. The product of the two word counts can be at most 2,000,000.
- Send the clip, not the reference, to the model. Use its `text` only. Blank text and text with no words are valid recognition results. Non-delivery and wholly digital-zero audio supply zero recognized words without a model call. An invalid model reply, including oversized text or a word pair that exceeds the edit limit, is an infrastructure error; keep valid usage.
- Divide the word-level Levenshtein distance by the number of reference words. One reference word suffices. `value` is `max(0, 1 - WER)`. Pass when WER is at most `maxWer` / `max_wer`, a finite number in `[0, 1)` (default `0.20`). No recognized words means WER `1` and never passes. The default comes from [DeepEval's deterministic transcription check](https://deepeval.com/docs/metrics-transcription-accuracy#without-an-llm), not its [acoustic intelligibility metric](https://deepeval.com/docs/metrics-speech-intelligibility).
- The version starts with `1` and includes the effective limit as `1:maxWer=<limit>`. `name` overrides the default name. `data` contains `modelId`, `maxWer`, `referenceWords`, `recognizedWords`, `edits` and unclipped `wer`. Neither the reason nor `data` contains samples or transcripts.

`fixtures/voice-intelligibility.json` pins normalization, WER, and the difference between quality failures, misuse and infrastructure errors.

## Voice Consistency

`voiceConsistency` / `voice_consistency` (`voice-consistency`) compares the assistant recordings in one `VoiceEvidence` value. It is experimental, and its status is `indicative`: the pair-cosine step that it applies to each pair of a batch agreed with listeners on 70.0% of 200 VCC 2020 holdout pairs (ECAPA-TDNN at the cosine 0.37), and that run does not test the verdict of a batch of three or more clips ([results](../examples/metric-recipes/results/README.md#voice-consistency-on-vcc-2020)). It measures similarity in the app's embedding space, not speaker identity or similarity to a target voice.

The pair step is `calibrated` only for unanimous pairs with ResNet-TDNN at 0.43: 65/80 (81.3%), with 90.0% same-language and 72.5% cross-language agreement. That result does not change the scorer's status or make the model-specific `threshold` optional.

- Supply an [audio embedding client](model-clients.md#audio-model-ports) as `model`. Set a model-specific `threshold` from 0 to 1. Neither option has a default. Use `output` to select a timeline synchronously (default: the task output), and `name` to override the scorer name.
- Supply single-speaker assistant clips that contain speech. Omit missing recordings and exclude observed non-delivery, empty speech lists and digital-zero clips. A nonzero clip with no speech list can be used: the app selects speech clips. Neither PCM energy nor transcript text proves speech. Validate the entire timeline before calling the client.
- With fewer than three eligible clips, return 0 and fail, without a call. More than 64 eligible clips is misuse. Send all eligible clips in turn order in one batch.
- Require one finite nonzero vector per clip, all of the same width from 1 to 8,192, with at most 262,144 coordinates in the batch. Preserve valid reported usage even when a vector is invalid. An invalid model reply or call failure is an infrastructure error.
- Scale each vector once and compute its norm once. Compute each pair's cosine, clipped to [0, 1]. The score is the lowest pair similarity, not the mean. Pass when that score is at least `threshold`. For an interior threshold and a positive score, allow `1e-12` below the cutoff for rounding. Keep the score unrounded. On a tie, use the first pair in turn order (first clip, then second clip). DeepEval's [voice consistency](https://deepeval.com/docs/metrics-voice-consistency) also needs three replies, but its pitch and loudness checks do not set a cosine threshold.
- The version starts with `1` and includes the effective cutoff as `1:threshold=<threshold>`. `data` contains `modelId`, `threshold`, `eligible` and `pairCount`. A scored batch adds `worstPair` (the two turn IDs) and `cosine`. A short batch has zero pairs. Never store audio, transcripts or vectors in the score.

`fixtures/voice-consistency.json` pins batch selection, worst-pair scoring and invalid evidence.

## Fixtures

`fixtures/audio.json` generates PCM from runs of explicit frames and contains RIFF/WAVE byte cases. Both languages assert the same decoder results, versioned scores and exact event ranges.
