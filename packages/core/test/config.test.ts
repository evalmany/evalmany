import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  createSuite,
  createTestSuite,
  type Suite,
  type SuiteOptions,
  startRun,
} from '../src/adapter.js';
import {
  type EvalmanyEvent,
  type Reporter,
  type RunOptions,
  type RunStarted,
  runEval,
  type StartRunOptions,
} from '../src/index.js';
import { canonicalJson } from '../src/util.js';
import { isolatedTests } from './adapter-support.js';
import { assertValidEvent, nested, readSpec, rejectedBy, scriptedEval } from './helpers.js';

// The `config` option: the model, the effort and the prompts that a run was given. The run records
// a copy as `RunStarted.config` and the hash of its canonical JSON as `RunStarted.configHash`.
// spec/fixtures (config-hash.json, scenarios/config.json, validation.json) pin the formats and the
// refusals that Python shares. These tests cover the rest: each call that takes the option, a config
// that is missing or `undefined`, the copy, the order of the keys, and the values that only
// TypeScript has.

const definition = () => scriptedEval({ a: ['pass'] });
const task = async (input: string) => input;

/** The `sha256:` hash of the canonical JSON of the config, made apart from the code under test. */
const hashOf = (config: unknown) =>
  `sha256:${createHash('sha256').update(canonicalJson(config)).digest('hex')}`;

/** A reporter that keeps each event as the run made it: no JSON round trip hides a key. */
function rawReporter(): Reporter & { events: EvalmanyEvent[] } {
  const events: EvalmanyEvent[] = [];
  return { events, onEvent: (event) => void events.push(event) };
}

/** The `RunStarted` events of a list of events. */
function startedIn(events: readonly EvalmanyEvent[]): RunStarted[] {
  return events.flatMap((event) => (event.type === 'RunStarted' ? [event] : []));
}

/** The only `RunStarted` event of a list: a call starts one run. */
function onlyStartedIn(events: readonly EvalmanyEvent[]): RunStarted {
  const started = startedIn(events);
  expect(started).toHaveLength(1);
  return started[0] as RunStarted;
}

/** Runs every test of the suite and closes it, as a runner does. */
async function runSuite(suite: Suite): Promise<void> {
  for (const test of isolatedTests(suite)) await test.run();
  await suite.close();
}

/**
 * Each call that takes `config`, with one passing case. The options are cast: a test gives values
 * that TypeScript refuses. `evalSuite` and `describeEval` throw when they are called; `startRun` and
 * `runEval` reject.
 */
const calls = {
  startRun: async (options: Record<string, unknown>) =>
    (await startRun(definition(), options as StartRunOptions)).finish(),
  runEval: (options: Record<string, unknown>) => runEval(definition(), options as RunOptions),
  evalSuite: (options: Record<string, unknown>) =>
    runSuite(createSuite(definition(), options as SuiteOptions)),
  describeEval: (options: Record<string, unknown>) =>
    runSuite(createTestSuite('config', { task, ...options }, (evalIt) => evalIt('a', () => {}))),
};
const names = Object.keys(calls) as (keyof typeof calls)[];

describe('the config of a run', () => {
  const config = {
    model: 'gpt-5',
    effort: 'low',
    systemPrompt: 'Label the ticket.',
    schema: { type: 'object', required: ['label'] },
    stop: ['END', null],
  };

  it.each(names)('is recorded on RunStarted with its hash by %s', async (name) => {
    const reporter = rawReporter();

    await calls[name]({ config, reporters: [reporter] });

    const started = onlyStartedIn(reporter.events);
    expect(started.form).toBe(name === 'describeEval' ? 'test' : 'definition');
    expect(started.config).toEqual(config);
    expect(started.configHash).toBe(hashOf(config));
    assertValidEvent(JSON.parse(JSON.stringify(started)));
  });

  it.each(names)('is absent from RunStarted when %s is given none', async (name) => {
    for (const options of [{}, { config: undefined }]) {
      const reporter = rawReporter();

      await calls[name]({ ...options, reporters: [reporter] });

      const started = onlyStartedIn(reporter.events);
      // Not `config: undefined`: the key is not there, and the event matches the schema.
      expect(Object.keys(started)).not.toContain('config');
      expect(Object.keys(started)).not.toContain('configHash');
      assertValidEvent(started);
    }
  });

  it('is a config when it is an empty object', async () => {
    const reporter = rawReporter();

    await runEval(definition(), { config: {}, reporters: [reporter] });

    const started = onlyStartedIn(reporter.events);
    expect(started.config).toEqual({});
    expect(started.configHash).toBe(hashOf({}));
  });

  it('has the same hash whatever the order of the keys, at every level', async () => {
    const reporter = rawReporter();
    const a = { model: 'm', effort: 'low', schema: { type: 'object', required: ['x'] } };
    const b = { schema: { required: ['x'], type: 'object' }, effort: 'low', model: 'm' };

    await runEval(definition(), { config: a, reporters: [reporter] });
    await runEval(definition(), { config: b, reporters: [reporter] });

    const [first, second] = startedIn(reporter.events);
    expect(first?.configHash).toBe(second?.configHash);
    // Each run records its own config, in the order of its own keys.
    expect(Object.keys(first?.config ?? {})).toEqual(['model', 'effort', 'schema']);
    expect(Object.keys(second?.config ?? {})).toEqual(['schema', 'effort', 'model']);
  });

  it.each([
    ['a value', { model: 'a' }, { model: 'b' }],
    ['a key', { model: 'a' }, { model: 'a', effort: 'low' }],
    ['the order of a list', { stop: ['a', 'b'] }, { stop: ['b', 'a'] }],
    ['a nested value', { schema: { type: 'object' } }, { schema: { type: 'array' } }],
    ['a number and its text', { n: 1 }, { n: '1' }],
  ])('has another hash when %s changes', async (_, first, second) => {
    const reporter = rawReporter();

    await runEval(definition(), { config: first, reporters: [reporter] });
    await runEval(definition(), { config: second, reporters: [reporter] });

    const [a, b] = startedIn(reporter.events);
    expect(a?.configHash).not.toBe(b?.configHash);
    expect(a?.config).toEqual(first);
    expect(b?.config).toEqual(second);
  });

  it('is the config of its own run when two runs share a reporter at the same time', async () => {
    const reporter = rawReporter();
    const a = { model: 'a' };
    const b = { model: 'b', effort: 'high' };

    const [first, second] = await Promise.all([
      runEval(definition(), { config: a, reporters: [reporter] }),
      runEval(definition(), { config: b, reporters: [reporter] }),
    ]);

    const byRun = new Map(startedIn(reporter.events).map((started) => [started.runId, started]));
    expect(byRun.get(first.runId)).toMatchObject({ config: a, configHash: hashOf(a) });
    expect(byRun.get(second.runId)).toMatchObject({ config: b, configHash: hashOf(b) });
  });

  it('is recorded as it was when the run started, whatever the caller does to its object later', async () => {
    const reporter = rawReporter();
    const mine = { model: 'a', schema: { required: ['label'] }, stop: ['END'] };
    const before = structuredClone(mine);
    const scripted = definition();

    const run = await startRun(scripted, { config: mine, reporters: [reporter] });
    mine.model = 'b';
    mine.schema.required.push('reason');
    mine.stop[0] = 'STOP';
    for (const evalCase of scripted.dataset.cases) await run.runCase(evalCase);
    await run.finish();

    const started = onlyStartedIn(reporter.events);
    expect(started.config).toEqual(before);
    expect(started.configHash).toBe(hashOf(before));
  });

  it('records a Date as its JSON text', async () => {
    const reporter = rawReporter();
    await runEval(definition(), {
      config: { kept: 1, when: new Date(0) },
      reporters: [reporter],
    });
    const started = onlyStartedIn(reporter.events);
    expect(started.config).toEqual({ kept: 1, when: '1970-01-01T00:00:00.000Z' });
    expect(started.configHash).toBe(hashOf({ kept: 1, when: '1970-01-01T00:00:00.000Z' }));
  });

  it.each([
    ['an object of another realm', () => runInNewContext('({ model: "m", list: [1, { a: 2 }] })')],
    ['an object without a prototype', () => Object.assign(Object.create(null), { model: 'm' })],
  ])('takes %s as a plain object', async (_, make) => {
    const reporter = rawReporter();
    const made = make() as Record<string, unknown>;

    await runEval(definition(), { config: made, reporters: [reporter] });

    const started = onlyStartedIn(reporter.events);
    expect(started.config).toEqual(JSON.parse(JSON.stringify(made)));
    expect(started.configHash).toBe(hashOf(made));
  });

  it('is typed as an object: a string, a list and a number do not compile', () => {
    // Nothing runs here: the lines below are for `tsc`, which checks the tests.
    const types = (options: StartRunOptions, suite: SuiteOptions, run: RunOptions) => {
      void [options, suite, run];
    };
    // @ts-expect-error A config is an object, not the name of a model.
    types({ config: 'gpt-5' }, {}, {});
    // @ts-expect-error A list is not a config.
    types({}, { config: ['gpt-5'] }, {});
    // @ts-expect-error A number is not a config.
    types({}, {}, { config: 5 });
    types({ config: { model: 'gpt-5', schema: { enum: ['a', 'b'] } } }, {}, {});
  });
});

describe('a config that is refused', () => {
  class Settings {
    model = 'm';
  }
  const cycle: { self?: unknown } = {};
  cycle.self = cycle;

  it.each([
    ['a string', 'gpt-5', 'config must be a JSON object, got "gpt-5"'],
    ['a list', ['gpt-5'], 'config must be a JSON object, got ["gpt-5"]'],
    ['a Date', new Date(0), 'config must be a JSON object, got "1970-01-01T00:00:00.000Z"'],
    ['a Map', new Map([['model', 'm']]), 'config must be a JSON object, got {}'],
    ['an instance of a class', new Settings(), 'config must be a JSON object, got {"model":"m"}'],
    ['a symbol', Symbol('s'), 'config must be a JSON object, got Symbol(s)'],
    ['a Map in a member', { m: new Map() }, 'config must be JSON: a Map is not a JSON value'],
    ['a bigint', { n: 1n }, 'config must be JSON: a bigint is not a JSON value'],
    [
      'an instance in a list',
      { l: [new Settings()] },
      'config must be JSON: a Settings is not a JSON value',
    ],
    ['a NaN', { n: Number.NaN }, 'config must be JSON: NaN is not valid JSON'],
    ['a lone surrogate', { s: '\ud83d' }, 'config must be JSON: a string has a lone surrogate'],
    ['an object that holds itself', cycle, 'config must be JSON: a value contains a cycle'],
    [
      'more levels than the event can hold',
      nested(500, 'objects'),
      'config must be JSON: nested deeper than 500 levels',
    ],
  ])(
    'names config in the TypeError that every call throws for %s, and nothing starts',
    async (_, config, message) => {
      for (const name of names) {
        const reporter = rawReporter();

        const thrown = await rejectedBy(() => calls[name]({ config, reporters: [reporter] }));

        expect(thrown, name).toBeInstanceOf(TypeError);
        expect((thrown as Error).message, name).toBe(message);
        expect(reporter.events, name).toEqual([]);
      }
    },
  );

  it('makes evalSuite and describeEval throw when they are called, not when a test runs', () => {
    const options = { config: { n: Number.NaN } };
    const message = 'config must be JSON: NaN is not valid JSON';

    expect(() => createSuite(definition(), options as SuiteOptions)).toThrow(message);
    expect(() =>
      createTestSuite('config', { task, ...options }, (evalIt) => evalIt('a', () => {})),
    ).toThrow(message);
  });

  it('is refused by describeEval before its callback declares a test', () => {
    let declared = false;

    expect(() =>
      createTestSuite('config', { task, config: 5 } as never, () => {
        declared = true;
      }),
    ).toThrow('config must be a JSON object, got 5');
    expect(declared).toBe(false);
  });
});

it('rejects a root config hook that materializes a scalar before work', async () => {
  const reporter = rawReporter();
  await expect(
    runEval(definition(), { config: { toJSON: () => 'not an object' }, reporters: [reporter] }),
  ).rejects.toThrow(/config.*object.*not an object/);
  expect(reporter.events).toEqual([]);
});

it('materializes nested config hooks once for validation, recording and hashing', async () => {
  let reads = 0;
  const reporter = rawReporter();
  await runEval(definition(), {
    config: { nested: { toJSON: () => ++reads } },
    reporters: [reporter],
  });
  const started = onlyStartedIn(reporter.events);
  expect(reads).toBe(1);
  expect(started.config).toEqual({ nested: 1 });
  expect(started.configHash).toBe(hashOf({ nested: 1 }));
  assertValidEvent(started);
});

it.each(['evalSuite', 'describeEval'])('%s uses config from declaration', async (api) => {
  const reporter = rawReporter();
  let reads = 0;
  let model = 'declared';
  const config = { nested: { toJSON: () => ({ model, reads: ++reads }) } };
  const options = { config, reporters: [reporter] };
  const suite =
    api === 'evalSuite'
      ? createSuite(definition(), options)
      : createTestSuite('config snapshot', { task, ...options }, (evalIt) => evalIt('a', () => {}));
  const pending = runSuite(suite);
  model = 'edited';
  await pending;
  const started = onlyStartedIn(reporter.events);
  const before = { nested: { model: 'declared', reads: 1 } };
  expect(started.config).toEqual(before);
  expect(started.configHash).toBe(hashOf(before));
  expect(reads).toBe(1);
});

const configIsolation = readSpec<{
  config: { model: { messages: { role: string; content: unknown }[] }; order: number[] };
  mutations: ('cycle' | 'nonFinite' | 'replace')[];
}>('fixtures/config-validation-snapshot.json');

it.each(configIsolation.mutations)(
  'keeps checked config independent of a later %s mutation',
  async (mutation) => {
    const source = structuredClone(configIsolation.config);
    const message = source.model.messages[0];
    if (message === undefined) throw new Error('missing message fixture');
    const reporter = rawReporter();
    await runEval(
      {
        name: 'config snapshot',
        dataset: {
          cases: [
            {
              id: 'a',
              input: {
                toJSON() {
                  if (mutation === 'cycle') Object.assign(source.model, { cycle: source });
                  else message.content = mutation === 'nonFinite' ? Infinity : 'changed';
                  return 'input';
                },
              },
            },
          ],
        },
        task: () => 'ok',
        scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      },
      { config: source, reporters: [reporter] },
    );
    const started = onlyStartedIn(reporter.events);
    expect(started.config).toEqual(configIsolation.config);
    expect(started.configHash).toBe(hashOf(configIsolation.config));
  },
);
