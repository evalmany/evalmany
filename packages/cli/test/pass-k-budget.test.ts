import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as core from '@trialkit/core';
import { describe, expect, it, vi } from 'vitest';
import { compareRuns, readHistory, summarizeHistory } from '../src/index.js';
import { comparePassK, PassKBudget, summarizePassK } from '../src/rates.js';
import type { CaseRecord, HistoryRun, RunPolicy } from '../src/read/types.js';
import { cli, useFixtures } from './helpers.js';

vi.mock('@trialkit/core', async (importOriginal) => {
  const original = await importOriginal<typeof core>();
  return { ...original, passAtK: vi.fn(original.passAtK), passHatK: vi.fn(original.passHatK) };
});

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/pass-k-budget.json', import.meta.url), 'utf8'),
) as {
  limit: number;
  cases: { name: string; passes: number; failures: number; k: number; terms: number }[];
};
const candidate = fixture.cases.find((row) => row.name === 'one-product-over-limit');
if (!candidate) throw new Error('missing pass-k budget fixture');
const over = candidate;

let base: string;
let head: string;
useFixtures('trialkit-pass-k-budget-', async (dir) => {
  async function history(side: string): Promise<string> {
    const common = { schemaVersion: 1, runId: side, time: '2026-11-01T10:00:00Z' };
    const events = [
      {
        ...common,
        type: 'RunStarted',
        evalName: 'budget',
        dataset: { id: 'd', hash: 'h', size: 1 },
        library: { name: 'fixture', version: '1' },
        policy: { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 },
        labels: {},
      },
      { ...common, type: 'CaseStarted', caseId: 'expensive', tags: [] },
      {
        ...common,
        type: 'CaseCompleted',
        caseId: 'expensive',
        outcome: 'pass',
        passes: over.passes,
        failures: over.failures,
        errors: 0,
      },
      { ...common, type: 'RunCompleted', summary: { ok: true } },
    ];
    const path = join(dir, `${side}.jsonl`);
    await writeFile(path, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    return path;
  }
  base = await history('base');
  head = await history('head');
});

describe('pass-k computation budget', () => {
  it.each(['report', 'compare'] as const)(
    'rejects excessive %s product work before writing output',
    async (command) => {
      vi.mocked(core.passAtK).mockClear();
      vi.mocked(core.passHatK).mockClear();
      const paths = command === 'report' ? [base] : [base, head];
      const result = await cli(command, ...paths, '--format=json', `--k=${over.k}`);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('--k');
      expect(result.stderr).toContain(String(over.k));
      expect(result.stderr).toContain(String(fixture.limit));
      expect(result.stderr).toContain('expensive');
      expect(result.stderr).toContain('reduce');
      expect(core.passAtK).not.toHaveBeenCalled();
      expect(core.passHatK).not.toHaveBeenCalled();
    },
  );

  it.each(fixture.cases)('counts the product iterations for $name', (row) => {
    const record: CaseRecord = {
      caseId: row.name,
      tags: [],
      outcome: 'pass',
      passes: row.passes,
      failures: row.failures,
      errors: 0,
    };
    const budget = new PassKBudget(row.terms);
    budget.reserve([record], row.k);
    expect(budget.remaining).toBe(0);
    if (row.terms > 0) {
      expect(() => new PassKBudget(row.terms - 1).reserve([record], row.k)).toThrow('--k');
    }
  });

  it('reserves both sides before either product, and skips unavailable cases', () => {
    const record: CaseRecord = {
      caseId: 'paired',
      tags: [],
      outcome: 'pass',
      passes: 3,
      failures: 0,
      errors: 0,
    };
    const policy: RunPolicy = { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 };
    vi.mocked(core.passAtK).mockClear();
    vi.mocked(core.passHatK).mockClear();
    expect(() =>
      comparePassK([{ base: record, head: record }], policy, policy, 3, new PassKBudget(5)),
    ).toThrow('--k');
    expect(core.passAtK).not.toHaveBeenCalled();
    expect(core.passHatK).not.toHaveBeenCalled();
    const run = { policy, cases: [record] } as HistoryRun;
    expect(summarizePassK(run, 4, new PassKBudget(0)).included).toBe(0);
    const early = { ...run, policy: { ...policy, trials: 3, earlyStop: true } };
    expect(summarizePassK(early, 3, new PassKBudget(0)).status).toBe('not computed');
  });

  it('shares the work budget across report and comparison series', async () => {
    const history = await readHistory([base]);
    const source = history.runs[0];
    if (!source) throw new Error('missing fixture run');
    vi.mocked(core.passAtK).mockReturnValue(1);
    vi.mocked(core.passHatK).mockReturnValue(1);
    const run = (name: string, side: string, passes: number): HistoryRun => ({
      ...source,
      evalName: name,
      runId: `${side}-${name}`,
      cases: source.cases.map((record) => ({ ...record, passes, failures: 0 })),
    });
    try {
      expect(() =>
        summarizeHistory([run('A', 'base', 600_000), run('B', 'base', 600_000)], {
          k: [600_000],
        }),
      ).toThrow('--k');
      expect(() =>
        compareRuns(
          [run('A', 'base', 300_000), run('B', 'base', 300_000)],
          [run('A', 'head', 300_000), run('B', 'head', 300_000)],
          { k: [300_000] },
        ),
      ).toThrow('--k');
    } finally {
      vi.mocked(core.passAtK).mockRestore();
      vi.mocked(core.passHatK).mockRestore();
    }
  });
});
