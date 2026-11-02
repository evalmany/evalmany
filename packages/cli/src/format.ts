import { createHash } from 'node:crypto';
import type {
  CaseRecord,
  HistorySummary,
  LabelChange,
  PolicyChange,
  RateEstimate,
  SeriesRun,
} from './types.js';
import { label, SEPARATOR } from './util.js';

/** True when the run does not compare with the previous completed run: its dataset or policy changed. */
export function breaksComparison(run: SeriesRun): boolean {
  return run.datasetChanged || run.policyChanges.length > 0;
}

/** Why the run does not compare: `dataset changed`, `policy changed: trials 3 → 5`. */
export function breakTexts(run: SeriesRun): string[] {
  const policy = run.policyChanges.map(
    ({ field, previous, value }) =>
      `${field} ${policyValueText(previous)} → ${policyValueText(value)}`,
  );
  return [
    ...(run.datasetChanged ? ['dataset changed'] : []),
    ...(policy.length > 0 ? [`policy changed: ${policy.join(', ')}`] : []),
  ];
}

/** The changes since the previous completed run: the breaks, then `prompt changed to p@2`. */
export function changeTexts(run: SeriesRun): string[] {
  return [...breakTexts(run), ...run.labelChanges.map(labelChangeText)];
}

/** `prompt changed to p@2`. */
export function labelChangeText({ label: name, value }: LabelChange): string {
  return `${name} changed to ${value}`;
}

/** A policy value as text; the verdict `{ atLeast: 2 }` is `at least 2`. */
export function policyValueText(value: PolicyChange['value']): string {
  return typeof value === 'object' ? `at least ${value.atLeast}` : String(value);
}

export function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

/** `85.0% (78.1–90.2%)`: the rate and its 95% interval, or `–` without a rate. */
export function rateText(rate: RateEstimate | null): string {
  return rate ? `${percent(rate.rate)} (${intervalText(rate)})` : '–';
}

/** `78.1–90.2%`: the 95% interval. */
export function intervalText({ low, high }: RateEstimate): string {
  return `${(low * 100).toFixed(1)}–${percent(high)}`;
}

/** `2026-10-31 14:05`, in UTC. */
export function timeText(iso: string): string {
  return new Date(iso).toISOString().slice(0, 16).replace('T', ' ');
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

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** `classify · openai:gpt-5.2`: an eval and the values of the `by` labels of its series. Just the eval when `by` is empty. */
export function evalText(name: string, key: readonly string[]): string {
  return key.length === 0 ? name : `${name}${SEPARATOR}${key.join(SEPARATOR)}`;
}

/** One sentence each: what the report covers, how runs make series, and the window. */
export function overviewText({ evals, by, since, last }: HistorySummary): string[] {
  const runs: SeriesRun[] = evals.flatMap((e) => e.series.flatMap((series) => series.runs));
  const incomplete = runs.filter((run) => !run.completed).length;
  const times = runs.map((run) => Date.parse(run.time));
  const range =
    times.length === 0
      ? ''
      : `, from ${timeText(new Date(Math.min(...times)).toISOString())} to ${timeText(new Date(Math.max(...times)).toISOString())} UTC`;
  const window = [
    since === null ? '' : `runs that started at or after ${timeText(since)} UTC`,
    last === null ? '' : `the latest ${plural(last, 'run')} per series`,
  ].filter(Boolean);
  return [
    `${plural(evals.length, 'eval')}, ${plural(runs.length, 'run')}${incomplete > 0 ? ` (${incomplete} incomplete)` : ''}${range}.`,
    by.length === 0 ? 'One series per eval.' : `Series by ${by.join(' · ')}.`,
    ...(window.length > 0 ? [`Window: ${window.join(', ')}.`] : []),
  ];
}
