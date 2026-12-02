import { existsSync, watch } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { defineEval, infrastructureError } from '@trialkit/core';
import { studio } from '../../src/index.js';

interface Config {
  prompt: string;
  mode: string;
}
interface Store {
  config: Config;
  cases: { id: string; input: string; expected?: string; tags?: string[] }[];
  calls?: { prompt: string; input: unknown }[];
}

async function readStore(): Promise<Store> {
  const path = process.env['TRIALKIT_STUDIO_TEST_STORE'];
  if (!path) throw new Error('Missing fixture store path');
  return JSON.parse(await readFile(path, 'utf8')) as Store;
}

async function writeStore(store: Store): Promise<void> {
  const path = process.env['TRIALKIT_STUDIO_TEST_STORE'];
  if (!path) throw new Error('Missing fixture store path');
  await writeFile(path, JSON.stringify(store));
}

async function waitForRelease(store: Store): Promise<void> {
  const path = process.env['TRIALKIT_STUDIO_TEST_STORE'];
  if (!path) throw new Error('Missing fixture store path');
  const released = Promise.withResolvers<void>();
  const watcher = watch(dirname(path), () => {
    void access(join(dirname(path), 'release')).then(released.resolve, () => {});
  });
  try {
    // The test observes this write only after the watcher is ready.
    await writeStore(store);
    await released.promise;
  } finally {
    watcher.close();
  }
}

export default studio({
  eval: (config: Config) => {
    if (config.mode === 'normalize-loaded-eval') config.prompt = config.prompt.trim();
    return defineEval({
      name:
        config.mode === 'different-name' && config.prompt !== 'saved' ? 'other eval' : 'pair eval',
      dataset: { cases: [{ id: 'default', input: 'unused' }] },
      trials: 1,
      errorRetries: config.mode === 'draft-retries' && config.prompt === 'candidate' ? 2 : 0,
      checks:
        config.mode === 'checks'
          ? [{ name: 'all', evaluate: () => ({ value: 0, pass: config.prompt === 'saved' }) }]
          : [],
      task: async (input, ctx) => {
        const store = await readStore();
        store.calls ??= [];
        store.calls.push({ prompt: config.prompt, input });
        if (
          (config.mode === 'gate-saved' || config.mode === 'gate-saved-hang-candidate') &&
          config.prompt === 'saved' &&
          ctx.caseId === 'a'
        ) {
          await waitForRelease(store);
        } else {
          await writeStore(store);
        }
        if (config.mode === `error-${config.prompt}`) {
          throw infrastructureError('fixture outage');
        }
        if (config.mode === 'draft-retries' && config.prompt === 'candidate' && ctx.trial <= 2) {
          throw infrastructureError('fixture retry');
        }
        if (
          config.mode === `hang-${config.prompt}` ||
          (config.mode === 'gate-saved-hang-candidate' && config.prompt === 'candidate')
        ) {
          // A real handle keeps the hung child alive until Stop ends it.
          setInterval(() => {}, 1_000);
          await new Promise<void>(() => {});
        }
        for (let index = 0; index < 18; index++) {
          ctx.span({
            name: index === 16 ? 'step 16 <script>alert(1)</script>' : `step ${index}`,
            spanId: `span-${index}`,
            attributes: {},
            status: 'ok',
          });
        }
        return `${config.prompt}:${input}`;
      },
      scorers: [
        {
          name: 'fixture',
          version:
            config.mode === 'versioned' &&
            existsSync(join(dirname(process.env['TRIALKIT_STUDIO_TEST_STORE'] ?? ''), 'scorer-v2'))
              ? '2'
              : '1',
          score: ({ output, evalCase }) => {
            const pass =
              config.mode === 'expected'
                ? output === evalCase.expected
                : config.prompt === 'saved' || config.mode === 'draft-retries';
            return { value: pass ? 1 : 0, pass };
          },
        },
      ],
    });
  },
  runOptions: (config) => {
    if (config.mode === 'normalize-loaded-options') config.prompt = config.prompt.trim();
    if (config.mode === 'throw-saved' && config.prompt === 'saved') throw new Error('saved failed');
    if (config.mode === 'normalize-candidate' && config.prompt === 'candidate') {
      config.prompt = 'saved';
    }
    return {
      concurrency: 1,
      labels: {
        modelRevision: existsSync(
          join(dirname(process.env['TRIALKIT_STUDIO_TEST_STORE'] ?? ''), 'model-v2'),
        )
          ? '2'
          : '1',
      },
    };
  },
  config: {
    load: async () => (await readStore()).config,
    save: async (next, { loaded }) => {
      const store = await readStore();
      if (
        store.config.mode.startsWith('normalize-loaded-') &&
        (store.config.prompt !== loaded.prompt || store.config.mode !== loaded.mode)
      ) {
        throw new Error('Config store changed');
      }
      store.config = next;
      await writeStore(store);
    },
  },
  cases: {
    load: async () => (await readStore()).cases,
    save: async (next) => {
      const store = await readStore();
      store.cases = next as Store['cases'];
      await writeStore(store);
    },
  },
});
