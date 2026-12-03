import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { compareRuns, readHistory, renderComparison } from '../src/index.js';
import type { CaseRecord, HistoryRun } from '../src/read/types.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('tag-rates.json', root), 'utf8')) as {
  pairs: {
    caseId: string;
    baseTags: string[];
    headTags: string[];
    basePasses: number;
    headPasses: number;
    basePresent?: boolean;
    headPresent?: boolean;
    uncounted?: boolean;
    inputChanged?: boolean;
  }[];
  expected: {
    tag: string;
    cases: number;
    baseTrials?: number;
    headTrials?: number;
    base?: number;
    head?: number;
  }[];
  renderedTags: string[];
  completeness: {
    trials: number;
    pairs: {
      caseId: string;
      baseTags: string[];
      headTags: string[];
      baseTrials: number;
      headTrials: number;
    }[];
    expected: { tag: string; reason?: string }[];
  };
};
let base: HistoryRun;
let head: HistoryRun;
beforeAll(async () => {
  base = (await readHistory([fileURLToPath(new URL('histories/gate/base.jsonl', root))]))
    .runs[0] as HistoryRun;
  head = (await readHistory([fileURLToPath(new URL('histories/gate/head-configured.jsonl', root))]))
    .runs[0] as HistoryRun;
});

function runs(before: CaseRecord[], after: CaseRecord[], trials = 1): [HistoryRun[], HistoryRun[]] {
  return [
    [{ ...base, policy: { ...base.policy, trials }, cases: before }],
    [{ ...head, policy: { ...head.policy, trials }, cases: after }],
  ];
}

function tagged(count: number, meter?: { operations: number }): [HistoryRun[], HistoryRun[]] {
  const template = base.cases[0];
  if (!template) throw new Error('missing case');
  const tags = (value: string): string[] => {
    const values = [value];
    if (!meter) return values;
    return new Proxy(values, {
      get(target, key, receiver) {
        if (key === 'includes')
          return (item: string) => {
            meter.operations += target.length;
            return target.includes(item);
          };
        if (key === Symbol.iterator)
          return function* () {
            for (const item of target) {
              meter.operations++;
              yield item;
            }
          };
        return Reflect.get(target, key, receiver);
      },
    });
  };
  const cases = Array.from({ length: count }, (_, index) => ({
    ...template,
    caseId: `c${index}`,
    tags: tags(`tag-${index}`),
  }));
  return runs(
    cases,
    cases.map((record) => ({ ...record, tags: tags(record.tags[0] as string) })),
  );
}

/** CPU microseconds for one comparison, measured until it used at least `budget` microseconds. */
function cpuPerRun(input: [HistoryRun[], HistoryRun[]], count: number, budget: number): number {
  const start = process.cpuUsage();
  let repetitions = 0;
  let used = 0;
  do {
    const result = compareRuns(...input);
    if (result.evals[0]?.tags.length !== count) throw new Error('missing tag rates');
    repetitions++;
    const cpu = process.cpuUsage(start);
    used = cpu.user + cpu.system;
  } while (used < budget && repetitions < 10_000);
  return used / repetitions;
}

/**
 * The best CPU time per comparison at two sizes. Windows charges CPU time in 15.6 ms ticks, so
 * each measurement runs for at least 250 ms. The sizes alternate inside each round, so a change in
 * machine load affects both sizes, and the best of five rounds removes most of the noise.
 */
function bestCpu(sizes: readonly [number, number]): [number, number] {
  const inputs = sizes.map((count) => tagged(count));
  for (const input of inputs) compareRuns(...input);
  const best: [number, number] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  for (let round = 0; round < 5; round++) {
    for (const index of round % 2 === 0 ? [0, 1] : [1, 0]) {
      const time = cpuPerRun(
        inputs[index] as [HistoryRun[], HistoryRun[]],
        sizes[index] ?? 0,
        250_000,
      );
      best[index] = Math.min(best[index] ?? Number.POSITIVE_INFINITY, time);
    }
  }
  return best;
}

describe('tag rates', () => {
  it.each(['text', 'markdown'] as const)('uses shared tags and omits empty %s rows', (format) => {
    const template = base.cases[0];
    if (!template) throw new Error('missing case');
    const records = (side: 'base' | 'head'): CaseRecord[] =>
      fixture.pairs
        .filter((row) => row[`${side}Present`] !== false)
        .map((row) => {
          const passes = row[`${side}Passes`];
          return {
            ...template,
            caseId: row.caseId,
            tags: row[`${side}Tags`],
            passes,
            failures: row.uncounted ? 0 : 3 - passes,
            ...(row.uncounted && { outcome: 'skip' as const }),
            ...(row.inputChanged && {
              inputHash: `sha256:${(side === 'base' ? 'a' : 'b').repeat(64)}`,
            }),
          };
        });
    const result = compareRuns(...runs(records('base'), records('head'), 3));
    const tags = result.evals[0]?.tags ?? [];
    const output = renderComparison(result, format);
    for (const { tag } of fixture.expected)
      expect(output.includes(`Tag ${tag}`)).toBe(fixture.renderedTags.includes(tag));
    expect(output).not.toContain('Tag changed-only');
    expect(tags.map(({ tag }) => tag)).toEqual(fixture.expected.map(({ tag }) => tag));
    for (const row of fixture.expected) {
      const paired = tags.find(({ tag }) => tag === row.tag)?.paired;
      expect(paired).toMatchObject({ cases: row.cases });
      if (row.baseTrials !== undefined) {
        expect(paired).toMatchObject({
          baseTrials: row.baseTrials,
          headTrials: row.headTrials,
          base: row.base,
          head: row.head,
        });
      }
      if (row.cases === 0) expect(paired).toMatchObject({ base: null, head: null, change: null });
    }
  });

  it('requires complete trials only from cases shared by each cohort', () => {
    const { trials, pairs, expected } = fixture.completeness;
    const template = base.cases[0];
    if (!template) throw new Error('missing case');
    const records = (side: 'base' | 'head') =>
      pairs.map((row) => ({
        ...template,
        caseId: row.caseId,
        tags: row[`${side}Tags`],
        passes: row[`${side}Trials`],
        failures: 0,
      }));
    const input = runs(records('base'), records('head'), trials);
    for (const gateRate of [true, false]) {
      const result = compareRuns(...input, { gateRate });
      const series = result.evals[0];
      expect(series?.rates.paired).toMatchObject({
        base: 1,
        head: 1,
        cases: 4,
        baseTrials: 9,
        headTrials: 11,
        change: null,
        reason: expect.stringContaining('untagged-short'),
      });
      expect(series?.tags.map(({ tag }) => tag)).toEqual(expected.map(({ tag }) => tag));
      for (const { tag, reason, ...expectedFields } of expected) {
        const row = series?.tags.find((entry) => entry.tag === tag)?.paired;
        expect(row, tag).toMatchObject(expectedFields);
        expect(row?.reason, tag).toBe(reason);
      }
      expect(result.failureCategories).toEqual(['coverage']);
    }
  });

  it('does membership work proportional to tag occurrences', () => {
    for (const count of [100, 200]) {
      const meter = { operations: 0 };
      expect(compareRuns(...tagged(count, meter)).evals[0]?.tags).toHaveLength(count);
      expect(meter.operations).toBeLessThanOrEqual(20 * count);
    }
  });

  it('scales CPU with tag occurrences', { timeout: 0 }, () => {
    // Eight times the tags. Measured on Windows, idle and with every core busy: 6 to 15 for this
    // code (the tag sort adds n log n), 52 to 71 for a mutant that scans every pair for each tag.
    const [small, large] = bestCpu([500, 4000]);
    console.log(
      `tag rates CPU: 500=${(small / 1000).toFixed(2)} ms, 4000=${(large / 1000).toFixed(2)} ms`,
    );
    // The membership counter above also detects that mutant, without timing.
    expect(large / small).toBeLessThan(28);
  });
});
