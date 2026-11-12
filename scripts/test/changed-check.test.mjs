import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listChanged, notCopied, selectionProblems } from '../changed-check.mjs';

// `changed-check.mjs` compares the tests that `vitest --changed` selects with a list for each kind
// of change. These tests give its rules a selection that is wrong, and a Vitest that fails.

const CHANGE = { name: 'a prompt change', file: 'src/triage.ts' };

describe('the tests that a change selects', () => {
  it('have no problem when they are the expected ones', () => {
    expect(
      selectionProblems(
        CHANGE,
        ['[unit] a.test.ts', '[replay] b.test.ts'],
        ['[unit] a.test.ts', '[replay] b.test.ts'],
      ),
    ).toEqual([]);
    expect(selectionProblems({ name: 'a docs change', file: 'README.md' }, [], [])).toEqual([]);
  });

  it('name the tests that the selection misses: a prompt change that skips an eval is the worst case', () => {
    expect(
      selectionProblems(CHANGE, ['[unit] a.test.ts'], ['[unit] a.test.ts', '[replay] b.test.ts']),
    ).toEqual([
      'a prompt change (examples/support-triage/src/triage.ts): vitest --changed selected the wrong tests',
      '    missing:    [replay] b.test.ts',
    ]);
  });

  it('name the tests that it selects too many, which rerun an eval for nothing', () => {
    expect(
      selectionProblems({ name: 'a docs change', file: 'README.md' }, ['[unit] a.test.ts'], []),
    ).toEqual([
      'a docs change (examples/support-triage/README.md): vitest --changed selected the wrong tests',
      '    unexpected: [unit] a.test.ts',
    ]);
  });

  it('name both kinds of difference', () => {
    const problems = selectionProblems(CHANGE, ['[unit] c.test.ts'], ['[unit] a.test.ts']);

    expect(problems.slice(1)).toEqual([
      '    missing:    [unit] a.test.ts',
      '    unexpected: [unit] c.test.ts',
    ]);
  });
});

describe('the Vitest that lists the changed tests', () => {
  const copy = join('/work', 'repo', 'examples', 'support-triage');
  const answer = (result) => {
    const calls = [];
    const spawn = (command, args, options) => {
      calls.push({ command, args, options });
      return result;
    };
    return { spawn, calls };
  };

  it('gives the sorted tests of each project, as `[project] path`, with the options that it needs', () => {
    const files = [
      { file: join(copy, 'test', 'b.test.ts'), projectName: 'unit' },
      { file: join(copy, 'evals', 'a.eval.test.ts'), projectName: 'replay' },
    ];
    const { spawn, calls } = answer({ status: 0, stdout: JSON.stringify(files), stderr: '' });

    expect(listChanged(copy, 'vitest.mjs', ['--project', 'unit'], spawn)).toEqual([
      '[replay] evals/a.eval.test.ts',
      '[unit] test/b.test.ts',
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual([
      'vitest.mjs',
      'list',
      '--changed',
      'HEAD',
      '--filesOnly',
      '--json',
      '--project',
      'unit',
    ]);
    expect(calls[0].options.cwd).toBe(copy);
    expect(calls[0].options.timeout).toBeGreaterThan(0);
  });

  it('throws for a Vitest that did not finish, so that a crash is not "no test selected"', () => {
    const { spawn } = answer({ error: new Error('spawnSync ETIMEDOUT') });

    expect(() => listChanged(copy, 'vitest.mjs', [], spawn)).toThrow(
      'vitest list did not finish: spawnSync ETIMEDOUT',
    );
  });

  it('throws for a Vitest that exits with an error, with what it printed', () => {
    const { spawn } = answer({ status: 1, stdout: '', stderr: 'boom' });

    expect(() => listChanged(copy, 'vitest.mjs', [], spawn)).toThrow(
      'vitest list exited with 1:\nboom',
    );
  });

  it('throws for a Vitest that exits with 0 and prints no JSON', () => {
    const { spawn } = answer({ status: 0, stdout: 'No test files found', stderr: '' });

    expect(() => listChanged(copy, 'vitest.mjs', [], spawn)).toThrow(
      'vitest list printed no JSON:\nNo test files found',
    );
  });
});

describe('the copy of the example', () => {
  it('leaves out the folders that no module imports, with the separator of the system', () => {
    expect(notCopied('node_modules')).toBe(true);
    expect(notCopied(join('eval-results', 'run.jsonl'))).toBe(true);
    expect(notCopied(join('evals', 'cassettes', 'calibration.json'))).toBe(true);
    expect(notCopied(join('evals', 'cassettes-extra.json'))).toBe(false);
    expect(notCopied(join('src', 'triage.ts'))).toBe(false);
  });
});
