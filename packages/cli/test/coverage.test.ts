import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from '../src/commands/args.js';
import { compareRuns, readHistory, renderComparison } from '../src/index.js';
import type { CompareOptions, Coverage } from '../src/model/types.js';
import type { CaseRecord, HistoryRun } from '../src/read/types.js';
import { cli, useFixtures } from './helpers.js';
import { completedSummary } from './history.js';

const rows = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/coverage.json', import.meta.url), 'utf8'),
) as {
  name: string;
  inputChanged: number;
  removed: number;
  uncounted: number;
  added: number;
  options: CompareOptions;
  failed: boolean;
  coverage: Coverage;
}[];
let dir: string;
useFixtures('evalmany-coverage-', async (made) => {
  dir = made;
});

async function history(id: string, records: CaseRecord[]): Promise<string> {
  const file = join(dir, `${id}.jsonl`);
  const common = { schemaVersion: 1, runId: id, time: '2026-11-01T10:00:00.000Z' };
  const events = [
    {
      ...common,
      type: 'RunStarted',
      evalName: 'coverage',
      labels: { model: 'm' },
      dataset: { id: 'cases', hash: `sha256:${'a'.repeat(64)}`, size: records.length },
      policy: { trials: 3, verdict: 'all', earlyStop: false, errorRetries: 0 },
      library: { name: '@evalmany/core', version: '0.1.0' },
    },
    ...records.flatMap(({ tags, ...record }) => [
      { ...common, type: 'CaseStarted', caseId: record.caseId, tags },
      { ...common, type: 'CaseCompleted', ...record },
    ]),
  ];
  const finished = { ...common, type: 'RunCompleted', summary: completedSummary(events) };
  await writeFile(
    file,
    `${[...events, finished].map((event) => JSON.stringify(event)).join('\n')}\n`,
  );
  return file;
}

function cases(row: (typeof rows)[number]): [CaseRecord[], CaseRecord[]] {
  const base: CaseRecord[] = Array.from({ length: 10 }, (_, i) => ({
    caseId: `c${i}`,
    tags: [],
    outcome: 'pass',
    passes: 3,
    failures: 0,
    errors: 0,
    inputHash: `sha256:${'a'.repeat(64)}`,
  }));
  const head = base.slice(0, 10 - row.removed).map(
    (record, i): CaseRecord => ({
      ...record,
      ...(i < row.inputChanged ? { inputHash: `sha256:${'b'.repeat(64)}` } : {}),
      ...(i >= row.inputChanged && i < row.inputChanged + row.uncounted
        ? { outcome: 'skip', passes: 0 }
        : {}),
    }),
  );
  for (let i = 0; i < row.added; i++)
    head.push({ ...(base[0] as CaseRecord), caseId: `added${i}` });
  return [base, head];
}

describe('baseline verdict coverage', () => {
  it.each(rows)('gates shared coverage: $name', async (row) => {
    const [before, after] = cases(row);
    const base = await history(`${row.name}-base`, before);
    const head = await history(`${row.name}-head`, after);
    const result = compareRuns(
      (await readHistory([base])).runs,
      (await readHistory([head])).runs,
      row.options,
    );
    expect(result.coverage).toEqual(row.coverage);
    expect(result.failed).toBe(row.failed);
    expect([...result.evals, ...result.notCompared][0]?.coverage).toEqual(row.coverage);
    const flags = [
      ...(row.options.minCoverage === undefined
        ? []
        : ['--min-coverage', String(row.options.minCoverage)]),
      ...(row.options.allowDatasetChange ? ['--allow-dataset-change'] : []),
      ...(row.options.gateRate === false ? ['--no-gate-rate'] : []),
    ];
    const output = await cli(
      'compare',
      base,
      head,
      '--fail-on-regression',
      '--format',
      'json',
      ...flags,
    );
    expect(output.code, output.stderr).toBe(row.failed ? 1 : 0);
    expect(JSON.parse(output.stdout).coverage).toEqual(row.coverage);
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text.indexOf('Total coverage:')).toBeLessThan(text.indexOf('Runs are paired'));
      expect(text).toContain(`${row.coverage.compared} of 10 baseline cases compared`);
      expect(text.includes('dataset change accepted')).toBe(row.coverage.accepted);
    }
  });

  it.each(['NaN', 'Infinity', '0', '-0.1', '1.01', '', 'wrong'])(
    'rejects --min-coverage=%s with its value',
    (value) => {
      expect(() => parse(['compare', 'base', 'head', `--min-coverage=${value}`])).toThrow(
        new RegExp(
          `--min-coverage.*${JSON.stringify(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        ),
      );
    },
  );

  it.each([Number.NaN, Infinity, 0, -1, 1.1])(
    'validates model minCoverage %s before reading histories',
    (minCoverage) => {
      expect(() => compareRuns([], [], { minCoverage })).toThrow(/minCoverage.*got/);
    },
  );

  it('does not apply the default floor to an initial comparison with an explicitly missing base', async () => {
    const [before] = cases(rows[0] as (typeof rows)[number]);
    const head = await history('initial-head', before.slice(0, 1));
    const output = await cli(
      'compare',
      join(dir, 'missing-initial-base'),
      head,
      '--allow-missing-base',
      '--fail-on-regression',
      '--format',
      'json',
    );
    expect(output.code, output.stderr).toBe(0);
    const result = JSON.parse(output.stdout);
    expect(result.gate.minCoverage).toBe(0.8);
    expect(result.coverage).toEqual({
      baseline: 0,
      compared: 0,
      inputChanged: 0,
      removed: 0,
      added: 1,
      uncounted: 0,
      ratio: null,
      accepted: false,
    });
    expect(result.failed).toBe(false);
  });

  it('does not let a large series hide a small series below the floor or acceptance waive a partial head', async () => {
    const row = rows.find((item) => item.name === 'accept removed dataset');
    if (!row) throw new Error('missing shared removal row');
    const [before, after] = cases(row);
    const [base] = (await readHistory([await history('two-base', before)])).runs as [HistoryRun];
    const [head] = (await readHistory([await history('two-head', after)])).runs as [HistoryRun];
    const large = {
      ...base,
      evalName: 'large',
      cases: Array.from({ length: 100 }, (_, i) => ({
        ...(before[0] as CaseRecord),
        caseId: String(i),
      })),
    };
    const result = compareRuns([base, large], [head, { ...large, runId: 'large-head' }]);
    expect(result.coverage.ratio).toBeGreaterThan(0.8);
    expect(result.failed).toBe(true);
    const partial = compareRuns([base], [{ ...head, dataset: base.dataset }], {
      allowDatasetChange: true,
    });
    expect(partial.evals[0]?.coverage.accepted).toBe(true);
    expect(partial.evals[0]?.failure?.partial).toEqual({ ran: 7, size: 10 });
  });

  it('does not report the total as accepted while another series fails coverage', async () => {
    const accepted = rows.find((item) => item.name === 'accept removed dataset');
    const lost = rows.find((item) => item.name === 'acceptance never waives lost verdicts');
    if (!(accepted && lost)) throw new Error('missing shared coverage rows');
    const series = async (row: (typeof rows)[number], name: string) => {
      const [before, after] = cases(row);
      const [base] = (await readHistory([await history(`${name}-base`, before)])).runs as [
        HistoryRun,
      ];
      const [head] = (await readHistory([await history(`${name}-head`, after)])).runs as [
        HistoryRun,
      ];
      return [
        { ...base, evalName: name },
        { ...head, evalName: name },
      ] as const;
    };
    const [acceptedBase, acceptedHead] = await series(accepted, 'accepted');
    const [lostBase, lostHead] = await series(lost, 'lost');
    const result = compareRuns([acceptedBase, lostBase], [acceptedHead, lostHead], {
      allowDatasetChange: true,
    });
    expect(result.evals.map(({ coverage }) => coverage.accepted).sort()).toEqual([false, true]);
    expect(result.coverage.accepted).toBe(false);
    expect(result.failed).toBe(true);
  });
});
