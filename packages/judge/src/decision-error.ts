import { infrastructureError, type TokenUsage } from '@trialkit/core';
import { errorMessage } from '@trialkit/core/util';

/** A provider response that could not be mapped, but still reported token usage. */
export class DecisionResponseError extends Error {
  readonly usage: TokenUsage | undefined;

  constructor(cause: unknown, usage: TokenUsage | undefined) {
    super(errorMessage(cause), { cause: infrastructureError(errorMessage(cause), { cause }) });
    this.usage = usage;
    this.name = 'InfrastructureError';
  }
}
