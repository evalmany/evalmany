import { misuseError } from './errors.js';
import { describeValue, trimText } from './text.js';
import type { TokenUsage } from './types.js';

/** Signed little-endian PCM16 samples, interleaved left then right for stereo. */
export interface Pcm16 {
  readonly pcm: Uint8Array;
  readonly sampleRateHz: number;
  readonly channels: 1 | 2;
}

/** A half-open speech interval on the specified millisecond clock. */
export interface SpeechSegment {
  readonly startMs: number;
  readonly endMs: number;
}

/** The text, optional clip-relative speech segments, and optional usage of a transcription. */
export interface TranscriptionReply {
  readonly text: string;
  readonly segments?: readonly SpeechSegment[];
  readonly usage?: TokenUsage | null;
}

/** An app-owned transcription model for single-speaker PCM16. */
export interface TranscriptionClient {
  readonly id: string;
  transcribe(clip: Pcm16, signal?: AbortSignal): Promise<TranscriptionReply>;
}

/** One voice vector per clip in input order, with optional usage for the batch. */
export interface AudioEmbeddingReply {
  readonly vectors: readonly (readonly number[])[];
  readonly usage?: TokenUsage | null;
}

/** An app-owned voice embedding model for single-speaker PCM16 clips. */
export interface AudioEmbeddingClient {
  readonly id: string;
  embed(clips: readonly Pcm16[], signal?: AbortSignal): Promise<AudioEmbeddingReply>;
}

function checkFunction(id: unknown, callback: unknown, name: string, method: string): void {
  if (typeof id !== 'string' || trimText(id) === '') {
    throw misuseError(`${name}: id must be a nonblank string, got ${describeValue(id)}`);
  }
  if (typeof callback !== 'function') {
    throw misuseError(`${name}: ${method} must be a function, got ${describeValue(callback)}`);
  }
}

async function callAudioFunction<I, R>(
  callback: (input: I, signal?: AbortSignal) => R | Promise<R>,
  input: I,
  signal?: AbortSignal,
): Promise<R> {
  signal?.throwIfAborted();
  try {
    return await callback(input, signal);
  } finally {
    signal?.throwIfAborted();
  }
}

/** Adapt a synchronous or asynchronous function to the transcription port. */
export function fromTranscriptionFunction(
  id: string,
  transcribe: (
    clip: Pcm16,
    signal?: AbortSignal,
  ) => TranscriptionReply | Promise<TranscriptionReply>,
): TranscriptionClient {
  checkFunction(id, transcribe, 'fromTranscriptionFunction', 'transcribe');
  return { id, transcribe: (clip, signal) => callAudioFunction(transcribe, clip, signal) };
}

/** Adapt a synchronous or asynchronous function to the audio embedding port. */
export function fromAudioEmbeddingFunction(
  id: string,
  embed: (
    clips: readonly Pcm16[],
    signal?: AbortSignal,
  ) => AudioEmbeddingReply | Promise<AudioEmbeddingReply>,
): AudioEmbeddingClient {
  checkFunction(id, embed, 'fromAudioEmbeddingFunction', 'embed');
  return { id, embed: (clips, signal) => callAudioFunction(embed, clips, signal) };
}

export const MAX_PCM_BYTES = 8 * 1024 * 1024;
export const MAX_SPEECH_SEGMENTS = 4096;

const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array.prototype);

function typedArrayGetter<T>(key: PropertyKey): (this: unknown) => T {
  return Object.getOwnPropertyDescriptor(TYPED_ARRAY, key)?.get as (this: unknown) => T;
}

const byteBuffer = typedArrayGetter<ArrayBufferLike>('buffer');
const byteOffset = typedArrayGetter<number>('byteOffset');
const byteLength = typedArrayGetter<number>('byteLength');
const typedArrayTag = typedArrayGetter<string | undefined>(Symbol.toStringTag);

/** Read the intrinsic byte range, without copying samples or invoking a caller's accessors. */
export function pcmByteView(value: unknown): Uint8Array | undefined {
  if (!ArrayBuffer.isView(value) || typedArrayTag.call(value) !== 'Uint8Array') return;
  try {
    return new Uint8Array(byteBuffer.call(value), byteOffset.call(value), byteLength.call(value));
  } catch (cause) {
    throw misuseError('audio: use a byte view whose buffer has not been detached', { cause });
  }
}

export function pcmFormat(channels: unknown, sampleRateHz: unknown): Omit<Pcm16, 'pcm'> {
  if (channels !== 1 && channels !== 2) throw misuseError('audio: channels must be 1 or 2');
  if (
    typeof sampleRateHz !== 'number' ||
    !Number.isInteger(sampleRateHz) ||
    sampleRateHz < 1 ||
    sampleRateHz > 192_000
  ) {
    throw misuseError('audio: sampleRateHz must be an integer from 1 to 192000');
  }
  return { channels, sampleRateHz };
}

export function checkPcmFrames(size: number, channels: 1 | 2): void {
  if (!size || size % (2 * channels) !== 0) {
    throw misuseError('audio: PCM must contain one or more complete frames');
  }
}

export function readPcm16(value: unknown): Pcm16 {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw misuseError('audio: audio must be an object');
  }
  const raw = value as Record<string, unknown>;
  const pcm = pcmByteView(raw['pcm']);
  if (!pcm) throw misuseError('audio: pcm must be a Uint8Array of PCM16 samples');
  const format = pcmFormat(raw['channels'], raw['sampleRateHz']);
  if (pcm.byteLength > MAX_PCM_BYTES) throw misuseError('audio: use at most 8 MiB of PCM');
  checkPcmFrames(pcm.byteLength, format.channels);
  return { pcm, ...format };
}

export function pcmDurationMs({ pcm, sampleRateHz, channels }: Pcm16): number {
  return Math.ceil(((pcm.byteLength / (2 * channels)) * 1000) / sampleRateHz);
}

/** Snapshot timestamps and merge overlaps before a scorer measures intersections. */
export function speechSegmentsOf(
  value: unknown,
  low: number,
  high: number,
  invalid: (detail: string) => Error,
): SpeechSegment[] {
  if (!Array.isArray(value) || value.length > MAX_SPEECH_SEGMENTS) {
    throw invalid(`segments must be an array of at most ${MAX_SPEECH_SEGMENTS} intervals`);
  }
  const segments: SpeechSegment[] = [];
  let previous = low;
  for (const span of value as unknown[]) {
    const { startMs, endMs } = (span ?? {}) as { startMs?: unknown; endMs?: unknown };
    if (
      typeof startMs !== 'number' ||
      typeof endMs !== 'number' ||
      !Number.isSafeInteger(startMs) ||
      !Number.isSafeInteger(endMs) ||
      startMs < previous ||
      endMs <= startMs ||
      endMs > high
    ) {
      throw invalid('segments must have ordered safe integer times within the audio bounds');
    }
    previous = startMs;
    const last = segments.at(-1);
    if (last && startMs < last.endMs) {
      if (endMs > last.endMs) segments[segments.length - 1] = { startMs: last.startMs, endMs };
    } else {
      segments.push({ startMs, endMs });
    }
  }
  return segments;
}
