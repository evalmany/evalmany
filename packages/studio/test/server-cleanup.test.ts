import type * as Fs from 'node:fs/promises';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { StudioRequest } from '../src/protocol.js';
import { type StudioServer, startStudio } from '../src/server/server.js';
import { studioHarness } from './harness.js';

const control = vi.hoisted(() => ({
  started: Promise.withResolvers<string>(),
  cleanupEntered: Promise.withResolvers<void>(),
  releaseCleanup: Promise.withResolvers<void>(),
  tempDir: '',
  failCleanup: false,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  return {
    ...real,
    async rm(path: Parameters<typeof real.rm>[0], options?: Parameters<typeof real.rm>[1]) {
      if (path === control.tempDir) {
        control.cleanupEntered.resolve();
        if (control.failCleanup) throw new Error('fixture cleanup failure');
        await control.releaseCleanup.promise;
      }
      return real.rm(path, options);
    },
  };
});

vi.mock('../src/server/spawn.js', () => ({
  spawnAction: (_file: string, request: StudioRequest) => {
    if (request.action === 'load') {
      return {
        lines: {
          async *[Symbol.asyncIterator]() {
            yield {
              type: 'result',
              ok: true,
              value: {
                evalName: 'eval',
                config: { prompt: 'saved' },
                cases: [{ id: 'a', input: 'one' }],
                casesEditable: false,
                policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
                scorers: [],
              },
            };
          },
        },
        abort() {},
        done: Promise.resolve({ code: 0, stderr: '' }),
      };
    }
    if (request.action !== 'run') throw new Error('Unexpected action');
    control.tempDir = request.tempDir;
    control.started.resolve(request.tempDir);
    const ended = Promise.withResolvers<void>();
    return {
      lines: {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              await ended.promise;
              return { done: true as const, value: undefined };
            },
          };
        },
      },
      abort: ended.resolve,
      done: ended.promise.then(() => ({ code: null, stderr: '' })),
    };
  },
}));

let studio: StudioServer | undefined;
let folder: string;
let originalCwd: string;

beforeEach(async () => {
  control.started = Promise.withResolvers<string>();
  control.cleanupEntered = Promise.withResolvers<void>();
  control.releaseCleanup = Promise.withResolvers<void>();
  control.tempDir = '';
  control.failCleanup = false;
  originalCwd = process.cwd();
  folder = await mkdtemp(join(tmpdir(), 'evalmany-studio-close-'));
  process.chdir(folder);
  studio = await startStudio('unused');
  await studio.initialLoad;
});

afterEach(async () => {
  control.releaseCleanup.resolve();
  control.failCleanup = false;
  await studio?.close();
  if (control.tempDir) await rm(control.tempDir, { recursive: true, force: true });
  process.chdir(originalCwd);
  await rm(folder, { recursive: true, force: true });
});

it('waits for the run temporary folder to be removed before close resolves', async () => {
  if (!studio) throw new Error('Studio not started');
  const current = studio;
  const { postText } = studioHarness(() => current);
  await postText('/run', new URLSearchParams({ 'config.0': 'draft', selected: '0', trials: '1' }));
  const tempDir = await control.started.promise;
  let closed = false;
  const closing = current.close().then(() => {
    closed = true;
  });
  await control.cleanupEntered.promise;
  expect(closed).toBe(false);
  control.releaseCleanup.resolve();
  await closing;
  studio = undefined;
  await expect(access(tempDir)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('reports a cleanup failure during shutdown with the interruption as its cause', async () => {
  if (!studio) throw new Error('Studio not started');
  const current = studio;
  const { postText } = studioHarness(() => current);
  await postText('/run', new URLSearchParams({ 'config.0': 'draft', selected: '0', trials: '1' }));
  const tempDir = await control.started.promise;
  control.failCleanup = true;
  try {
    await expect(current.close()).rejects.toMatchObject({
      message: expect.stringContaining(tempDir),
      cause: expect.any(Error),
    });
  } finally {
    studio = undefined;
  }
});

it.each(['/run', '/run-pair'])(
  'reports the remaining directory when %s cleanup fails',
  async (path) => {
    if (!studio) throw new Error('Studio not started');
    const current = studio;
    const { postText, finish } = studioHarness(() => current);
    await postText(path, new URLSearchParams({ 'config.0': 'draft', selected: '0', trials: '1' }));
    const tempDir = await control.started.promise;
    control.failCleanup = true;
    await postText('/stop');
    const page = await finish();
    expect(page).toContain('Could not remove temporary directory');
    expect(page).toContain(tempDir);
    await expect(access(tempDir)).resolves.toBeUndefined();
  },
);
