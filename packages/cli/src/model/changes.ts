import { canonicalJson } from '@trialkit/core/util';
import type { RunPolicy } from '../read/types.js';
import { label } from '../util.js';
import type { LabelChange, PolicyChange } from './types.js';
import { apart, labelValue } from './value.js';

const POLICY_FIELDS = ['trials', 'verdict', 'earlyStop', 'errorRetries'] as const;

/** The fields of the trial policy whose values differ, compared as canonical JSON. */
export function policyChanges(before: RunPolicy, after: RunPolicy): PolicyChange[] {
  return POLICY_FIELDS.flatMap((field): PolicyChange[] => {
    const old = before[field];
    const latest = after[field];
    return canonicalJson(old) === canonicalJson(latest) ? [] : [{ field, previous: old, latest }];
  });
}

/**
 * The named labels whose values differ. A label is the same when its text is the same, so `-` and
 * `""` are values, and a missing label is not. A missing label shows as `-`. When the two texts
 * would be the same, each shows as its exact text: `-` and `"-"`.
 */
export function labelChanges(
  before: Record<string, string>,
  after: Record<string, string>,
  names: readonly string[],
): LabelChange[] {
  return names.flatMap((name): LabelChange[] => {
    const texts = apart(labelValue(label(before, name)), labelValue(label(after, name)));
    return texts ? [{ label: name, previous: texts[0], latest: texts[1] }] : [];
  });
}
