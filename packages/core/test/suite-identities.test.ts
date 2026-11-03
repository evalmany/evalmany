import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as adapter from '../src/adapter.js';
import type { Suite } from '../src/adapter.js';
import { readSpec, scriptedEval } from './helpers.js';

interface Identity {
  name: string;
  labels?: Record<string, string>;
}
const fixture = readSpec<{
  cases: { title: string; base: Identity; head: Identity; duplicate: boolean }[];
}>('fixtures/suite-identities.json');
let createSuite: typeof adapter.createSuite;
let createTestSuite: typeof adapter.createTestSuite;
beforeEach(async () => {
  // Each row is one test file's declaration scope; a static import would retain earlier rows.
  vi.resetModules();
  ({ createSuite, createTestSuite } = await import('../src/adapter.js'));
});

type Form = 'definition' | 'test';
function declare(form: Form, identity: Identity): Suite {
  const options = identity.labels === undefined ? {} : { labels: identity.labels };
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
describe('suite-identities.json', () => {
  it.each(
    fixture.cases.flatMap((row) =>
      forms.flatMap((first) => forms.map((second) => ({ ...row, first, second }))),
    ),
  )('$title: $first then $second', ({ base, head, duplicate, first, second }) => {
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
