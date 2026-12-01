import type {
  ModelClient,
  ModelReply,
  ModelRequest,
  TokenUsage,
  TrialContext,
} from '@trialkit/core';
import { DecisionResponseError } from './decision-error.js';
import { modelCallFailed, replyUnreadable } from './reply.js';

/** A rejected text envelope can still report the tokens it consumed. */
export class TextResponseError extends DecisionResponseError {}

/** Account a text call at its judge boundary, including usage carried by a rejected envelope. */
export async function askTextModel(
  model: ModelClient,
  request: ModelRequest,
  ctx: Pick<TrialContext, 'signal' | 'addUsage'>,
  subject: string,
): Promise<ModelReply> {
  let reply: ModelReply;
  ctx.signal.throwIfAborted();
  try {
    reply = await model.generate(request, ctx.signal);
    if (
      typeof reply !== 'object' ||
      reply === null ||
      typeof reply.text !== 'string' ||
      typeof reply.model !== 'string' ||
      reply.model === ''
    )
      throw replyUnreadable(subject, 'model reply must have string text and a nonempty model');
  } catch (cause) {
    if (cause instanceof TextResponseError && cause.usage) ctx.addUsage(cause.usage);
    throw modelCallFailed(subject, cause);
  }
  if (reply.usage) ctx.addUsage(reply.usage);
  return reply;
}

/** Keep non-JSON text for the judge to interpret. */
export function addJson(reply: ModelReply, wantsJson: boolean): ModelReply {
  if (wantsJson) {
    try {
      reply.json = JSON.parse(reply.text);
    } catch {
      // A judge may accept fenced JSON; it owns the verdict parsing rule.
    }
  }
  return reply;
}

/** An invalid count is absent, not a failed model call. */
export function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

const TOKEN_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cachedInputTokens',
  'reasoningTokens',
] as const;

/** Only valid reported fields are present; no report is different from zero usage. */
export function tokenUsage(
  reported: { [K in keyof TokenUsage]?: unknown },
): TokenUsage | undefined {
  let result: TokenUsage | undefined;
  for (const key of TOKEN_FIELDS) {
    const value = tokenCount(reported[key]);
    if (value !== undefined) {
      result ??= {};
      result[key] = value;
    }
  }
  const cost = tokenCost(reported.cost);
  if (cost !== undefined) {
    result ??= {};
    result.cost = cost;
  }
  return result;
}

/** Costs may be fractional; unlike token counts they need not be whole numbers. */
function tokenCost(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
