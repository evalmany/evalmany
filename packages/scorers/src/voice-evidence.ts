import type { Pcm16, SpeechSegment } from '@evalmany/core';
import { pcmDurationMs, speechSegmentsOf } from '@evalmany/core/internal';
import { describeValue, misuseError } from '@evalmany/core/util';
import { audioOf, MAX_BYTES, recordOf } from './audio-pcm.js';

/** Optional recording and speech times on the call clock. */
export interface TimedAudioReply {
  readonly startMs?: number;
  readonly audio?: Pcm16 | Uint8Array | null;
  readonly speechSegments?: readonly SpeechSegment[];
}

/** One recorded speaker on the call-relative millisecond clock. */
export interface VoiceTurn extends TimedAudioReply {
  readonly id: string;
  readonly role: 'caller' | 'assistant' | 'system';
  readonly endMs?: number;
  readonly interrupted?: boolean;
  readonly transcript?: string;
}

/** Ordered turns from a single call. */
export interface VoiceEvidence {
  readonly turns: readonly VoiceTurn[];
  readonly callEndMs?: number;
  readonly callEndReason?:
    | 'completed'
    | 'caller-hangup'
    | 'assistant-hangup'
    | 'unexpected'
    | 'unknown';
}

export interface PlacedAudio {
  startMs: number | undefined;
  clipEndMs: number | undefined;
  audio: Pcm16 | null | undefined;
  speech: readonly SpeechSegment[] | undefined;
}

export interface PlacedTurn extends PlacedAudio {
  id: string;
  role: VoiceTurn['role'];
  endMs: number | undefined;
  interrupted: boolean;
  repromptKey: string | undefined;
}

export interface VoiceTimeline {
  turns: PlacedTurn[];
  callEndMs: number | undefined;
  callEndReason: VoiceEvidence['callEndReason'];
}

export function idOf(id: unknown, seen: Set<string>): string {
  if (
    typeof id !== 'string' ||
    id.length < 1 ||
    id.length > 64 ||
    /[^!-~]/.test(id) ||
    seen.has(id)
  ) {
    throw misuseError(
      'audio: evidence ids must be unique and contain 1 to 64 printable ASCII characters without spaces',
    );
  }
  seen.add(id);
  return id;
}

export function timeOf(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw misuseError(
      `audio: ${field} must be a non-negative safe integer in milliseconds, got ${describeValue(value)}`,
    );
  }
  return value;
}

export function readPlacedAudio(
  entry: Record<string, unknown>,
  budget: { remaining: number },
): PlacedAudio {
  const { startMs: rawStart, audio: rawAudio, speechSegments } = entry;
  const startMs = rawStart === undefined ? undefined : timeOf('startMs', rawStart);
  const audio = rawAudio == null ? rawAudio : audioOf(rawAudio, budget);
  const clipEndMs =
    startMs !== undefined && audio ? timeOf('clip end', startMs + pcmDurationMs(audio)) : undefined;
  let speech: PlacedAudio['speech'];
  if (speechSegments !== undefined) {
    speech = speechSegmentsOf(
      speechSegments,
      clipEndMs === undefined ? 0 : (startMs ?? 0),
      clipEndMs ?? Number.MAX_SAFE_INTEGER,
      (detail) => misuseError(`audio: speechSegments: ${detail}`),
    );
  } else if (audio === null) {
    speech = [];
  }
  if (audio === null && speech?.length) {
    throw misuseError('audio: no delivery cannot have speechSegments');
  }
  return { audio, startMs, clipEndMs, speech };
}

function repromptKey(text: string | undefined): string | undefined {
  if (text === undefined || text.length > 1024) return;
  return (
    text
      .replace(/[ \t\n\r\f\v]+/g, ' ')
      .replace(/^ | $/g, '')
      .replace(/[A-Z]/g, (letter) => letter.toLowerCase()) || undefined
  );
}

function turnOf(
  raw: unknown,
  ids: Set<string>,
  budget: { remaining: number },
  checkReprompts: boolean,
): PlacedTurn {
  const entry = recordOf(raw, 'turn');
  const { id, role, interrupted, transcript } = entry;
  const validId = idOf(id, ids);
  if (role !== 'caller' && role !== 'assistant' && role !== 'system') {
    throw misuseError(
      `audio: use caller, assistant or system for role, got ${describeValue(role)}`,
    );
  }
  if (interrupted !== undefined && typeof interrupted !== 'boolean') {
    throw misuseError(`audio: interrupted must be a boolean, got ${describeValue(interrupted)}`);
  }
  if (transcript !== undefined && typeof transcript !== 'string') {
    throw misuseError('audio: transcript must be a string when supplied');
  }
  const placed = readPlacedAudio(entry, budget);
  const { startMs, speech } = placed;
  const endMs = entry['endMs'] === undefined ? undefined : timeOf('endMs', entry['endMs']);
  if (startMs !== undefined && endMs !== undefined && endMs < startMs) {
    throw misuseError('audio: endMs cannot precede startMs');
  }
  if (role === 'system' && speech?.length) {
    throw misuseError('audio: a system turn cannot have speechSegments');
  }
  return {
    id: validId,
    role,
    ...placed,
    endMs,
    interrupted: interrupted === true,
    repromptKey: checkReprompts && role === 'caller' ? repromptKey(transcript) : undefined,
  };
}

export function readVoiceEvidence(value: unknown, checkReprompts = false): VoiceTimeline {
  const { turns, callEndReason, callEndMs } = recordOf(value, 'VoiceEvidence');
  const endMs = callEndMs === undefined ? undefined : timeOf('callEndMs', callEndMs);
  if (!Array.isArray(turns)) {
    throw misuseError('audio: turns must be an array of at most 1000 entries');
  }
  const count = turns.length;
  if (!Number.isSafeInteger(count) || count < 0 || count > 1000) {
    throw misuseError('audio: turns must be an array of at most 1000 entries');
  }
  if (
    callEndReason !== undefined &&
    callEndReason !== 'completed' &&
    callEndReason !== 'caller-hangup' &&
    callEndReason !== 'assistant-hangup' &&
    callEndReason !== 'unexpected' &&
    callEndReason !== 'unknown'
  ) {
    throw misuseError(
      `audio: use a call end reason from VoiceEvidence, got ${describeValue(callEndReason)}`,
    );
  }
  const budget = { remaining: MAX_BYTES };
  const ids = new Set<string>();
  const placed: PlacedTurn[] = [];
  let lastStart = 0;
  for (let index = 0; index < count; index++) {
    if (!Object.hasOwn(turns, index)) throw misuseError('audio: turns cannot have missing entries');
    const turn = turnOf(turns[index], ids, budget, checkReprompts);
    if (turn.startMs !== undefined) {
      if (turn.startMs < lastStart) throw misuseError('audio: turn starts must be in call order');
      lastStart = turn.startMs;
    }
    placed.push(turn);
  }
  return { turns: placed, callEndMs: endMs, callEndReason };
}

interface Hold {
  start: number;
  end: number;
  before: number;
}

/** Union of placed holds, with prefix durations for arbitrary clock intervals. */
export class CallClock {
  readonly endMs: number | undefined;
  readonly #holds: Hold[] = [];

  constructor(turns: readonly PlacedTurn[], callEndMs: number | undefined) {
    let lastTick = -1;
    for (const { role, startMs, endMs, clipEndMs, speech } of turns) {
      lastTick = Math.max(
        lastTick,
        startMs ?? -1,
        endMs ?? -1,
        clipEndMs ?? -1,
        speech?.at(-1)?.endMs ?? -1,
      );
      if (role !== 'system' || startMs === undefined || endMs === undefined) continue;
      const previous = this.#holds.at(-1);
      if (previous === undefined) this.#holds.push({ start: startMs, end: endMs, before: 0 });
      else if (startMs <= previous.end) previous.end = Math.max(previous.end, endMs);
      else {
        const before = previous.before + (previous.end - previous.start);
        this.#holds.push({ start: startMs, end: endMs, before });
      }
    }
    this.endMs = callEndMs ?? (lastTick >= 0 ? lastTick : undefined);
  }

  idleMs(start: number, end: number): number {
    return end - start - (this.#heldThrough(end) - this.#heldThrough(start));
  }

  #heldThrough(at: number): number {
    let low = 0;
    let high = this.#holds.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((this.#holds[mid]?.start ?? Infinity) <= at) low = mid + 1;
      else high = mid;
    }
    const hold = this.#holds[low - 1];
    return hold === undefined ? 0 : hold.before + (Math.min(at, hold.end) - hold.start);
  }
}
