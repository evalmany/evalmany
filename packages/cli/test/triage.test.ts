import type * as ChildProcessModule from 'node:child_process';
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { rerunHint } from '../src/commands/rerun.js';
import { cli, withTempDir } from './helpers.js';

// A hang guard, not a speed bound: a cold runner start takes over 30 s under full-gate load on Windows.
const CHILD_TIMEOUT_MS = 120_000;

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof ChildProcessModule>()),
  spawn: vi.fn(),
}));

const { runs, why, hint, alsoIn, regexHints, vitestFiles, commandByteLimits } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/triage.json', import.meta.url), 'utf8'),
) as {
  runs: { id: string; eval: string; time: string; events: Record<string, unknown>[] }[];
  why: { trials: Record<string, unknown>[] };
  hint: string;
  alsoIn: string;
  regexHints: [string, string][];
  vitestFiles: { file: string; name: string; hint: boolean }[];
  commandByteLimits: { character: string; repeat: number; hint: boolean }[];
};

async function record(
  path: string,
  only?: string,
  runner?: string,
  other?: { file: string; name: string },
) {
  const content = runs.flatMap(({ id, eval: evalName, time, events }) => {
    if (only !== undefined && id !== only) return [];
    const wrap = (event: Record<string, unknown>) =>
      JSON.stringify({ schemaVersion: 1, runId: id, time, ...event });
    let index = 0;
    return [
      wrap({
        type: 'RunStarted',
        evalName,
        labels: {},
        dataset: { id: 'cases', hash: `sha256:${'0'.repeat(64)}`, size: 3 },
        policy: { trials: 2, verdict: { atLeast: 2 }, earlyStop: false, errorRetries: 0 },
        library: { name: 'evalmany', version: '0.1.0' },
      }),
      ...events.map((event) => {
        if (other && event['caseId'] === 'ticket-10')
          return wrap({ ...event, test: { runner: 'vitest', file: other.file, name: other.name } });
        if (!(runner && event['test'])) return wrap(event);
        const name = ['case[1]$', 'case.2'][index++];
        return wrap({
          ...event,
          test: {
            runner,
            file: "evals/Bob's tests.js",
            ...(runner === 'node-test' && { ancestors: ['suite'] }),
            ...(runner === 'jest' && { exact: true }),
            name: runner === 'node-test' ? name : `suite ${name}`,
          },
        });
      }),
    ];
  });
  await writeFile(path, `${content.join('\n')}\n`);
}

it('explains the latest run containing the case without including attachment values', async () => {
  await withTempDir('evalmany-why-', async (folder) => {
    const path = join(folder, 'history.jsonl');
    await record(path);
    const json = await cli('why', 'refund', path, '--format', 'json');
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(why);
    const text = await cli('why', 'refund', path);
    expect(text.stdout).toContain('Missing policy');
    expect(text.stdout).toContain('Judge "quality" (rubric@1:reply)');
    expect(text.stdout).toContain('infrastructure');
    expect(text.stdout).not.toContain('not for display');
    expect(text.stdout.trimEnd()).toMatch(new RegExp(`^${escapeForTest(hint)}$`, 'm'));
    const selected = await cli('why', 'refund', path, '--run', 'earlier', '--eval', 'legacy');
    expect(selected.stdout).not.toContain('Rerun');
    expect(selected.stdout).toContain('pass');
    const pending = await cli('why', 'pending', path, '--format', 'json');
    expect(JSON.parse(pending.stdout)).toMatchObject({
      runId: 'latest',
      outcome: null,
      trials: [{ trial: 1, outcome: null }],
    });
    const unknown = await cli('why', 'ticket-3', path);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/ticket-2.*ticket-10/s);
  });
});

it('names older evals that contain the same case without changing the selected verdict', async () => {
  await withTempDir('evalmany-why-evals-', async (folder) => {
    const newer = join(folder, 'a.jsonl');
    await record(newer, 'failed');
    await record(join(folder, 'b.jsonl'), 'earlier');
    await record(join(folder, 'z.jsonl'), 'archive-started');
    const both = await cli('why', 'refund', folder);
    expect(both.stdout.split('\n')).toContain(alsoIn);
    expect(both.stdout).toContain('"refund": fail');
    for (const filter of [
      ['--eval', 'legacy'],
      ['--run', 'earlier'],
    ]) {
      const selected = await cli('why', 'refund', folder, ...filter);
      expect(selected.stdout).toContain('"refund": pass');
      expect(selected.stdout).not.toContain(alsoIn);
    }
  });
});

it('counts omitted trials, scores, attachments, and Unicode code points', async () => {
  await withTempDir('evalmany-bounded-why-', async (folder) => {
    const path = join(folder, 'history.jsonl');
    await record(path, 'latest');
    const more = [
      ...Array.from({ length: 22 }, (_, i) => ({ type: 'TrialStarted', trial: i + 2 })),
      ...Array.from({ length: 22 }, (_, i) => ({
        type: 'AttachmentAdded',
        trial: 1,
        name: `attachment-${i}`,
        value: 'not shown',
      })),
      {
        type: 'TrialCompleted',
        trial: 1,
        outcome: 'fail',
        durationMs: 0,
        scores: Array.from({ length: 22 }, (_, i) => ({
          name: `score-${i}`,
          version: '1',
          value: 0,
          pass: false,
          reason: '😀'.repeat(301),
        })),
      },
    ].map((event) =>
      JSON.stringify({
        schemaVersion: 1,
        runId: 'latest',
        time: '2026-01-01T00:02:00Z',
        caseId: 'pending',
        ...event,
      }),
    );
    await writeFile(path, `${readFileSync(path, 'utf8')}${more.join('\n')}\n`);
    const result = await cli('why', 'pending', path, '--format', 'json');
    const report = JSON.parse(result.stdout);
    expect(report.omittedTrials).toBe(3);
    expect(report.trials.at(-1)?.trial).toBe(20);
    expect(report.trials[0]).toMatchObject({ omittedAttachments: 2, omittedScores: 2 });
    expect(report.trials[0].scores.at(-1)).toMatchObject({
      name: 'score-19',
      reason: `${'😀'.repeat(300)}… (+1 chars)`,
    });
    expect(report.trials[0].attachments.at(-1)).toBe('attachment-19');
  });
});

it.each(regexHints)(
  'prints a quoted, anchored %s rerun command only for a text report',
  async (runner, command) => {
    await withTempDir('evalmany-triage-', async (folder) => {
      const path = join(folder, 'history.jsonl');
      await record(path, 'failed', runner);
      const report = await cli('report', path, '--format', 'markdown');
      expect(report.code).toBe(0);
      expect(report.stdout.trimEnd().split('\n').at(-1)?.trimStart()).toBe(command);
      const json = await cli('report', path, '--format', 'json');
      expect(json.stdout).not.toContain('Rerun');
    });
  },
);

it.each(vitestFiles)('uses recorded Vitest file evidence for $file / $name', async (other) => {
  await withTempDir('evalmany-vitest-hint-', async (folder) => {
    const path = join(folder, 'history.jsonl');
    await record(path, 'failed', 'vitest', other);
    const result = await cli('why', 'refund', path);
    expect(result.code).toBe(0);
    expect(result.stdout.includes('npx vitest run')).toBe(other.hint);
    const report = await cli('report', path, '--format', 'markdown');
    expect(report.code).toBe(0);
    expect(report.stdout.includes('npx vitest run')).toBe(other.hint);
  });
});

it('rejects --open without an HTML file and advertises both features', async () => {
  const invalid = await cli('report', 'unused', '--format', 'json', '--open');
  expect(invalid.code).toBe(2);
  expect(invalid.stderr).toContain('HTML');
  expect((await cli('report', '--help')).stdout).toContain('--open');
  expect((await cli('why', '--help')).stdout).toContain('--run');
});

it('writes the HTML file before invoking the platform opener, without a shell', async () => {
  await withTempDir('evalmany-open-', async (folder) => {
    const path = join(folder, 'history.jsonl');
    const out = join(folder, 'report with spaces & punctuation.html');
    await record(path, 'failed');
    const mock = vi.mocked(spawn);
    mock.mockImplementationOnce(() => {
      expect(readFileSync(out, 'utf8')).toContain('<!doctype html>');
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', 0, null));
      return child as ChildProcess;
    });
    const result = await cli('report', path, '--out', out, '--open');
    expect(result.code).toBe(0);
    const written = await realpath(out);
    const expected =
      process.platform === 'win32'
        ? [
            join(process.env['SystemRoot'] ?? '', 'System32', 'rundll32.exe'),
            ['url.dll,FileProtocolHandler', written],
          ]
        : [process.platform === 'darwin' ? 'open' : 'xdg-open', [written]];
    expect(mock).toHaveBeenLastCalledWith(...expected, expect.objectContaining({ shell: false }));
    mock.mockImplementationOnce(() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('error', new Error('Opener unavailable')));
      return child as ChildProcess;
    });
    const failed = await cli('report', path, '--out', out, '--open');
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain('Opener unavailable');
    expect(failed.stderr).toContain('report with spaces & punctuation.html');
    expect(readFileSync(out, 'utf8')).toContain('<!doctype html>');
  });
});

it.skipIf(process.platform === 'win32')(
  'opens the file reached by traversal through a symlink',
  async () => {
    await withTempDir('evalmany-open-link-', async (folder) => {
      const target = join(folder, 'child');
      await mkdir(join(target, 'nested'), { recursive: true });
      await symlink(join(target, 'nested'), join(folder, 'link'), 'dir');
      const path = join(folder, 'history.jsonl');
      await record(path, 'failed');
      const out = `${folder}/link/../report.html`;
      vi.mocked(spawn).mockImplementationOnce(() => {
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('close', 0, null));
        return child as ChildProcess;
      });
      expect((await cli('report', path, '--out', out, '--open')).code).toBe(0);
      expect(vi.mocked(spawn).mock.lastCall?.[1]).toEqual([await realpath(out)]);
      expect(readFileSync(join(target, 'report.html'), 'utf8')).toContain('<!doctype html>');
    });
  },
);

it('bounds warnings across files', async () => {
  await withTempDir('evalmany-warnings-', async (folder) => {
    for (let i = 0; i < 13; i++) await writeFile(join(folder, `${i}.jsonl`), '!\\n');
    const path = join(folder, 'good.jsonl');
    await record(path, 'failed');
    const answer = await cli('why', 'refund', folder, '--format', 'json');
    expect(JSON.parse(answer.stdout)).toEqual(why);
    expect(answer.stderr.trimEnd().split('\n')).toHaveLength(11);
    expect(answer.stderr).toContain('3 more history warnings');
  });
});

it.each(commandByteLimits)('checks the UTF-8 byte limit of a rerun command ($repeat)', (row) => {
  const prefix = row.character.repeat(row.repeat);
  const cases = [1, 2].map((index) => ({
    outcome: 'fail' as const,
    test: { runner: 'vitest' as const, file: 'evals.test.js', name: `${prefix}${index}` },
  }));
  expect(rerunHint(cases).startsWith('Rerun')).toBe(row.hint);
});

it('withholds Node hints for glob paths and ambiguous ancestor names', () => {
  const target = {
    runner: 'node-test',
    file: 'evals.test.mjs',
    name: 'bad',
    ancestors: ['suite'],
  } as const;
  expect(rerunHint([{ outcome: 'fail', test: { ...target, file: '[e]vals.test.mjs' } }])).toBe('');
  expect(rerunHint([{ outcome: 'fail', test: { ...target, ancestors: ['A > B'] } }])).toBe('');
});

it.each(['node-test', 'vitest', 'jest'] as const)(
  'reruns recorded %s failures without a passing sibling or a same-named test',
  async (runner) => {
    await withTempDir('evalmany-rerun-', async (folder) => {
      const file = runner === 'jest' ? 'evals.test.cjs' : 'evals.test.mjs';
      const { imports, args, patternFrom } = runnerFixture(runner, file);
      if (runner === 'vitest') {
        // The fixture must run even when the persistent module cache is unavailable.
        await writeFile(
          join(folder, 'vitest.config.mjs'),
          `export default { test: { fsModuleCachePath: './${file}/module-cache' } };`,
        );
      }
      await writeFile(
        join(folder, file),
        `
${imports}
describe('outer', () => {
  describeEval('my eval', { task: (input) => input }, it => {
    it('bad[1]$', async ({ run }) => { await run('bad'); appendFileSync('calls', 'bad\\n'); throw new Error('fail'); });
    it('pass', async ({ run }) => { await run('pass'); appendFileSync('calls', 'pass\\n'); });
  });
});
describe('other', () => test('bad[1]$', () => appendFileSync('calls', 'other\\n')));
`,
      );
      const calls = join(folder, 'calls');
      await writeFile(calls, '');
      const first = spawnSync(process.execPath, args(), {
        cwd: folder,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
      });
      expect(first.status, first.stdout + first.stderr).toBe(1);
      expect(readFileSync(calls, 'utf8'), first.stdout + first.stderr).toContain('other\n');
      await writeFile(calls, '');
      const result = await cli('why', 'bad[1]$', join(folder, 'eval-results'));
      const command = result.stdout.trimEnd().split('\n').at(-1);
      const pattern = patternFrom.exec(command ?? '')?.[1];
      expect(pattern, result.stdout + result.stderr).toBeDefined();
      const rerun = spawnSync(process.execPath, args(pattern), {
        cwd: folder,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
      });
      expect(rerun.status, rerun.stdout + rerun.stderr).toBe(1);
      expect(readFileSync(calls, 'utf8'), rerun.stdout + rerun.stderr).toBe('bad\n');
    });
  },
);

it('withholds a node:test hint when a literal separator looks like nesting', async () => {
  await withTempDir('evalmany-node-ancestors-', async (folder) => {
    const file = 'evals.test.mjs';
    const { imports, args } = runnerFixture('node-test', file);
    await writeFile(
      join(folder, file),
      `
${imports}
describe('A > B', () => describeEval('triage', { task: input => input }, it => {
  it('US', async ({ run }) => { await run(1); throw Error('fail'); });
}));
describe('A B', () => describe('triage', () => test('US', () => {})));
`,
    );
    const run = spawnSync(process.execPath, args(), {
      cwd: folder,
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(run.status, run.stdout + run.stderr).toBe(1);
    const result = await cli('why', 'US', join(folder, 'eval-results'));
    expect(result.stdout).toContain('"US": fail');
    expect(result.stdout).not.toContain('Rerun');
  });
});

it('withholds a node:test hint when its pattern selects another eval suite', async () => {
  await withTempDir('evalmany-node-suite-', async (folder) => {
    const file = 'evals.test.mjs';
    const { imports, args } = runnerFixture('node-test', file);
    await writeFile(
      join(folder, file),
      `
${imports}
describe('outer', () => {
  describeEval('refund', { task: input => input }, it => {
    it('eligible', async ({ run }) => { await run(1); throw Error('fail'); });
  });
  describeEval('refund eligible', { task: input => input }, it => {
    it('unrelated', async ({ run }) => { await run(1); });
  });
});
`,
    );
    const run = spawnSync(process.execPath, args(), {
      cwd: folder,
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(run.status, run.stdout + run.stderr).toBe(1);
    const result = await cli('why', 'eligible', join(folder, 'eval-results'));
    expect(result.stdout).toContain('"eligible": fail');
    expect(result.stdout).not.toContain('Rerun');
  });
});

it('withholds a Jest hint for case-only collisions', async () => {
  await withTempDir('evalmany-jest-case-', async (folder) => {
    const file = 'evals.test.cjs';
    const { imports, args } = runnerFixture('jest', file);
    await writeFile(
      join(folder, file),
      `
${imports}
describeEval('triage', { task: (input) => input }, it => {
  it('US', async ({ run }) => { await run(1); throw Error('fail'); });
  it('us', async ({ run }) => { await run(1); });
});
`,
    );
    const run = spawnSync(process.execPath, args(), {
      cwd: folder,
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
    });
    expect(run.status, run.stdout + run.stderr).toBe(1);
    const result = await cli('why', 'US', join(folder, 'eval-results'));
    expect(result.stdout).toContain('"US": fail');
    expect(result.stdout).not.toContain('Rerun');
  });
});

it.each(['jest', 'node-test', 'vitest'] as const)(
  'counts other tests selected by a real %s rerun',
  async (runner) => {
    await withTempDir('evalmany-collision-', async (folder) => {
      const file = runner === 'jest' ? 'evals.test.cjs' : 'evals.test.mjs';
      const { imports, args, patternFrom } = runnerFixture(runner, file);
      const setup =
        runner === 'jest'
          ? `
function evalFor(name, model) {
  describeEval(name, { task: input => input, labels: { model } }, it => {
    it('US', async ({ run }) => { await run(1); appendFileSync('calls', model + '\\n'); if (model === 'B') throw Error('fail'); });
  });
}
evalFor('outer triage', 'A');
describe('outer', () => evalFor('triage', 'B'));
evalFor('outer triage', 'C');
`
          : `
for (const model of ['A', 'B', 'C']) describeEval('triage', { task: (input) => input, labels: { model } }, it => {
  it('US', async ({ run }) => { await run(1); appendFileSync('calls', model + '\\n'); if (model === 'B') throw Error('fail'); });
});`;
      await writeFile(join(folder, file), `${imports}\n${setup}`);
      const run = spawnSync(process.execPath, args(), {
        cwd: folder,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
      });
      expect(run.status, run.stdout + run.stderr).toBe(1);
      const history = await cli('report', join(folder, 'eval-results'), '--format', 'json');
      const selected = (
        JSON.parse(history.stdout).evals as {
          series: { runs: { labels: { model: string }; runId: string }[] }[];
        }[]
      )
        .flatMap((entry) => entry.series.flatMap((series) => series.runs))
        .find((result) => result.labels.model === 'B');
      expect(selected).toBeDefined();
      const whyFail = await cli(
        'why',
        'US',
        join(folder, 'eval-results'),
        '--run',
        selected?.runId ?? '',
      );
      expect(whyFail.stdout).toContain(
        '\nalso reruns: 2 other recorded tests with the same name\n',
      );
      const pattern = patternFrom.exec(whyFail.stdout.trimEnd().split('\n').at(-1) ?? '')?.[1];
      expect(pattern).toBeDefined();
      await writeFile(join(folder, 'calls'), '');
      const rerun = spawnSync(process.execPath, args(pattern), {
        cwd: folder,
        encoding: 'utf8',
        timeout: CHILD_TIMEOUT_MS,
      });
      expect(rerun.status, rerun.stdout + rerun.stderr).toBe(1);
      expect(
        readFileSync(join(folder, 'calls'), 'utf8').trim().split('\n').sort(),
        rerun.stdout + rerun.stderr,
      ).toEqual(['A', 'B', 'C']);
    });
  },
);

function runnerFixture(runner: 'node-test' | 'vitest' | 'jest', file: string) {
  if (runner === 'jest') {
    const adapter = fileURLToPath(new URL('../../jest/dist/cjs/index.js', import.meta.url));
    const bin = fileURLToPath(new URL('../../jest/node_modules/jest/bin/jest.js', import.meta.url));
    return {
      imports: `const { appendFileSync } = require('node:fs');\nconst { describeEval } = require(${JSON.stringify(adapter)});`,
      args: (pattern?: string) => [
        bin,
        '--runInBand',
        '--config',
        '{}',
        '--runTestsByPath',
        file,
        ...(pattern ? ['-t', pattern] : []),
      ],
      patternFrom: /^npx jest --runTestsByPath '\.\/evals\.test\.cjs' -t '(.+)'$/,
    };
  }
  const adapter = new URL(`../../${runner}/dist/esm/index.js`, import.meta.url).href;
  const framework =
    runner === 'vitest'
      ? new URL('../../../node_modules/vitest/dist/index.js', import.meta.url).href
      : 'node:test';
  const imports = `import { appendFileSync } from 'node:fs';\nimport { describe, test } from ${JSON.stringify(framework)};\nimport { describeEval } from ${JSON.stringify(adapter)};`;
  if (runner === 'vitest') {
    const bin = fileURLToPath(new URL('../../../node_modules/vitest/vitest.mjs', import.meta.url));
    return {
      imports,
      args: (pattern?: string) => [
        bin,
        'run',
        pattern ? `./${file}` : file,
        '--maxWorkers=1',
        // Do not depend on the persistent module cache of an enclosing workspace.
        '--no-fsModuleCache',
        ...(pattern ? ['-t', pattern] : []),
      ],
      patternFrom: /^npx vitest run '\.\/evals\.test\.mjs' -t '(.+)'$/,
    };
  }
  return {
    imports,
    args: (pattern?: string) => [
      '--test',
      ...(pattern ? [`--test-name-pattern=${pattern}`] : []),
      file,
    ],
    patternFrom: /^node --test --test-name-pattern='(.+)' '\.\/evals\.test\.mjs'$/,
  };
}

function escapeForTest(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
