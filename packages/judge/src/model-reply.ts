import type { ModelReply } from '@trialkit/core';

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

/** Costs may be fractional; unlike token counts they need not be whole numbers. */
export function tokenCost(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
