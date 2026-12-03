import type { Scorer, ScoreValue } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, misuseError } from '@trialkit/core/util';
import { audioOf, MAX_BYTES, type Pcm16, recordOf, viewOf } from './audio-pcm.js';
import { pickOutput } from './common.js';

export type { Scorer } from '@trialkit/core';
export { type Pcm16, parseWav } from './audio-pcm.js';

/** An assistant clip selected for a clipping check. Byte arrays alone are WAV containers. */
export interface AudioReply {
  readonly id: string;
  readonly audio: Pcm16 | Uint8Array;
}

/** A caller endpoint and a placed assistant clip on the same millisecond clock. */
export interface VoiceExchange {
  readonly id: string;
  readonly callerSpeechEndMs: number;
  readonly reply: { readonly startMs: number; readonly audio: Pcm16 | Uint8Array };
}

export interface AudioClippingOptions<O> {
  output?: ((output: O) => readonly AudioReply[]) | undefined;
  minRunFrames?: number | undefined;
  name?: string | undefined;
}

export interface ResponseLatencyOptions<O> {
  output?: ((output: O) => readonly VoiceExchange[]) | undefined;
  maxLatencyMs?: number | undefined;
  name?: string | undefined;
}

const CLIPPING_OPTIONS = optionNames<AudioClippingOptions<unknown>>({
  output: true,
  minRunFrames: true,
  name: true,
});
const LATENCY_OPTIONS = optionNames<ResponseLatencyOptions<unknown>>({
  output: true,
  maxLatencyMs: true,
  name: true,
});
const MAX_EVENTS = 32;

type AudioEvent =
  | {
      code: 'clipping';
      id: string;
      channel: number;
      rail: number;
      startFrame: number;
      endFrame: number;
      sampleRateHz: number;
    }
  | { code: 'silent-reply'; id: string; startMs: number; endMs: number }
  | { code: 'late-response'; id: string; startMs: number; endMs: number; latencyMs: number };

type Observe = (
  entry: Record<string, unknown>,
  id: string,
  budget: { remaining: number },
  events: AudioEvent[],
) => number;

function checkOptions(factory: string, output: unknown, name: unknown): void {
  if (output !== undefined && typeof output !== 'function') {
    throw new TypeError(`${factory}: output must be a function, got ${describeValue(output)}`);
  }
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError(`${factory}: name must be a non-empty string, got ${describeValue(name)}`);
  }
}

function asInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max)
    return value;
  return undefined;
}

function limitOf(name: string, field: string, value: unknown, min: number, max: number): number {
  const integer = asInteger(value, min, max);
  if (integer === undefined) {
    throw new RangeError(
      `${name}: ${field} must be an integer from ${min} to ${max}, got ${describeValue(value)}`,
    );
  }
  return integer;
}

function timeOf(field: string, value: unknown): number {
  const integer = asInteger(value, 0, Number.MAX_SAFE_INTEGER);
  if (integer === undefined)
    throw misuseError(
      `audio: ${field} must be a non-negative safe integer in milliseconds, got ${describeValue(value)}`,
    );
  return integer;
}

function scoreAudio(
  evidence: unknown,
  limit: { minRunFrames: number } | { maxLatencyMs: number },
  reasonSuffix: string,
  observe: Observe,
): ScoreValue {
  if (!Array.isArray(evidence))
    throw misuseError('audio: evidence must contain 1 to 1000 observations');
  const eligible = evidence.length;
  if (!Number.isSafeInteger(eligible) || eligible < 1 || eligible > 1000) {
    throw misuseError('audio: evidence must contain 1 to 1000 observations');
  }
  const budget = { remaining: MAX_BYTES };
  const ids = new Set<string>();
  const events: AudioEvent[] = [];
  let eventCount = 0;
  let passed = 0;
  for (let index = 0; index < eligible; index++) {
    if (!Object.hasOwn(evidence, index))
      throw misuseError('audio: evidence must not have missing observations');
    const entry = recordOf(evidence[index], 'observation');
    const { id } = entry;
    if (
      typeof id !== 'string' ||
      id.length < 1 ||
      id.length > 64 ||
      /[^!-~]/.test(id) ||
      ids.has(id)
    ) {
      throw misuseError(
        'audio: evidence ids must be unique and contain 1 to 64 printable ASCII characters without spaces',
      );
    }
    ids.add(id);
    const count = observe(entry, id, budget, events);
    if (count === 0) passed++;
    eventCount += count;
  }
  return {
    value: passed / eligible,
    pass: passed === eligible,
    reason: `${passed}/${eligible} ${reasonSuffix}`,
    data: { ...limit, eligible, passed, eventCount, events },
  };
}

/** Fails an assistant reply with a consecutive run at either PCM16 rail. */
export function audioClipping<O = unknown>(
  options: AudioClippingOptions<O> = {},
): Scorer<unknown, O> {
  rejectUnknownKeys('audioClipping', options, CLIPPING_OPTIONS);
  const { name = 'audio-clipping', output, minRunFrames = 3 } = options;
  checkOptions('audio-clipping', output, name);
  const limit = limitOf(name, 'minRunFrames', minRunFrames, 1, MAX_BYTES / 2);
  const settings = { minRunFrames: limit };
  const observe: Observe = (entry, id, budget, events) =>
    clipping(audioOf(entry['audio'], budget), id, limit, events);
  return {
    name,
    version: `1:minRunFrames=${limit}`,
    score: ({ output: raw }) =>
      scoreAudio(pickOutput(raw, output), settings, 'replies without clipping', observe),
  };
}

function clipping(clip: Pcm16, id: string, minRunFrames: number, events: AudioEvent[]): number {
  const view = viewOf(clip.pcm);
  const left = clippedChannel(clip, view, 0, id, minRunFrames, events);
  return clip.channels === 1
    ? left
    : left + clippedChannel(clip, view, 1, id, minRunFrames, events);
}

function clippedChannel(
  { channels, sampleRateHz }: Pcm16,
  view: DataView,
  channel: number,
  id: string,
  minRunFrames: number,
  events: AudioEvent[],
): number {
  const stride = channels * 2;
  const frames = view.byteLength / stride;
  let rail = 0;
  let start = 0;
  let offset = channel * 2;
  let count = 0;
  for (let frame = 0; frame <= frames; frame++, offset += stride) {
    const sample = frame === frames ? 0 : view.getInt16(offset, true);
    const activeRail = sample === -32768 || sample === 32767 ? sample : 0;
    if (activeRail === rail) continue;
    if (rail !== 0 && frame - start >= minRunFrames) {
      count++;
      if (events.length < MAX_EVENTS) {
        events.push({
          code: 'clipping',
          id,
          channel,
          rail,
          startFrame: start,
          endFrame: frame,
          sampleRateHz,
        });
      }
    }
    rail = activeRail;
    start = frame;
  }
  return count;
}

/** Fails a late or wholly digitally silent assistant reply on a caller-supplied clock. */
export function responseLatency<O = unknown>(
  options: ResponseLatencyOptions<O> = {},
): Scorer<unknown, O> {
  rejectUnknownKeys('responseLatency', options, LATENCY_OPTIONS);
  const { name = 'response-latency', output, maxLatencyMs = 1000 } = options;
  checkOptions('response-latency', output, name);
  const limit = limitOf(name, 'maxLatencyMs', maxLatencyMs, 0, Number.MAX_SAFE_INTEGER);
  const settings = { maxLatencyMs: limit };
  const observe: Observe = (entry, id, budget, events) => {
    const callerEnd = timeOf('callerSpeechEndMs', entry['callerSpeechEndMs']);
    const reply = recordOf(entry['reply'], 'reply');
    const start = timeOf('reply.startMs', reply['startMs']);
    return latency(audioOf(reply['audio'], budget), id, callerEnd, start, limit, events);
  };
  return {
    name,
    version: `1:maxLatencyMs=${limit}`,
    score: ({ output: raw }) =>
      scoreAudio(
        pickOutput(raw, output),
        settings,
        'exchanges within latency limit and not silent',
        observe,
      ),
  };
}

function latency(
  { pcm, channels, sampleRateHz }: Pcm16,
  id: string,
  callerEnd: number,
  start: number,
  maxLatencyMs: number,
  events: AudioEvent[],
): number {
  const stride = channels * 2;
  const clipEnd = timeOf(
    'clip end',
    start + Math.ceil(((pcm.byteLength / stride) * 1000) / sampleRateHz),
  );
  let offset = 0;
  while (offset < pcm.byteLength && pcm[offset] === 0) offset++;
  if (offset === pcm.byteLength) {
    if (events.length < MAX_EVENTS)
      events.push({ code: 'silent-reply', id, startMs: start, endMs: clipEnd });
    return 1;
  }
  const onset = start + Math.floor((Math.floor(offset / stride) * 1000) / sampleRateHz);
  const latencyMs = onset - callerEnd;
  if (latencyMs <= maxLatencyMs) return 0;
  if (events.length < MAX_EVENTS)
    events.push({ code: 'late-response', id, startMs: callerEnd, endMs: onset, latencyMs });
  return 1;
}
