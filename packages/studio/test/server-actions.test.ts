import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Timers from 'node:timers';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type StudioServer, startStudio } from '../src/server.js';

const clock = vi.hoisted(() => ({
  timers: [] as { callback: () => void; delay: number; cleared: boolean }[],
}));

// Only the server's explicit node:timers import is replaced; global timers and child processes stay real.
// The fixtures keep a real handle open, so cancellation exercises the real process-tree kill timer.
vi.mock('node:timers', async (importOriginal) => {
  const actual = await importOriginal<typeof Timers>();
  return {
    ...actual,
    setTimeout: (callback: () => void, delay: number) => {
      const timer = { callback, delay, cleared: false };
      clock.timers.push(timer);
      return timer;
    },
    clearTimeout: (timer: { cleared: boolean } | undefined) => {
      if (timer) timer.cleared = true;
    },
  };
});

const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const fixture = fileURLToPath(new URL('./fixtures/editable.studio.ts', import.meta.url));
const STORE_ENV = 'TRIALKIT_STUDIO_TEST_STORE';
let folder: string;
let storePath: string;
let originalCwd: string;
let originalStore: string | undefined;
let studio: StudioServer | undefined;

beforeEach(async () => {
  clock.timers.length = 0;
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
  await rm(folder, { recursive: true, force: true });
});

async function start(mode: string): Promise<void> {
  await writeFile(
    storePath,
    JSON.stringify({
      config: { prompt: 'saved', mode },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  studio = await startStudio(fixture);
}

async function get(path: string): Promise<string> {
  if (!studio) throw new Error('server not started');
  const response = await fetch(`${studio.address}${path}`, {
    headers: { 'X-Studio-Token': studio.token },
  });
  expect(response.status).toBe(200);
  return response.text();
}

async function post(path: string, body?: URLSearchParams): Promise<string> {
  if (!studio) throw new Error('server not started');
  const response = await fetch(`${studio.address}${path}`, {
    method: 'POST',
    headers: {
      'X-Studio-Token': studio.token,
      Origin: studio.address,
      'Sec-Fetch-Site': 'same-origin',
    },
    ...(body ? { body } : {}),
  });
  expect(response.status).toBe(200);
  return response.text();
}

async function until(path: string, text: string): Promise<string> {
  while (true) {
    const value = await get(path);
    if (
      value.includes(text) &&
      (path !== '/workspace' || !value.includes('hx-trigger="every 1s"'))
    ) {
      return value;
    }
  }
}

async function runFinished(): Promise<string> {
  while (true) {
    const value = await get('/grid');
    if (!value.includes('hx-trigger="every 1s"')) return value;
  }
}

async function store(): Promise<Record<string, unknown>> {
  while (true) {
    try {
      return JSON.parse(await readFile(storePath, 'utf8')) as Record<string, unknown>;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}

async function untilStore(field: string): Promise<void> {
  while (!(await store())[field]) {
    // The fixture writes this marker after entering the blocking callback.
  }
}

function expire(): void {
  const active = clock.timers.filter((pending) => !pending.cleared);
  expect(active).toHaveLength(1);
  const timer = active[0];
  if (!timer) throw new Error('action deadline was not scheduled');
  expect(timer.delay).toBe(60_000);
  timer.callback();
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
  await start('hang-load');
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
  } else expire();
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
    await start('hang-save');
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
    } else expire();
    await saving;
    const failed = await until('/workspace', how === 'stop' ? 'Save stopped.' : 'Save timed out');
    expect(failed).toContain('value="candidate"');
    expect(failed).toContain('Retry load');
    await post('/load');
    let reloaded: string;
    while (true) {
      reloaded = await get('/workspace');
      if (!reloaded.includes('hx-trigger="every 1s"')) break;
    }
    expect(reloaded).toContain('About 1 call');
    expect(reloaded).toContain('value="candidate"');
    await post('/save', draft);
    while (true) {
      const { config } = await store();
      if (
        config &&
        typeof config === 'object' &&
        'prompt' in config &&
        config.prompt === 'candidate'
      )
        break;
    }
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
  let reloaded: string;
  while (true) {
    reloaded = await get('/workspace');
    if (!reloaded.includes('hx-trigger="every 1s"')) break;
  }
  expect(reloaded).toContain('value="candidate"');
  expect(reloaded).toContain('About 1 call');
});
