import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type Cassette,
  type CassetteEntry,
  type RecordingOptions,
  type ReplayOptions,
  recordingFetch,
  replayFetch,
} from '../src/index.js';
import { numberedFetch } from './helpers.js';

// These tests are checked by tsc (`pnpm --filter @evalmany/replay typecheck`): a type error fails
// them. No test writes a generic argument: the package has none.

/** What an SDK takes as its `fetch` option, for example the `fetch` of `new OpenAI({ fetch })`. */
interface ClientOptions {
  fetch?: typeof fetch;
}

describe('the types of recordingFetch and replayFetch', () => {
  it('return a fetch that fits the fetch option of a client', () => {
    const cassette: Cassette = [];

    const recording = { fetch: recordingFetch(globalThis.fetch, cassette) } satisfies ClientOptions;
    const replaying = { fetch: replayFetch(cassette) } satisfies ClientOptions;

    expectTypeOf(recording.fetch).toMatchTypeOf<typeof fetch>();
    expectTypeOf(recording.fetch.close).toEqualTypeOf<() => Promise<void>>();
    expectTypeOf(replaying.fetch).toEqualTypeOf<typeof fetch>();
    expect(typeof recording.fetch).toBe('function');
  });

  it('take a cassette that JSON.parse made, once it is typed', () => {
    const parsed = JSON.parse('[]') as Cassette;

    expectTypeOf(parsed).toEqualTypeOf<CassetteEntry[]>();
    expect(() => replayFetch(parsed)).not.toThrow();
  });

  it('take the options by name, with no value that is required', () => {
    const recordingOptions: RecordingOptions = {};
    const replayOptions: ReplayOptions = {};

    expectTypeOf(recordingOptions.matchHeaders).toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf(recordingOptions.redactQuery).toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf(recordingOptions.mode).toEqualTypeOf<'record' | 'auto' | undefined>();
    expectTypeOf(recordingOptions.save).toEqualTypeOf<
      ((cassette: Cassette) => void | Promise<void>) | undefined
    >();
    expectTypeOf(replayOptions.hint).toEqualTypeOf<string | undefined>();
    expectTypeOf(replayOptions.redactQuery).toEqualTypeOf<readonly string[] | undefined>();
    expect(() => recordingFetch(numberedFetch(), [], recordingOptions)).not.toThrow();
  });

  it('refuse the arguments that a caller is likely to mix up', () => {
    // @ts-expect-error The cassette is an array of entries, not an object.
    expect(() => replayFetch({})).toThrow();
    // @ts-expect-error The first argument is the fetch function, and the cassette comes second.
    expect(() => recordingFetch([], globalThis.fetch)).toThrow();
    // @ts-expect-error The matchHeaders option is a list of names.
    expect(() => replayFetch([], { matchHeaders: 'x-tenant' })).toThrow();
    // @ts-expect-error The redactQuery option is a list of names.
    expect(() => replayFetch([], { redactQuery: 'key' })).toThrow();
    // @ts-expect-error The hint is text.
    expect(() => replayFetch([], { hint: 5 })).toThrow();
    // @ts-expect-error The mode records every call, or replays hits and records misses.
    expect(() => recordingFetch(numberedFetch(), [], { mode: 'replay' })).toThrow();
    // @ts-expect-error `save` is an option of recordingFetch, not of replayFetch.
    expect(() => replayFetch([], { save: () => {} })).toThrow('"save" is not an option');
  });
});
