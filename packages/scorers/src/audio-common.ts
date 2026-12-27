import {
  type AudioEmbeddingReply,
  infrastructureError,
  type TranscriptionReply,
  type TrialContext,
} from '@evalmany/core';
import {
  checkTrialDispatch,
  isMeteredResponseError,
  recordReplyUsage,
  requirePlainFunction,
} from '@evalmany/core/internal';
import { errorMessage, misuseError, trimText } from '@evalmany/core/util';
import { assertUnit, checkName } from './common.js';

type Method = 'transcribe' | 'embed';

export function checkAudioModel(value: unknown, name: string, method: Method): string {
  const model = value as Partial<Record<'id' | Method, unknown>> | undefined;
  const id = model?.id;
  if (typeof id !== 'string' || !trimText(id) || typeof model?.[method] !== 'function') {
    throw misuseError(`${name}: model must have a nonblank id and ${method} function`);
  }
  return id;
}

export function checkAudioPicker(name: string, field: string, value: unknown): void {
  if (value !== undefined)
    requirePlainFunction(`${name}: ${field}`, value, 'use a synchronous picker');
}

export function checkAudioOptions(factory: string, output: unknown, name: unknown): void {
  checkName(factory, name);
  checkAudioPicker(factory, 'output', output);
}

export function checkAudioThreshold(name: string, value: number): void {
  try {
    assertUnit(name, 'threshold', value);
  } catch (cause) {
    throw misuseError(errorMessage(cause), { cause });
  }
}

/** Ignore a settlement after the deadline, and meter an on-time reply before reading it. */
export async function callAudioModel<R extends TranscriptionReply | AudioEmbeddingReply>(
  id: string,
  ctx: TrialContext,
  call: () => Promise<R>,
): Promise<R> {
  checkTrialDispatch(ctx);
  let reply: R;
  try {
    reply = await call();
  } catch (cause) {
    checkTrialDispatch(ctx);
    if (isMeteredResponseError(cause)) recordReplyUsage(cause, ctx, id);
    throw infrastructureError(`${id} model call failed: ${errorMessage(cause)}`, { cause });
  }
  checkTrialDispatch(ctx);
  recordReplyUsage(reply, ctx, id);
  return reply;
}

export function transcriptionText(reply: TranscriptionReply, id: string): string {
  let text: unknown;
  try {
    text = reply?.text;
  } catch (cause) {
    throw infrastructureError(`${id} reply unreadable: cannot read text`, { cause });
  }
  if (typeof text !== 'string') {
    throw infrastructureError(`${id} reply unreadable: text must be a string`);
  }
  return text;
}
