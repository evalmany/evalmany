import type { Pcm16, Scorer, ScoreValue, TranscriptionClient } from '@trialkit/core';
import { optionNames, rejectUnknownKeys } from '@trialkit/core/internal';
import { describeValue, misuseError } from '@trialkit/core/util';
import { checkAudioModel, checkAudioOptions } from './audio-common.js';
import { audioOf, digitallySilent, MAX_BYTES, recordOf, viewOf } from './audio-pcm.js';
import { pickOutput } from './common.js';
import {
  CallClock,
  idOf,
  type PlacedAudio,
  type PlacedTurn,
  readPlacedAudio,
  readVoiceEvidence,
  type TimedAudioReply,
  timeOf,
  type VoiceEvidence,
  type VoiceTimeline,
} from './voice-evidence.js';
import {
  activeTail,
  dropoutRange,
  type FrameRange,
  firstActiveFrame,
  frameCount,
  heldToneRange,
  loopRange,
} from './voice-signal.js';
import {
  nextCallerIndex,
  type ReplySpeech,
  replySpeech,
  resolveExchangeSpeech,
  resolveSpeech,
} from './voice-timing.js';

export type { Pcm16, Scorer, SpeechSegment } from '@trialkit/core';
export { parseWav } from './audio-pcm.js';
export {
  type SpeechIntelligibilityOptions,
  speechIntelligibility,
} from './speech-intelligibility.js';
export {
  type TurnTakingNaturalnessOptions,
  turnTakingNaturalness,
} from './turn-taking-naturalness.js';
export { type VoiceConsistencyOptions, voiceConsistency } from './voice-consistency.js';
export type { TimedAudioReply, VoiceEvidence, VoiceTurn } from './voice-evidence.js';

/** An assistant clip selected for a clipping check. Byte arrays alone are WAV containers. */
export interface AudioReply {
  readonly id: string;
  readonly audio: Pcm16 | Uint8Array;
}

/** A caller speech endpoint and an assistant reply on the same millisecond clock. */
export interface VoiceExchange {
  readonly id: string;
  readonly callerSpeechEndMs: number;
  readonly reply: TimedAudioReply;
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
  /** Longest wait, in ms, from caller speech end to assistant speech. Default: 1000. */
  maxLatencyMs?: number | undefined;
  /** Measures timing for clips without supplied speech segments. Default: no model. */
  model?: TranscriptionClient | undefined;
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
  model: true,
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

function visitAudio(
  evidence: unknown,
  visit: (entry: Record<string, unknown>, id: string, budget: { remaining: number }) => void,
): number {
  if (!Array.isArray(evidence))
    throw misuseError('audio: evidence must contain 1 to 1000 observations');
  const eligible = evidence.length;
  if (!Number.isSafeInteger(eligible) || eligible < 1 || eligible > 1000) {
    throw misuseError('audio: evidence must contain 1 to 1000 observations');
  }
  const budget = { remaining: MAX_BYTES };
  const ids = new Set<string>();
  for (let index = 0; index < eligible; index++) {
    if (!Object.hasOwn(evidence, index))
      throw misuseError('audio: evidence must not have missing observations');
    const entry = recordOf(evidence[index], 'observation');
    const id = idOf(entry['id'], ids);
    visit(entry, id, budget);
  }
  return eligible;
}

function scoreAudio(
  evidence: unknown,
  limit: { minRunFrames: number },
  reasonSuffix: string,
  observe: Observe,
): ScoreValue {
  const events: AudioEvent[] = [];
  let eventCount = 0;
  let passed = 0;
  const eligible = visitAudio(evidence, (entry, id, budget) => {
    const count = observe(entry, id, budget, events);
    if (count === 0) passed++;
    eventCount += count;
  });
  return audioResult({ eligible, passed, eventCount, events }, limit, reasonSuffix);
}

function audioResult(
  counts: { eligible: number; passed: number; eventCount: number; events: AudioEvent[] },
  limit: { minRunFrames: number } | { maxLatencyMs: number },
  reasonSuffix: string,
): ScoreValue {
  const { eligible, passed } = counts;
  return {
    value: eligible === 0 ? 0 : passed / eligible,
    pass: eligible > 0 && passed === eligible,
    reason: `${passed}/${eligible} ${reasonSuffix}`,
    data: { ...limit, ...counts },
  };
}

/** Fails an assistant reply with a consecutive run at either PCM16 rail. */
export function audioClipping<O = unknown>(
  options: AudioClippingOptions<O> = {},
): Scorer<unknown, O> {
  rejectUnknownKeys('audioClipping', options, CLIPPING_OPTIONS);
  const { name = 'audio-clipping', output, minRunFrames = DEFAULT_MIN_RUN_FRAMES } = options;
  checkAudioOptions('audioClipping', output, name);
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

/** Fails a late or known silent assistant reply using its speech times. */
export function responseLatency<O = unknown>(
  options: ResponseLatencyOptions<O> = {},
): Scorer<unknown, O> {
  rejectUnknownKeys('responseLatency', options, LATENCY_OPTIONS);
  const { name = 'response-latency', output, maxLatencyMs = 1000, model } = options;
  checkAudioOptions('responseLatency', output, name);
  if (model !== undefined) checkAudioModel(model, 'responseLatency', 'transcribe');
  const limit = limitOf(name, 'maxLatencyMs', maxLatencyMs, 0, Number.MAX_SAFE_INTEGER);
  return {
    name,
    version: `1:maxLatencyMs=${limit}`,
    async score({ output: raw, ctx }) {
      const exchanges: LatencyExchange[] = [];
      visitAudio(pickOutput(raw, output), (entry, id, budget) => {
        exchanges.push({
          id,
          callerEnd: timeOf('callerSpeechEndMs', entry['callerSpeechEndMs']),
          reply: readPlacedAudio(recordOf(entry['reply'], 'reply'), budget),
        });
      });
      if (model !== undefined) {
        for (const { reply } of exchanges) await resolveSpeech(reply, model, ctx);
      }
      return scoreLatency(exchanges, limit);
    },
  };
}

interface LatencyExchange {
  id: string;
  callerEnd: number;
  reply: PlacedAudio;
}

function scoreLatency(exchanges: readonly LatencyExchange[], maxLatencyMs: number): ScoreValue {
  const events: AudioEvent[] = [];
  let eligible = 0;
  let passed = 0;
  for (const { id, callerEnd, reply } of exchanges) {
    if (reply.speech === undefined) continue;
    eligible++;
    const onset = reply.speech[0]?.startMs;
    if (onset === undefined) {
      recordLatencySilence(id, reply, events);
      continue;
    }
    const latencyMs = onset - callerEnd;
    if (latencyMs <= maxLatencyMs) {
      passed++;
      continue;
    }
    if (events.length >= MAX_EVENTS) continue;
    events.push({ code: 'late-response', id, startMs: callerEnd, endMs: onset, latencyMs });
  }
  return audioResult(
    { eligible, passed, eventCount: eligible - passed, events },
    { maxLatencyMs },
    'exchanges within latency limit and not silent',
  );
}

function recordLatencySilence(id: string, reply: PlacedAudio, events: AudioEvent[]): void {
  if (events.length >= MAX_EVENTS) return;
  const event: AudioEvent = { code: 'silent-reply', id };
  if (reply.startMs !== undefined) event.startMs = reply.startMs;
  if (reply.clipEndMs !== undefined) event.endMs = reply.clipEndMs;
  events.push(event);
}

/** Options of the timeline scorers (`deadStream`, `audioIntegrity`, `voiceReliability`, ...). */
export interface VoiceScorerOptions<O> {
  /** Picks the `VoiceEvidence` timeline from the task output. Default: the whole output. */
  output?: ((output: O) => VoiceEvidence) | undefined;
  /** Scorer name. Default: the kebab-case name of the scorer, such as `dead-stream`. */
  name?: string | undefined;
}

/** Options of `agentResponsiveness` and `voiceReliability`. */
export interface VoiceTimingScorerOptions<O> extends VoiceScorerOptions<O> {
  /** Measures timing for clips without supplied speech segments. Default: no model. */
  model?: TranscriptionClient | undefined;
}

const VOICE_OPTIONS = optionNames<VoiceScorerOptions<unknown>>({ output: true, name: true });
const TIMING_OPTIONS = optionNames<VoiceTimingScorerOptions<unknown>>({
  output: true,
  name: true,
  model: true,
});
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

function bargeInOrResumption(next: PlacedTurn | undefined, clipEndMs: number): boolean {
  if (next?.startMs === undefined) return false;
  const gap = next.startMs - clipEndMs;
  if (next.role === 'caller') return gap <= 0;
  const clip = next.audio;
  if (!clip || gap > 500) return false;
  const onset = firstActiveFrame(clip);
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
  cutoff: boolean | undefined,
): SignalFinding | undefined {
  switch (code) {
    case 'dead-stream':
      return digitallySilent(clip) ? { range: [0, frameCount(clip)] } : undefined;
    case 'dropout':
      return ranged(dropoutRange(clip));
    case 'held-tone':
      return heldToneRange(clip);
    case 'abrupt-cutoff':
      return cutoff ? ranged(activeTail(clip)) : undefined;
    case 'loop':
      return ranged(loopRange(clip));
  }
}

function recordSilentReply(turn: PlacedTurn, events: AudioEvent[]): number {
  if (events.length >= MAX_EVENTS) return 1;
  const clip = turn.audio;
  if (clip) {
    events.push({
      code: 'silent-reply',
      id: turn.id,
      startFrame: 0,
      endFrame: frameCount(clip),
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
  silent: boolean | undefined,
  cutoff: boolean | undefined,
  events: AudioEvent[],
): number | undefined {
  const clip = turn.audio;
  if (code === 'silent-reply') {
    if (silent === undefined) return;
    return silent ? recordSilentReply(turn, events) : 0;
  }
  if (!clip) return;
  if (code === 'clipping') return clipping(clip, turn.id, DEFAULT_MIN_RUN_FRAMES, events);
  if (code === 'abrupt-cutoff' && cutoff === undefined) return;
  const found = findVoiceSignal(code, clip, cutoff);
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
  checkIntegrity: boolean;
  checkCutoff: boolean;
  events: AudioEvent[];
  componentEligible: Record<string, number>;
  measured: Set<VoiceCode | ExchangeCode>;
  eligible: number;
  passed: number;
  eventCount: number;
}

function silentSignal(turn: PlacedTurn): boolean | undefined {
  const clip = turn.audio;
  if (clip) return digitallySilent(clip);
  return clip === null ? true : undefined;
}

function scoreReply(
  turn: PlacedTurn,
  next: PlacedTurn | undefined,
  state: VoiceScoreState,
  silent: boolean | undefined,
): number | undefined {
  const cutoff =
    state.checkCutoff && turn.audio ? cutoffMayBeUnexpected(turn, next, state.ending) : undefined;
  let count: number | undefined;
  for (const code of state.codes) {
    const observed = observeVoice(code, turn, silent, cutoff, state.events);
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

function observeWait(
  callerId: string,
  startMs: number | undefined,
  endMs: number | undefined,
  clock: CallClock,
  events: AudioEvent[],
): number | undefined {
  if (startMs === undefined || endMs === undefined || endMs < startMs) return;
  if (clock.idleMs(startMs, endMs) <= 1000) return 0;
  if (events.length < MAX_EVENTS)
    events.push({ code: 'missing-answer', id: callerId, startMs, endMs });
  return 1;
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

function scoreTimedReply(
  turn: PlacedTurn,
  next: PlacedTurn | undefined,
  timing: Exclude<ReplySpeech, 'outside'>,
  state: VoiceScoreState,
): number | undefined {
  const known = timing !== 'unknown';
  let silent = known ? timing === 'silent' : undefined;
  if (state.checkIntegrity && silent !== true && silentSignal(turn)) silent = true;
  const defects = scoreReply(turn, next, state, silent);
  return known ? (defects ?? 0) : defects || undefined;
}

function observeReplies(
  turns: readonly PlacedTurn[],
  firstReply: number,
  nextCaller: number,
  callerEnd: number | undefined,
  until: number | undefined,
  state: VoiceScoreState,
) {
  const from = callerEnd ?? 0;
  const end = until ?? Infinity;
  const nextCallerStart = turns[nextCaller]?.startMs;
  let stop = end;
  let unknown = Infinity;
  let replies: number | undefined;
  for (let index = nextSpeaker(turns, firstReply); index < nextCaller; ) {
    const turn = turns[index] as PlacedTurn;
    index = nextSpeaker(turns, index + 1);
    const timing = replySpeech(turn, from, end, nextCallerStart);
    if (timing === 'outside') continue;
    if (timing === 'unknown') unknown = Math.min(unknown, turn.startMs ?? 0);
    else if (typeof timing === 'number') stop = Math.min(stop, timing);
    const defects = scoreTimedReply(turn, turns[index], timing, state);
    if (defects !== undefined) replies = (replies ?? 0) + defects;
  }
  return { replies, stop: stop !== Infinity && unknown >= stop ? stop : undefined };
}

function scoreExchange(
  turns: readonly PlacedTurn[],
  from: number,
  nextCaller: number,
  clock: CallClock,
  state: VoiceScoreState,
): void {
  const caller = turns[from] as PlacedTurn;
  const next = turns[nextCaller];
  const until = next === undefined ? clock.endMs : next.startMs;
  const callerEnd = caller.speech?.at(-1)?.endMs;
  const firstEvent = state.events.length;
  const { replies, stop } = observeReplies(turns, from + 1, nextCaller, callerEnd, until, state);
  labelReplyEvents(state.events, firstEvent, caller.id);
  const missing = observeWait(caller.id, callerEnd, stop, clock, state.events);
  const count = observeExchange(caller, next, missing, replies, state);
  if (count !== undefined) finishUnit(state, count);
  else state.measured.clear();
}

function scoreExchanges(
  turns: readonly PlacedTurn[],
  clock: CallClock,
  state: VoiceScoreState,
): void {
  let index = nextCallerIndex(turns, 0);
  while (index < turns.length) {
    const end = nextCallerIndex(turns, index + 1);
    scoreExchange(turns, index, end, clock, state);
    index = end;
  }
}

function scoreReplies(turns: readonly PlacedTurn[], state: VoiceScoreState): void {
  const checkSilence = state.codes.includes('silent-reply');
  let index = nextSpeaker(turns, 0);
  for (let turn = turns[index]; turn !== undefined; turn = turns[index]) {
    index = nextSpeaker(turns, index + 1);
    if (turn.role !== 'assistant') continue;
    const count = scoreReply(
      turn,
      turns[index],
      state,
      checkSilence ? silentSignal(turn) : undefined,
    );
    if (count !== undefined) finishUnit(state, count);
  }
}

function scoreVoice(
  { turns, callEndReason }: VoiceTimeline,
  name: string,
  codes: readonly VoiceCode[],
  clock?: CallClock,
): ScoreValue {
  const exchanges = clock !== undefined;
  const state: VoiceScoreState = {
    codes,
    ending: callEndReason ?? 'unknown',
    checkIntegrity: exchanges && codes.includes('clipping'),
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
  if (clock !== undefined) scoreExchanges(turns, clock, state);
  else scoreReplies(turns, state);
  const { eligible, passed, componentEligible, eventCount, events } = state;
  return {
    value: eligible ? passed / eligible : 0,
    pass: eligible > 0 && passed === eligible,
    reason: `${passed}/${eligible} ${exchanges ? 'exchanges' : 'replies'} clear of ${name}`,
    data: { eligible, passed, componentEligible, eventCount, events },
  };
}

function voiceScorer(factory: string, defaultName: string, codes: readonly VoiceCode[]) {
  return <O = unknown>(options: VoiceScorerOptions<O> = {}): Scorer<unknown, O> => {
    try {
      rejectUnknownKeys(factory, options, VOICE_OPTIONS);
    } catch (cause) {
      if (!(cause instanceof TypeError)) throw cause;
      throw misuseError(cause.message, { cause });
    }
    const { output, name = defaultName } = options;
    checkAudioOptions(factory, output, name);
    return {
      name,
      version: '1',
      score: ({ output: raw }) =>
        scoreVoice(readVoiceEvidence(pickOutput(raw, output)), defaultName, codes),
    };
  };
}

function voiceExchangeScorer(factory: string, defaultName: string, codes: readonly VoiceCode[]) {
  return <O = unknown>(options: VoiceTimingScorerOptions<O> = {}): Scorer<unknown, O> => {
    rejectUnknownKeys(factory, options, TIMING_OPTIONS);
    const { output, name = defaultName, model } = options;
    checkAudioOptions(factory, output, name);
    if (model !== undefined) checkAudioModel(model, factory, 'transcribe');
    return {
      name,
      version: '1',
      async score({ output: raw, ctx }) {
        const timeline = readVoiceEvidence(pickOutput(raw, output), true);
        const clock = new CallClock(timeline.turns, timeline.callEndMs);
        if (model !== undefined)
          await resolveExchangeSpeech(timeline.turns, clock.endMs, model, ctx);
        return scoreVoice(timeline, defaultName, codes, clock);
      },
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
/** Scores local delivery defects, without a model or speech timing. */
export const audioIntegrity = voiceScorer('audioIntegrity', 'audio-integrity', INTEGRITY_CODES);
/** Scores the share of eligible caller exchanges without a responsiveness defect. */
export const agentResponsiveness = voiceExchangeScorer(
  'agentResponsiveness',
  'agent-responsiveness',
  ['silent-reply'],
);
/** Scores the share of eligible caller exchanges without a responsiveness or integrity defect. */
export const voiceReliability = voiceExchangeScorer(
  'voiceReliability',
  'voice-reliability',
  INTEGRITY_CODES,
);
