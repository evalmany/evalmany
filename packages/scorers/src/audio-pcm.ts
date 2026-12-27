import type { Pcm16 } from '@evalmany/core';
import {
  checkPcmFrames,
  MAX_PCM_BYTES,
  pcmByteView,
  pcmFormat,
  readPcm16,
} from '@evalmany/core/internal';
import { misuseError } from '@evalmany/core/util';

const MAX_BYTES = MAX_PCM_BYTES;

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
  const { channels, sampleRateHz } = pcmFormat(
    view.getUint16(offset + 2, true),
    view.getUint32(offset + 4, true),
  );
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
  const wav = pcmByteView(bytes);
  if (wav === undefined) throw misuseError('WAV: expected a Uint8Array of RIFF/WAVE data');
  checkWavSize(wav.byteLength);
  return decodeWav(wav);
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
  checkPcmFrames(size, format.channels);
  return new Uint8Array(view.buffer, view.byteOffset + offset, size);
}

export function recordOf(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw misuseError(`audio: ${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function audioOf(value: unknown, budget: { remaining: number }): Pcm16 {
  const wav = pcmByteView(value);
  if (wav !== undefined) {
    reserveBytes(wav.byteLength, budget);
    checkWavSize(wav.byteLength);
    return decodeWav(new Uint8Array(wav));
  }
  const clip = readPcm16(value);
  reserveBytes(clip.pcm.byteLength, budget);
  return { ...clip, pcm: new Uint8Array(clip.pcm) };
}

export function digitallySilent(clip: Pcm16): boolean {
  return !clip.pcm.some((byte) => byte !== 0);
}

function reserveBytes(size: number, budget: { remaining: number }): void {
  budget.remaining -= size;
  if (budget.remaining < 0) throw misuseError('audio: use at most 8 MiB of input bytes per score');
}

export { MAX_BYTES, viewOf };
