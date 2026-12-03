import type { Scorer, ScoreValue } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, misuseError } from '@trialkit/core/util';
import { audioOf, MAX_BYTES, type Pcm16, recordOf, viewOf } from './audio-pcm.js';
import { pickOutput } from './common.js';
import {
  idOf,
  type PlacedTurn,
  placedClipEnd,
  readVoiceEvidence,
  timeOf,
  type VoiceEvidence,
} from './voice-evidence.js';
import {
  type Activity,
  activeTail,
  type FrameRange,
  frameCount,
  heldToneRange,
  inspectActivity,
  loopRange,
} from './voice-signal.js';

export type { Scorer } from '@trialkit/core';
export { type Pcm16, parseWav } from './audio-pcm.js';
export type { VoiceEvidence, VoiceTurn } from './voice-evidence.js';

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
const DEFAULT_MIN_RUN_FRAMES = 3;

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
  | VoiceEvent
  | { code: 'silent-reply'; id: string; startMs?: number; endMs?: number }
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
    const id = idOf(entry['id'], ids);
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
  const { name = 'audio-clipping', output, minRunFrames = DEFAULT_MIN_RUN_FRAMES } = options;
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
  clip: Pcm16,
  id: string,
  callerEnd: number,
  start: number,
  maxLatencyMs: number,
  events: AudioEvent[],
): number {
  const { pcm, channels, sampleRateHz } = clip;
  const stride = channels * 2;
  const clipEnd = placedClipEnd(start, clip);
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

export interface VoiceScorerOptions<O> {
  output?: ((output: O) => VoiceEvidence) | undefined;
  name?: string | undefined;
}

const VOICE_OPTIONS = optionNames<VoiceScorerOptions<unknown>>({ output: true, name: true });
type VoiceCode =
  | 'dead-stream'
  | 'dropout'
  | 'held-tone'
  | 'abrupt-cutoff'
  | 'loop'
  | 'clipping'
  | 'silent-reply';
type VoiceEvent = {
  code: Exclude<VoiceCode, 'clipping'>;
  id: string;
  startFrame: number;
  endFrame: number;
  sampleRateHz: number;
  channel?: number;
};

function bargeInOrResumption(next: PlacedTurn | undefined, clipEndMs: number): boolean {
  if (next?.startMs === undefined) return false;
  const gap = next.startMs - clipEndMs;
  if (next.role === 'caller') return gap <= 0;
  const clip = next.audio;
  if (!clip || gap > 500) return false;
  const { onset } = inspectActivity(clip, false);
  if (onset === undefined) return false;
  const delay = gap + Math.floor((onset * 1000) / clip.sampleRateHz);
  return delay >= 0 && delay <= 500;
}

function cutoffMayBeUnexpected(
  turn: PlacedTurn,
  next: PlacedTurn | undefined,
  ending: VoiceEvidence['callEndReason'],
): boolean | undefined {
  if (turn.interrupted) return false;
  const { clipEndMs, endMs } = turn;
  const ended = next === undefined && ending !== undefined && ending !== 'unknown';
  const unexpected = ended && ending === 'unexpected';
  if (clipEndMs === undefined || endMs === undefined) return ended ? unexpected : undefined;
  return (unexpected || endMs - clipEndMs >= 40) && !bargeInOrResumption(next, clipEndMs);
}

interface SignalFinding {
  range: FrameRange;
  channel?: number;
}

function ranged(range: FrameRange | undefined): SignalFinding | undefined {
  return range ? { range } : undefined;
}

function findVoiceSignal(
  code: VoiceEvent['code'],
  clip: Pcm16,
  activity: Activity | undefined,
  cutoff: boolean | undefined,
): SignalFinding | undefined {
  switch (code) {
    case 'dead-stream':
      return Uint8Array.prototype.some.call(clip.pcm, (byte: number) => byte !== 0)
        ? undefined
        : { range: [0, frameCount(clip)] };
    case 'dropout':
      return ranged(activity?.dropout);
    case 'held-tone':
      return heldToneRange(clip);
    case 'abrupt-cutoff':
      return cutoff ? ranged(activeTail(clip)) : undefined;
    case 'loop':
      return ranged(loopRange(clip));
    case 'silent-reply':
      return activity && activity.onset === undefined
        ? { range: [0, frameCount(clip)] }
        : undefined;
  }
}

function recordUndelivered(turn: PlacedTurn, events: AudioEvent[]): number {
  if (events.length < MAX_EVENTS) {
    const event: AudioEvent = { code: 'silent-reply', id: turn.id };
    if (turn.startMs !== undefined) event.startMs = turn.startMs;
    if (turn.endMs !== undefined) event.endMs = turn.endMs;
    events.push(event);
  }
  return 1;
}

function observeVoice(
  code: VoiceCode,
  turn: PlacedTurn,
  activity: Activity | undefined,
  cutoff: boolean | undefined,
  events: AudioEvent[],
): number | undefined {
  const clip = turn.audio;
  if (!clip) {
    return clip === null && code === 'silent-reply' ? recordUndelivered(turn, events) : undefined;
  }
  if (code === 'clipping') return clipping(clip, turn.id, DEFAULT_MIN_RUN_FRAMES, events);
  if (code === 'abrupt-cutoff' && cutoff === undefined) return;
  const found = findVoiceSignal(code, clip, activity, cutoff);
  if (!found) return 0;
  if (events.length < MAX_EVENTS) {
    const {
      range: [startFrame, endFrame],
      channel,
    } = found;
    const event: VoiceEvent = {
      code,
      id: turn.id,
      startFrame,
      endFrame,
      sampleRateHz: clip.sampleRateHz,
    };
    if (channel !== undefined) event.channel = channel;
    events.push(event);
  }
  return 1;
}

interface VoiceScoreState {
  codes: readonly VoiceCode[];
  checkActivity: boolean;
  seekDropout: boolean;
  checkCutoff: boolean;
  events: AudioEvent[];
  componentEligible: Record<string, number>;
}

function scoreReply(
  turn: PlacedTurn,
  next: PlacedTurn | undefined,
  ending: VoiceEvidence['callEndReason'],
  state: VoiceScoreState,
): number | undefined {
  const activity =
    state.checkActivity && turn.audio ? inspectActivity(turn.audio, state.seekDropout) : undefined;
  const cutoff =
    state.checkCutoff && turn.audio ? cutoffMayBeUnexpected(turn, next, ending) : undefined;
  let count: number | undefined;
  for (const code of state.codes) {
    const observed = observeVoice(code, turn, activity, cutoff, state.events);
    if (observed === undefined) continue;
    state.componentEligible[code] = (state.componentEligible[code] ?? 0) + 1;
    count = (count ?? 0) + observed;
  }
  return count;
}

function scoreVoice(value: unknown, name: string, codes: readonly VoiceCode[]): ScoreValue {
  const { turns, callEndReason } = readVoiceEvidence(value);
  const seekDropout = codes.includes('dropout');
  const events: AudioEvent[] = [];
  const componentEligible: Record<string, number> = Object.fromEntries(
    codes.map((code) => [code, 0]),
  );
  const state: VoiceScoreState = {
    codes,
    checkActivity: seekDropout || codes.includes('silent-reply'),
    seekDropout,
    checkCutoff: codes.includes('abrupt-cutoff'),
    events,
    componentEligible,
  };
  let eligible = 0;
  let passed = 0;
  let eventCount = 0;
  let next = 0;
  for (const [index, turn] of turns.entries()) {
    if (turn.role !== 'assistant') continue;
    next = Math.max(next, index + 1);
    while (turns[next]?.role === 'system') next++;
    const count = scoreReply(turn, turns[next], callEndReason, state);
    if (count === undefined) continue;
    eligible++;
    if (count === 0) passed++;
    eventCount += count;
  }
  return {
    value: eligible ? passed / eligible : 0,
    pass: eligible > 0 && passed === eligible,
    reason: `${passed}/${eligible} replies clear of ${name}`,
    data: { eligible, passed, componentEligible, eventCount, events },
  };
}

function voiceScorer(factory: string, defaultName: string, codes: readonly VoiceCode[]) {
  return <O = unknown>(options: VoiceScorerOptions<O> = {}): Scorer<unknown, O> => {
    rejectUnknownKeys(factory, options, VOICE_OPTIONS);
    const { output, name = defaultName } = options;
    checkOptions(factory, output, name);
    return {
      name,
      version: '1',
      score: ({ output: raw }) => scoreVoice(pickOutput(raw, output), defaultName, codes),
    };
  };
}

/** Finds an assistant clip with only zero PCM samples. */
export const deadStream = voiceScorer('deadStream', 'dead-stream', ['dead-stream']);
/** Finds an internal digital gap between sustained active windows. */
export const audioDropout = voiceScorer('audioDropout', 'audio-dropout', ['dropout']);
/** Finds a held periodic waveform on one channel. */
export const heldTone = voiceScorer('heldTone', 'held-tone', ['held-tone']);
/** Finds an active clip edge with placement or call-end evidence of a cut-off. */
export const abruptCutoff = voiceScorer('abruptCutoff', 'abrupt-cutoff', ['abrupt-cutoff']);
/** Finds three adjacent copies of a modulated PCM segment. */
export const audioLoop = voiceScorer('audioLoop', 'audio-loop', ['loop']);
/** Scores the share of eligible replies without a glitch. */
export const audioGlitch = voiceScorer('audioGlitch', 'audio-glitch', [
  'held-tone',
  'dead-stream',
  'abrupt-cutoff',
  'clipping',
]);
/** Scores the share of eligible replies without a delivery defect. */
export const audioIntegrity = voiceScorer('audioIntegrity', 'audio-integrity', [
  'abrupt-cutoff',
  'loop',
  'dropout',
  'clipping',
  'silent-reply',
]);
