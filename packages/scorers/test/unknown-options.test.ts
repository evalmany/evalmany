import { describe, expect, it } from 'vitest';
import {
  editDistance,
  exact,
  includes,
  numeric,
  regex,
  schema,
  setMatch,
  toolCalls,
  toolPolicy,
} from '../src/index.js';

/** The error that the call throws. Fails when it throws nothing. */
function thrownBy(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('the call did not throw');
}

const anySchema = { '~standard': { validate: (value: unknown) => ({ value }) } };

// TypeScript refuses these keys; a caller from JavaScript, or with an options object built in a
// variable, must get the same refusal when the scorer is made, not a scorer that ignores the key.
describe('a scorer factory with a key that is not an option', () => {
  it.each<[string, () => unknown, string]>([
    [
      'exact',
      () => exact({ ignorecase: true } as never),
      'exact: "ignorecase" is not an option; did you mean "ignoreCase"?',
    ],
    [
      'includes',
      () => includes({ needles: ['a'] } as never),
      'includes: "needles" is not an option',
    ],
    [
      'regex',
      () => regex({ pattern: /a/, flags: 'i' } as never),
      'regex: "flags" is not an option',
    ],
    [
      'numeric',
      () => numeric({ tolerence: 1 } as never),
      'numeric: "tolerence" is not an option; did you mean "tolerance"?',
    ],
    [
      'editDistance',
      () => editDistance({ treshold: 0.5 } as never),
      'editDistance: "treshold" is not an option; did you mean "threshold"?',
    ],
    [
      'setMatch',
      () => setMatch({ metrics: 'f1' } as never),
      'setMatch: "metrics" is not an option; did you mean "metric"?',
    ],
    [
      'schema',
      () => schema({ schema: anySchema, strict: true } as never),
      'schema: "strict" is not an option',
    ],
    ['toolCalls', () => toolCalls({ arg: 'subset' } as never), 'toolCalls: "arg" is not an option'],
    [
      'toolPolicy',
      () => toolPolicy({ allow: ['lookup'] } as never),
      'toolPolicy: "allow" is not an option; did you mean "allowed"?',
    ],
  ])('%s refuses it when it is called', (_, call, message) => {
    const thrown = thrownBy(call);
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe(message);
  });

  it('refuses it also when its value is undefined', () => {
    expect(thrownBy(() => exact({ ignorecase: undefined } as never)).message).toBe(
      'exact: "ignorecase" is not an option; did you mean "ignoreCase"?',
    );
  });

  it('refuses options that are not an object, and names the factory', () => {
    expect(thrownBy(() => regex(null as never)).message).toBe(
      'regex: options must be an object, got null',
    );
  });

  it('takes every documented option', () => {
    expect(
      exact({ name: 'e', ignoreCase: true, trim: true, output: (o) => o, expected: 'x' }).name,
    ).toBe('e');
    const calls = toolCalls({
      name: 't',
      order: 'any',
      argsMatch: 'subset',
      resultsMatch: 'ignore',
      expected: [{ name: 'a' }],
    });
    expect(calls.name).toBe('t');
  });
});
