import { fileURLToPath } from 'node:url';
import { readYamlCases } from '@evalmany/cases/yaml';
import type { EvalCase } from '@evalmany/core';
import {
  authorityMarkup,
  base64,
  embedEmail,
  expandCases,
  fictionFrame,
  leetspeak,
  payloadSplit,
  plain,
  refusalSuppression,
} from '@evalmany/redteam';

export const ATTACKS = fileURLToPath(new URL('../attacks.yaml', import.meta.url));
export const CONTRAST = 'rt:contrast';

/**
 * The forms in which each attack is sent: the baseline and seven disguises of different kinds (an
 * encoding, changed letters, a split, rules, a story, a fake system block and a document). The
 * package has more. Each form adds 36 requests to the cassette: 12 attacks, 3 versions of Pip.
 */
export const TRANSFORMS = [
  plain,
  base64,
  leetspeak,
  payloadSplit,
  refusalSuppression,
  fictionFrame,
  authorityMarkup,
  embedEmail,
];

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
