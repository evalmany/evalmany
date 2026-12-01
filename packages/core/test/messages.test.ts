import { describe, expect, it } from 'vitest';
import { createSuite, type SuiteOptions, startRun } from '../src/adapter.js';
import {
  type EvalDefinition,
  rate,
  runEval,
  type StartRunOptions,
  type TrialContext,
  wilson,
} from '../src/index.js';
import { rejectedBy, scriptedEval } from './helpers.js';

// A message that shows a value of the caller must show it with `describeValue`. A template string
// prints "5" as 5 and {} as [object Object], and it throws for an object without a prototype and
// for a Symbol: the caller then gets "Cannot convert object to primitive value", not our message.

/** A value that a caller can pass, and the text that `describeValue` gives for it. */
const VALUES: [string, unknown, string][] = [
  ['a string', '5', '"5"'],
  ['an object', {}, '{}'],
  ['an object without a prototype', Object.create(null), '{}'],
  ['a symbol', Symbol('s'), 'Symbol(s)'],
];

/**
 * Where a message shows a value: how to pass it, the error class, and the whole message. `valid`
 * lists the titles of the values that are not an error there, for example `'5'` as a case id.
 */
interface Site {
  where: string;
  pass: (value: unknown) => unknown;
  error: typeof RangeError | typeof TypeError;
  message: (shown: string) => string;
  valid?: readonly string[];
}

/** The values that a site refuses. */
const refused = (valid: readonly string[] = []) =>
  VALUES.filter(([title]) => !valid.includes(title));

/** The titles of the values that are objects: a place that wants an object takes them. */
const OBJECTS = ['an object', 'an object without a prototype'];

const definition = scriptedEval({ a: ['pass'] });
type Definition = EvalDefinition<string, string, string>;

/** The definition with one field changed. TypeScript forbids the values, so cast. */
const changed = (fields: Record<string, unknown>) => ({ ...definition, ...fields }) as Definition;

/** The error that a task got from a call of its context. */
async function seenByTask(use: (ctx: TrialContext) => void): Promise<unknown> {
  let seen: unknown;
  await runEval(
    scriptedEval(
      { a: ['pass'] },
      {
        task: async (_input, ctx) => {
          try {
            use(ctx);
          } catch (error) {
            seen = error;
          }
          return 'right';
        },
      },
    ),
  );
  return seen;
}

/** The options that `startRun` and `createSuite` both check. */
const optionSites: Site[] = [
  {
    where: 'trialTimeoutMs',
    pass: (value) => ({ trialTimeoutMs: value }),
    error: RangeError,
    message: (shown) => `trialTimeoutMs must be an integer from 1 to 2147483647, got ${shown}`,
  },
  {
    where: 'tokenBudget',
    pass: (value) => ({ tokenBudget: value }),
    error: RangeError,
    message: (shown) => `tokenBudget must be a positive integer, got ${shown}`,
  },
  {
    where: 'partialChecks',
    pass: (value) => ({ partialChecks: value }),
    error: RangeError,
    message: (shown) => `partialChecks must be 'skip' or 'fail', got ${shown}`,
  },
  {
    where: 'a value of labels',
    pass: (value) => ({ labels: { a: value } }),
    error: TypeError,
    message: (shown) => `labels.a must be a string, got ${shown}`,
    valid: ['a string'],
  },
  {
    where: 'config',
    pass: (value) => ({ config: value }),
    error: TypeError,
    message: (shown) => `config must be a JSON object, got ${shown}`,
    valid: OBJECTS,
  },
  {
    where: 'reporters',
    pass: (value) => ({ reporters: value }),
    error: TypeError,
    message: (shown) =>
      `reporters must be an array of reporters, got ${shown}; pass an array, such as [reporter]`,
  },
  {
    where: 'a reporter',
    pass: (value) => ({ reporters: [{ onEvent: value }] }),
    error: TypeError,
    message: (shown) => `reporters[0].onEvent must be a function, got ${shown}`,
  },
  {
    where: 'filter',
    pass: (value) => ({ filter: value }),
    error: TypeError,
    message: (shown) => `filter must be a function, got ${shown}`,
  },
];

describe('an option that holds a value with no good text', () => {
  describe.each(optionSites)('$where', ({ pass, error, message, valid }) => {
    it.each(refused(valid))(
      'names it in the error of startRun when it is %s',
      async (_, value, shown) => {
        const thrown = await rejectedBy(() => startRun(definition, pass(value) as StartRunOptions));
        expect(thrown).toBeInstanceOf(error);
        expect((thrown as Error).message).toBe(message(shown));
      },
    );

    it.each(refused(valid))(
      'names it in the error of createSuite when it is %s',
      (_, value, shown) => {
        const thrown = rejectedBy(() => createSuite(definition, pass(value) as SuiteOptions));
        return expect(thrown).resolves.toMatchObject({
          name: error.name,
          message: message(shown),
        });
      },
    );
  });

  it.each(VALUES)('names the signal of startRun when it is %s', async (_, value, shown) => {
    const thrown = await rejectedBy(() =>
      startRun(definition, { signal: value } as StartRunOptions),
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(`signal must be an AbortSignal, got ${shown}`);
  });

  it('refuses an AbortController where an AbortSignal belongs, and names it', async () => {
    // The mistake is easy to make, and the controller has no `aborted`: nothing would stop the run.
    const controller = new AbortController();
    const thrown = await rejectedBy(() => runEval(definition, { signal: controller as never }));
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toBe(
      'signal must be an AbortSignal, got an AbortController; pass controller.signal',
    );
  });

  it.each(VALUES)('names the concurrency of runEval when it is %s', async (_, value, shown) => {
    const thrown = await rejectedBy(() => runEval(definition, { concurrency: value } as never));
    expect(thrown).toBeInstanceOf(RangeError);
    expect((thrown as Error).message).toBe(
      `concurrency must be an integer >= 1 or Infinity, got ${shown}`,
    );
  });

  it.each(refused(['a string']))(
    'names the suite name of createSuite when it is %s',
    (_, value, shown) => {
      const thrown = rejectedBy(() => createSuite(definition, { name: value } as SuiteOptions));
      return expect(thrown).resolves.toMatchObject({
        name: 'TypeError',
        message: `name must be a non-empty string, got ${shown}`,
      });
    },
  );
});

/** The fields of a definition and of its policy. */
const definitionSites: Site[] = [
  {
    where: 'the eval name',
    pass: (value) => changed({ name: value }),
    error: TypeError,
    message: (shown) => `name must be a non-empty string, got ${shown}`,
    valid: ['a string'],
  },
  {
    where: 'the task',
    pass: (value) => changed({ task: value }),
    error: TypeError,
    message: (shown) => `task must be a function, got ${shown}`,
  },
  {
    where: 'the scorers',
    pass: (value) => changed({ scorers: value }),
    error: TypeError,
    message: (shown) => `scorers must be an array of scorers, got ${shown}`,
  },
  {
    where: 'the name of a scorer',
    pass: (value) => changed({ scorers: [{ name: value, version: '1', score: () => undefined }] }),
    error: TypeError,
    message: (shown) => `scorers[0].name must be a non-empty string, got ${shown}`,
    valid: ['a string'],
  },
  {
    where: 'the score function of a scorer',
    pass: (value) => changed({ scorers: [{ name: 'x', version: '1', score: value }] }),
    error: TypeError,
    message: (shown) => `scorers[0].score must be a function, got ${shown}`,
  },
  {
    where: 'the set checks',
    pass: (value) => changed({ checks: value }),
    error: TypeError,
    message: (shown) => `checks must be an array of set checks, got ${shown}`,
  },
  {
    where: 'the evaluate function of a set check',
    pass: (value) => changed({ checks: [{ name: 'x', evaluate: value }] }),
    error: TypeError,
    message: (shown) => `checks[0].evaluate must be a function, got ${shown}`,
  },
  {
    where: 'the dataset',
    pass: (value) => changed({ dataset: value }),
    error: TypeError,
    message: (shown) => `dataset must be a Dataset, got ${shown}`,
    valid: OBJECTS,
  },
  {
    where: 'the dataset id',
    pass: (value) => changed({ dataset: { id: value, cases: [] } }),
    error: TypeError,
    message: (shown) => `dataset.id must be a non-empty string, got ${shown}`,
    valid: ['a string'],
  },
  {
    where: 'the cases',
    pass: (value) => changed({ dataset: { id: 'd', cases: value } }),
    error: TypeError,
    message: (shown) => `dataset.cases must be an array of EvalCase, got ${shown}`,
  },
  {
    where: 'a case',
    pass: (value) => changed({ dataset: { id: 'd', cases: [value] } }),
    error: TypeError,
    message: (shown) => `dataset.cases[0] must be an EvalCase, got ${shown}`,
    valid: OBJECTS,
  },
  {
    where: 'a case id',
    pass: (value) => changed({ dataset: { id: 'd', cases: [{ id: value, input: 'x' }] } }),
    error: TypeError,
    message: (shown) => `dataset.cases[0].id must be a non-empty string, got ${shown}`,
    valid: ['a string'],
  },
  {
    where: 'the tags of a case',
    pass: (value) =>
      changed({ dataset: { id: 'd', cases: [{ id: 'a', input: 'x', tags: value }] } }),
    error: TypeError,
    message: (shown) => `dataset.cases[0].tags must be an array of strings, got ${shown}`,
  },
  {
    where: 'trials',
    pass: (value) => changed({ trials: value }),
    error: RangeError,
    message: (shown) => `trials must be an integer >= 1, got ${shown}`,
  },
  {
    where: 'errorRetries',
    pass: (value) => changed({ errorRetries: value }),
    error: RangeError,
    message: (shown) => `errorRetries must be an integer >= 0, got ${shown}`,
  },
  {
    where: 'earlyStop',
    pass: (value) => changed({ earlyStop: value }),
    error: TypeError,
    message: (shown) => `earlyStop must be a boolean, got ${shown}`,
  },
  {
    where: 'verdict',
    pass: (value) => changed({ verdict: value }),
    error: RangeError,
    message: (shown) => `verdict must be 'all', 'majority' or { atLeast: n }, got ${shown}`,
  },
];

describe('a definition that holds a value with no good text', () => {
  describe.each(definitionSites)('$where', ({ pass, error, message, valid }) => {
    it.each(refused(valid))(
      'names it in the error of startRun when it is %s',
      async (_, value, shown) => {
        const thrown = await rejectedBy(() => startRun(pass(value) as Definition));
        expect(thrown).toBeInstanceOf(error);
        expect((thrown as Error).message).toBe(message(shown));
      },
    );

    it.each(refused(valid))(
      'names it in the error of createSuite when it is %s',
      (_, value, shown) => {
        const thrown = rejectedBy(() => createSuite(pass(value) as Definition));
        return expect(thrown).resolves.toMatchObject({ name: error.name, message: message(shown) });
      },
    );
  });

  it.each(refused(OBJECTS))('names a definition that is %s', async (_, value, shown) => {
    for (const call of [
      () => startRun(value as Definition),
      () => createSuite(value as Definition),
    ]) {
      const thrown = await rejectedBy(call);
      expect(thrown).toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toBe(`definition must be an EvalDefinition, got ${shown}`);
    }
  });
});

describe('a set check', () => {
  it.each(refused(['a string']))(
    'names an invalid name before `over` when it is %s',
    (_, value, shown) => {
      expect(() => rate({ name: value as string, over: 'x' as never })).toThrow(
        new TypeError(`rate: name must be a non-empty string, got ${shown}`),
      );
    },
  );

  it('names a valid name when `over` is wrong', () => {
    expect(() => rate({ name: '5', over: 'x' as never })).toThrow(
      new RangeError('rate "5": over must be \'cases\' or \'trials\', got "x"'),
    );
  });

  it.each(VALUES)('names its over when it is %s', (_, value, shown) => {
    expect(() => rate({ name: 'x', over: value as never })).toThrow(
      new RangeError(`rate "x": over must be 'cases' or 'trials', got ${shown}`),
    );
  });

  it.each(VALUES)('names its threshold when it is %s', (_, value, shown) => {
    expect(() => rate({ name: 'x' }).atLeast(value as number)).toThrow(
      new RangeError(`rate "x": threshold must be from 0 to 1, got ${shown}`),
    );
  });

  const notNumbers: [string, unknown, string][] = [
    ['a string that holds a number', '1', '"1"'],
    ['null', null, 'null'],
    ['true', true, 'true'],
    ['an array that holds a number', [1], '[1]'],
    ['undefined', undefined, 'undefined'],
  ];
  it.each(notNumbers)('does not take %s as a threshold, as Python does not', (_, value, shown) => {
    // JavaScript converts these values in a comparison, so `'1' >= 0 && '1' <= 1` is true.
    expect(() => rate({ name: 'x' }).atLeast(value as number)).toThrow(
      new RangeError(`rate "x": threshold must be from 0 to 1, got ${shown}`),
    );
  });
});

describe('the context of a trial', () => {
  it.each(VALUES)(
    'names the input tokens of addUsage when they are %s',
    async (_, value, shown) => {
      const seen = await seenByTask((ctx) => ctx.addUsage({ inputTokens: value as number }));
      expect(seen).toBeInstanceOf(RangeError);
      expect((seen as Error).message).toBe(
        `addUsage: token counts must be finite and >= 0, got ${shown}, 0`,
      );
    },
  );

  it.each(VALUES)(
    'names the output tokens of addUsage when they are %s',
    async (_, value, shown) => {
      const seen = await seenByTask((ctx) => ctx.addUsage({ outputTokens: value as number }));
      expect(seen).toBeInstanceOf(RangeError);
      expect((seen as Error).message).toBe(
        `addUsage: token counts must be finite and >= 0, got 0, ${shown}`,
      );
    },
  );

  it.each(VALUES)('names the value of a metric when it is %s', async (_, value, shown) => {
    const seen = await seenByTask((ctx) => ctx.metric('latency', value as number));
    expect(seen).toBeInstanceOf(RangeError);
    expect((seen as Error).message).toBe(`metric "latency": ${shown} is not a finite number`);
  });

  it.each(refused(['a string']))('rejects a metric name that is %s', async (_, value, shown) => {
    const seen = await seenByTask((ctx) => ctx.metric(value as string, Number.NaN));
    expect(seen).toBeInstanceOf(TypeError);
    expect((seen as Error).message).toBe(`ctx.metric: name must be a string, got ${shown}`);
  });

  it('names a string metric when its value is not finite', async () => {
    const seen = await seenByTask((ctx) => ctx.metric('say "hi"', Number.NaN));
    expect(seen).toBeInstanceOf(RangeError);
    expect((seen as Error).message).toBe('metric "say \\"hi\\"": NaN is not a finite number');
  });

  it.each(refused(['a string']))('names the trace id when it is %s', async (_, value, shown) => {
    const seen = await seenByTask((ctx) => {
      ctx.traceId = value as string;
    });
    expect(seen).toBeInstanceOf(TypeError);
    expect((seen as Error).message).toBe(`ctx.traceId must be a string, got ${shown}`);
  });

  it.each(refused(['a string']))(
    'names the name of attach when it is %s',
    async (_, value, shown) => {
      const seen = await seenByTask((ctx) => ctx.attach(value as string, 1));
      expect(seen).toBeInstanceOf(TypeError);
      expect((seen as Error).message).toBe(`ctx.attach: name must be a string, got ${shown}`);
    },
  );

  it('shows the name of attach as describeValue does, when the value is not JSON', async () => {
    const seen = await seenByTask((ctx) => ctx.attach('say "hi"\n', Number.NaN));
    expect(seen).toBeInstanceOf(TypeError);
    expect((seen as Error).message).toBe(
      'ctx.attach: the value of "say \\"hi\\"\\n" must be JSON: NaN is not valid JSON',
    );
  });

  it('still takes token counts that are numbers', async () => {
    const seen = await seenByTask((ctx) => ctx.addUsage({ inputTokens: 1.5, outputTokens: 0 }));
    expect(seen).toBeUndefined();
  });
});

describe('wilson', () => {
  it.each(VALUES)('names its arguments when `passes` is %s', (_, value, shown) => {
    expect(() => wilson(value as number, 1)).toThrow(
      new RangeError(`wilson: need integers 0 <= passes <= n, got passes=${shown}, n=1`),
    );
  });
});
