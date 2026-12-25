import {
  infrastructureError,
  type Pcm16,
  type SpeechSegment,
  type TranscriptionClient,
  type TranscriptionReply,
} from '@trialkit/core';
import {
  MAX_PCM_BYTES,
  MAX_SPEECH_SEGMENTS,
  MeteredResponseError,
  pcmDurationMs,
  readPcm16,
  sha256BytesHex,
  speechSegmentsOf,
} from '@trialkit/core/internal';
import { isPlainObject } from '@trialkit/core/util';
import { decisionPost } from './decision-transport.js';
import { tokenUsage } from './model-reply.js';

const WAV_HEADER_BYTES = 44;

interface Options {
  apiKey: string;
  baseURL: string;
  fetch: typeof fetch;
  model: string;
  requestTimeoutMs: number;
}

/** A branch of the shared compatible factory, not a separate public factory. */
export function transcriptionClient(options: Options): TranscriptionClient {
  const id = `openai:${options.model}`;
  const url = `${options.baseURL}/audio/transcriptions`;
  return {
    id,
    async transcribe(value, signal) {
      signal?.throwIfAborted();
      const clip = readPcm16(value);
      const { body, contentType } = await multipart(clip, options.model);
      signal?.throwIfAborted();
      const raw = await decisionPost({
        id,
        url,
        baseURL: options.baseURL,
        apiKey: options.apiKey,
        send: options.fetch,
        timeoutMs: options.requestTimeoutMs,
        body,
        contentType,
        signal,
        maxReplyBytes: MAX_PCM_BYTES,
      });
      signal?.throwIfAborted();
      return transcriptionReply(raw, id, pcmDurationMs(clip));
    },
  };
}

function wavHeader(body: Uint8Array, offset: number, { pcm, sampleRateHz, channels }: Pcm16): void {
  const header = new DataView(body.buffer, body.byteOffset + offset, WAV_HEADER_BYTES);
  const frameBytes = 2 * channels;
  header.setUint32(0, 0x52494646); // RIFF
  header.setUint32(4, pcm.byteLength + 36, true);
  header.setUint32(8, 0x57415645); // WAVE
  header.setUint32(12, 0x666d7420); // fmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, channels, true);
  header.setUint32(24, sampleRateHz, true);
  header.setUint32(28, sampleRateHz * frameBytes, true);
  header.setUint16(32, frameBytes, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461); // data
  header.setUint32(40, pcm.byteLength, true);
}

function includesBytes(pcm: Uint8Array, needle: Uint8Array): boolean {
  for (
    let at = pcm.indexOf(needle[0] as number);
    at !== -1;
    at = pcm.indexOf(needle[0] as number, at + 1)
  ) {
    if (needle.every((byte, index) => pcm[at + index] === byte)) return true;
  }
  return false;
}

/** A repeatable boundary lets replay match the entire request without recording it. */
async function multipart(clip: Pcm16, rawModel: string) {
  const { pcm } = clip;
  const model = rawModel.toWellFormed();
  const encode = new TextEncoder();
  const bytes =
    pcm.buffer instanceof ArrayBuffer
      ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
      : new Uint8Array(pcm);
  const prefix = `waveform-${(await sha256BytesHex(bytes)).slice(0, 32)}`;
  let boundary = prefix;
  for (
    let suffix = 1;
    model.includes(boundary) || includesBytes(pcm, encode.encode(boundary));
    suffix++
  ) {
    boundary = `${prefix}-${suffix}`;
  }
  const head = encode.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\nverbose_json\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="timestamp_granularities[]"\r\n\r\nsegment\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
  );
  const tail = encode.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.length + WAV_HEADER_BYTES + pcm.byteLength + tail.length);
  body.set(head);
  wavHeader(body, head.length, clip);
  body.set(pcm, head.length + WAV_HEADER_BYTES);
  body.set(tail, body.length - tail.length);
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function wireMilliseconds(seconds: number): number {
  const milliseconds = seconds * 1000;
  const nearest = Math.round(milliseconds);
  return Math.abs(milliseconds - nearest) <= 1e-6 ? nearest : milliseconds;
}

function wireSegments(
  value: unknown,
  durationMs: number,
  invalid: (detail: string) => Error,
): SpeechSegment[] {
  if (!Array.isArray(value) || value.length > MAX_SPEECH_SEGMENTS) {
    throw invalid(`segments must be an array of at most ${MAX_SPEECH_SEGMENTS} intervals`);
  }
  const segments: SpeechSegment[] = [];
  for (const row of value as unknown[]) {
    const { start, end } = isPlainObject(row) ? row : {};
    if (
      typeof start !== 'number' ||
      typeof end !== 'number' ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end < start
    ) {
      throw invalid('segments must have finite, nonnegative, ordered seconds');
    }
    if (start === end) continue;
    const startMs = wireMilliseconds(start);
    if (startMs >= durationMs) continue;
    const first = Math.floor(startMs);
    const last = Math.ceil(Math.min(wireMilliseconds(end), durationMs));
    if (first < last) segments.push({ startMs: first, endMs: last });
  }
  return speechSegmentsOf(segments, 0, durationMs, invalid);
}

function transcriptionReply(raw: unknown, id: string, durationMs: number): TranscriptionReply {
  const envelope = isPlainObject(raw) ? raw : {};
  const reported = isPlainObject(envelope['usage']) ? envelope['usage'] : {};
  const usage = tokenUsage({
    inputTokens: reported['input_tokens'],
    outputTokens: reported['output_tokens'],
    cost: reported['cost'],
  });
  const invalid = (detail: string) => infrastructureError(`${id} reply unreadable: ${detail}`);
  try {
    if (envelope['error'] != null) throw invalid('provider error');
    if (envelope['refusal'] != null) throw invalid('provider refused transcription');
    if (
      (envelope['status'] != null && envelope['status'] !== 'completed') ||
      (envelope['finish_reason'] != null && envelope['finish_reason'] !== 'stop')
    ) {
      throw invalid('provider returned an incomplete transcription');
    }
    const text = envelope['text'];
    if (typeof text !== 'string') throw invalid('text must be a string');
    const segments = wireSegments(envelope['segments'], durationMs, invalid);
    return { text, segments, ...(usage && { usage }) };
  } catch (cause) {
    if (usage === undefined) throw cause;
    throw new MeteredResponseError(cause, usage);
  }
}
