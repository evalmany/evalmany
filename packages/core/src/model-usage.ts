import { infrastructureError } from './errors.js';
import { isPlainObject } from './json.js';
import { describeValue, errorMessage } from './text.js';
import type { TokenUsage, TrialContext } from './types.js';
import { projectUsage } from './usage.js';

const METERED_RESPONSE = Symbol.for('trialkit:metered-response-error');

/** A rejected provider response can still report the usage it consumed. */
export class MeteredResponseError extends Error {
  readonly usage: TokenUsage | undefined;

  constructor(cause: unknown, usage: TokenUsage | undefined) {
    const message = errorMessage(cause);
    super(message, { cause: infrastructureError(message, { cause }) });
    Object.defineProperty(this, METERED_RESPONSE, { value: true });
    this.usage = usage;
    this.name = 'InfrastructureError';
  }
}

/** Recognize metered rejections from either build without reading an unbranded error. */
export function isMeteredResponseError(value: unknown): value is { readonly usage?: unknown } {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return Object.getOwnPropertyDescriptor(value, METERED_RESPONSE)?.value === true;
  } catch {
    return false;
  }
}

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

export function readPortUsage(
  source: { readonly usage?: unknown } | null | undefined,
  subject: string,
  diagnostic: 'detail' | 'cause' = 'detail',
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
    const checked = projectUsage(raw);
    if (checked === undefined)
      throw new TypeError('report at least one token count or cost, or omit usage');
    return checked;
  } catch (cause) {
    const detail =
      diagnostic === 'cause' ? '' : `: ${errorMessage(cause).replace(/^addUsage: /, '')}`;
    throw infrastructureError(`${subject} reply unreadable: invalid usage${detail}`, { cause });
  }
}
