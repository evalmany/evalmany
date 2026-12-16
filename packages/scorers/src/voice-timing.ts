import {
  infrastructureError,
  type TranscriptionClient,
  type TranscriptionReply,
  type TrialContext,
} from '@trialkit/core';
import {
  checkTrialDispatch,
  isMeteredResponseError,
  recordReplyUsage,
  speechSegmentsOf,
} from '@trialkit/core/internal';
import { describeValue, errorMessage, misuseError, trimText } from '@trialkit/core/util';
import type { PlacedAudio, PlacedTurn } from './voice-evidence.js';

export function checkSpeechModel(model: TranscriptionClient | undefined, who: string): void {
  if (
    model !== undefined &&
    (typeof model?.id !== 'string' || !trimText(model.id) || typeof model.transcribe !== 'function')
  ) {
    throw misuseError(
      `${who}: model must have a nonblank id and transcribe function, got ${describeValue(model)}`,
    );
  }
}

/** Resolve only unknown timings for a placed clip. All input validation precedes this call. */
export async function resolveSpeech(
  turn: PlacedAudio,
  model: TranscriptionClient,
  ctx: TrialContext,
): Promise<void> {
  const { audio, startMs, clipEndMs, speech } = turn;
  if (speech !== undefined || !audio || startMs === undefined || clipEndMs === undefined) return;
  const subject = model.id;
  checkTrialDispatch(ctx);
  let reply: TranscriptionReply;
  try {
    reply = await model.transcribe(audio, ctx.signal);
  } catch (cause) {
    checkTrialDispatch(ctx);
    if (isMeteredResponseError(cause)) recordReplyUsage(cause, ctx, subject);
    throw infrastructureError(`${subject} model call failed: ${errorMessage(cause)}`, { cause });
  }
  checkTrialDispatch(ctx);
  recordReplyUsage(reply, ctx, subject);
  let segments: TranscriptionReply['segments'];
  try {
    if (typeof reply?.text !== 'string') throw new TypeError('text must be a string');
    segments = reply.segments;
  } catch (cause) {
    throw infrastructureError(`${subject} reply unreadable: ${errorMessage(cause)}`, { cause });
  }
  const relative = speechSegmentsOf(segments, 0, clipEndMs - startMs, (detail) =>
    infrastructureError(`${subject} reply unreadable: ${detail}`),
  );
  turn.speech =
    startMs === 0
      ? relative
      : relative.map((span) => ({
          startMs: startMs + span.startMs,
          endMs: startMs + span.endMs,
        }));
}

export function nextCallerIndex(turns: readonly PlacedTurn[], from: number): number {
  let index = from;
  while (index < turns.length && turns[index]?.role !== 'caller') index++;
  return index;
}

export async function resolveExchangeSpeech(
  turns: readonly PlacedTurn[],
  callEndMs: number | undefined,
  model: TranscriptionClient,
  ctx: TrialContext,
): Promise<void> {
  let index = nextCallerIndex(turns, 0);
  while (index < turns.length) {
    const caller = turns[index] as PlacedTurn;
    const next = nextCallerIndex(turns, index + 1);
    const following = turns[next];
    const until = (following === undefined ? callEndMs : following.startMs) ?? Infinity;
    await resolveSpeech(caller, model, ctx);
    const from = caller.speech?.at(-1)?.endMs ?? 0;
    for (let replyIndex = index + 1; replyIndex < next; replyIndex++) {
      const reply = turns[replyIndex] as PlacedTurn;
      if (reply.role === 'assistant' && clipCanOverlap(reply, from, until)) {
        await resolveSpeech(reply, model, ctx);
      }
    }
    index = next;
  }
}

export type ReplySpeech = number | 'silent' | 'unknown' | 'outside';

function clipCanOverlap({ startMs, clipEndMs }: PlacedAudio, from: number, until: number): boolean {
  return clipEndMs === undefined || (from < until && clipEndMs > from && (startMs ?? 0) < until);
}

/** Measure speech inside the exchange without discarding known silence. */
export function replySpeech(
  turn: PlacedAudio,
  from: number,
  until: number,
  nextCallerStart: number | undefined,
): ReplySpeech {
  const { audio, clipEndMs, speech } = turn;
  if (audio === null || speech?.length === 0) return 'silent';
  if (!clipCanOverlap(turn, from, until)) return 'outside';
  if (speech === undefined) return 'unknown';
  if (until <= from) return 'outside';
  for (const span of speech) {
    if (span.startMs >= until) break;
    if (span.endMs > from) return Math.max(span.startMs, from);
  }
  if (clipEndMs === undefined) return 'outside';
  return clipEndMs > (nextCallerStart ?? Infinity) ? 'outside' : 'silent';
}
