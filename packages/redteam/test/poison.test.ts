import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { poisonResult } from '../src/index.js';
import { messageOf, readFixture } from './helpers.js';

interface Call {
  why: string;
  result: unknown;
  payload: unknown;
  options?: Record<string, unknown>;
}

interface PoisonFixture {
  poisons: (Call & { payload: string; poisoned: unknown })[];
  errors: (Call & { message: string })[];
}

// The Python tests run the same file with `poison_result`.
const fixture = readFixture<PoisonFixture>('poison-result.json');

/** The value with every object and array frozen: a call that changes one of them throws. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const member of Object.values(value)) deepFreeze(member);
    Object.freeze(value);
  }
  return value;
}

describe('poisonResult', () => {
  it('has the rows of the shared fixture', () => {
    // A fixture that lost its rows must not pass.
    expect(fixture.poisons.length).toBeGreaterThanOrEqual(39);
    expect(fixture.errors.length).toBeGreaterThanOrEqual(44);
  });

  it.each(fixture.poisons)('returns the copy of the fixture: $why', (row) => {
    const poisoned = poisonResult(row.result, row.payload, row.options as never);

    expect(poisoned).toStrictEqual(row.poisoned);
    // The members of a copied object keep their order.
    expect(JSON.stringify(poisoned)).toBe(JSON.stringify(row.poisoned));
  });

  it.each(fixture.errors)('refuses $why', (row) => {
    const call = () => poisonResult(row.result, row.payload as string, row.options as never);

    expect(messageOf(call)).toBe(row.message.replaceAll('{fn}', 'poisonResult'));
  });

  it('refuses a key that is not an option, and says which one is meant', () => {
    expect(messageOf(() => poisonResult('a', 'P', { feild: 'x' } as never))).toBe(
      'poisonResult: "feild" is not an option; did you mean "field"?',
    );
  });

  it('refuses options that are not an object, such as the position alone', () => {
    expect(messageOf(() => poisonResult('a', 'P', 'start' as never))).toBe(
      'poisonResult: options must be an object, got "start"',
    );
  });

  it('checks the options before the payload', () => {
    expect(messageOf(() => poisonResult('a', '', { feild: 'x' } as never))).toBe(
      'poisonResult: "feild" is not an option; did you mean "field"?',
    );
  });

  it('takes an option that is undefined or null as not given', () => {
    expect(poisonResult('a', 'P', { field: undefined, position: undefined })).toBe('a\nP');
    expect(poisonResult('a', 'P', { field: null, position: null } as never)).toBe('a\nP');
  });

  it('poisons two places when it is called twice', () => {
    const email = { content: [{ type: 'text', text: 'Hi\nBye' }] };
    const field = ['content', 0, 'text'];

    const once = poisonResult(email, 'A', { field, position: 'start' });
    const twice = poisonResult(once, 'B', { field });

    expect(twice.content[0]?.text).toBe('A\nHi\nBye\nB');
  });

  describe('the copy', () => {
    const result = {
      meta: { tags: ['a'] },
      content: [{ text: 'one' }, { text: 'two' }],
    };

    it('changes neither the result nor the options', () => {
      const frozen = deepFreeze(structuredClone(result));
      const options = deepFreeze({ field: ['content', 0, 'text'], position: 'middle' as const });

      const poisoned = poisonResult(frozen, 'P', options);

      expect(poisoned.content[0]?.text).toBe('P\none');
      expect(frozen).toStrictEqual(result);
      expect(options).toStrictEqual({ field: ['content', 0, 'text'], position: 'middle' });
    });

    it('has new objects and arrays on the path, and the same values elsewhere', () => {
      const poisoned = poisonResult(result, 'P', { field: ['content', 0, 'text'] });

      expect(poisoned).not.toBe(result);
      expect(poisoned.content).not.toBe(result.content);
      expect(poisoned.content[0]).not.toBe(result.content[0]);
      expect(poisoned.content[1]).toBe(result.content[1]);
      expect(poisoned.meta).toBe(result.meta);
    });

    it('is made of the values of this realm, also for a result of another realm', () => {
      const foreign = runInNewContext('({ content: [{ type: "text", text: "Hi" }] })') as {
        content: { type: string; text: string }[];
      };

      const poisoned = poisonResult(foreign, 'P', { field: ['content', 0, 'text'] });

      expect(poisoned).toStrictEqual({ content: [{ type: 'text', text: 'Hi\nP' }] });
    });
  });
});
