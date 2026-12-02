// `pnpm test` replays the recorded promotion check of the row `candidate`: no network, no key, no
// fee. The replay answers every case of both configs from `cassette.json`, and `trialkit compare`
// decides as it did for the recording. A change to a row of `db.json`, a prompt or a ticket makes a
// request that the cassette does not hold: a case ends in `error`, and this test fails. README.md
// shows how to record again.
import { spawnSync } from 'node:child_process';
import type { RunStarted, TrialCompleted, TrialkitEvent } from '@trialkit/core';
import { expect, it } from 'vitest';
import { checkPromotion, cliOutput, describeDecision, withoutStacks } from './promote.ts';
import { PRODUCTION, readConfig } from './src/db.ts';

it('replays the recorded check: the candidate regresses, so it does not replace production', async () => {
  const started: RunStarted[] = [];
  const { status, runs, stderr } = await checkPromotion('candidate', 'replay', [
    {
      onEvent(event) {
        if (event.type === 'RunStarted') started.push(event);
      },
    },
  ]);
  const [production, candidate] = runs;

  // Each run records the config of its row, so that a report can group the runs by config.
  expect(started.map(({ config }) => config)).toEqual([
    readConfig(PRODUCTION),
    readConfig('candidate'),
  ]);
  // The cassette is current: every case of both runs got a verdict.
  for (const { result } of runs) {
    expect(result.cases.filter(({ outcome }) => outcome === 'error')).toEqual([]);
  }
  // The decision is a regression, not a failure to compare: production passes, and the candidate
  // fails a case that must never fail.
  expect(production.result.summary.ok).toBe(true);
  expect(
    candidate.result.cases.filter(
      ({ outcome, tags }) => outcome === 'fail' && tags.includes('regression'),
    ),
  ).not.toEqual([]);
  expect(status).toBe(1);
  expect(stderr).toMatch(/regression/i);
  expect(stderr).not.toContain('trialkit: wrote ');
});

// Neither case starts a run: a row that does not exist has no config, and a config cannot regress
// against itself, so a gate that passed there would pass for nothing.
it.each([
  [PRODUCTION, `The candidate must be another row than "${PRODUCTION}"`],
  ['missing', 'The database has no config "missing"'],
])('rejects the candidate %s before any run', async (candidate, message) => {
  await expect(checkPromotion(candidate, 'replay')).rejects.toThrow(message);
});

// The recorded candidate is blocked, so only this test sees the update of a candidate that passes.
it('prints the update for a candidate that passes: the row, the candidate and the tested hash', () => {
  const text = describeDecision('candidate', 0, `sha256:${'ab'.repeat(32)}`);

  expect(text).toContain('Promote "candidate"');
  expect(text).toContain('set the config of "production" to the config of "candidate"');
  expect(text).toContain('sha256:abababababab…');
});

// Any code but 0 blocks: 1 is a regression or nothing to compare, and 2 is a bad argument.
it.each([1, 2])('prints no update when trialkit compare exits with %i', (status) => {
  const text = describeDecision('candidate', status, `sha256:${'ab'.repeat(32)}`);

  expect(text).toContain('Do not promote "candidate"');
  expect(text).not.toContain('set the config');
});

/** A `TrialCompleted` event of the case `case`, with the outcome and the error that a test gives. */
const trialCompleted = (rest: Pick<TrialCompleted, 'outcome' | 'error'>): TrialCompleted => ({
  schemaVersion: 1,
  runId: 'run',
  time: '2026-01-01T00:00:00.000Z',
  type: 'TrialCompleted',
  caseId: 'case',
  trial: 1,
  scores: [],
  durationMs: 1,
  ...rest,
});

const error = {
  name: 'TypeError',
  message: 'fetch failed',
  stack:
    'TypeError: fetch failed\n    at file:///C:/Users/ada/app/node_modules/openai/index.js:1:1',
  cause: {
    name: 'Error',
    message: 'read ECONNRESET',
    stack: 'Error: read ECONNRESET\n    at /home/ada/app/net.js:2:2',
    cause: {
      name: 'Error',
      message: 'socket hang up',
      stack: 'Error: socket hang up\n    at /Users/ada/x.js:3:3',
    },
  },
};

// A history that goes into git must not name the folders of the machine that recorded it. An outage
// ends a trial in `error`. A task that throws a reply it cannot read, as `classify` does, ends it in
// `fail`. Both trials carry the error with its stack.
it.each(['error', 'fail'] as const)(
  'writes no stack to a history, not even the stack of a cause (%s trial)',
  async (outcome) => {
    const written: TrialkitEvent[] = [];
    const trial = trialCompleted({ outcome, error });

    const { signal } = new AbortController();
    await withoutStacks({
      onEvent: (event, given) => {
        expect(given).toBe(signal);
        written.push(event);
      },
    }).onEvent(trial, signal);

    expect(written).toStrictEqual([
      {
        ...trial,
        error: {
          name: 'TypeError',
          message: 'fetch failed',
          cause: {
            name: 'Error',
            message: 'read ECONNRESET',
            cause: { name: 'Error', message: 'socket hang up' },
          },
        },
      },
    ]);
  },
);

it('passes an event without an error on as it is, and closes the reporter that it wraps', async () => {
  const written: TrialkitEvent[] = [];
  let closed = 0;
  const reporter = withoutStacks({
    onEvent: (event) => void written.push(event),
    close: () => void closed++,
  });
  const started: TrialkitEvent = {
    schemaVersion: 1,
    runId: 'run',
    time: '2026-01-01T00:00:00.000Z',
    type: 'TrialStarted',
    caseId: 'case',
    trial: 1,
  };
  const passed = trialCompleted({ outcome: 'pass' });

  await reporter.onEvent(started);
  await reporter.onEvent(passed);
  await reporter.close?.();

  expect(written).toStrictEqual([started, passed]);
  expect(closed).toBe(1);
});

// An exit code is a verdict: 1 is a regression. A process that never started, that did not end
// within its limit or that a signal ended has no exit code, and it must not read as a verdict.
it('reports a Node startup failure instead of a promotion verdict', () => {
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

// A real limit on a real child: `spawnSync` blocks until the child ends or its timer kills it, and a
// fake clock cannot reach another process, so this test waits 200 ms. A child that listens on a port
// never ends on its own.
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
