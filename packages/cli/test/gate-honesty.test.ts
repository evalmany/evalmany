import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EvalmanyEvent } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import {
  compareRuns,
  readHistory,
  renderComparison,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import type { CaseRecord, HistoryRun, RunPolicy } from '../src/read/types.js';
import { cli, useFixtures } from './helpers.js';
import { completedSummary } from './history.js';

let dir: string;
useFixtures('evalmany-gate-honesty-', async (made) => {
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
      library: { name: '@evalmany/core', version: '0.0.0' },
      policy,
      labels: { model: 'm' },
    },
    ...cases.flatMap(({ tags, ...record }) => [
      { ...event, type: 'CaseStarted', caseId: record.caseId, tags },
      { ...event, type: 'CaseCompleted', ...record },
    ]),
  ];
  const finished = { ...event, type: 'RunCompleted', summary: completedSummary(events) };
  await writeFile(file, [...events, finished].map((value) => JSON.stringify(value)).join('\n'));
  return file;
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
      expect(comparison.evals[0]?.failure?.removed).toEqual(['guard']);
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
            '--allow-dataset-change',
          )
        ).code,
      ).toBe(0);
    },
  );

  it('keeps custom gated removals strict even when the dataset change is accepted', async () => {
    const base = await history('custom-base', [passing('a'), passing('guard', ['critical'])]);
    const head = await history('custom-head', [passing('a')]);
    expect((await cli('compare', base, head, '--fail-on-regression')).code).toBe(1);
    expect(
      (await cli('compare', base, head, '--fail-on-regression', '--allow-dataset-change')).code,
    ).toBe(0);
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

  it.each(['skip', 'xfail', 'xpass'] as const)(
    'fails the CLI gate when a protected case becomes %s',
    async (outcome) => {
      const base = await history(`lost-base-${outcome}`, [
        passing('a'),
        passing('guard', ['regression']),
      ]);
      const head = await history(`lost-head-${outcome}`, [
        passing('a'),
        { ...passing('guard'), outcome },
      ]);
      const result = await cli('compare', base, head, '--fail-on-regression');
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('guard');
    },
  );

  it('fails an incomplete head series even when another series compares', async () => {
    const baseHealthy = await history('multi-base-ok', [passing('a')]);
    const headHealthy = await history('multi-head-ok', [passing('a')]);
    const baseBroken = await history('multi-base-broken', [passing('a')]);
    const headBroken = await history('multi-head-broken', [passing('a')]);
    const renamed = async (path: string, incomplete = false) => {
      const events = (await readFile(path, 'utf8')).split('\n').map((line) => JSON.parse(line));
      events[0].evalName = 'broken';
      return (incomplete ? events.slice(0, -1) : events)
        .map((event) => JSON.stringify(event))
        .join('\n');
    };
    const base = join(dir, 'multi-base.jsonl');
    const head = join(dir, 'multi-head.jsonl');
    await writeFile(base, `${await readFile(baseHealthy, 'utf8')}\n${await renamed(baseBroken)}`);
    await writeFile(
      head,
      `${await readFile(headHealthy, 'utf8')}\n${await renamed(headBroken, true)}`,
    );
    const result = await cli('compare', base, head, '--fail-on-regression');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('broken');
    expect(result.stderr).toContain('no run in head completed');
    expect(result.stdout).toContain('1 series failed the gate');
    expect(result.stdout).not.toContain('1 eval compared; no regression.');
    const first = await cli('compare', join(dir, 'absent-base'), head, '--allow-missing-base');
    expect(first.code).toBe(1);
    expect(first.stderr).not.toContain('lets the command exit with code 0');
    expect(first.stderr).toContain('no run in head completed');
    const stoppedFile = join(dir, 'first-stopped.jsonl');
    const stoppedEvents = (await readFile(headHealthy, 'utf8'))
      .split('\n')
      .map((line) => JSON.parse(line));
    stoppedEvents.at(-1).summary.stoppedBy = 'signal';
    await writeFile(stoppedFile, stoppedEvents.map((event) => JSON.stringify(event)).join('\n'));
    const stoppedFirst = await cli(
      'compare',
      join(dir, 'absent-base'),
      stoppedFile,
      '--allow-missing-base',
    );
    expect(stoppedFirst.code).toBe(1);
    expect(stoppedFirst.stderr).toContain('signal');
  });
  it('fails a partial head-only series even with an allowed missing base', async () => {
    const head = await history('partial-head-only', [passing('a')], 4);
    const recorded = await run(head);
    const comparison = compareRuns([], [recorded], { gateFlips: 'none', gateRate: false });
    expect(comparison.failed).toBe(true);
    expect(comparison.notCompared[0]?.headPartial).toEqual({ ran: 1, size: 4 });
    expect(renderComparison(comparison)).toContain('1 of 4 cases ran in head');
    for (const flags of [[], ['--fail-on-regression']]) {
      const result = await cli(
        'compare',
        join(dir, 'missing-base'),
        head,
        '--allow-missing-base',
        ...flags,
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('1 of 4 cases ran in head');
      expect(result.stderr).not.toContain('lets the command exit with code 0');
    }
    const complete = await history('complete-head-only', [passing('a')]);
    expect(compareRuns([], [await run(complete)]).failed).toBe(false);
    const base = await history('partial-paired-base', [passing('a')]);
    const headEvents = (await readFile(head, 'utf8')).split('\n').map((line) => JSON.parse(line));
    headEvents[0].evalName = 'unmatched';
    const mixedHead = join(dir, 'partial-mixed-head.jsonl');
    await writeFile(
      mixedHead,
      `${await readFile(complete, 'utf8')}\n${headEvents.map((event) => JSON.stringify(event)).join('\n')}`,
    );
    const mixed = await cli('compare', base, mixedHead, '--fail-on-regression', '--no-gate-rate');
    expect(mixed.code).toBe(1);
    expect(mixed.stderr).toContain('unmatched');
    expect(mixed.stderr).toContain('1 of 4 cases ran in head');
  });

  it('fails a deleted set check and a stopped head without a comparable verdict', async () => {
    const base = await history('checks-base', [passing('a')]);
    const head = await history('checks-head', [passing('a')]);
    const rewrite = async (path: string, update: (events: EvalmanyEvent[]) => void) => {
      const events: EvalmanyEvent[] = (await readFile(path, 'utf8'))
        .split('\n')
        .map((line) => JSON.parse(line));
      update(events);
      const completion = events.find((event) => event.type === 'RunCompleted');
      if (completion === undefined) throw new Error('run incomplete');
      const { cases, checks } = completedSummary(events);
      Object.assign(completion.summary, { cases, checks });
      await writeFile(path, events.map((event) => JSON.stringify(event)).join('\n'));
    };
    await rewrite(base, (events) => {
      const first = events[0];
      if (!first) throw new Error('run missing');
      events.splice(events.length - 1, 0, {
        schemaVersion: first.schemaVersion,
        runId: first.runId,
        time: first.time,
        type: 'CheckCompleted',
        name: 'guard',
        outcome: 'pass',
      });
    });
    const removed = await cli('compare', base, head, '--fail-on-regression');
    expect(removed.code).toBe(1);
    expect(removed.stderr).toContain('guard');
    await rewrite(base, (events) => {
      const result = events.find((event) => event.type === 'CaseCompleted');
      if (result?.type !== 'CaseCompleted') throw new Error('case missing');
      result.outcome = 'error';
    });
    await rewrite(head, (events) => {
      const result = events.find((event) => event.type === 'CaseCompleted');
      const completion = events.find((event) => event.type === 'RunCompleted');
      if (result?.type !== 'CaseCompleted' || completion?.type !== 'RunCompleted')
        throw new Error('run incomplete');
      result.outcome = 'skip';
      completion.summary.stoppedBy = 'maxErrors';
    });
    expect((await cli('compare', base, head)).code).toBe(1);
    const stopped = await cli('compare', base, head, '--fail-on-regression');
    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toContain('maxErrors');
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
    expect(comparison.evals[0]?.failure?.partial).toEqual({ ran: 1, size: 4 });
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
    expect(comparison.failed).toBe(true);
    expect(comparison.notCompared[0]?.comparison?.failure?.partial).toEqual({ ran: 0, size: 4 });
  });
});

describe('early-stop trial rate warnings', () => {
  const warning = 'Warning: earlyStop is on with trials';

  it('keeps trial rates without Wilson bounds after outcome-dependent stopping', async () => {
    const file = fileURLToPath(
      new URL('../../../spec/fixtures/cli/histories/early-stop.jsonl', import.meta.url),
    );
    const { runs, warnings } = await readHistory([file]);
    expect(warnings).toEqual([]);
    const early = runs.find(({ runId }) => runId === 'early-stop');
    const fixedRun = runs.find(({ runId }) => runId === 'fixed');
    if (!(early && fixedRun)) throw new Error('missing fixture runs');

    const expected = new Map([
      [early, { passes: 2, n: 2, rate: 1 }],
      [fixedRun, { passes: 2, n: 3, rate: 2 / 3 }],
    ]);
    for (const [before, after] of [
      [early, fixedRun],
      [fixedRun, early],
    ] as const) {
      const comparison = compareRuns([before], [after]);
      const series = comparison.evals[0];
      expect(series?.rates.paired.change).toBeNull();
      expect(series?.rates.trials).toEqual({
        base: expected.get(before),
        head: expected.get(after),
        change: null,
      });
      expect(series?.tags[0]?.trials).toEqual(series?.rates.trials);
      expect(series?.rates.cases.base).toHaveProperty('low');
    }

    expect(early.trialPassRate).toEqual({ passes: 2, n: 2, rate: 1 });
    const summary = summarizeHistory([early]);
    expect(renderReport(summary, 'markdown')).toContain('100.0% (1 cases, 2 trials)');
    expect(renderReport(summary, 'html')).not.toContain('class="whisker"');
    expect(renderReport(summarizeHistory([fixedRun]), 'html')).toContain('class="whisker"');
    expect(fixedRun.trialPassRate).toHaveProperty('high');
  });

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
