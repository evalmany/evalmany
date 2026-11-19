import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_TIMER_MS } from '@trialkit/core/internal';
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from 'vitest';
import { RUN_GRACE_MS } from '../src/process.js';
import { type StudioServer, startStudio } from '../src/server/server.js';
import { alive, poll, removeFolder, studioHarness } from './harness.js';

const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const fixture = fileURLToPath(new URL('./fixtures/editable.studio.ts', import.meta.url));
const STORE_ENV = 'TRIALKIT_STUDIO_TEST_STORE';
let folder: string;
let storePath: string;
let originalCwd: string;
let originalStore: string | undefined;
let studio: StudioServer | undefined;

beforeEach(async () => {
  originalCwd = process.cwd();
  originalStore = process.env[STORE_ENV];
  folder = await mkdtemp(join(tmpdir(), 'trialkit-studio-actions-'));
  storePath = join(folder, 'store.json');
  process.env[STORE_ENV] = storePath;
  process.execArgv.push('--import', loader);
  process.chdir(folder);
});

afterEach(async () => {
  if (studio) await studio.close();
  studio = undefined;
  process.chdir(originalCwd);
  process.execArgv.splice(-2);
  if (originalStore === undefined) delete process.env[STORE_ENV];
  else process.env[STORE_ENV] = originalStore;
  await removeFolder(folder);
});

async function start(mode: string, how?: 'stop' | 'deadline'): Promise<void> {
  await writeFile(
    storePath,
    JSON.stringify({
      config: { prompt: 'saved', mode },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  // Deadline tests exercise the real server timer and real child process.
  studio = await startStudio(fixture, how === 'deadline' ? { actionTimeoutMs: 10_000 } : {});
}

const {
  get,
  postText: post,
  until,
  finish: runFinished,
} = studioHarness(() => {
  if (!studio) throw new Error('server not started');
  return studio;
});

async function store(): Promise<Record<string, unknown>> {
  return poll(
    async () => JSON.parse(await readFile(storePath, 'utf8')) as Record<string, unknown>,
    () => true,
  );
}

async function untilStore(field: string): Promise<void> {
  await poll(store, (value) => Boolean(value[field]));
}

function form(mode = 'hang-save'): URLSearchParams {
  return new URLSearchParams({
    'config.0': 'candidate',
    'config.1': mode,
    'case.0.id': 'a',
    'case.0.input': 'one',
    'case.0.expected': '',
    'case.0.tags': '',
    selected: '0',
    trials: '1',
  });
}

it.each(['stop', 'deadline'] as const)('aborts a hung load on %s and allows retry', async (how) => {
  await start('hang-load', how);
  await untilStore('loadStarted');
  if (!studio) throw new Error('server not started');
  const polling = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token, 'HX-Request': 'true' },
  });
  expect(polling.status).toBe(204);
  if (how === 'stop') {
    const loading = await get('/workspace');
    expect(loading).toContain('hx-post="/stop"');
    await post('/stop');
  }
  const failed = await until('/workspace', how === 'stop' ? 'Load stopped.' : 'Load timed out');
  expect(failed).toContain('Retry load');
  const completedPoll = await fetch(`${studio.address}/workspace`, {
    headers: { 'X-Studio-Token': studio.token, 'HX-Request': 'true' },
  });
  expect(completedPoll.status).toBe(200);
  await post('/load');
  const retried = await until('/workspace', 'name="config.0"');
  expect(retried).toContain('value="saved"');
});

it.each(['stop', 'deadline'] as const)(
  'aborts a hung save on %s and keeps the draft for retry',
  async (how) => {
    await start('hang-save', how);
    await until('/workspace', 'name="config.1"');
    const draft = form();
    await post('/run', draft);
    expect(await runFinished()).toContain('No comparison was asked for.');
    const saving = post('/save', draft).catch(() => '');
    await untilStore('saveStarted');
    if (how === 'stop') {
      const busy = await get('/workspace');
      expect(busy).toMatch(/<button(?=[^>]*hx-post="\/stop")(?![^>]*disabled)[^>]*>Stop<\/button>/);
      await post('/stop');
    }
    await saving;
    const failed = await until('/workspace', how === 'stop' ? 'Save stopped.' : 'Save timed out');
    expect(failed).toContain('value="candidate"');
    expect(failed).toContain('Retry load');
    await post('/load');
    const reloaded = await poll(
      () => get('/workspace'),
      (value) => !value.includes('hx-trigger="every 1s"'),
    );
    expect(reloaded).toContain('About 1 call');
    expect(reloaded).toContain('value="candidate"');
    await post('/save', draft);
    await poll(store, (value) => {
      const { config } = value;
      return Boolean(
        config && typeof config === 'object' && 'prompt' in config && config.prompt === 'candidate',
      );
    });
  },
);

it('can stop the reload after a save and retry without losing the draft', async () => {
  await start('normal');
  await until('/workspace', 'name="config.1"');
  const draft = form('hang-load');
  await post('/run', draft);
  expect(await runFinished()).toContain('No comparison was asked for.');
  const saving = post('/save', draft).catch(() => '');
  await untilStore('loadStarted');
  const busy = await get('/workspace');
  expect(busy).toMatch(/<button(?=[^>]*hx-post="\/stop")(?![^>]*disabled)[^>]*>Stop<\/button>/);
  await post('/stop');
  await saving;
  const failed = await until('/workspace', 'Save stopped.');
  expect(failed).toContain('Retry load');
  expect(failed).toContain('value="candidate"');
  expect(failed).toContain('Calls: unknown; the saved policy could not be reloaded.');
  await post('/load');
  const reloaded = await poll(
    () => get('/workspace'),
    (value) => !value.includes('hx-trigger="every 1s"'),
  );
  expect(reloaded).toContain('value="candidate"');
  expect(reloaded).toContain('About 1 call');
});

it.each(['import', 'options'] as const)(
  'bounds a test-file run that hangs during %s and still allows another action and Stop',
  async (stage) => {
    const hangingFixture = fileURLToPath(
      new URL('./fixtures/test-form/hang-before-run.studio.ts', import.meta.url),
    );
    studio = await startStudio(hangingFixture);
    await until('/workspace', 'name="config.0"');
    const marker = join(folder, `hang-${stage}`);
    const started = join(folder, `${stage}-started`);
    const body = new URLSearchParams({
      'config.0': 'candidate',
      'case.0.id': 'a',
      'case.0.input': 'one',
      'case.0.expected': 'one',
      'case.0.tags': '',
      selected: '0',
      trials: '1',
    });
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      await writeFile(marker, '');
      await post('/run', body);
      await poll(
        () =>
          access(started).then(
            () => true,
            () => false,
          ),
        Boolean,
      );
      const deadline = timer.mock.calls.find(([, delay]) => delay === 600_000);
      expect(deadline).toBeDefined();
      if (!deadline) throw new Error('Run deadline was not scheduled');
      deadline[0]();
      expect(await runFinished()).toContain('Run timed out');

      await rm(marker);
      await post('/load');
      await until('/workspace', 'name="config.0"');
      await rm(started);
      await writeFile(marker, '');
      await post('/run', body);
      await poll(
        () =>
          access(started).then(
            () => true,
            () => false,
          ),
        Boolean,
      );
      await post('/stop');
      expect(await runFinished()).toContain('Run stopped.');
    } finally {
      timer.mockRestore();
    }
  },
);

/** Starts the editable fixture with a run limit in `runOptions`, and returns a run form for it. */
async function startWithLimit(mode: string, timeout: number): Promise<URLSearchParams> {
  await writeFile(
    storePath,
    JSON.stringify({
      config: { prompt: 'saved', mode, options: { runTimeoutMs: timeout } },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  studio = await startStudio(fixture);
  await until('/workspace', 'name="config.2"');
  const body = form(mode);
  body.set('config.2', JSON.stringify({ runTimeoutMs: timeout }));
  return body;
}

/** Runs the callback of the timer that the server armed with `delay`, as if the delay had passed. */
async function fireDeadline(timer: MockInstance<typeof setTimeout>, delay: number): Promise<void> {
  const call = await vi.waitFor(
    () => {
      const found = timer.mock.calls.findLast(([, ms]) => ms === delay);
      if (!found) throw new Error(`No timer was armed with ${delay} ms`);
      return found;
    },
    { interval: 50, timeout: 10_000 },
  );
  call[0]();
}

it.each([300_000, 2_000_000_000, MAX_TIMER_MS])(
  'arms the run deadline at a resolved limit of %i ms plus the grace, from the announcement',
  async (timeout) => {
    const body = await startWithLimit('hang', timeout);
    const timer = vi.spyOn(globalThis, 'setTimeout');
    try {
      await post('/run', body);
      await untilStore('calls');
      // The delay is not reduced by the time that the child took to start, and a timer cannot hold
      // more than MAX_TIMER_MS: a longer delay would fire at once.
      await fireDeadline(timer, Math.min(timeout + RUN_GRACE_MS, MAX_TIMER_MS));
      expect(await runFinished()).toContain(`Run timed out after ${timeout / 1_000} seconds.`);
    } finally {
      timer.mockRestore();
    }
  },
);

it('re-arms the announced deadline only once when the run starts', async () => {
  const timeout = 300_000;
  const body = await startWithLimit('hang', timeout);
  const timer = vi.spyOn(globalThis, 'setTimeout');
  const clear = vi.spyOn(globalThis, 'clearTimeout');
  try {
    await post('/run', body);
    await untilStore('calls');
    const delay = timeout + RUN_GRACE_MS;
    const indices = await vi.waitFor(() => {
      const matches = timer.mock.calls.flatMap(([, ms], index) => (ms === delay ? [index] : []));
      if (matches.length < 2) throw new Error('RunStarted has not re-armed the deadline');
      return matches;
    });
    const first = indices[0];
    const second = indices[1];
    if (first === undefined || second === undefined) throw new Error('Missing deadlines');
    expect(clear).toHaveBeenCalledWith(timer.mock.results[first]?.value);
    expect(clear).not.toHaveBeenCalledWith(timer.mock.results[second]?.value);
    // The hanging task has already emitted other events; none may extend the deadline again.
    expect(indices).toHaveLength(2);
    const callback = timer.mock.calls[second]?.[0];
    if (typeof callback !== 'function') throw new Error('Missing deadline callback');
    callback();
    expect(await runFinished()).toContain('Run timed out');
  } finally {
    timer.mockRestore();
    clear.mockRestore();
  }
});

it('lets core end a hanging run at its own limit and keeps the partial run', async () => {
  // This test is about a real timer: core's limit of 300 ms ends the hanging task inside the child.
  // A server deadline at the same limit, counted from the start of the child, would abort it first.
  const body = await startWithLimit('hang', 300);
  await post('/run', body);
  const page = await runFinished();
  expect(page).toContain('Run stopped by the run time limit.');
  expect(page).not.toContain('Run timed out');
  const runs = join(folder, 'eval-studio');
  const files = await readdir(runs);
  expect(files).toHaveLength(1);
  const lines = (await readFile(join(runs, files[0] as string), 'utf8')).trim().split('\n');
  expect(JSON.parse(lines.at(-1) as string)).toMatchObject({
    type: 'RunCompleted',
    summary: { ok: false, stoppedBy: 'runTimeout' },
  });
});

it('still aborts and ends a child that cannot stop itself at the run deadline', async () => {
  const timeout = 2_000;
  const body = await startWithLimit('block', timeout);
  const timer = vi.spyOn(globalThis, 'setTimeout');
  try {
    await post('/run', body);
    // The task blocks the event loop of the child for good: neither the limit of core nor the abort
    // line can run there, so only the server can end it.
    await untilStore('taskPid');
    await fireDeadline(timer, timeout + RUN_GRACE_MS);
    expect(await runFinished()).toContain(`Run timed out after ${timeout / 1_000} seconds.`);
    const { taskPid: pid } = await store();
    if (typeof pid !== 'number') throw new Error('The task did not record its process id');
    // Process termination and reaping are OS operations, so poll the actual process.
    await expect.poll(() => alive(pid), { interval: 50, timeout: 5_000 }).toBe(false);
  } finally {
    timer.mockRestore();
  }
});

it('removes the draft after the action child is killed during a test-file run', async () => {
  const pidFile = join(folder, 'killed-child.json');
  const oldPidFile = process.env['TRIALKIT_STUDIO_PIDFILE'];
  process.env['TRIALKIT_STUDIO_PIDFILE'] = pidFile;
  const fixtureFile = fileURLToPath(
    new URL('./fixtures/test-form/kill-child.studio.ts', import.meta.url),
  );
  let recorded: { draft: string; runner: number; worker: number } | undefined;
  try {
    studio = await startStudio(fixtureFile);
    await until('/workspace', 'name="config.1"');
    await post(
      '/run',
      new URLSearchParams({
        'config.0': 'saved',
        'config.1': 'kill-child',
        selected: '0',
        trials: '1',
      }),
    );
    recorded = await vi.waitFor(
      async () =>
        JSON.parse(await readFile(pidFile, 'utf8')) as {
          draft: string;
          runner: number;
          worker: number;
        },
      { interval: 50, timeout: 60_000 },
    );
    await expect(access(recorded.draft)).resolves.toBeUndefined();
    const actionPid = Number(await readFile(`${pidFile}.child`, 'utf8'));
    expect(actionPid).toBeGreaterThan(0);
    expect(actionPid).not.toBe(recorded.runner);
    process.kill(actionPid, 'SIGKILL');
    await runFinished();
    await expect(access(dirname(recorded.draft))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    for (const pid of recorded ? [recorded.worker, recorded.runner] : []) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // The runner or its worker already exited after the action child was killed.
      }
    }
    await studio?.close();
    studio = undefined;
    if (recorded) await removeFolder(dirname(recorded.draft));
    if (oldPidFile === undefined) delete process.env['TRIALKIT_STUDIO_PIDFILE'];
    else process.env['TRIALKIT_STUDIO_PIDFILE'] = oldPidFile;
  }
});

it('bounds a test runner that hangs before RunStarted with the announced run deadline', async () => {
  const limit = 200;
  const pidFile = join(folder, 'runner-pid');
  const oldPidFile = process.env['TRIALKIT_STUDIO_PIDFILE'];
  process.env['TRIALKIT_STUDIO_PIDFILE'] = pidFile;
  let pid: number | undefined;
  const hanging = fileURLToPath(
    new URL('./fixtures/test-form/setup-hang.studio.ts', import.meta.url),
  );
  studio = await startStudio(hanging);
  await until('/workspace', 'name="config.1"');
  const timer = vi.spyOn(globalThis, 'setTimeout');
  try {
    const body = new URLSearchParams({
      'config.0': 'saved',
      'config.1': 'setup-hang',
      selected: '0',
      trials: '1',
    });
    await post('/run', body);
    // The runner hangs in its setup and records no RunStarted, so the cleanup deadline of the child
    // is not armed yet: the deadline that the server took from the announcement bounds the runner.
    pid = await vi.waitFor(
      async () => {
        const recorded = Number(await readFile(pidFile, 'utf8'));
        if (!(recorded > 0)) throw new Error('The runner has not recorded its process id');
        return recorded;
      },
      { interval: 50, timeout: 10_000 },
    );
    await fireDeadline(timer, limit + RUN_GRACE_MS);
    expect(await runFinished()).toContain(`Run timed out after ${limit / 1_000} seconds.`);
    const runner = pid;
    // Process termination and reaping are OS operations, so poll the actual process.
    await expect.poll(() => alive(runner), { interval: 50, timeout: 5_000 }).toBe(false);
  } finally {
    timer.mockRestore();
    if (pid !== undefined) {
      try {
        process.kill(pid);
      } catch {
        /* already exited */
      }
    }
    if (oldPidFile === undefined) delete process.env['TRIALKIT_STUDIO_PIDFILE'];
    else process.env['TRIALKIT_STUDIO_PIDFILE'] = oldPidFile;
  }
});
