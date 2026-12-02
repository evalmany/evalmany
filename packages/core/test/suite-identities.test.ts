import { describe, expect, it } from 'vitest';
import { createSuite, createSuiteScopes, createTestSuite, type Suite } from '../src/adapter.js';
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
      const scope = createSuiteScopes()('collecting.eval.ts');
      declare(first, base).testsFor(scope);
      const next = () => declare(second, head).testsFor(scope);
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
    const scope = createSuiteScopes()('collecting.eval.ts');
    const registered = [baseSuite, headSuite].map((suite) => ({
      suite,
      tests: suite.testsFor(scope),
    }));
    for (const { suite, tests } of registered) {
      expect(await tests[0]?.run()).toMatchObject({ status: 'pass' });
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
    const scope = createSuiteScopes()('collecting.eval.ts');
    expect(await suite.testsFor(scope)[0]?.run()).toMatchObject({ status: 'pass' });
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
    const scope = createSuiteScopes()('collecting.eval.ts');
    createSuite(definition, {
      name: 'first display',
      labels: { model: 'm1' },
      config: { n: 1 },
    }).testsFor(scope);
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
      ).testsFor(scope),
    ).toThrow('eval "shared" has two suites with the same labels {"model":"m1"}');
  });

  it.each(['collecting.eval.ts', undefined])('releases on close (%s)', async (file) => {
    const scopeForFile = createSuiteScopes();
    const scope = scopeForFile(file);
    const identity = { name: 'closed', labels: { model: 'm1' } };
    const suite = declare('definition', identity);
    const tests = suite.testsFor(scope);
    expect(suite.testsFor(scopeForFile(file))).toBe(tests);
    expect(() => suite.testsFor(scopeForFile('other.eval.ts'))).toThrow(
      'is bound to a different scope',
    );
    const other = declare('test', { name: 'other' });
    other.testsFor(scope);
    await suite.close();
    await suite.close();
    expect(() => declare('test', identity).testsFor(scope)).toThrow('has two suites');
    await other.close();
    const nextScope = scopeForFile(file);
    expect(nextScope).not.toBe(scope);
    declare('test', identity).testsFor(nextScope);
    // A retained scope must not split the identity check for the same file.
    expect(() => declare('test', identity).testsFor(scope)).toThrow('has two suites');
  });

  it('checks fileless duplicates without mixing them with files or other collectors', () => {
    const scopeForFile = createSuiteScopes();
    const identity = { name: 'shared' };
    declare('definition', identity).testsFor(scopeForFile('one.eval.ts'));
    expect(() => declare('test', identity).testsFor(scopeForFile('two.eval.ts'))).not.toThrow();
    const fileless = declare('definition', identity);
    fileless.testsFor(scopeForFile(undefined));
    expect(() => declare('test', identity).testsFor(scopeForFile(undefined))).toThrow(
      'has two suites with the same labels {} in the fileless runner scope',
    );
    expect(() => declare('test', identity).testsFor(createSuiteScopes()(undefined))).not.toThrow();
    expect(() => fileless.testsFor(scopeForFile('one.eval.ts'))).toThrow('different scope');
  });

  it.each([[], [undefined], [null], [{}]].map((args) => ({ args })))(
    'refuses a missing or invalid scope from JavaScript: $args',
    ({ args }) => {
      const suite = declare('definition', { name: 'shared' });
      expect(() => Reflect.apply(suite.testsFor, suite, args)).toThrow(
        'Suite.testsFor: a SuiteScope is required; use createSuiteScopes()',
      );
      expect(suite.testsFor(createSuiteScopes()(undefined))).toHaveLength(1);
    },
  );
});
