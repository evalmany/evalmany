import { canonicalJson } from '@trialkit/core/util';
import type { LabelChange, PolicyChange, RunPolicy } from './types.js';
import { label, MISSING } from './util.js';

const POLICY_FIELDS = ['attempts', 'verdict', 'earlyStop', 'errorRetries'] as const;

/** The fields of the trial policy whose values differ, compared as canonical JSON. */
export function policyChanges(before: RunPolicy, after: RunPolicy): PolicyChange[] {
  return POLICY_FIELDS.flatMap((field): PolicyChange[] => {
    const old = before[field];
    const value = after[field];
    return canonicalJson(old) === canonicalJson(value) ? [] : [{ field, previous: old, value }];
  });
}

/** The named labels whose values differ. A missing label is `-`. */
export function labelChanges(
  before: Record<string, string>,
  after: Record<string, string>,
  names: readonly string[],
): LabelChange[] {
  return names.flatMap((name): LabelChange[] => {
    const old = label(before, name) || MISSING;
    const value = label(after, name) || MISSING;
    return old === value ? [] : [{ label: name, previous: old, value }];
  });
}
