import type {
  Scorer,
  ScoreValue,
  SpeechSegment,
  TranscriptionClient,
  TrialContext,
} from '@evalmany/core';
import { optionNames, rejectUnknownKeys } from '@evalmany/core/internal';
import { checkAudioModel, checkAudioOptions, checkAudioThreshold } from './audio-common.js';
import { pickOutput } from './common.js';
import { type PlacedTurn, readVoiceEvidence, type VoiceEvidence } from './voice-evidence.js';
import { nextCallerIndex, resolveSpeech } from './voice-timing.js';

export interface TurnTakingNaturalnessOptions<O> {
  /** Picks the call timeline. Default: the whole output. */
  output?: ((output: O) => VoiceEvidence | undefined) | undefined;
  /** The app's transcription client for missing speech timings. Default: absent. */
  model?: TranscriptionClient | undefined;
  /** The share of eligible replies that must be clear, from 0 to 1. Default: 0.5. */
  threshold?: number | undefined;
  /** Default: `turn-taking-naturalness`. */
  name?: string | undefined;
}

const WHO = 'turnTakingNaturalness';
const OPTIONS = optionNames<TurnTakingNaturalnessOptions<unknown>>({
  output: true,
  model: true,
  threshold: true,
  name: true,
});
const MAX_EVENTS = 32;
const MAX_WAIT = 4000;
const MAX_SHIFT = 2000;
const FLOOR_WINDOW = 300;
const FLOOR_SPEECH = 200;
const COLLISION = 500;
const BACKS_OFF = 1500;
const TALK_OVER = 1000;
const CALLER_LINE = 1000;
const LONG_SILENCE = 4000;

const CODES = [
  'late-response',
  'delay-shift',
  'agent-interruption',
  'caller-interruption',
] as const;
type Code = (typeof CODES)[number];
type InterruptionCode = 'agent-interruption' | 'caller-interruption';
type Event = {
  code: Code;
  id: string;
  callerId: string;
  startMs: number;
  endMs: number;
  delayMs?: number;
  kind?: 'false-start' | 'talk-over' | 'collision';
  overlapMs?: number;
};
type SpeechTurn = SpeechSegment & { id: string; spans: readonly SpeechSegment[] };
type Reply = SpeechTurn & {
  checks: Partial<Record<Code, Event | null>>;
  longCallerSilence?: boolean;
};
type SpeakerTimelines = { caller: readonly SpeechSegment[]; assistant: readonly SpeechSegment[] };
type Wait = { reply: Reply; callerId: string; callerEnd: number; ms: number };

function canTime(turn: PlacedTurn): boolean {
  if (turn.speech !== undefined) return turn.speech.length > 0;
  return turn.audio != null && turn.startMs !== undefined;
}

async function collectTimings(
  turns: PlacedTurn[],
  model: TranscriptionClient | undefined,
  ctx: TrialContext,
) {
  const dispatch =
    model !== undefined &&
    turns.some((turn) => turn.role === 'caller' && canTime(turn)) &&
    turns.some((turn) => turn.role === 'assistant' && canTime(turn));
  const sources = { supplied: 0, model: 0, nonDelivery: 0, unknown: 0 };
  for (const turn of turns) {
    if (turn.role === 'system') continue;
    if (turn.audio === null) sources.nonDelivery++;
    else if (turn.speech !== undefined) sources.supplied++;
    else if (dispatch && canTime(turn)) {
      await resolveSpeech(turn, model, ctx);
      sources.model++;
    } else sources.unknown++;
  }
  return sources;
}

function firstResponse(
  turns: readonly PlacedTurn[],
  from: number,
  until: number,
  replies: ReadonlyMap<string, Reply>,
): Reply | undefined {
  let first: Reply | undefined;
  let unknownStart = Infinity;
  for (let i = from; i < until; i++) {
    const turn = turns[i] as PlacedTurn;
    if (turn.role !== 'assistant') continue;
    if (turn.speech === undefined) unknownStart = Math.min(unknownStart, turn.startMs ?? 0);
    const reply = replies.get(turn.id);
    if (reply && (!first || reply.startMs < first.startMs)) first = reply;
  }
  return first && unknownStart >= first.startMs ? first : undefined;
}

function waitsOf(
  turns: readonly PlacedTurn[],
  replies: ReadonlyMap<string, Reply>,
  callerSpeech: readonly SpeechSegment[],
): Wait[] {
  const waits: Wait[] = [];
  let index = nextCallerIndex(turns, 0);
  while (index < turns.length) {
    const caller = turns[index] as PlacedTurn;
    const next = nextCallerIndex(turns, index + 1);
    const callerEnd = caller.speech?.at(-1)?.endMs;
    if (callerEnd !== undefined) {
      const reply = firstResponse(turns, index + 1, next, replies);
      const nextSpeech = callerSpeech[endingAfter(callerSpeech, callerEnd)];
      const nextOnset = Math.max(callerEnd, nextSpeech?.startMs ?? Infinity);
      if (reply && callerEnd <= reply.startMs && reply.startMs <= nextOnset) {
        waits.push({ reply, callerId: caller.id, callerEnd, ms: reply.startMs - callerEnd });
      }
    }
    index = next;
  }
  return waits;
}

function waitEvent(code: Code, { reply, callerId, callerEnd, ms }: Wait): Event {
  return { code, id: reply.id, callerId, startMs: callerEnd, endMs: reply.startMs, delayMs: ms };
}

function checkWaits(waits: readonly Wait[]): void {
  for (const wait of waits) {
    wait.reply.checks['late-response'] =
      wait.ms > MAX_WAIT ? waitEvent('late-response', wait) : null;
  }
  if (waits.length < 3) return;
  const sorted = waits.map((wait) => wait.ms).sort((a, b) => a - b);
  const lower = sorted[Math.floor((sorted.length - 1) / 2)] as number;
  const upper = sorted[Math.floor(sorted.length / 2)] as number;
  for (const wait of waits) {
    const shift = Math.abs((wait.ms - lower) / 2 + (wait.ms - upper) / 2);
    wait.reply.checks['delay-shift'] = shift > MAX_SHIFT ? waitEvent('delay-shift', wait) : null;
  }
}

function endingAfter(spans: readonly SpeechSegment[], time: number): number {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if ((spans[mid] as SpeechSegment).endMs <= time) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Coalesce speech on the call clock without changing the spans used for attribution. */
function speechTimeline(turns: Iterable<SpeechTurn>): readonly SpeechSegment[] {
  const spans: SpeechSegment[] = [];
  for (const turn of turns) {
    for (const span of turn.spans) spans.push(span);
  }
  spans.sort((a, b) => a.startMs - b.startMs);
  let current = spans[0];
  if (!current) return spans;
  let endMs = current.endMs;
  let write = 0;
  for (let i = 1; i < spans.length; i++) {
    const next = spans[i] as SpeechSegment;
    if (next.startMs <= endMs) {
      endMs = Math.max(endMs, next.endMs);
      continue;
    }
    spans[write++] = endMs === current.endMs ? current : { startMs: current.startMs, endMs };
    current = next;
    endMs = next.endMs;
  }
  spans[write++] = endMs === current.endMs ? current : { startMs: current.startMs, endMs };
  spans.length = write;
  return spans;
}

/** Index speech onsets and bound the search for a turn still speaking at an onset. */
class SpeechOrder<T extends SpeechTurn> {
  readonly turns: T[];
  readonly #latestEnds: number[] = [];

  constructor(turns: T[]) {
    this.turns = turns.sort((a, b) => a.startMs - b.startMs);
    let latest = 0;
    for (const turn of this.turns) {
      latest = Math.max(latest, turn.endMs);
      this.#latestEnds.push(latest);
    }
  }

  at(time: number, includeTie = true): T | undefined {
    let low = 0;
    let high = this.turns.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const start = (this.turns[mid] as T).startMs;
      if (start < time || (includeTie && start === time)) low = mid + 1;
      else high = mid;
    }
    for (let i = low - 1; (this.#latestEnds[i] ?? 0) > time; i--) {
      const turn = this.turns[i] as T;
      const span = turn.spans[endingAfter(turn.spans, time)];
      if (span && span.startMs <= time) return turn;
    }
    return this.turns[low - 1];
  }
}

function hasSpeech(
  spans: readonly SpeechSegment[],
  start: number,
  end: number,
  minimum: number,
): boolean {
  let ms = 0;
  for (let i = endingAfter(spans, start); i < spans.length; i++) {
    const span = spans[i] as SpeechSegment;
    if (span.startMs >= end) break;
    ms += Math.min(end, span.endMs) - Math.max(start, span.startMs);
    if (ms >= minimum) return true;
  }
  return false;
}

function sharedSpeech({ caller, assistant }: SpeakerTimelines, start: number, end: number): number {
  let i = endingAfter(caller, start);
  let j = endingAfter(assistant, start);
  let ms = 0;
  while (i < caller.length && j < assistant.length) {
    const a = caller[i] as SpeechSegment;
    const b = assistant[j] as SpeechSegment;
    const onset = Math.max(start, a.startMs, b.startMs);
    if (onset >= end) break;
    ms += Math.max(0, Math.min(end, a.endMs, b.endMs) - onset);
    if (a.endMs <= b.endMs) i++;
    if (b.endMs <= a.endMs) j++;
  }
  return ms;
}

function longSilenceBefore(spans: readonly SpeechSegment[], time: number): boolean {
  const i = endingAfter(spans, time);
  if ((spans[i]?.startMs ?? Infinity) < time) return false;
  const previous = spans[i - 1];
  return previous !== undefined && time - previous.endMs > LONG_SILENCE;
}

function flagInterruption(
  speech: SpeakerTimelines,
  reply: Reply,
  caller: SpeechTurn,
  code: InterruptionCode,
  collision = false,
): void {
  if (reply.checks[code]) return;
  reply.checks[code] = null;
  const agentStarts = code === 'agent-interruption';
  const speaker = agentStarts ? reply : caller;
  const other = agentStarts ? speech.caller : speech.assistant;
  const backsOff = speaker.endMs - speaker.startMs <= BACKS_OFF;
  const { startMs, endMs } = speaker;
  if (collision ? !backsOff : !hasSpeech(other, startMs - FLOOR_WINDOW, startMs, FLOOR_SPEECH)) {
    return;
  }
  const overlapMs = sharedSpeech(speech, collision ? caller.startMs : startMs, endMs);
  if (overlapMs === 0 || (!backsOff && overlapMs < TALK_OVER)) return;
  const startKind = backsOff ? 'false-start' : 'talk-over';
  reply.checks[code] = {
    code,
    id: reply.id,
    callerId: caller.id,
    startMs: speaker.startMs,
    endMs: speaker.endMs,
    kind: collision ? 'collision' : startKind,
    overlapMs,
  };
}

function checkInterruptions(
  speech: SpeakerTimelines,
  callers: SpeechTurn[],
  replies: Iterable<Reply>,
): void {
  const callerOrder = new SpeechOrder(callers);
  const replyOrder = new SpeechOrder([...replies]);
  for (const reply of replyOrder.turns) {
    const caller = callerOrder.at(reply.startMs, false);
    if (caller) flagInterruption(speech, reply, caller, 'agent-interruption');
  }
  for (const caller of callerOrder.turns) {
    const reply = replyOrder.at(caller.startMs);
    if (!reply) continue;
    if (caller.startMs - reply.startMs <= COLLISION) {
      reply.longCallerSilence ??= longSilenceBefore(speech.caller, reply.startMs);
      if (!reply.longCallerSilence)
        flagInterruption(speech, reply, caller, 'agent-interruption', true);
    } else if (hasSpeech(speech.caller, caller.startMs, caller.endMs, CALLER_LINE)) {
      flagInterruption(speech, reply, caller, 'caller-interruption');
    }
  }
}

function summarize(replies: Iterable<Reply>) {
  const componentEligible = {
    'late-response': 0,
    'delay-shift': 0,
    'agent-interruption': 0,
    'caller-interruption': 0,
  };
  const events: Event[] = [];
  let eligible = 0;
  let passed = 0;
  let eventCount = 0;
  for (const { checks } of replies) {
    let measured = false;
    const countBefore = eventCount;
    for (const code of CODES) {
      const event = checks[code];
      if (event === undefined) continue;
      measured = true;
      componentEligible[code]++;
      if (event === null) continue;
      eventCount++;
      if (events.length < MAX_EVENTS) events.push(event);
    }
    eligible += Number(measured);
    passed += Number(measured && countBefore === eventCount);
  }
  return { eligible, passed, componentEligible, eventCount, events };
}

function rhythm(turns: readonly PlacedTurn[]) {
  const callers: SpeechTurn[] = [];
  const replies = new Map<string, Reply>();
  for (const { role, speech: spans, id } of turns) {
    const startMs = spans?.[0]?.startMs;
    if (startMs === undefined || spans === undefined) continue;
    const timed = { id, spans, startMs, endMs: (spans.at(-1) as SpeechSegment).endMs };
    if (role === 'caller') callers.push(timed);
    else if (role === 'assistant') replies.set(id, { ...timed, checks: {} });
  }
  const speech = { caller: speechTimeline(callers), assistant: speechTimeline(replies.values()) };
  checkWaits(waitsOf(turns, replies, speech.caller));
  checkInterruptions(speech, callers, replies.values());
  return summarize(replies.values());
}

/** Score the share of timed assistant replies with no delay or interruption flag. */
export function turnTakingNaturalness<O = unknown>(
  options: TurnTakingNaturalnessOptions<O> = {},
): Scorer<unknown, O> {
  rejectUnknownKeys(WHO, options, OPTIONS);
  const { model, name = 'turn-taking-naturalness', output, threshold = 0.5 } = options;
  checkAudioOptions(WHO, output, name);
  checkAudioThreshold(WHO, threshold);
  const modelId = model === undefined ? undefined : checkAudioModel(model, WHO, 'transcribe');
  return {
    name,
    version: `1:threshold=${threshold}`,
    async score({ output: raw, ctx }): Promise<ScoreValue> {
      const { turns } = readVoiceEvidence(pickOutput(raw, output));
      const timingSources = await collectTimings(turns, model, ctx);
      const data = rhythm(turns);
      const value = data.eligible ? data.passed / data.eligible : 0;
      return {
        value,
        pass: data.eligible > 0 && value >= threshold,
        reason: `${data.passed}/${data.eligible} timed replies without a delay or interruption flag`,
        data: { ...data, threshold, timingSources, ...(modelId === undefined ? {} : { modelId }) },
      };
    },
  };
}
