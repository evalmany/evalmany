import type * as NodeModule from 'node:module';
import type { CaseCompleted } from '@trialkit/core';
import type * as Vitest from 'vitest';
import { expect, it, vi } from 'vitest';
import { describeEval } from '../src/index.js';

interface RecordedTest {
  type: 'test';
  mode: 'run';
  name: string;
  meta: object;
  run(context: unknown): Promise<void>;
}

const runner = vi.hoisted(() => ({
  version: '',
  tests: [] as RecordedTest[],
  close: [] as (() => Promise<void>)[],
}));

vi.mock('node:module', async (original) => {
  const node = await original<typeof NodeModule>();
  return {
    ...node,
    createRequire(url: string | URL) {
      const require = node.createRequire(url);
      return Object.assign(
        (id: string) => (id === 'vitest/package.json' ? { version: runner.version } : require(id)),
        require,
      );
    },
  };
});
vi.mock('vitest', async (original) => ({
  ...(await original<typeof Vitest>()),
  describe: (_name: string, _options: object, body: () => void) => body(),
  test: (name: string, { meta }: { meta: object }, run: RecordedTest['run']) => {
    runner.tests.push({ type: 'test', mode: 'run', name, meta, run });
  },
  afterAll: (close: () => Promise<void>) => runner.close.push(close),
}));

it.each([
  ['4.0.0', 'eval same'],
  ['5.0.5', 'eval > same'],
])('records duplicate rerun names for Vitest %s', async (version, name) => {
  runner.version = version;
  const completed: CaseCompleted[] = [];
  describeEval(
    'eval',
    {
      task: (input: string) => input,
      reporters: [
        {
          onEvent: (event) => {
            if (event.type === 'CaseCompleted') completed.push(event);
          },
        },
      ],
    },
    (test) =>
      test('same', async ({ run }) => {
        await run('input');
      }),
  );

  const [task] = runner.tests.splice(0);
  if (!task) throw new Error('missing test');
  const file = { tasks: [] as object[] };
  const suite = { type: 'suite', name: 'eval', file, tasks: [task] };
  file.tasks.push(suite, { ...suite, tasks: [{ ...task }] });
  try {
    await task.run({
      task: { ...task, suite },
      signal: new AbortController().signal,
      annotate() {},
    });
  } finally {
    for (const close of runner.close.splice(0)) await close();
  }

  expect(completed[0]?.test).toEqual({
    runner: 'vitest',
    file: 'packages/vitest/test/selectors.test.ts',
    name,
    selectorMatches: 2,
  });
});
