import { describe, expect, it } from 'vitest';
import { recordingFetch, replayFetch } from '../src/index.js';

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
