import type { Scorer, ScoreValue } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, misuseError } from '@trialkit/core/util';
import { audioOf, MAX_BYTES, type Pcm16, recordOf, viewOf } from './audio-pcm.js';
import { pickOutput } from './common.js';
import {
  CallClock,
  idOf,
  type PlacedTurn,
  placedClipEnd,
  readVoiceEvidence,
  timeOf,
  type VoiceEvidence,
} from './voice-evidence.js';
import {
  type Activity,
  activeOnsetFrame,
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

/** Options of `audioClipping`. */
export interface AudioClippingOptions<O> {
  /** Picks 1 to 1000 replies with unique ids from the task output. Default: the whole output. */
  output?: ((output: O) => readonly AudioReply[]) | undefined;
  /** Shortest same-rail run, in frames, that counts as clipping. An integer from 1 to 4194304. Default: 3. */
  minRunFrames?: number | undefined;
  /** Scorer name. Default: `audio-clipping`. */
  name?: string | undefined;
}

/** Options of `responseLatency`. */
export interface ResponseLatencyOptions<O> {
  /** Picks 1 to 1000 exchanges with unique ids from the task output. Default: the whole output. */
  output?: ((output: O) => readonly VoiceExchange[]) | undefined;
  /** Longest wait, in ms, from caller speech end to the first nonzero audio. A non-negative safe integer. Default: 1000. */
  maxLatencyMs?: number | undefined;
  /** Scorer name. Default: `response-latency`. */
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

type AudioEvent = (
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
  | { code: 'late-response'; id: string; startMs: number; endMs: number; latencyMs: number }
  | { code: ExchangeCode; id: string; startMs?: number; endMs?: number; repeatedBy?: string }
) & { exchangeId?: string };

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

/** Options of the timeline scorers (`deadStream`, `audioIntegrity`, `voiceReliability`, ...). */
export interface VoiceScorerOptions<O> {
  /** Picks the `VoiceEvidence` timeline from the task output. Default: the whole output. */
  output?: ((output: O) => VoiceEvidence) | undefined;
  /** Scorer name. Default: the kebab-case name of the scorer, such as `dead-stream`. */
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

const EXCHANGE_CODES = ['missing-answer', 'unexpected-call-end', 'reprompt'] as const;
type ExchangeCode = (typeof EXCHANGE_CODES)[number];
type VoiceUnit = 'replies' | 'exchanges';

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
  code: Exclude<VoiceEvent['code'], 'silent-reply'>,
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
      return ranged(activity?.frameRange ? inspectActivity(clip, true).dropout : activity?.dropout);
    case 'held-tone':
      return heldToneRange(clip);
    case 'abrupt-cutoff':
      return cutoff ? ranged(activeTail(clip)) : undefined;
    case 'loop':
      return ranged(loopRange(clip));
  }
}

function recordSilentReply(turn: PlacedTurn, events: AudioEvent[], range?: FrameRange): number {
  if (events.length >= MAX_EVENTS) return 1;
  const clip = turn.audio;
  if (clip) {
    events.push({
      code: 'silent-reply',
      id: turn.id,
      startFrame: range?.[0] ?? 0,
      endFrame: range?.[1] ?? frameCount(clip),
      sampleRateHz: clip.sampleRateHz,
    });
  } else {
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
  if (code === 'silent-reply') {
    if (clip === undefined) return;
    const silent = clip === null || (activity !== undefined && activity.onset === undefined);
    return silent ? recordSilentReply(turn, events, activity?.frameRange) : 0;
  }
  if (!clip) return;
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
  ending: NonNullable<VoiceEvidence['callEndReason']>;
  checkActivity: boolean;
  seekDropout: boolean;
  checkCutoff: boolean;
  events: AudioEvent[];
  componentEligible: Record<string, number>;
  measured: Set<VoiceCode | ExchangeCode>;
  eligible: number;
  passed: number;
  eventCount: number;
}

function replyActivity(turn: PlacedTurn, state: VoiceScoreState): Activity | undefined {
  return state.checkActivity && turn.audio
    ? inspectActivity(turn.audio, state.seekDropout)
    : undefined;
}

function scoreReply(
  turn: PlacedTurn,
  next: PlacedTurn | undefined,
  state: VoiceScoreState,
  activity: Activity | undefined,
): number | undefined {
  const cutoff =
    state.checkCutoff && turn.audio ? cutoffMayBeUnexpected(turn, next, state.ending) : undefined;
  let count: number | undefined;
  for (const code of state.codes) {
    const observed = observeVoice(code, turn, activity, cutoff, state.events);
    if (observed === undefined) continue;
    state.measured.add(code);
    count = (count ?? 0) + observed;
  }
  return count;
}

function finishUnit(state: VoiceScoreState, count: number): void {
  state.eligible++;
  if (count === 0) state.passed++;
  state.eventCount += count;
  for (const code of state.measured) {
    state.componentEligible[code] = (state.componentEligible[code] ?? 0) + 1;
  }
  state.measured.clear();
}

function nextSpeaker(turns: readonly PlacedTurn[], from: number): number {
  let index = from;
  while (turns[index]?.role === 'system') index++;
  return index;
}

function recordExchangeEvent(
  events: AudioEvent[],
  code: ExchangeCode,
  caller: PlacedTurn,
  endMs?: number,
  repeatedBy?: string,
): number {
  if (events.length < MAX_EVENTS) {
    const event: AudioEvent = { code, id: caller.id };
    if (endMs !== undefined && caller.endMs !== undefined) {
      event.startMs = caller.endMs;
      event.endMs = endMs;
    }
    if (repeatedBy !== undefined) event.repeatedBy = repeatedBy;
    events.push(event);
  }
  return 1;
}

function observeReprompt(caller: PlacedTurn, next: PlacedTurn | undefined, gap: number) {
  const key = caller.repromptKey;
  const nextKey = next?.repromptKey;
  if (gap < 0 || gap > 5000 || key === undefined || nextKey === undefined) return;
  return key === nextKey;
}

function exchangeActivity(
  turn: PlacedTurn,
  from: number | undefined,
  until: number | undefined,
  state: VoiceScoreState,
): Activity | undefined {
  const { audio, startMs } = turn;
  if (!audio || startMs === undefined) return replyActivity(turn, state);
  const frames = frameCount(audio);
  const start = Math.max(0, Math.ceil((((from ?? startMs) - startMs) * audio.sampleRateHz) / 1000));
  const end =
    until === undefined
      ? frames
      : Math.min(frames, Math.ceil(((until - startMs) * audio.sampleRateHz) / 1000));
  if (start >= end) return;
  if (start === 0 && end === frames) return replyActivity(turn, state);
  return { onset: activeOnsetFrame(audio, start, end), frameRange: [start, end] };
}

function waitThroughReply(
  turn: PlacedTurn,
  onset: number | undefined,
  stop: number | undefined,
): number | undefined {
  const { audio, startMs } = turn;
  if (stop === undefined || (startMs !== undefined && startMs >= stop)) return stop;
  if (audio === undefined) return;
  if (onset === undefined || audio === null) return stop;
  if (startMs === undefined) return;
  return Math.min(stop, startMs + Math.floor((onset * 1000) / audio.sampleRateHz));
}

function measuredReply(
  turn: PlacedTurn,
  activity: Activity | undefined,
  nextStart: number | undefined,
): boolean {
  if (!turn.audio) return turn.audio === null;
  return (
    activity !== undefined &&
    (activity.onset !== undefined || (nextStart ?? Infinity) >= (turn.clipEndMs ?? 0))
  );
}

function observeWait(
  caller: PlacedTurn,
  stop: number | undefined,
  clock: CallClock,
  events: AudioEvent[],
): number | undefined {
  const start = caller.endMs;
  if (start === undefined || stop === undefined || stop < start) return;
  return clock.idleMs(start, stop) > 1000
    ? recordExchangeEvent(events, 'missing-answer', caller, stop)
    : 0;
}

function observeExchange(
  caller: PlacedTurn,
  next: PlacedTurn | undefined,
  missing: number | undefined,
  replyCount: number | undefined,
  state: VoiceScoreState,
): number | undefined {
  const { events, measured } = state;
  const start = caller.endMs;
  const end = next?.startMs;
  const gap = start === undefined || end === undefined ? -1 : end - start;
  const ending = next === undefined ? state.ending : 'unknown';
  const unexpected = ending === 'unexpected';
  const repeated = observeReprompt(caller, next, gap);
  // Without delivery evidence, only a positive finding makes the exchange eligible.
  if (replyCount === undefined && !missing && !unexpected && !repeated) return;

  let count = (replyCount ?? 0) + (missing ?? 0);
  if (missing !== undefined) measured.add('missing-answer');
  if (ending !== 'unknown') measured.add('unexpected-call-end');
  if (repeated !== undefined) measured.add('reprompt');
  if (unexpected) count += recordExchangeEvent(events, 'unexpected-call-end', caller);
  if (repeated) count += recordExchangeEvent(events, 'reprompt', caller, end, next?.id);
  return count;
}

function labelReplyEvents(events: AudioEvent[], start: number, exchangeId: string): void {
  for (let i = start; i < events.length; i++) {
    const event = events[i];
    if (event !== undefined) event.exchangeId = exchangeId;
  }
}

function scoreExchange(
  turns: readonly PlacedTurn[],
  from: number,
  nextCaller: number,
  clock: CallClock,
  state: VoiceScoreState,
): void {
  const caller = turns[from];
  if (caller === undefined) return;
  const next = turns[nextCaller];
  const until = next === undefined ? clock.endMs : next.startMs;
  let stop = until;
  let replies: number | undefined;
  const firstEvent = state.events.length;
  for (let index = nextSpeaker(turns, from + 1); index < nextCaller; ) {
    const turn = turns[index];
    index = nextSpeaker(turns, index + 1);
    if (turn === undefined) continue;
    const activity = exchangeActivity(turn, caller.endMs, until, state);
    const onset = activity?.onset;
    stop = waitThroughReply(turn, onset, stop);
    if (!measuredReply(turn, activity, next?.startMs)) continue;
    const count = scoreReply(turn, turns[index], state, activity);
    if (count !== undefined) replies = (replies ?? 0) + count;
  }
  labelReplyEvents(state.events, firstEvent, caller.id);
  const missing = observeWait(caller, stop, clock, state.events);
  const count = observeExchange(caller, next, missing, replies, state);
  if (count !== undefined) finishUnit(state, count);
}

function scoreExchanges(
  turns: readonly PlacedTurn[],
  clock: CallClock,
  state: VoiceScoreState,
): void {
  let index = turns.findIndex((turn) => turn.role === 'caller');
  if (index === -1) return;
  while (index < turns.length) {
    let end = index + 1;
    while (end < turns.length && turns[end]?.role !== 'caller') end++;
    scoreExchange(turns, index, end, clock, state);
    index = end;
  }
}

function scoreReplies(turns: readonly PlacedTurn[], state: VoiceScoreState): void {
  let index = nextSpeaker(turns, 0);
  for (let turn = turns[index]; turn !== undefined; turn = turns[index]) {
    index = nextSpeaker(turns, index + 1);
    if (turn.role !== 'assistant') continue;
    const count = scoreReply(turn, turns[index], state, replyActivity(turn, state));
    if (count !== undefined) finishUnit(state, count);
  }
}

function scoreVoice(
  value: unknown,
  name: string,
  codes: readonly VoiceCode[],
  unit: VoiceUnit,
): ScoreValue {
  const exchanges = unit === 'exchanges';
  const { turns, callEndMs, callEndReason } = readVoiceEvidence(value, exchanges);
  const seekDropout = codes.includes('dropout');
  const state: VoiceScoreState = {
    codes,
    ending: callEndReason ?? 'unknown',
    checkActivity: exchanges || seekDropout || codes.includes('silent-reply'),
    seekDropout,
    checkCutoff: codes.includes('abrupt-cutoff'),
    events: [],
    componentEligible: Object.fromEntries(
      (exchanges ? [...codes, ...EXCHANGE_CODES] : codes).map((code) => [code, 0]),
    ),
    measured: new Set(),
    eligible: 0,
    passed: 0,
    eventCount: 0,
  };
  if (exchanges) scoreExchanges(turns, new CallClock(turns, callEndMs), state);
  else scoreReplies(turns, state);
  const { eligible, passed, componentEligible, eventCount, events } = state;
  return {
    value: eligible ? passed / eligible : 0,
    pass: eligible > 0 && passed === eligible,
    reason: `${passed}/${eligible} ${unit} clear of ${name}`,
    data: { eligible, passed, componentEligible, eventCount, events },
  };
}

function voiceScorer(
  factory: string,
  defaultName: string,
  codes: readonly VoiceCode[],
  unit: VoiceUnit = 'replies',
) {
  return <O = unknown>(options: VoiceScorerOptions<O> = {}): Scorer<unknown, O> => {
    rejectUnknownKeys(factory, options, VOICE_OPTIONS);
    const { output, name = defaultName } = options;
    checkOptions(factory, output, name);
    return {
      name,
      version: '1',
      score: ({ output: raw }) => scoreVoice(pickOutput(raw, output), defaultName, codes, unit),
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
const INTEGRITY_CODES = ['abrupt-cutoff', 'loop', 'dropout', 'clipping', 'silent-reply'] as const;
/** Scores the share of eligible replies without a delivery defect. */
export const audioIntegrity = voiceScorer('audioIntegrity', 'audio-integrity', INTEGRITY_CODES);
/** Scores the share of eligible caller exchanges without a responsiveness defect. */
export const agentResponsiveness = voiceScorer(
  'agentResponsiveness',
  'agent-responsiveness',
  ['silent-reply'],
  'exchanges',
);
/** Scores the share of eligible caller exchanges without a responsiveness or integrity defect. */
export const voiceReliability = voiceScorer(
  'voiceReliability',
  'voice-reliability',
  INTEGRITY_CODES,
  'exchanges',
);
