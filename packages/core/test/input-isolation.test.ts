import { Buffer } from 'node:buffer';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { runEval } from '../src/index.js';
import { copyInput } from '../src/json.js';
import { readSpec } from './helpers.js';

interface Input {
  messages: string[];
  nested: { count: number };
  self?: unknown;
}

const fixture = readSpec<{
  input: Input;
  cases: {
    why: string;
    trials: number;
    errorRetries: number;
    steps: ('append' | 'appendAndThrow' | 'cycle' | 'cycleAndThrow')[];
    outcomes: string[];
  }[];
}>('fixtures/input-isolation.json');

describe('definition trial input isolation', () => {
  it.each(fixture.cases)('$why', async (scenario) => {
    const original = JSON.parse(JSON.stringify(fixture.input)) as Input;
    const seen: Input[] = [];
    const received: Input[] = [];
    const scorerSawTrialInput: boolean[] = [];
    const result = await runEval({
      name: `input-${scenario.why}`,
      dataset: { cases: [{ id: 'case', input: original }] },
      trials: scenario.trials,
      errorRetries: scenario.errorRetries,
      earlyStop: false,
      task: (input, ctx) => {
        seen.push(JSON.parse(JSON.stringify(input)) as Input);
        received.push(input);
        input.messages.push(`trial ${ctx.trial}`);
        input.nested.count++;
        const step = scenario.steps[ctx.trial - 1];
        if (step === 'cycle' || step === 'cycleAndThrow') input.self = input;
        if (step === 'appendAndThrow' || step === 'cycleAndThrow')
          throw new Error('quality failure');
        return 'ok';
      },
      scorers: [
        {
          name: 'ok',
          version: '1',
          score: ({ evalCase, ctx }) => {
            scorerSawTrialInput.push(evalCase.input === received[ctx.trial - 1]);
            return { value: 1, pass: true };
          },
        },
      ],
    });
    expect(result.cases[0]?.trials.map((trial) => trial.outcome)).toEqual(scenario.outcomes);
    expect(seen).toEqual(scenario.steps.map(() => fixture.input));
    expect(original).toEqual(fixture.input);
    expect(received[0]).not.toBe(received[1]);
    expect(scorerSawTrialInput).toEqual(
      scenario.outcomes.filter((outcome) => outcome === 'pass').map(() => true),
    );
  });

  it('preserves JSON number signs and shared plain members within each copy', async () => {
    const shared = { number: -0 };
    const input = { first: shared, second: shared };
    const seen: boolean[] = [];
    const result = await runEval({
      name: 'input-types',
      dataset: { cases: [{ id: 'case', input }] },
      trials: 2,
      earlyStop: false,
      task: (copy) => {
        seen.push(Object.is(copy.first.number, -0) && copy.first === copy.second);
        copy.first.number = 2;
        return 'ok';
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(seen).toEqual([true, true]);
    expect(Object.is(input.first.number, -0)).toBe(true);
  });

  class Payload {
    toJSON() {
      return { kind: 'class' };
    }
  }

  it.each([
    {
      name: 'URL',
      input: new URL('https://example.test/path'),
      recorded: 'https://example.test/path',
    },
    { name: 'Buffer', input: Buffer.from([1, 2]), recorded: { type: 'Buffer', data: [1, 2] } },
    { name: 'class instance', input: new Payload(), recorded: { kind: 'class' } },
  ])('passes $name through to each task and records it', async ({ input, recorded }) => {
    const received: unknown[] = [];
    const result = await runEval({
      name: 'custom-input',
      dataset: { cases: [{ id: 'case', input }] },
      trials: 2,
      earlyStop: false,
      task: (value) => {
        received.push(value);
        return 'ok';
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
    expect(received).toHaveLength(2);
    expect(received.every((value) => value === input)).toBe(true);
    expect(result.cases[0]?.trials.map((trial) => trial.outcome)).toEqual(['pass', 'pass']);
    for (const trial of result.cases[0]?.trials ?? []) {
      expect(trial.attachments).toEqual([
        { name: 'run', value: { input: recorded, output: 'ok' } },
      ]);
    }
  });

  it.each([true, false])(
    'copies a plain object with an enumerable=%s toJSON property',
    async (enumerable) => {
      const input = {
        nested: { count: 1 },
        toJSON() {
          return { nested: this.nested };
        },
      };
      Object.defineProperty(input, 'toJSON', { enumerable });
      const seen: number[] = [];
      const received: (typeof input)[] = [];
      const result = await runEval({
        name: 'object-with-to-json',
        dataset: { cases: [{ id: 'case', input }] },
        trials: 2,
        earlyStop: false,
        task: (value, ctx) => {
          received.push(value);
          seen.push(value.nested.count);
          if (ctx.trial === 1) value.nested.count = 2;
          return 'ok';
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      });
      expect(result.cases[0]?.trials.map((trial) => trial.outcome)).toEqual(['pass', 'pass']);
      expect(seen).toEqual([1, 1]);
      expect(input.nested.count).toBe(1);
      expect(received).toHaveLength(2);
      for (const value of received) {
        expect(value).not.toBe(input);
        expect(value.toJSON).toBe(input.toJSON);
        expect(Object.prototype.propertyIsEnumerable.call(value, 'toJSON')).toBe(enumerable);
      }
      expect(result.cases[0]?.trials.map((trial) => trial.attachments[0]?.value)).toEqual([
        { input: { nested: { count: 2 } }, output: 'ok' },
        { input: { nested: { count: 1 } }, output: 'ok' },
      ]);
    },
  );

  it('preserves a non-enumerable toJSON getter through both trials', async () => {
    const input = {
      nested: { count: 1 },
      get count() {
        return this.nested.count;
      },
      set count(value: number) {
        this.nested.count = value;
      },
      get toJSON() {
        return () => ({ count: this.nested.count });
      },
    };
    Object.defineProperty(input, 'toJSON', { enumerable: false });
    const seen: number[] = [];
    const received: (typeof input)[] = [];
    const result = await runEval({
      name: 'getter-to-json',
      dataset: { cases: [{ id: 'case', input }] },
      trials: 2,
      earlyStop: false,
      task: (value, ctx) => {
        received.push(value);
        seen.push(value.count);
        if (ctx.trial === 1) value.count = 2;
        return 'ok';
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
    expect(result.cases[0]?.trials.map((trial) => trial.outcome)).toEqual(['pass', 'pass']);
    expect(seen).toEqual([1, 1]);
    expect(input.count).toBe(1);
    expect(received).toHaveLength(2);
    for (const value of received) {
      expect(value).not.toBe(input);
      expect(Object.getOwnPropertyDescriptor(value, 'count')).toEqual(
        Object.getOwnPropertyDescriptor(input, 'count'),
      );
      expect(Object.getOwnPropertyDescriptor(value, 'toJSON')).toEqual(
        Object.getOwnPropertyDescriptor(input, 'toJSON'),
      );
    }
    expect(result.cases[0]?.trials.map((trial) => trial.attachments[0]?.value)).toEqual([
      { input: { count: 2 }, output: 'ok' },
      { input: { count: 1 }, output: 'ok' },
    ]);
  });

  it('copies descriptor values including non-enumerable symbol keys without invoking accessors', () => {
    const key = Symbol('hidden');
    let reads = 0;
    const shared = { count: 1 };
    const input = {
      nested: shared,
      [key]: shared,
      get count() {
        reads++;
        return this.nested.count;
      },
      set count(value: number) {
        this.nested.count = value;
      },
    };
    Object.setPrototypeOf(input, null);
    Object.defineProperty(input, 'nested', {
      enumerable: false,
      writable: false,
      configurable: false,
    });
    Object.defineProperty(input, key, { enumerable: false, writable: false, configurable: false });
    Object.defineProperty(input, 'count', { enumerable: false, configurable: false });
    const copied = copyInput(input);
    expect(reads).toBe(0);
    expect(Object.getPrototypeOf(copied)).toBeNull();
    expect(copied.nested).not.toBe(input.nested);
    expect(copied[key]).toBe(copied.nested);
    expect(Object.getOwnPropertyDescriptor(copied, 'nested')).toMatchObject({
      enumerable: false,
      writable: false,
      configurable: false,
    });
    expect(Object.getOwnPropertyDescriptor(copied, key)).toMatchObject({
      enumerable: false,
      writable: false,
      configurable: false,
    });
    expect(Object.getOwnPropertyDescriptor(copied, 'count')).toEqual(
      Object.getOwnPropertyDescriptor(input, 'count'),
    );
    copied.count = 2;
    expect(copied.count).toBe(2);
    expect(input.nested.count).toBe(1);
  });

  it('preserves ordinary array descriptors and copies their data values', () => {
    const input = [{ count: 1 }];
    Object.defineProperty(input, 'hidden', { value: input[0], enumerable: false });
    const copied = copyInput(input);
    const hidden = Object.getOwnPropertyDescriptor(copied, 'hidden');
    expect(hidden).toMatchObject({ enumerable: false, writable: false, configurable: false });
    expect(hidden?.value).toBe(copied[0]);
    expect(copied[0]).not.toBe(input[0]);
  });

  it('copies an ordinary array with its own toJSON property', async () => {
    const input = Object.assign([{ count: 1 }], { toJSON: () => [2] });
    const seen: number[] = [];
    const received: (typeof input)[] = [];
    const result = await runEval({
      name: 'array-with-to-json',
      dataset: { cases: [{ id: 'case', input }] },
      trials: 2,
      earlyStop: false,
      task: (value) => {
        received.push(value);
        seen.push(value[0]?.count ?? -1);
        if (value[0]) value[0].count++;
        return 'ok';
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
    expect(result.cases[0]?.trials.map((trial) => trial.outcome)).toEqual(['pass', 'pass']);
    expect(seen).toEqual([1, 1]);
    expect(input[0]?.count).toBe(1);
    expect(received).toHaveLength(2);
    for (const value of received) {
      expect(value).not.toBe(input);
      expect(value.toJSON).toBe(input.toJSON);
    }
  });

  it('shares array subclasses with their methods intact', async () => {
    class Numbers extends Array<number> {
      total() {
        return this.reduce((sum, value) => sum + value, 0);
      }
    }
    const input = new Numbers(1, 2);
    const received: Numbers[] = [];
    const result = await runEval({
      name: 'array-subclass',
      dataset: { cases: [{ id: 'case', input }] },
      trials: 2,
      earlyStop: false,
      task: (value) => {
        received.push(value);
        return value.total();
      },
      scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
    });
    expect(received).toHaveLength(2);
    expect(received.every((value) => value === input && value.total() === 3)).toBe(true);
    expect(result.cases[0]?.trials.map((trial) => trial.outcome)).toEqual(['pass', 'pass']);
    for (const trial of result.cases[0]?.trials ?? []) {
      expect(trial.attachments).toEqual([{ name: 'run', value: { input: [1, 2], output: 3 } }]);
    }
  });

  it('shares arrays whose prototype belongs to another realm', () => {
    const input = runInNewContext('[{ value: 1 }]') as { value: number }[];
    expect(copyInput(input)).toBe(input);
  });

  it('copies deeply nested plain inputs without recursion', () => {
    // Dataset validation limits JSON depth to 500, so exercise the copier directly at greater depth.
    interface Node {
      child?: [Node];
    }
    const levels = 20_000;
    let source: Node = {};
    for (let index = 0; index < levels; index++) source = { child: [source] };
    let original = source;
    let copied = copyInput(source);
    for (let index = 0; index < levels; index++) {
      if (
        copied === original ||
        copied.child === original.child ||
        !copied.child ||
        !original.child
      )
        throw new Error(`input was not copied at level ${index}`);
      copied = copied.child[0];
      original = original.child[0];
    }
    expect(copied).not.toBe(original);
    expect(copied.child).toBeUndefined();
  });
});
