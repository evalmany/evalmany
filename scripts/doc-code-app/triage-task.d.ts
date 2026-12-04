import type { TrialContext } from '@trialkit/core';

export declare function triageTask(
  input: unknown,
  ctx: TrialContext,
): Promise<{ category: string }>;
