import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readRuns } from '@trialkit/core/node';
import { describe, expect, it } from 'vitest';
import { classify } from './src/classify.ts';
import { cliOutput, generateHistories, invokeCli, withIsolatedDir } from './src/history.ts';
import { tickets } from './src/tickets.ts';
import { EVAL_NAME, MODEL_LABEL } from './src/triage.eval.ts';

describe('classify', () => {
  it('agrees on single-problem tickets and defaults unknown text to other', () => {
    const plain = tickets.filter(({ tags }) => tags?.includes('plain'));
    for (const ticket of plain) {
      expect(classify(ticket.input, 'priority')).toBe(ticket.expected);
      expect(classify(ticket.input, 'first-match')).toBe(ticket.expected);
    }
    expect(classify('Hello team, quick question.', 'priority')).toBe('other');
    expect(classify('Hello team, quick question.', 'first-match')).toBe('other');
  });

  it('routes multi-problem tickets by priority in baseline and by first mention in candidate', () => {
    const regression = tickets.filter(({ tags }) => tags?.includes('regression'));
    expect(regression.map(({ id, input }) => [id, classify(input, 'priority')])).toEqual([
      ['crash-and-charge', 'billing'],
      ['feature-and-login', 'account'],
    ]);
    expect(regression.map(({ id, input }) => [id, classify(input, 'first-match')])).toEqual([
      ['crash-and-charge', 'bug'],
      ['feature-and-login', 'other'],
    ]);
  });
});

describe('history and CLI gate', () => {
  it('writes valid JSON Lines histories in isolated directories and cleans up afterward', async () => {
    let usedDir = '';
    await withIsolatedDir(async (rootDir) => {
      usedDir = rootDir;
      const { baseDir, headDir, baseRuns, headRun } = await generateHistories(
        rootDir,
        'first-match',
      );

      expect(baseRuns[0].summary.ok).toBe(true);
      expect(baseRuns[1].summary.ok).toBe(true);
      expect(headRun.summary.ok).toBe(false);

      const baseRead = [];
      for await (const { file, runs, problems } of readRuns([baseDir])) {
        expect(problems, file).toEqual([]);
        baseRead.push(...runs);
      }
      const headRead = [];
      for await (const { file, runs, problems } of readRuns([headDir])) {
        expect(problems, file).toEqual([]);
        headRead.push(...runs);
      }

      expect(baseRead).toHaveLength(2);
      expect(headRead).toHaveLength(1);
      for (const run of [...baseRead, ...headRead]) {
        expect(run.complete).toBe(true);
        const [started] = run.events;
        expect(started).toMatchObject({
          type: 'RunStarted',
          evalName: EVAL_NAME,
          dataset: { size: tickets.length },
          labels: { model: MODEL_LABEL },
        });
      }
      const htmlPath = join(rootDir, 'report.html');
      const htmlReport = invokeCli([
        'report',
        baseDir,
        headDir,
        '--by',
        'model',
        '--out',
        htmlPath,
      ]);
      expect(htmlReport.status).toBe(0);
      expect(readFileSync(htmlPath, 'utf8')).toContain(headRun.runId);
      expect(() => invokeCli(['compare', baseDir, headDir, '--out', htmlPath])).toThrow('--out');
    });

    expect(existsSync(usedDir)).toBe(false);
  });

  it.each([
    ['first-match', 1, true],
    ['priority', 0, false],
  ] as const)(
    'gates the %s candidate by its recorded quality',
    async (revision, status, failed) => {
      await withIsolatedDir(async (rootDir) => {
        const { baseDir, headDir, baseRuns, headRun } = await generateHistories(rootDir, revision);
        const compared = invokeCli([
          'compare',
          baseDir,
          headDir,
          '--fail-on-regression',
          '--format',
          'json',
        ]);
        expect(compared.status).toBe(status);
        expect(compared.stderr).not.toContain('trialkit: wrote ');
        const result = JSON.parse(compared.stdout);
        expect(result.failed).toBe(failed);
        expect(result.failureCategories).toEqual(failed ? ['quality-regression'] : []);
        expect(result.coverage).toMatchObject({ baseline: 6, compared: 6, ratio: 1 });
        expect(result.evals[0].rates.paired).toMatchObject({
          cases: 6,
          baseTrials: 18,
          headTrials: 18,
        });
        expect(result.notCompared).toEqual([]);
        expect(result.evals).toHaveLength(1);
        expect(result.evals[0]).toMatchObject({
          name: EVAL_NAME,
          head: { runId: headRun.runId },
        });
        expect(baseRuns.map((run) => run.runId)).toContain(result.evals[0].base.runId);
        if (failed) {
          expect(result.evals[0].failure.cases).toEqual(['crash-and-charge', 'feature-and-login']);
          expect(result.evals[0].failure.checks).toEqual(['regression-cases']);
          expect(result.evals[0].failure.trialPassRate).toBe(false);
          expect(result.evals[0].rates.paired.change.high).toBeGreaterThan(0);
        } else {
          expect(result.evals[0].failure).toBeNull();
        }
      });
    },
  );
});

// An exit code is a verdict: 1 is a regression. A process that never started, that did not end
// within its limit or that a signal ended has no exit code, and it must not read as a verdict.
describe('cliOutput', () => {
  it('reports a Node startup failure instead of a regression', () => {
    const args = [
      '--import',
      'data:text/javascript,console.log("startup")',
      'no-such-trialkit-entry.cjs',
    ];
    const missing = spawnSync(process.execPath, args, {
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(missing.stdout.trim()).toBe('startup');
    expect(() => cliOutput(missing, 'comparison.txt')).toThrow('no-such-trialkit-entry.cjs');
  });

  it('throws, and does not return the exit code 1, when the process cannot start', () => {
    const missing = spawnSync('trialkit-no-such-command', [], {
      encoding: 'utf8',
      timeout: 120_000,
    });

    expect(() => cliOutput(missing)).toThrow('ENOENT');
  });

  // A real limit on a real child: `spawnSync` blocks until the child ends or its timer kills it, and
  // a fake clock cannot reach another process, so this test waits 200 ms. A child that listens on a
  // port never ends on its own.
  it('throws, and does not return the exit code 1, when the process does not end within its limit', () => {
    const hung = spawnSync(
      process.execPath,
      ['-e', 'require("node:http").createServer().listen(0)'],
      { encoding: 'utf8', timeout: 200 },
    );

    expect(() => cliOutput(hung)).toThrow('ETIMEDOUT');
  });

  it('throws when a signal ended the process', () => {
    expect(() => cliOutput({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' })).toThrow(
      'SIGKILL',
    );
  });
});
