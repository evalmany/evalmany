import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { compareRuns, readHistory } from '../src/index.js';
import type { CaseRecord, HistoryRun } from '../src/read/types.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('tag-rates.json', root), 'utf8')) as {
  pairs: {
    caseId: string;
    baseTags: string[];
    headTags: string[];
    basePasses: number;
    headPasses: number;
  }[];
  expected: {
    tag: string;
    cases: number;
    baseTrials?: number;
    headTrials?: number;
    base?: number;
    head?: number;
  }[];
};
let base: HistoryRun;
let head: HistoryRun;
beforeAll(async () => {
  base = (await readHistory([fileURLToPath(new URL('histories/gate/base.jsonl', root))]))
    .runs[0] as HistoryRun;
  head = (await readHistory([fileURLToPath(new URL('histories/gate/head-configured.jsonl', root))]))
    .runs[0] as HistoryRun;
});

function runs(before: CaseRecord[], after: CaseRecord[]): [HistoryRun[], HistoryRun[]] {
  return [[{ ...base, cases: before }], [{ ...head, cases: after }]];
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

function bestCpu(count: number): number {
  const input = tagged(count);
  compareRuns(...input);
  return Math.min(
    ...[0, 1, 2].map(() => {
      const start = process.cpuUsage();
      let repetitions = 0;
      let used = 0;
      do {
        const result = compareRuns(...input);
        if (result.evals[0]?.tags.length !== count) throw new Error('missing tag rates');
        repetitions++;
        const cpu = process.cpuUsage(start);
        used = cpu.user + cpu.system;
      } while (used < 100_000 && repetitions < 1000);
      return used / repetitions;
    }),
  );
}

describe('tag rates', () => {
  it('uses shared tags, deduplicates and retains empty tag groups', () => {
    const template = base.cases[0];
    if (!template) throw new Error('missing case');
    const records = (side: 'base' | 'head') =>
      fixture.pairs.map((row) => {
        const passes = side === 'base' ? row.basePasses : row.headPasses;
        return {
          ...template,
          caseId: row.caseId,
          tags: side === 'base' ? row.baseTags : row.headTags,
          passes,
          failures: 3 - passes,
        };
      });
    const result = compareRuns(...runs(records('base'), records('head')));
    const tags = result.evals[0]?.tags ?? [];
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
    const small = bestCpu(600);
    const large = bestCpu(2400);
    console.log(
      `tag rates CPU: 600=${(small / 1000).toFixed(2)} ms, 2400=${(large / 1000).toFixed(2)} ms`,
    );
    // The membership counter above detects the quadratic mutant even when GC affects this ratio.
    expect(large / small).toBeLessThan(12);
  });
});
