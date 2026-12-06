import { evalText } from '../format.js';
import type { HistoryRun } from '../read/types.js';
import { compareNames } from '../util.js';
import { addCounts, inContext, sumCounts } from './counts.js';
import type { SeriesSummary } from './types.js';

export function numberText(value: number): string {
  return String(Number(value.toPrecision(10)));
}

/** Usage reported for one run. Unknown values are not presented as zero. */
export function usageText(
  run: Pick<HistoryRun, 'file' | 'runId' | 'tokens' | 'cost' | 'scorerTokens' | 'scorerCost'>,
): string {
  const { tokens, cost } = run;
  const count = (value: number | null | undefined) =>
    value == null ? 'unknown' : numberText(value);
  const judgeShare =
    judgeShareText(run, `${run.file}: run ${run.runId}`) ?? 'unknown tokens, unknown cost';
  return `Tokens in / out / cached / reasoning: ${count(tokens?.input)} / ${count(tokens?.output)} / ${count(tokens?.cached)} / ${count(tokens?.reasoning)}; cost (USD): ${count(cost)}; judge share: ${judgeShare}`;
}

/** The portions of usage attributed to scorers, or null when neither portion is known. */
export function judgeShareText(
  {
    tokens,
    cost,
    scorerTokens,
    scorerCost,
  }: Pick<HistoryRun, 'tokens' | 'cost' | 'scorerTokens' | 'scorerCost'>,
  context: string,
): string | null {
  const totalTokens = tokens
    ? inContext(context, () => addCounts('total tokens', tokens.input, tokens.output))
    : 0;
  const tokenShare =
    scorerTokens != null && totalTokens > 0
      ? `${numberText((100 * scorerTokens) / totalTokens)}%`
      : null;
  const costShare =
    scorerCost != null && cost != null && cost > 0
      ? `${numberText((100 * scorerCost) / cost)}%`
      : null;
  return tokenShare === null && costShare === null
    ? null
    : `${tokenShare ?? 'unknown'} tokens, ${costShare ?? 'unknown'} cost`;
}

/**
 * Totals of the completed runs in a series. A missing value makes that total unknown. A total of
 * counts that exceeds `2^53 - 1` throws an `UnsafeCount` that names the series.
 */
export function seriesUsage({
  key,
  runs,
}: Pick<SeriesSummary, 'key' | 'runs'>): Pick<
  HistoryRun,
  'tokens' | 'cost' | 'scorerTokens' | 'scorerCost'
> {
  const completed = runs.filter((run) => run.completed);
  return inContext(evalText(runs[0]?.evalName ?? '', key), () => {
    const input = countTotal('input tokens', completed, (run) => run.tokens?.input);
    const output = countTotal('output tokens', completed, (run) => run.tokens?.output);
    const cached = countTotal('cached tokens', completed, (run) => run.tokens?.cached);
    const reasoning = countTotal('reasoning tokens', completed, (run) => run.tokens?.reasoning);
    return {
      tokens:
        input === null || output === null
          ? null
          : {
              input,
              output,
              ...(cached !== null && { cached }),
              ...(reasoning !== null && { reasoning }),
            },
      cost: known(completed, (run) => run.cost)?.reduce((sum, cost) => sum + cost, 0) ?? null,
      scorerTokens: countTotal('scorer tokens', completed, (run) => run.scorerTokens),
      scorerCost:
        known(completed, (run) => run.scorerCost)?.reduce((sum, cost) => sum + cost, 0) ?? null,
    };
  });
}

/** What each run has, or null when no run is given or a run lacks it. */
function known(
  runs: readonly HistoryRun[],
  value: (run: HistoryRun) => number | null | undefined,
): number[] | null {
  const values = runs.map(value);
  return values.length === 0 || values.some((item) => item == null) ? null : (values as number[]);
}

/** The exact total of a count that every run has, or null when a run lacks it. */
function countTotal(
  what: string,
  runs: readonly HistoryRun[],
  count: (run: HistoryRun) => number | null | undefined,
): number | null {
  const values = known(runs, count);
  return values && sumCounts(what, values, (value) => value);
}

function mean(samples: readonly number[]): number {
  const sum = samples.reduce((total, value) => total + value, 0);
  if (Number.isFinite(sum)) return sum / samples.length;
  let scale = 0;
  for (const value of samples) scale = Math.max(scale, Math.abs(value));
  let scaled = 0;
  for (const value of samples) scaled += value / scale / samples.length;
  return Math.max(-1, Math.min(1, scaled)) * scale;
}

function finiteChange(name: string, base: number | null, head: number | null): number | null {
  if (base === null || head === null) return null;
  const change = head - base;
  if (!Number.isFinite(change))
    throw new RangeError(
      `change for ${JSON.stringify(name)} is outside finite binary64 range (base ${base}, head ${head}); rescale metric values`,
    );
  return change;
}

/** Mean of each named metric across the recorded trials. */
export function metricMeans(runs: readonly HistoryRun[]): Record<string, number> {
  const values = new Map<string, number[]>();
  for (const run of runs) {
    for (const [name, samples] of Object.entries(run.metrics ?? {})) {
      const all = values.get(name) ?? [];
      for (const sample of samples) all.push(sample);
      values.set(name, all);
    }
  }
  return Object.fromEntries(
    [...values]
      .sort(([a], [b]) => compareNames(a, b))
      .filter(([, samples]) => samples.length > 0)
      .map(([name, samples]) => [name, mean(samples)]),
  );
}

/** Metric means over one comparison cohort, with any evidence that cannot be attributed. */
export function scopedMetrics(run: HistoryRun, cohort: ReadonlySet<string>) {
  const means: [string, number][] = [];
  const unattributed: string[] = [];
  for (const [name, values] of Object.entries(run.metrics ?? {})) {
    if (values.length === 0) continue;
    const scoped = metricValues(values, run.metricCaseIds?.[name], cohort);
    if (scoped === undefined) unattributed.push(name);
    else if (scoped.length > 0) means.push([name, mean(scoped)]);
  }
  return { means: Object.fromEntries(means), unattributed: unattributed.sort(compareNames) };
}

function metricValues(
  values: readonly number[],
  ids: readonly string[] | undefined,
  cohort: ReadonlySet<string>,
): readonly number[] | undefined {
  if (ids?.length !== values.length) return undefined;
  const scoped: number[] = [];
  for (const [i, value] of values.entries()) {
    const id = ids[i];
    if (typeof id !== 'string' || id === '') return undefined;
    if (cohort.has(id)) scoped.push(value);
  }
  return scoped;
}

/** Head minus base, retaining unknown values rather than substituting zero. */
export function changes(base: Record<string, number | null>, head: Record<string, number | null>) {
  const names = [...new Set([...Object.keys(base), ...Object.keys(head)])].sort(compareNames);
  return Object.fromEntries(
    names.map((name) => {
      const before = Object.hasOwn(base, name) ? (base[name] ?? null) : null;
      const after = Object.hasOwn(head, name) ? (head[name] ?? null) : null;
      return [
        name,
        {
          base: before,
          head: after,
          change: finiteChange(name, before, after),
        },
      ];
    }),
  );
}

export function usageValues(run: HistoryRun): Record<string, number | null> {
  return {
    'tokens input': run.tokens?.input ?? null,
    'tokens output': run.tokens?.output ?? null,
    'tokens cached': run.tokens?.cached ?? null,
    'tokens reasoning': run.tokens?.reasoning ?? null,
    'cost USD': run.cost ?? null,
  };
}
