import { readFile, writeFile } from 'node:fs/promises';
import { defineEval, type EvalCase, infrastructureError } from '@trialkit/core';
import { type StudioRunOptions, studio } from '../../src/index.js';

export interface Config {
  prompt: string;
  mode?: string;
  required?: number;
  retries?: number;
  earlyStop?: boolean;
  options?: StudioRunOptions;
}

interface Store {
  config: Config;
  cases: EvalCase<unknown, unknown>[];
  configLoaded?: Config;
  casesLoaded?: EvalCase<unknown, unknown>[];
  calls?: number;
  loadStarted?: boolean;
  loadPid?: number;
  saveStarted?: boolean;
  taskPid?: number;
}

function storePath(): string {
  const { TRIALKIT_STUDIO_TEST_STORE: path } = process.env;
  if (!path) throw new Error('TRIALKIT_STUDIO_TEST_STORE is required');
  return path;
}

async function readStore(): Promise<Store> {
  return JSON.parse(await readFile(storePath(), 'utf8')) as Store;
}

async function writeStore(store: Store): Promise<void> {
  await writeFile(storePath(), JSON.stringify(store));
}

export default studio({
  eval: (config: Config) => {
    if (config.mode === 'throw-eval') throw new Error('eval failed');
    return defineEval({
      name: 'fixture eval',
      dataset: { cases: [{ id: 'definition-case', input: 'from definition' }] },
      trials: config.required ?? 1,
      errorRetries: config.retries ?? 0,
      earlyStop: config.earlyStop ?? true,
      ...(config.required === undefined ? {} : { verdict: { atLeast: config.required } }),
      task: async (input, ctx) => {
        const store = await readStore();
        store.calls = (store.calls ?? 0) + 1;
        await writeStore(store);
        if (config.mode === 'budget') ctx.addUsage({ inputTokens: 10 });
        if (config.mode === 'error') throw infrastructureError('fake outage');
        if (config.mode === 'hang') {
          console.log('TASK_READY');
          await new Promise<void>(() => {});
        }
        if (config.mode === 'block') {
          store.taskPid = process.pid;
          await writeStore(store);
          // A blocked event loop runs no timer and reads no abort line: only a kill ends this child.
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
        }
        if (config.mode === 'stdout') {
          process.stdout.write('direct stdout\n');
          console.log('console stdout');
        }
        return `${config.prompt}:${input}`;
      },
      scorers: [{ name: 'fake', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
  },
  runOptions: (config) => ({
    labels: { model: 'fake', studio: 'overridden' },
    ...config.options,
  }),
  config: {
    load: async () => {
      const store = await readStore();
      const { config } = store;
      if (config.mode === 'hang-load' && !store.loadStarted) {
        store.loadStarted = true;
        store.loadPid = process.pid;
        await writeStore(store);
        setInterval(() => {}, 1_000);
        await new Promise<void>(() => {});
      }
      if (config.mode === 'throw-load') throw new Error('load failed');
      if (config.mode === 'throw-value') return Promise.reject(Object.create(null));
      if (config.mode === 'nan-load') return { prompt: Number.NaN } as unknown as Config;
      if (config.mode === 'scalar-json') return { toJSON: () => 7 } as unknown as Config;
      return config;
    },
    save: async (next, { loaded }) => {
      if (next.mode === 'throw-save') throw new Error('save failed');
      const store = await readStore();
      if (next.mode === 'hang-save' && !store.saveStarted) {
        store.saveStarted = true;
        await writeStore(store);
        setInterval(() => {}, 1_000);
        await new Promise<void>(() => {});
      }
      if (next.mode === 'guard-save' && store.config.prompt !== loaded.prompt) {
        throw new Error('config changed since it was loaded');
      }
      store.config = next;
      store.configLoaded = loaded;
      await writeStore(store);
    },
  },
  cases: {
    load: async () => (await readStore()).cases,
    save: async (next, { loaded }) => {
      const store = await readStore();
      store.cases = next;
      store.casesLoaded = loaded;
      await writeStore(store);
    },
  },
});
