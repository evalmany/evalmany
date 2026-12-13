import { createHash } from 'node:crypto';
import { percent, plural, requireTime } from '@trialkit/core/internal';
import type { CaseRecord, JudgeFields, RateEstimate, RunPolicy } from './read/types.js';
import { label, SEPARATOR } from './util.js';

/** A policy value as text; the verdict `{ atLeast: 2 }` is `at least 2`. */
export function policyValueText(value: RunPolicy[keyof RunPolicy]): string {
  return typeof value === 'object' ? `at least ${value.atLeast}` : String(value);
}

/** `85.0% (78.1–90.2%)`: the rate and its 95% interval when available. */
export function rateText(rate: Pick<RateEstimate, 'rate' | 'low' | 'high'> | null): string {
  if (!rate) return '–';
  const interval = intervalText(rate);
  return interval === undefined ? percent(rate.rate) : `${percent(rate.rate)} (${interval})`;
}

/** `78.1–90.2%`: the 95% interval when available. */
export function intervalText({
  low,
  high,
}: Pick<RateEstimate, 'low' | 'high'>): string | undefined {
  if (low === undefined || high === undefined) return undefined;
  return `${(low * 100).toFixed(1)}–${percent(high)}`;
}

/** `2026-10-31 14:05`, in UTC. */
export function timeText(iso: string): string {
  return new Date(requireTime(iso)).toISOString().slice(0, 16).replace('T', ' ');
}

/** The `commit` label, shortened to 7 characters when it is a git hash, or `–`. */
export function commitText(labels: Record<string, string>): string {
  const commit = label(labels, 'commit');
  return commit ? shortCommit(commit) : '–';
}

/** A commit shortened to 7 characters when it is a git hash. */
export function shortCommit(commit: string): string {
  return /^[0-9a-f]{8,40}$/i.test(commit) ? commit.slice(0, 7) : commit;
}

/** `sha256:0123456789ab…`: each `sha256:` hash in the text, cut to its first 12 hex digits. */
export function shortHashes(text: string): string {
  return text.replace(/sha256:[0-9a-f]{64}/g, (hash) => `${hash.slice(0, 19)}…`);
}

/** `sha256:0123456789ab…`: the hash of a text, cut as `shortHashes` cuts it. */
export function shortHash(text: string): string {
  return shortHashes(`sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`);
}

/**
 * The template of a judge, as the reports show it: `faithfulness@1` for a built-in prompt, and
 * `faithfulness@1 · override sha256:<hash>` for a prompt that replaced it, with the whole prompt
 * hash (`shortHashes` cuts it where a page shows it).
 */
export function judgeTemplateText({
  template,
  promptSource,
  promptHash,
}: JudgeFields): string | undefined {
  if (template === undefined || promptSource === undefined || promptSource === 'built-in') {
    return template;
  }
  return `${template}${SEPARATOR}${promptSource}${promptHash === undefined ? '' : ` ${promptHash}`}`;
}

/** A short hash as the reports show it: `sha256:`, 12 hex digits and `…`. */
export const SHORT_HASH = /^sha256:[0-9a-f]{12}…$/;

/** `+8.3` or `-8.3`: a change in percentage points, with one decimal. `0.0` for no change. */
export function signedPoints(fraction: number): string {
  const points = (fraction * 100).toFixed(1);
  if (Number(points) === 0) return '0.0';
  return fraction > 0 ? `+${points}` : points;
}

/** `fail (1/3)`: the case outcome, with the passed and the counted trials, and the error trials. */
export function caseText({ outcome, passes, failures, errors }: CaseRecord): string {
  const errorText = errors > 0 ? `, ${plural(errors, 'error')}` : '';
  return `${outcome} (${passes}/${passes + failures}${errorText})`;
}

/** `classify · openai:gpt-5.2`: an eval and the values of the `by` labels of its series. Just the eval when `by` is empty. */
export function evalText(name: string, key: readonly string[]): string {
  return key.length === 0 ? name : `${name}${SEPARATOR}${key.join(SEPARATOR)}`;
}
