import { MAX_TIMER_MS } from '@evalmany/core/internal';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ChildLine } from '../src/protocol.js';
import { type Actions, createActions } from '../src/server/actions.js';
import type { ActionChild } from '../src/server/spawn.js';
import { pageState } from './page-fixtures.js';

const control = vi.hoisted(() => ({
  child: undefined as ActionChild | undefined,
  spawned: Promise.withResolvers<void>(),
}));
vi.mock('../src/server/spawn.js', () => ({
  spawnAction() {
    if (!control.child) throw new Error('Missing action child');
    control.spawned.resolve();
    return control.child;
  },
}));
let actions: Actions;

beforeEach(() => {
  vi.useFakeTimers();
  control.spawned = Promise.withResolvers<void>();
});
afterEach(async () => {
  await actions.close();
  vi.useRealTimers();
});

function running() {
  const queue: { line: ChildLine; delivered: ReturnType<typeof Promise.withResolvers<void>> }[] =
    [];
  let changed = Promise.withResolvers<void>();
  let ended = false;
  const done = Promise.withResolvers<{ code: number; stderr: string }>();
  const abort = vi.fn(() => {
    ended = true;
    changed.resolve();
    done.resolve({ code: 0, stderr: '' });
  });
  control.child = {
    abort,
    done: done.promise,
    lines: {
      async *[Symbol.asyncIterator]() {
        while (!ended) {
          const item = queue.shift();
          if (item) {
            yield item.line;
            item.delivered.resolve();
          } else {
            await changed.promise;
            changed = Promise.withResolvers<void>();
          }
        }
      },
    },
  };
  actions = createActions('unused', pageState({ busy: 'run' }), 60_000);
  const result = actions
    .action({
      protocol: 1,
      action: 'run',
      config: {},
      cases: [{ id: 'a', input: 1 }],
      trials: 1,
      dir: '/runs',
    })
    .catch((error: unknown) => error);
  return {
    result,
    abort,
    async send(line: ChildLine) {
      const delivered = Promise.withResolvers<void>();
      queue.push({ line, delivered });
      changed.resolve();
      await delivered.promise;
    },
  };
}

it('ends an unannounced run at the default setup deadline', async () => {
  const child = running();
  await control.spawned.promise;
  await vi.advanceTimersByTimeAsync(600_000);
  expect(await child.result).toMatchObject({
    message: expect.stringContaining('Run timed out after 600 seconds.'),
  });
  expect(child.abort).toHaveBeenCalledOnce();
});

it.each([300_000, 2_000_000_000, MAX_TIMER_MS])(
  'ends at the announced limit of %i ms plus cleanup, within the timer range',
  async (limit) => {
    const child = running();
    await control.spawned.promise;
    await child.send({ type: 'timeout', ms: limit });
    const duration = Math.min(limit + 5_000, MAX_TIMER_MS);
    await vi.advanceTimersByTimeAsync(duration - 1);
    expect(child.abort).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await child.result).toMatchObject({
      message: expect.stringContaining(`Run timed out after ${limit / 1_000} seconds.`),
    });
  },
);

it('restarts the announced deadline at RunStarted, but later events do not extend it', async () => {
  const child = running();
  await control.spawned.promise;
  await child.send({ type: 'timeout', ms: 100 });
  await vi.advanceTimersByTimeAsync(5_000);
  const started = { type: 'event', event: { type: 'RunStarted' } } as ChildLine;
  await child.send(started);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(child.abort).not.toHaveBeenCalled();
  await child.send(started);
  await child.send({ type: 'event', event: { type: 'TrialStarted' } } as ChildLine);
  await vi.advanceTimersByTimeAsync(100);
  expect(child.abort).toHaveBeenCalledOnce();
  expect(await child.result).toMatchObject({
    message: expect.stringContaining('Run timed out after 0.1 seconds.'),
  });
});
