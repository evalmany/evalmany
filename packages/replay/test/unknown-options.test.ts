import { defineEval, runEval } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { type ReplayOptions, recordingFetch, replayFetch } from '../src/index.js';

it.each(['record', 'replay'] as const)(
  'classifies unknown %s options as misuse and retains the option name',
  async (mode) => {
    const options = { mtachHeaders: [] } as unknown as ReplayOptions;
    const result = await runEval(
      defineEval({
        name: 'unknown replay option',
        dataset: { cases: [{ id: 'one', input: '' }] },
        task: () => {
          if (mode === 'replay') replayFetch([], options);
          else recordingFetch(globalThis.fetch, [], options);
          return '';
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    expect(result.cases[0]).toMatchObject({ outcome: 'error', failures: 0, errors: 1 });
    expect(result.cases[0]?.trials[0]).toMatchObject({ outcome: 'error', errorClass: 'misuse' });
    expect(result.cases[0]?.reason).toContain('mtachHeaders');
  },
);

/** The error that the call throws. Fails when it throws nothing. */
function thrownBy(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('the call did not throw');
}

const unused: typeof globalThis.fetch = () => Promise.reject(new Error('no network in this test'));

describe('a key that is not an option', () => {
  it('makes recordingFetch throw when it is called', () => {
    const thrown = thrownBy(() => recordingFetch(unused, [], { mathHeaders: [] } as never));
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe(
      'recordingFetch: "mathHeaders" is not an option; did you mean "matchHeaders"?',
    );
  });

  it('makes replayFetch throw when it is called', () => {
    const thrown = thrownBy(() => replayFetch([], { hints: 'record again' } as never));
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe('replayFetch: "hints" is not an option; did you mean "hint"?');
  });
});

it.each(['record', 'replay'] as const)(
  'does not put unknown %s option values in trial reasons',
  async (mode) => {
    const secret = 'private-keyword-value-marker';
    const options = { api_key: secret } as unknown as ReplayOptions;
    const result = await runEval(
      defineEval({
        name: 'private unknown option',
        dataset: { cases: [{ id: 'one', input: '' }] },
        task: () => {
          if (mode === 'replay') replayFetch([], options);
          else recordingFetch(unused, [], options);
          return '';
        },
        scorers: [{ name: 'ok', version: '1', score: () => ({ value: 1, pass: true }) }],
      }),
    );
    expect(result.cases[0]?.reason).toContain('api_key');
    expect(result.cases[0]?.reason).not.toContain(secret);
    expect(result.cases[0]?.trials[0]?.errorClass).toBe('misuse');
  },
);
