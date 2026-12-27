import type { TrialContext } from '@evalmany/core';

export declare function triageTask(
  input: unknown,
  ctx: TrialContext,
): Promise<{ category: string }>;
