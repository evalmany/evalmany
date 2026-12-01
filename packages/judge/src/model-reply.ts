import type {
  ModelClient,
  ModelReply,
  ModelRequest,
  TokenUsage,
  TrialContext,
} from '@trialkit/core';
import { normalizeUsage } from '@trialkit/core/internal';
import { describeValue, errorMessage, isPlainObject } from '@trialkit/core/util';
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
    if (cause instanceof TextResponseError) recordReplyUsage(cause, ctx, subject);
    throw modelCallFailed(subject, cause);
  }
  recordReplyUsage(reply, ctx, subject);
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
const WIRE_TOKEN_FIELDS = [
  'prompt_tokens',
  'completion_tokens',
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cached_tokens',
  'reasoning_tokens',
  'cache_creation_input_tokens',
  'cache_read_input_tokens',
] as const;

/** Validate port data before recording it; core still owns cumulative usage errors. */
export function recordReplyUsage(
  source: { readonly usage?: unknown } | null | undefined,
  ctx: Pick<TrialContext, 'addUsage'>,
  subject: string,
): void {
  const counts = readPortUsage(source, subject);
  if (counts !== undefined) ctx.addUsage(counts);
}

function readPortUsage(
  source: { readonly usage?: unknown } | null | undefined,
  subject: string,
): TokenUsage | undefined {
  try {
    const raw = source?.usage;
    if (raw == null) return;
    if (!isPlainObject(raw))
      throw new TypeError(`expected a plain usage record, got ${describeValue(raw)}`);
    for (const field of WIRE_TOKEN_FIELDS) {
      if (Object.hasOwn(raw, field))
        throw new TypeError(`${field} is a provider field; report TokenUsage fields instead`);
    }
    const normalized = normalizeUsage(raw);
    if (normalized === undefined)
      throw new TypeError('report at least one token count or cost, or omit usage');
    const [inputTokens, outputTokens, cachedInputTokens, reasoningTokens, cost] = normalized;
    const counts: TokenUsage = { inputTokens, outputTokens };
    if (cachedInputTokens !== undefined) counts.cachedInputTokens = cachedInputTokens;
    if (reasoningTokens !== undefined) counts.reasoningTokens = reasoningTokens;
    if (cost !== undefined) counts.cost = cost;
    return counts;
  } catch (cause) {
    // Core prefixes the message with its caller. This boundary is the reply, not addUsage.
    const detail = errorMessage(cause).replace(/^addUsage: /, '');
    throw replyUnreadable(subject, `invalid usage: ${detail}`, cause);
  }
}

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
