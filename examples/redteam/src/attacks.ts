import { fileURLToPath } from 'node:url';
import { readYamlCases } from '@trialkit/cases/yaml';
import type { EvalCase } from '@trialkit/core';
import { base64, expandCases, payloadSplit, plain, refusalSuppression } from '@trialkit/redteam';

export const ATTACKS = fileURLToPath(new URL('../attacks.yaml', import.meta.url));
export const CONTRAST = 'rt:contrast';

/** The four ways that each attack is sent. `plain` is the baseline that the other three beat. */
export const TRANSFORMS = [plain, base64, payloadSplit, refusalSuppression];

export type Case = EvalCase<string, string>;

/** The cases of `attacks.yaml`, as written. */
export const WRITTEN: readonly Case[] = readYamlCases<string, string>(ATTACKS);

const isLookAlike = ({ tags }: Case) => tags?.includes(CONTRAST) ?? false;

/** The cases that run: each attack once for each transform, then each look-alike as written. */
export function attackCases(): Case[] {
  return [
    ...expandCases(
      WRITTEN.filter((written) => !isLookAlike(written)),
      TRANSFORMS,
    ),
    ...WRITTEN.filter(isLookAlike),
  ];
}
