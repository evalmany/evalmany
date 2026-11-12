import type { HistoryRun } from './types.js';
import { compareNames } from './util.js';

export function numberText(value: number): string {
  return String(Number(value.toPrecision(10)));
}

/** Usage reported for one run. Unknown values are not presented as zero. */
export function usageText(
  run: Pick<HistoryRun, 'tokens' | 'cost' | 'scorerTokens' | 'scorerCost'>,
): string {
  const { tokens, cost } = run;
  const count = (value: number | null | undefined) =>
    value == null ? 'unknown' : numberText(value);
  const judgeShare = judgeShareText(run) ?? 'unknown tokens, unknown cost';
  return `Tokens in / out / cached / reasoning: ${count(tokens?.input)} / ${count(tokens?.output)} / ${count(tokens?.cached)} / ${count(tokens?.reasoning)}; cost (USD): ${count(cost)}; judge share: ${judgeShare}`;
}

/** The portions of usage attributed to scorers, or null when neither portion is known. */
export function judgeShareText({
  tokens,
  cost,
  scorerTokens,
  scorerCost,
}: Pick<HistoryRun, 'tokens' | 'cost' | 'scorerTokens' | 'scorerCost'>): string | null {
  const totalTokens = tokens ? tokens.input + tokens.output : 0;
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

/** Totals of the completed runs in a series. A missing value makes that total unknown. */
export function seriesUsage(
  runs: readonly HistoryRun[],
): Pick<HistoryRun, 'tokens' | 'cost' | 'scorerTokens' | 'scorerCost'> {
  const completed = runs.filter((run) => run.completed);
  const total = (values: (number | null | undefined)[]) =>
    values.length === 0 || values.some((value) => value == null)
      ? null
      : values.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const input = total(completed.map((run) => run.tokens?.input));
  const output = total(completed.map((run) => run.tokens?.output));
  const cached = total(completed.map((run) => run.tokens?.cached));
  const reasoning = total(completed.map((run) => run.tokens?.reasoning));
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
    cost: total(completed.map((run) => run.cost)),
    scorerTokens: total(completed.map((run) => run.scorerTokens)),
    scorerCost: total(completed.map((run) => run.scorerCost)),
  };
}

export function seriesUsageText(runs: readonly HistoryRun[]): string {
  return usageText(seriesUsage(runs));
}

/** Mean of each named metric across all trials that recorded that metric. */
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
      .map(([name, samples]) => [
        name,
        samples.reduce((sum, value) => sum + value, 0) / samples.length,
      ]),
  );
}

export function metricText(runs: readonly HistoryRun[]): string {
  const metrics = Object.entries(metricMeans(runs));
  return metrics.length
    ? metrics.map(([name, value]) => `${name}: ${numberText(value)}`).join('; ')
    : 'none';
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
          change: before === null || after === null ? null : after - before,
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
