import { describeValue, misuseError } from '@trialkit/core/util';
import { audioOf, MAX_BYTES, type Pcm16, recordOf } from './audio-pcm.js';

/** One recorded speaker on the call-relative millisecond clock. */
export interface VoiceTurn {
  readonly id: string;
  readonly role: 'caller' | 'assistant' | 'system';
  readonly startMs?: number;
  readonly endMs?: number;
  readonly interrupted?: boolean;
  readonly audio?: Pcm16 | Uint8Array | null;
  readonly transcript?: string;
}

/** Ordered turns from a single call. */
export interface VoiceEvidence {
  readonly turns: readonly VoiceTurn[];
  readonly callEndReason?:
    | 'completed'
    | 'caller-hangup'
    | 'assistant-hangup'
    | 'unexpected'
    | 'unknown';
}

export interface PlacedTurn {
  id: string;
  role: VoiceTurn['role'];
  startMs: number | undefined;
  endMs: number | undefined;
  clipEndMs: number | undefined;
  interrupted: boolean;
  audio: Pcm16 | null | undefined;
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

export function placedClipEnd(startMs: number, { pcm, channels, sampleRateHz }: Pcm16): number {
  const frames = pcm.byteLength / (channels * 2);
  return timeOf('clip end', startMs + Math.ceil((frames * 1000) / sampleRateHz));
}

function turnOf(raw: unknown, ids: Set<string>, budget: { remaining: number }): PlacedTurn {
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
  const startMs = entry['startMs'] === undefined ? undefined : timeOf('startMs', entry['startMs']);
  const endMs = entry['endMs'] === undefined ? undefined : timeOf('endMs', entry['endMs']);
  if (startMs !== undefined && endMs !== undefined && endMs < startMs) {
    throw misuseError('audio: endMs cannot precede startMs');
  }
  const rawAudio = entry['audio'];
  const audio = rawAudio == null ? rawAudio : audioOf(rawAudio, budget);
  const clipEndMs = startMs !== undefined && audio ? placedClipEnd(startMs, audio) : undefined;
  return { id: validId, role, startMs, endMs, clipEndMs, interrupted: interrupted === true, audio };
}

export function readVoiceEvidence(value: unknown): {
  turns: PlacedTurn[];
  callEndReason: VoiceEvidence['callEndReason'];
} {
  const { turns, callEndReason } = recordOf(value, 'VoiceEvidence');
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
    const turn = turnOf(turns[index], ids, budget);
    if (turn.startMs !== undefined) {
      if (turn.startMs < lastStart) throw misuseError('audio: turn starts must be in call order');
      lastStart = turn.startMs;
    }
    placed.push(turn);
  }
  return { turns: placed, callEndReason };
}
