import { misuseError } from '@trialkit/core/util';

/** Raw 16-bit PCM audio. */
export interface Pcm16 {
  /** Signed little-endian samples, interleaved left then right for stereo. */
  readonly pcm: Uint8Array;
  readonly sampleRateHz: number;
  readonly channels: 1 | 2;
}

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_SAMPLE_RATE_HZ = 192_000;

const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array.prototype);

function typedArrayGetter<T>(key: PropertyKey): (this: unknown) => T {
  const get = Object.getOwnPropertyDescriptor(TYPED_ARRAY, key)?.get;
  if (!get) throw new Error(`Missing TypedArray getter: ${String(key)}`);
  return get;
}

const byteBuffer = typedArrayGetter<ArrayBufferLike>('buffer');
const byteOffset = typedArrayGetter<number>('byteOffset');
const byteLength = typedArrayGetter<number>('byteLength');
const typedArrayTag = typedArrayGetter<string | undefined>(Symbol.toStringTag);

/** Take the intrinsic range without calling a caller-supplied accessor or species constructor. */
function boundedBytes(bytes: Uint8Array, size: number): Uint8Array {
  return new Uint8Array(byteBuffer.call(bytes), byteOffset.call(bytes), size);
}

function isBytes(value: unknown): value is Uint8Array {
  return ArrayBuffer.isView(value) && typedArrayTag.call(value) === 'Uint8Array';
}

function channelsOf(value: unknown): 1 | 2 {
  if (value === 1 || value === 2) return value;
  throw misuseError('audio: channels must be 1 or 2');
}

function rateOf(value: unknown): number {
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_SAMPLE_RATE_HZ
  ) {
    return value;
  }
  throw misuseError('audio: sampleRateHz must be an integer from 1 to 192000');
}

function checkFrames(size: number, channels: 1 | 2): void {
  if (size === 0 || size % (channels * 2) !== 0) {
    throw misuseError('audio: PCM must contain one or more complete frames');
  }
}

function viewOf(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

interface Format {
  sampleRateHz: number;
  channels: 1 | 2;
}

function wavFormat(view: DataView, offset: number, size: number): Format {
  if (size < 16 || view.getUint16(offset, true) !== 1 || view.getUint16(offset + 14, true) !== 16) {
    throw misuseError('WAV: fmt must describe 16-bit PCM');
  }
  const channels = channelsOf(view.getUint16(offset + 2, true));
  const sampleRateHz = rateOf(view.getUint32(offset + 4, true));
  const frameBytes = channels * 2;
  if (
    view.getUint16(offset + 12, true) !== frameBytes ||
    view.getUint32(offset + 8, true) !== sampleRateHz * frameBytes
  ) {
    throw misuseError('WAV: block alignment and byte rate must match the PCM format');
  }
  return { channels, sampleRateHz };
}

/** Decodes an in-memory RIFF/WAVE PCM16 byte view without copying its audio. */
export function parseWav(bytes: Uint8Array): Pcm16 {
  if (!isBytes(bytes)) throw misuseError('WAV: expected a Uint8Array of RIFF/WAVE data');
  const size = byteLength.call(bytes);
  checkWavSize(size);
  return decodeWav(boundedBytes(bytes, size));
}

function checkWavSize(size: number): void {
  if (size < 12 || size > MAX_BYTES) {
    throw misuseError('WAV: expected 12 bytes to 8 MiB of RIFF/WAVE data');
  }
}

function riffView(bytes: Uint8Array): DataView {
  const view = viewOf(bytes);
  if (view.getUint32(0) !== 0x5249_4646 || view.getUint32(8) !== 0x5741_5645) {
    throw misuseError('WAV: expected a RIFF/WAVE header');
  }
  if (view.getUint32(4, true) + 8 !== view.byteLength) {
    throw misuseError('WAV: RIFF size must match the supplied byte view');
  }
  return view;
}

function decodeWav(bytes: Uint8Array): Pcm16 {
  const view = riffView(bytes);

  let format: Format | undefined;
  let pcm: Uint8Array | undefined;
  for (let offset = 12; offset < view.byteLength; ) {
    if (view.byteLength - offset < 8) throw misuseError('WAV: truncated chunk header');
    const tag = view.getUint32(offset);
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    const end = start + size;
    offset = end + (size % 2);
    if (offset > view.byteLength) throw misuseError('WAV: truncated chunk payload or padding');

    if (tag === 0x666d_7420) {
      // "fmt "
      if (format) throw misuseError('WAV: duplicate fmt chunk');
      format = wavFormat(view, start, size);
    } else if (tag === 0x6461_7461) {
      // "data"
      pcm = wavData(view, start, size, format, pcm);
    }
  }
  if (!(format && pcm)) throw misuseError('WAV: expected one fmt chunk and one data chunk');
  return { pcm, ...format };
}

function wavData(
  view: DataView,
  offset: number,
  size: number,
  format: Format | undefined,
  previous: Uint8Array | undefined,
): Uint8Array {
  if (!format) throw misuseError('WAV: fmt must precede data');
  if (previous) throw misuseError('WAV: duplicate data chunk');
  checkFrames(size, format.channels);
  return new Uint8Array(view.buffer, view.byteOffset + offset, size);
}

export function recordOf(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw misuseError(`audio: ${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function audioOf(value: unknown, budget: { remaining: number }): Pcm16 {
  if (isBytes(value)) {
    const size = byteLength.call(value);
    reserveBytes(size, budget);
    checkWavSize(size);
    return decodeWav(new Uint8Array(boundedBytes(value, size)));
  }
  const raw = recordOf(value, 'audio');
  const bytes = raw['pcm'];
  if (!isBytes(bytes)) throw misuseError('audio: pcm must be a Uint8Array of PCM16 samples');
  const channels = channelsOf(raw['channels']);
  const sampleRateHz = rateOf(raw['sampleRateHz']);
  const size = byteLength.call(bytes);
  reserveBytes(size, budget);
  checkFrames(size, channels);
  return { pcm: new Uint8Array(boundedBytes(bytes, size)), channels, sampleRateHz };
}

function reserveBytes(size: number, budget: { remaining: number }): void {
  budget.remaining -= size;
  if (budget.remaining < 0) throw misuseError('audio: use at most 8 MiB of input bytes per score');
}

export { MAX_BYTES, viewOf };
