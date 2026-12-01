import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as adapter from '../src/adapter.js';
import type { Suite } from '../src/adapter.js';
import type { Reporter } from '../src/index.js';
import { memoryReporter, readSpec, scriptedEval } from './helpers.js';

interface Identity {
  name: string;
  labels?: Record<string, string>;
}
const fixture = readSpec<{
  cases: { title: string; base: Identity; head: Identity; duplicate: boolean }[];
  reusedLabels: { name: string; base: { revision: string }; head: { revision: string } };
}>('fixtures/suite-identities.json');
let createSuite: typeof adapter.createSuite;
let createTestSuite: typeof adapter.createTestSuite;
beforeEach(async () => {
  // Each row is one test file's declaration scope; a static import would retain earlier rows.
  vi.resetModules();
  ({ createSuite, createTestSuite } = await import('../src/adapter.js'));
});

type Form = 'definition' | 'test';
function declare(form: Form, identity: Identity, reporters?: readonly Reporter[]): Suite {
  const options = { labels: identity.labels, reporters };
  if (form === 'definition') {
    return createSuite({ ...scriptedEval({ a: ['pass'] }), name: identity.name }, options);
  }
  return createTestSuite(
    identity.name,
    { task: async (input: string) => input, ...options },
    (evalIt) => evalIt('a', () => {}),
  );
}

const forms: Form[] = ['definition', 'test'];
const pairs = forms.flatMap((first) => forms.map((second) => ({ first, second })));
describe('suite-identities.json', () => {
  it.each(fixture.cases.flatMap((row) => pairs.map((pair) => ({ ...row, ...pair }))))(
    '$title: $first then $second',
    ({ base, head, duplicate, first, second }) => {
      declare(first, base);
      const next = () => declare(second, head);
      if (duplicate) {
        expect(next).toThrow(TypeError);
        expect(next).toThrow(`eval "${head.name}" has two suites with the same labels`);
        for (const [key, value] of Object.entries(head.labels ?? {})) {
          expect(next).toThrow(JSON.stringify(key));
          expect(next).toThrow(JSON.stringify(value));
        }
      } else {
        expect(next).not.toThrow();
      }
    },
  );

  it.each(pairs)('records reused labels: $first then $second', async ({ first, second }) => {
    const { name, base, head } = fixture.reusedLabels;
    const labels = { ...base };
    const reporter = memoryReporter();
    const baseSuite = declare(first, { name, labels }, [reporter]);
    Object.assign(labels, head);
    const headSuite = declare(second, { name, labels }, [reporter]);
    for (const suite of [baseSuite, headSuite]) {
      expect(await suite.tests[0]?.run()).toMatchObject({ status: 'pass' });
      await suite.close();
    }
    const recorded = reporter.events.filter((event) => event.type === 'RunStarted');
    expect(recorded.map((event) => event.labels)).toEqual([base, head]);
  });

  it('captures and validates labels before the declaration callback', async () => {
    const { name, base, head } = fixture.reusedLabels;
    let revision = base.revision;
    let reads = 0;
    const labels = {
      get revision() {
        reads++;
        return revision;
      },
    };
    const reporter = memoryReporter();
    const suite = createTestSuite(
      name,
      { task: (input: string) => input, labels, reporters: [reporter] },
      (evalIt) => {
        revision = head.revision;
        evalIt('a', () => {});
      },
    );
    expect(await suite.tests[0]?.run()).toMatchObject({ status: 'pass' });
    await suite.close();
    expect(reporter.events.find((event) => event.type === 'RunStarted')?.labels).toEqual(base);
    expect(reads).toBe(1);
  });

  it.each(forms)('validates earlier run options before reading labels in the %s form', (form) => {
    const labels = {
      get revision(): string {
        throw new Error('read labels before maxErrors');
      },
    };
    const options = { labels, maxErrors: 0 };
    const declareSuite = () =>
      form === 'definition'
        ? createSuite(scriptedEval({ a: ['pass'] }), options)
        : createTestSuite('precedence', { task: (input: string) => input, ...options }, (evalIt) =>
            evalIt('a', () => {}),
          );
    expect(declareSuite).toThrow('maxErrors must be a positive integer, got 0');
  });

  it.each(forms)('refuses non-plain labels in the %s form', (form) => {
    class Labels {
      revision = 'A';
    }
    for (const value of [['A'], new Labels()]) {
      const labels = value as unknown as Record<string, string>;
      expect(() => declare(form, { name: 'bad labels', labels })).toThrow(
        'labels must be an object of strings',
      );
    }
  });

  it('does not use a suite display name or config to hide a duplicate eval', () => {
    const definition = { ...scriptedEval({ a: ['pass'] }), name: 'shared' };
    createSuite(definition, { name: 'first display', labels: { model: 'm1' }, config: { n: 1 } });
    expect(() =>
      createTestSuite(
        'shared',
        {
          task: async (input: string) => input,
          name: 'second display',
          labels: { model: 'm1' },
          config: { n: 2 },
        },
        (evalIt) => evalIt('a', () => {}),
      ),
    ).toThrow('eval "shared" has two suites with the same labels {"model":"m1"}');
  });

  it('releases the declarations when all suites of the file close', async () => {
    const identity = { name: 'closed', labels: { model: 'm1' } };
    const suite = declare('definition', identity);
    const other = declare('test', { name: 'other' });
    await suite.close();
    await suite.close();
    expect(() => declare('test', identity)).toThrow('has two suites with the same labels');
    await other.close();
    expect(() => declare('test', identity)).not.toThrow();
  });

  it('does not merge declarations from separate test files in the same process', () => {
    const definition = { ...scriptedEval({ a: ['pass'] }), name: 'shared' };
    runInNewContext(
      'createSuite(definition)',
      { createSuite, definition },
      { filename: 'one.eval.ts' },
    );
    expect(() =>
      runInNewContext(
        'createSuite(definition)',
        { createSuite, definition },
        { filename: 'two.eval.ts' },
      ),
    ).not.toThrow();
    expect(() =>
      runInNewContext(
        'createSuite(definition)',
        { createSuite, definition },
        { filename: 'one.eval.ts' },
      ),
    ).toThrow('has two suites with the same labels');
  });
});
