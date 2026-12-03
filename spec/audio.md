# Local audio scorers

`audioClipping` / `audio_clipping` and `responseLatency` / `response_latency` score recorded assistant audio locally. They are uncalibrated. Neither scorer detects speech, decodes transcripts, uses a model or loads files.

## PCM16 and WAV

A `Pcm16` value has `pcm` (bytes), `sampleRateHz` / `sample_rate_hz` (integer from 1 through 192,000) and `channels` (1 or 2). Samples are signed little-endian 16-bit integers. Each frame contains one sample for mono or two interleaved samples in left, right order for stereo. PCM must have at least one complete frame. No resampling or scaling takes place. TypeScript uses `Uint8Array`; Python uses `bytes` or a contiguous one-dimensional unsigned-byte `memoryview`.

`parseWav` / `parse_wav` takes a RIFF/WAVE byte view, not a path or URL. It accepts format tag 1 (PCM), 16 bits, one or two channels, and the sample rates above. The block alignment must equal the frame size and the byte rate must equal that size times the sample rate. The RIFF size must describe the entire supplied view. A single `fmt ` chunk of at least 16 bytes must precede the single `data` chunk. The decoder skips unknown chunks, honors word padding, and rejects duplicate required chunks, truncated headers, payloads or padding, partial frames and empty data. It returns a `Pcm16` with a view into the original data, not a sample copy. Keep the input bytes unchanged while scoring.

A scorer accepts `Pcm16` or WAV bytes wherever it needs audio. WAV input, PCM input and the sum of input bytes per scorer evaluation are each limited to 8 MiB (including WAV headers and non-audio chunks).

## Evidence and scores

The scorer reads the task output unless you set the optional `output` picker. The selected value must contain 1 to 1,000 eligible observations in report order (a TypeScript array or a Python list or tuple of dicts). Observations have unique `id` values of 1 to 64 printable ASCII characters other than space. Use only channels that record the assistant, not mixed caller and assistant audio. Exclude inapplicable turns before scoring. An empty list or malformed audio evidence is a misuse error, not a quality failure. Exceptions thrown by the picker follow the normal trial error rules. Invalid factory options throw at creation. Python accepts integral floats for integer limits.

Like other [scorer output pickers](scorers.md#selection), `output` is synchronous. Resolve promises and futures in the task; the scorer does not await, cancel, or observe rejected asynchronous work returned in violation of this contract. The automatic `run` attachment can record task input and output. Keep samples out of both: return a safe clip ID and look up the bytes from `output` in an app-owned store. Do not attach the bytes yourself.

The score value is `passed / eligible`, and the score passes only when all observations pass. `data` contains `eligible`, `passed`, `eventCount`, `events` (the first 32 events in report order), and the detector's limit. The event count includes omitted events. Reasons are `<passed>/<eligible> replies without clipping` or `<passed>/<eligible> exchanges within latency limit and not silent`. `data` contains neither samples nor transcripts.

The scorer version includes its effective limit. The CLI reports a version change when the limit changes. Overriding `name` does not change the version rule. Use the same recording and placement rules across compared runs. To keep eval-level pass rates separate too, record the settings in run `config` and group with `--by config`.

### Clipping

`audioClipping` / `audio_clipping` scores `AudioReply` observations with `id` and `audio`. `minRunFrames` / `min_run_frames` is an integer from 1 through 4,194,304 (default 3). The default name is `audio-clipping`; version is `1:minRunFrames=<limit>`.

A `clipping` event marks a maximal run of equal samples at either digital rail (`32767` or `-32768`) on one channel. Runs qualify at the limit, not only above it. Changing rail ends the run. Channels do not contribute samples to each other's runs. A reply fails if any channel has a qualifying run. An event records `id`, zero-based `channel`, signed `rail`, `startFrame`, `endFrame` (exclusive) and `sampleRateHz`. Events are ordered by reply, channel, then frame. Digital rails do not prove that the analogue signal clipped; near-rail samples and isolated peaks shorter than the limit do not trigger the check.

### Response latency and digital silence

`responseLatency` / `response_latency` scores `VoiceExchange` observations with `id`, a caller speech endpoint `callerSpeechEndMs` / `caller_speech_end_ms`, and a `reply` with the assistant audio and its first-frame timestamp `startMs` / `start_ms`. Both timestamps are non-negative, safe integer milliseconds on the same call-relative clock. The caller supplies exchange alignment and the speech endpoint. `maxLatencyMs` / `max_latency_ms` is a non-negative safe integer (default 1,000). The default name is `response-latency`; version is `1:maxLatencyMs=<limit>`.

The response starts at the first frame with a nonzero sample on any channel. Its timestamp is the clip start plus `floor(frameIndex * 1000 / sampleRateHz)`. Latency is the difference from the caller's speech endpoint. A negative difference is an overlap, not a late reply. A `late-response` event records `id`, `startMs` (caller endpoint), `endMs` (first signal) and `latencyMs` only when latency exceeds the limit. A wholly zero clip fails with one `silent-reply` event instead, with `id`, `startMs` (clip start), and `endMs` (clip start plus `ceil(frameCount * 1000 / sampleRateHz)`). The clip end must be a safe integer for every reply. Events are ordered by exchange. Trailing and internal silence do not change onset. A missing recording is not an observed silent reply.

This is time to digital activity, not speech-to-speech or time to a network response. An app with an explicit assistant speech interval can use its start and the corresponding audio slice; otherwise noise or music can end the measured wait. This version does not infer turn order, interruptions, unexpected endings, or internal dropouts.

## Fixtures

`fixtures/audio.json` generates PCM from runs of explicit frames and contains RIFF/WAVE byte cases. Both languages assert the same decoder results, versioned scores and exact event ranges.
