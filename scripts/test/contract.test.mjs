import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runEval } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import {
  capabilities,
  events,
  matcherTables,
  nameFilters,
  refusalTables,
} from '../../fixtures/contract/expected.mjs';
import jestHarness from '../../fixtures/contract/jest/harness.mjs';
import nodeTestHarness from '../../fixtures/contract/node-test/harness.mjs';
import shared from '../../fixtures/contract/shared.cjs';
import {
  acquireWorkspaceLocks,
  checkRun,
  checkWorkerFilter,
  compareEvents,
  compareSuiteErrors,
  compareTests,
  errorRecord,
  expectedTests,
  firstUserFile,
  formatFailure,
  matches,
  parseEvent,
  readEvents,
  runWorkspaces,
  staleCopies,
} from '../contract.mjs';
import { scratchFolders } from './helpers.mjs';

const scratch = scratchFolders();

describe('contract comparisons', () => {
  it('matches nested values and regular expressions without ignoring extra fields', () => {
    expect(matches({ value: ['pass 2/2'] }, { value: [/^pass/] })).toBe(true);
    expect(matches({ value: ['fail 0/2'] }, { value: [/^pass/] })).toBe(false);
    expect(matches({ value: 1, extra: true }, { value: 1 })).toBe(false);
  });

  it('detects missing, unexpected, duplicate and differently reported tests', () => {
    const record = { name: 'suite > case', state: 'passed', errors: [], annotations: [] };
    const expected = { 'suite > case': { state: 'passed' } };
    expect(compareTests([record], expected)).toEqual([]);
    expect(compareTests([], expected)).toEqual([expect.stringContaining('missing test')]);
    expect(compareTests([record, record], expected)).toEqual([
      expect.stringContaining('more than once'),
    ]);
    expect(compareTests([{ ...record, state: 'failed' }], expected)).toEqual([
      expect.stringContaining('expected'),
    ]);
    expect(compareTests([record], {})).toEqual([expect.stringContaining('unexpected test')]);
  });

  it.each([
    ['failed', 0, null],
    ['passed', 1, null],
    ['passed', null, 'SIGTERM'],
  ])('rejects a reported %s with exit %s and signal %s', async (state, code, signal) => {
    const dir = scratch('trialkit-contract-exit-');
    const record = { name: 'suite > case', state, errors: [], annotations: [] };
    const harness = {
      name: 'node-test',
      command: () => [
        '--input-type=module',
        '-e',
        `
        import { writeFileSync } from 'node:fs';
        writeFileSync(process.env.TRIALKIT_CONTRACT_REPORT, ${JSON.stringify(
          JSON.stringify({
            tests: [record],
            errors: {},
          }),
        )});
        ${signal ? `process.kill(process.pid, '${signal}')` : `process.exitCode = ${code}`};
      `,
      ],
    };
    const checked = await checkRun(dir, harness, {
      name: 'exit probe',
      invocations: [[]],
      tests: { [record.name]: { state } },
      suiteErrors: {},
      events: {},
    });
    expect(checked.problems).toEqual([expect.stringContaining('runner exited')]);
  });

  it.each(['CaseCompleted', 'CheckCompleted'])(
    'rejects duplicate %s events before completion',
    async (type) => {
      const dir = scratch('trialkit-contract-events-');
      const recorded = [];
      await runEval(
        {
          name: 'duplicate',
          dataset: { cases: [{ id: 'a', input: 1 }] },
          task: (input) => input,
          scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
          checks: [{ name: 'check', evaluate: () => ({ value: 1, pass: true }) }],
        },
        {
          reporters: [
            {
              onEvent(event) {
                recorded.push(event);
              },
            },
          ],
        },
      );
      const terminal = recorded.find((event) => event.type === type);
      expect(terminal).toBeDefined();
      recorded.splice(-1, 0, terminal);
      writeFileSync(
        join(dir, `duplicate.${recorded[0].runId}.jsonl`),
        `${recorded.map((event) => JSON.stringify(event)).join('\n')}\n`,
      );
      expect(readEvents(dir).eventProblems).toEqual([expect.stringContaining(`duplicate ${type}`)]);
    },
  );

  it('checks each shard exit against its own reported tests rather than their union', async () => {
    const dir = scratch('trialkit-contract-shard-');
    const harness = {
      name: 'node-test',
      command: (_dir, [state]) => [
        '--input-type=module',
        '-e',
        `
        import { writeFileSync } from 'node:fs';
        writeFileSync(process.env.TRIALKIT_CONTRACT_REPORT, ${JSON.stringify(
          JSON.stringify({
            tests: [{ name: `suite > ${state}`, state, errors: [], annotations: [] }],
            errors: {},
          }),
        )});
        process.exitCode = ${state === 'failed' ? 1 : 0};
      `,
      ],
    };
    const checked = await checkRun(dir, harness, {
      name: 'shard exits',
      invocations: [['failed'], ['passed']],
      tests: { 'suite > failed': { state: 'failed' }, 'suite > passed': { state: 'passed' } },
      suiteErrors: {},
      events: {},
    });
    expect(checked.problems).toEqual([]);
  });

  it('compares suite errors and reports incomplete or missing runs', () => {
    const can = { suiteErrors: 'suite' };
    expect(compareSuiteErrors({ suite: ['Error: bad'] }, { suite: ['Error: bad'] }, can)).toEqual(
      [],
    );
    expect(compareSuiteErrors({}, { suite: ['Error: bad'] }, can)).toHaveLength(1);
    const expected = { eval: { cases: { a: 'pass 1/1' }, checks: {} } };
    const run = { ...expected.eval, completed: true };
    expect(compareEvents({ eval: [run] }, expected)).toEqual([]);
    expect(compareEvents({ eval: [{ ...run, completed: false }] }, expected)).toHaveLength(1);
    expect(compareEvents({}, expected)).toHaveLength(1);
  });

  it('rejects malformed and schema-invalid event lines', () => {
    const problems = [];
    expect(parseEvent('', 'events:1', problems)).toEqual([]);
    expect(parseEvent('{', 'events:2', problems)).toEqual([]);
    expect(parseEvent('{"type":"Unknown"}', 'events:3', problems)).toEqual([{ type: 'Unknown' }]);
    expect(problems).toEqual([
      expect.stringContaining('not JSON'),
      expect.stringContaining('events:3 Unknown'),
    ]);
  });

  it('finds the first user frame and preserves the error and its causes', () => {
    const stack =
      'Error: bad\n    at dep (/a/node_modules/p/index.js:2:1)\n    at run (C:\\work\\suite.test.ts:3:4)';
    expect(firstUserFile(stack)).toBe('suite.test.ts');
    expect(firstUserFile('Error: no stack')).toBeUndefined();
    expect(errorRecord({ name: 'Error', message: 'bad', stack, causes: ['Error: cause'] })).toEqual(
      {
        name: 'Error',
        message: 'bad',
        causes: ['Error: cause'],
        at: 'suite.test.ts',
      },
    );
  });

  it('distinguishes missing injected packages from stale builds', () => {
    expect(staleCopies(scratch('trialkit-contract-test-'), ['core'])).toEqual([
      expect.stringContaining('run pnpm install'),
    ]);
  });

  it('shares bounded cause rendering and shard arguments across reporters', () => {
    const cause = { message: 'outer', cause: { name: 'TypeError', message: 'inner' } };
    expect(shared.causesOf(cause, 'Error')).toEqual(['Error: outer', 'TypeError: inner']);
    expect(shared.causesOf(null)).toEqual([]);
    expect(shared.shard(1, 2)).toEqual(['--shard=1/2']);
  });

  it('runs node:test contract files serially in every invocation mode', () => {
    const dir = scratch('trialkit-contract-node-workers-');
    writeFileSync(join(dir, 'run-guard.test.mjs'), '');
    const commands = [
      nodeTestHarness.command(dir, []),
      nodeTestHarness.command(dir, nodeTestHarness.nameFilter('guard-hangs$')),
      nodeTestHarness.command(dir, nodeTestHarness.shard(1, 2)),
      nodeTestHarness.command(dir, nodeTestHarness.shard(2, 2)),
      nodeTestHarness.skipFilter.command(dir, nodeTestHarness.skipFilter.args),
      nodeTestHarness.only.command(dir),
      nodeTestHarness.abort.command(dir),
    ];
    for (const command of commands) {
      expect(command.filter((arg) => arg.startsWith('--test-concurrency'))).toEqual([
        '--test-concurrency=1',
      ]);
    }
  });

  it('derives event trial counts including errors that do not count toward the verdict', () => {
    expect(events['form errors'].cases['another input']).toBe('error 1/2');
    expect(matcherTables.events['matcher timeout isolation'].cases['late continuation']).toBe(
      'pass 1/2',
    );
    expect(refusalTables(['fake timers']).events['form fake timers'].cases).toEqual({
      'fake timers': 'error 1/2',
    });
  });

  it('derives filtered check notes from the same checks recorded in events', () => {
    const filter = nameFilters.find(({ pattern }) => pattern === 'set checks');
    expect(filter.events.outcomes.checks).toEqual({
      'core cases pass': 'skip: partial: 0 of 3 cases ran',
      'stable cases pass': 'skip: partial: 0 of 2 cases ran',
    });
    expect(filter.tests['outcomes > set checks']).toEqual({
      state: 'skipped',
      note: '- core cases pass: skip — partial: 0 of 3 cases ran; - stable cases pass: skip — partial: 0 of 2 cases ran',
    });
  });

  it('rejects a Jest shim whose actual engine is a different version', () => {
    const root = scratch('trialkit-contract-test-');
    const install = (parent, name) => {
      const dir = join(parent, 'node_modules', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '29.0.0' }));
      return dir;
    };
    // pnpm links the top-level shim to its store; dependencies resolve from the real package.
    const jest = install(join(root, 'store'), 'jest');
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(jest, join(root, 'node_modules', 'jest'), 'junction');
    const core = install(jest, '@jest/core');
    const config = install(core, 'jest-config');
    const circus = install(config, 'jest-circus');
    const runtime = install(circus, 'jest-runtime');
    install(circus, 'jest-snapshot');
    install(runtime, '@jest/globals');
    expect(jestHarness.version(root)).toBe('29.0.0');
    writeFileSync(
      join(circus, 'package.json'),
      JSON.stringify({ name: 'jest-circus', version: '29.7.0' }),
    );
    expect(() => jestHarness.version(root)).toThrow(/jest-circus is 29\.7\.0/);
  });
});

describe('Jest worker filtering', () => {
  const filter = nameFilters.find(({ pattern }) => pattern === 'overlap-first$');
  const selectedName = 'concurrency > overlap-first';
  const harness = {
    name: 'jest',
    nameFilter: (pattern) => ['-t', pattern],
    workerFilter: { command: () => [] },
  };
  // The selected test passes and the worker reports every other test as skipped.
  const records = Object.keys(expectedTests(capabilities.jest)).map((name) => ({
    name,
    state: name === selectedName ? 'passed' : 'skipped',
    errors: [],
  }));
  const passing = {
    records,
    errors: {},
    eventProblems: [],
    events: { concurrency: [{ ...filter.events.concurrency, completed: true }] },
    exitCode: 0,
    signal: null,
  };
  const withState = (name, state) =>
    records.map((record) => (record.name === name ? { ...record, state } : record));

  it('accepts one passing selected test with completed events', async () => {
    const result = await checkWorkerFilter('', harness, async () => passing);
    expect(result.problems).toEqual([]);
  });

  it.each([
    ['selected test failed', { records: withState(selectedName, 'failed') }],
    ['selected test missing', { records: records.filter(({ name }) => name !== selectedName) }],
    ['unexpected test ran', { records: withState('outcomes > passes', 'passed') }],
    [
      'unknown test ran',
      { records: [...records, { name: 'another case', state: 'skipped', errors: [] }] },
    ],
    ['suite hook failed', { errors: { file: ['Error: closing failed'] } }],
    ['runner failed', { exitCode: 1 }],
    ['runner was killed', { exitCode: null, signal: 'SIGTERM' }],
  ])('rejects a %s even if the events match', async (_name, overrides) => {
    const result = await checkWorkerFilter('', harness, async () => ({ ...passing, ...overrides }));
    expect(result.problems.length).toBeGreaterThan(0);
  });
});

describe('workspace execution', () => {
  it('names a throwing run and retains the original error and stack', async () => {
    const cause = new Error('runner exploded');
    cause.stack = 'Error: runner exploded\n    at original-run-site:42:3';
    const run = {
      name: 'worker -t',
      check: async () => {
        throw cause;
      },
    };
    let failure;
    try {
      await checkRun('', {}, run);
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ cause, message: expect.stringContaining('worker -t') });
    expect(formatFailure(failure)).toContain('original-run-site:42:3');
  });

  it('locks every selected workspace atomically and rolls back on a conflict', () => {
    const root = scratch('trialkit-contract-test-');
    const dirs = ['a', 'b', 'c'].map((name) => join(root, name));
    for (const dir of dirs) mkdirSync(dir);
    const release = acquireWorkspaceLocks(dirs.slice(0, 2));
    try {
      expect(() => acquireWorkspaceLocks([dirs[2], dirs[0]])).toThrow(/another contract run/);
      expect(existsSync(join(dirs[2], '.contract-lock'))).toBe(false);
      expect(existsSync(join(dirs[0], '.contract-lock'))).toBe(true);
    } finally {
      release();
    }
    expect(dirs.every((dir) => !existsSync(join(dir, '.contract-lock')))).toBe(true);
  });

  it('refuses a second driver before it can use a locked workspace', () => {
    const root = join(import.meta.dirname, '../..');
    const release = acquireWorkspaceLocks([join(root, 'fixtures/node-test')]);
    try {
      const child = spawnSync(process.execPath, [join(root, 'scripts/contract.mjs'), 'node-test'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(child.error).toBeUndefined();
      expect(child.status).toBe(1);
      expect(child.stderr).toContain('another contract run uses');
    } finally {
      release();
    }
  });

  it('runs at most two workspaces concurrently and keeps result order', async () => {
    const gates = Array.from({ length: 3 }, () => Promise.withResolvers());
    const thirdStarted = Promise.withResolvers();
    const started = [];
    const result = runWorkspaces([0, 1, 2], 2, async (index) => {
      started.push(index);
      if (index === 2) thirdStarted.resolve();
      return gates[index].promise;
    });
    expect(started).toEqual([0, 1]);
    gates[1].resolve('second');
    await thirdStarted.promise;
    expect(started).toEqual([0, 1, 2]);
    gates[2].resolve('third');
    gates[0].resolve('first');
    await expect(result).resolves.toEqual(['first', 'second', 'third']);
  });
});
