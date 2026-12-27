import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { infrastructureError } from '@evalmany/core';
import { studioDraft } from '@evalmany/studio/draft';
import { describeEval } from '../../../../node-test/dist/esm/index.js';

const draft = studioDraft(process.env.EVALMANY_STUDIO_DRAFT);
const config = draft?.config ?? { prompt: 'saved' };
if (config.mode === 'capture-draft' || config.mode === 'capture-crash') {
  console.error(`DRAFT_PATH ${process.env.EVALMANY_STUDIO_DRAFT}`);
  if (config.mode === 'capture-crash') throw new Error('fixture crash');
}
async function waitForChildKill() {
  await writeFile(
    process.env.EVALMANY_STUDIO_PIDFILE,
    JSON.stringify({
      draft: process.env.EVALMANY_STUDIO_DRAFT,
      runner: process.ppid,
      worker: process.pid,
    }),
  );
  // The test kills the Studio child while this trial is running.
  await new Promise(() => setInterval(() => {}, 1000));
}
if (config.mode === 'crash') throw new Error('fixture crash');
if (config.mode === 'setup-hang') {
  // A setup that never reaches RunStarted must still be bounded by the supervisor.
  if (process.env.EVALMANY_STUDIO_PIDFILE) {
    await writeFile(process.env.EVALMANY_STUDIO_PIDFILE, String(process.pid));
  }
  await new Promise(() => setInterval(() => {}, 1000));
}
if (config.mode === 'slow-hang') {
  // A runner that starts more slowly than the run limit and the cleanup time together, as Vitest
  // does. Core starts the run limit at RunStarted, not when the runner starts.
  await new Promise((resolve) => setTimeout(resolve, 1_500));
}
const original = [
  { id: 'a', input: 'one', expected: 'one' },
  { id: 'b', input: 'two', expected: 'two' },
];
const cases =
  config.mode === 'ignore' || config.mode === 'ignore-hang' ? original : (draft?.cases ?? original);
const labels =
  config.mode === 'labels-reordered' || config.mode === 'labels-mismatch'
    ? {
        studio: 'true',
        revision: config.mode === 'labels-reordered' ? '\ud800' : '\ud801',
        model: 'fixture',
      }
    : draft?.options.labels;

function attachLimitValues(attach) {
  if (config.mode === 'line-limit') attach('large', 'x'.repeat(2 * 1024 * 1024));
  if (config.mode === 'event-limit') {
    const value = 'x'.repeat(1_900_000);
    for (let index = 0; index < 9; index++) attach(`large-${index}`, value);
  }
}

describeEval(
  'test fixture',
  {
    task: async (input, { addUsage, attach }) => {
      if (config.mode === 'kill-child') await waitForChildKill();
      if (config.mode === 'max-errors-stop') throw infrastructureError('fixture outage');
      attachLimitValues(attach);
      if (config.mode === 'ignore-hang' && input === 'two') {
        // Keep the runner open after the first mismatching case, until Studio rejects it.
        await new Promise(() => setInterval(() => {}, 1000));
      }
      if (config.mode === 'slow-hang') {
        // No timer or process keeps the runner alive: it exits when core ends the run at its limit.
        await new Promise(() => {});
      }
      if (config.mode === 'block-runner') {
        // Wait until the reporter has written RunStarted to the file, then block the event loop of
        // the runner for good: the run limit of core cannot fire here, so only the child can end it.
        const { file } = JSON.parse(readFileSync(process.env.EVALMANY_STUDIO_DRAFT, 'utf8'));
        const recorded = () => {
          try {
            return readFileSync(file, 'utf8').includes('"type":"RunStarted"');
          } catch {
            return false;
          }
        };
        while (!recorded()) await new Promise((resolve) => setTimeout(resolve, 10));
        await writeFile(process.env.EVALMANY_STUDIO_PIDFILE, String(process.pid));
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
      if (config.mode === 'hang') {
        // Keep a genuinely hung runner alive so Stop must terminate its process tree.
        const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          stdio: 'ignore',
        });
        console.error(`RUNNER_TASK_READY ${descendant.pid}`);
        if (process.env.EVALMANY_STUDIO_PIDFILE) {
          await writeFile(process.env.EVALMANY_STUDIO_PIDFILE, `${process.pid}\n${descendant.pid}`);
        }
        await new Promise(() => setInterval(() => {}, 1000));
      }
      // The budget of the run is 500 tokens: one trial reaches it in the mode that stops the run.
      addUsage({ outputTokens: config.mode === 'budget-stop' ? 600 : 1 });
      return `${config.prompt}:${input}`;
    },
    trials: 1,
    checks:
      config.mode === 'checks' ? [{ name: 'all', evaluate: () => ({ value: 1, pass: true }) }] : [],
    ...draft?.options,
    labels,
    config,
  },
  (it) => {
    it.for(cases)('$id', async ({ input, expected }, { run, skip }) => {
      // This mode skips the selected cases before they call `run`: they have no input hash.
      if (config.mode === 'skip-limit-reason' && input === 'edited') {
        skip('token budget of 500 reached');
      }
      if (config.mode === 'skip-selected' || (config.mode === 'skip-hang' && input === 'edited')) {
        skip('fixture skip');
      }
      if (config.mode === 'skip-hang' && input === 'added') {
        // The first selected case skipped; hold the next case until Studio rejects the skip.
        await new Promise(() => setInterval(() => {}, 1000));
      }
      const actual = await run(input);
      const failing = config.mode === 'fail' || config.mode === 'multiple-fail';
      assert.equal(actual, failing ? 'incorrect' : `${config.prompt}:${expected}`);
    });
    it('unselected', async ({ run }) => {
      await run('unselected');
    });
  },
);

if (config.mode === 'linger') {
  // Keep an open handle after RunCompleted, as an app's DB pool can do.
  setInterval(() => {}, 1_000);
}

if (config.mode === 'exit-1') {
  // Every case passes, but the runner exits with code 1, as a teardown of the app can make it do.
  process.on('exit', () => {
    process.exitCode = 1;
  });
}

if (config.mode === 'multiple-fail') {
  describeEval(
    'second fixture',
    {
      task: (input, { addUsage }) => {
        addUsage({ outputTokens: 1 });
        return input;
      },
      ...draft?.options,
      config,
    },
    (it) => {
      it('a', async ({ run }) => {
        await run('edited');
      });
    },
  );
}
