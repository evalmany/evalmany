import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import {
  compareRuns,
  readHistory,
  renderComparison,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import type { CaseRecord, HistoryRun, RunPolicy } from '../src/types.js';
import { useFixtures } from './fixtures.js';
import { COMPLETED_SUMMARY } from './history.js';

let dir: string;
useFixtures('trialkit-gate-honesty-', async (made) => {
  dir = made;
});

const passing = (caseId: string, tags: string[] = []): CaseRecord => ({
  caseId,
  tags,
  outcome: 'pass',
  passes: 3,
  failures: 0,
  errors: 0,
});
const fixed: RunPolicy = { trials: 3, verdict: 'all', earlyStop: false, errorRetries: 0 };

/** A runner-filtered history, without calling core: only the selected cases have results. */
async function history(
  id: string,
  cases: CaseRecord[],
  size = cases.length,
  policy = fixed,
): Promise<string> {
  const file = join(dir, `${id}.jsonl`);
  const event = { schemaVersion: 1, runId: id, time: '2026-10-03T10:00:00.000Z' };
  const events = [
    {
      ...event,
      type: 'RunStarted',
      evalName: 'classify',
      dataset: { id: 'tickets', hash: `sha256:${'0'.repeat(64)}`, size },
      library: { name: '@trialkit/core', version: '0.0.0' },
      policy,
      labels: { model: 'm' },
    },
    ...cases.flatMap(({ tags, ...record }) => [
      { ...event, type: 'CaseStarted', caseId: record.caseId, tags },
      { ...event, type: 'CaseCompleted', ...record },
    ]),
    { ...event, type: 'RunCompleted', summary: COMPLETED_SUMMARY },
  ];
  await writeFile(file, events.map((value) => JSON.stringify(value)).join('\n'));
  return file;
}

async function cli(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

async function run(file: string): Promise<HistoryRun> {
  const read = await readHistory([file]);
  expect(read.warnings).toEqual([]);
  expect(read.runs).toHaveLength(1);
  return read.runs[0] as HistoryRun;
}

describe('gate honesty', () => {
  it('refuses the same chosen run id, including a copy at another path, without a gate flag', async () => {
    const base = await history('same-id', [passing('a')]);
    const copy = join(dir, 'same-copy.jsonl');
    await writeFile(copy, await readFile(base));
    for (const head of [base, copy]) {
      for (const flags of [[], ['--fail-on-regression']]) {
        const output = await cli('compare', base, head, ...flags);
        expect(output.code).toBe(1);
        expect(output.stderr).toContain('base and head chose the same run id same-id');
        expect(output.stdout).not.toContain('No regression');
      }
    }
  });

  it.each(['pass', 'fail'] as const)(
    'fails a removed gated case that had a %s verdict',
    async (outcome) => {
      const base = await history(`removed-base-${outcome}`, [
        passing('a'),
        { ...passing('guard', ['regression']), outcome },
      ]);
      const head = await history(`removed-head-${outcome}`, [passing('a')]);
      const output = await cli('compare', base, head, '--fail-on-regression', '--no-gate-rate');
      expect(output.code).toBe(1);
      expect(output.stdout).toContain('1 case tagged regression removed (guard)');
      expect(output.stderr).toContain('1 case tagged regression removed (guard)');
      const comparison = compareRuns([await run(base)], [await run(head)]);
      expect(comparison.evals[0]?.regression?.removed).toEqual(['guard']);
      expect(comparison.evals[0]?.cases.onlyBase).toEqual(['guard']);
      expect(
        (
          await cli(
            'compare',
            base,
            head,
            '--fail-on-regression',
            '--gate-flips',
            'none',
            '--no-gate-rate',
          )
        ).code,
      ).toBe(0);
    },
  );

  it('honors custom gated tags and all, but not untagged removals by default', async () => {
    const base = await history('custom-base', [passing('a'), passing('guard', ['critical'])]);
    const head = await history('custom-head', [passing('a')]);
    expect((await cli('compare', base, head, '--fail-on-regression')).code).toBe(0);
    for (const tag of ['critical', 'all']) {
      const output = await cli('compare', base, head, '--fail-on-regression', '--gate-flips', tag);
      expect(output.code).toBe(1);
      expect(output.stderr).toContain('removed (guard)');
    }
  });

  it('fails a removed gated case even when no case remains comparable', async () => {
    const base = await history('last-base', [passing('guard', ['regression'])]);
    const head = await history('last-head', [passing('new')]);
    const output = await cli('compare', base, head, '--fail-on-regression');
    expect(output.code).toBe(1);
    expect(output.stderr).toContain('removed (guard)');
  });

  it('fails one of four cases ran even without stoppedBy and with the other gate rules off', async () => {
    const base = await history(
      'partial-base',
      ['a', 'b', 'c', 'd'].map((id) => passing(id)),
    );
    const head = await history('partial-head', [passing('a')], 4);
    const recorded = await run(head);
    expect(recorded.ok).toBe(true);
    expect(recorded.stoppedBy).toBeUndefined();
    const comparison = compareRuns([await run(base)], [recorded], {
      gateFlips: 'none',
      gateRate: false,
    });
    expect(comparison.evals[0]?.regression?.partial).toEqual({ ran: 1, size: 4 });
    const output = await cli(
      'compare',
      base,
      head,
      '--fail-on-regression',
      '--gate-flips',
      'none',
      '--no-gate-rate',
    );
    expect(output.code).toBe(1);
    expect(output.stdout).toContain('1 of 4 cases ran in head');
    expect(output.stderr).toContain('1 of 4 cases ran in head');
    expect((await cli('compare', base, head)).code).toBe(0);
    expect((await cli('compare', head, base, '--fail-on-regression')).code).toBe(0);
  });

  it('fails a completed head with no case result even if another series could compare', async () => {
    const base = await run(await history('zero-base', [passing('a')]));
    const head = await run(await history('zero-head', [], 4));
    const comparison = compareRuns([base], [head]);
    expect(comparison.regressed).toBe(true);
    expect(comparison.evals[0]?.regression?.partial).toEqual({ ran: 0, size: 4 });
  });
});

describe('early-stop trial rate warnings', () => {
  const warning = 'Warning: earlyStop is on with trials';

  it('warns once per series in report and comparison when either chosen run uses early stop', async () => {
    const base = await run(
      await history('warning-base', [passing('a')], 1, { ...fixed, earlyStop: true }),
    );
    const head = await run(await history('warning-head', [passing('a')]));
    const summary = summarizeHistory([base, head]);
    for (const format of ['html', 'markdown'] as const) {
      const text = renderReport(summary, format);
      expect(text.split(warning)).toHaveLength(2);
      expect(text).toContain('Use earlyStop: false for comparisons.');
      expect(text).toContain('the trial pass rate can be biased.');
    }
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(compareRuns([base], [head]), format);
      expect(text.split(warning)).toHaveLength(2);
      expect(text).toContain('the trial pass rate can be biased.');
      expect(renderComparison(compareRuns([head], [base]), format)).toContain(warning);
    }
  });

  it('ignores incomplete runs and completed runs without counted trials in both reports', async () => {
    const recorded = await run(
      await history('warning-without-rate', [passing('a')], 1, { ...fixed, earlyStop: true }),
    );
    for (const excluded of [
      { ...recorded, completed: false },
      { ...recorded, trialPassRate: null },
    ]) {
      for (const format of ['html', 'markdown'] as const) {
        expect(renderReport(summarizeHistory([excluded]), format)).not.toContain(warning);
      }
    }
  });

  it.each([{ ...fixed, trials: 1, earlyStop: true }, fixed])(
    'does not warn for %j',
    async (policy) => {
      const base = await run(
        await history(`quiet-base-${policy.earlyStop}`, [passing('a')], 1, policy),
      );
      const head = await run(
        await history(`quiet-head-${policy.earlyStop}`, [passing('a')], 1, policy),
      );
      expect(renderReport(summarizeHistory([base, head]), 'markdown')).not.toContain(warning);
      expect(renderComparison(compareRuns([base], [head]))).not.toContain(warning);
    },
  );
});
