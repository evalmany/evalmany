import { describe, expect, it, vi } from 'vitest';
import { resolveRunOptions } from '../src/child/options.js';

describe('resolveRunOptions', () => {
  it('sets finite defaults when options are absent', () => {
    expect(resolveRunOptions({})).toEqual({
      maxErrors: 10,
      runTimeoutMs: 600_000,
      labels: { studio: 'true' },
    });
  });

  it('keeps explicit limits and other options, and adds the studio label', () => {
    expect(
      resolveRunOptions({
        maxErrors: 2,
        runTimeoutMs: 30_000,
        concurrency: 3,
        tokenBudget: 100,
        labels: { model: 'local', studio: 'user' },
      }),
    ).toEqual({
      maxErrors: 2,
      runTimeoutMs: 30_000,
      concurrency: 3,
      tokenBudget: 100,
      labels: { model: 'local', studio: 'true' },
    });
  });

  it.each(['tokenBudget', 'maxErrors', 'runTimeoutMs'])(
    'captures and validates the non-enumerable own limit %s',
    (field) => {
      const read = vi.fn().mockReturnValueOnce(5).mockReturnValue(-1);
      expect(resolveRunOptions(Object.defineProperty({}, field, { get: read }))).toMatchObject({
        [field]: 5,
      });
      expect(read).toHaveBeenCalledOnce();
      expect(() => resolveRunOptions(Object.defineProperty({}, field, { value: -1 }))).toThrow(
        new RegExp(`runOptions\\.${field}.*got -1`),
      );
    },
  );

  it('does not read supported fields inherited from the prototype of a plain options object', () => {
    const inherited = vi.fn(() => 5);
    const prototype = Object.defineProperties(Object.create(null), {
      concurrency: { get: inherited },
      tokenBudget: { get: inherited },
    });
    expect(resolveRunOptions(Object.create(prototype), { test: true })).toEqual({
      maxErrors: 10,
      runTimeoutMs: 600_000,
      labels: { studio: 'true' },
    });
    expect(inherited).not.toHaveBeenCalled();
  });

  it('takes one snapshot of the option and its string-label values', () => {
    let mapReads = 0;
    let valueReads = 0;
    const result = resolveRunOptions({
      get labels() {
        mapReads++;
        return {
          get model() {
            return ++valueReads === 1 ? 'first' : 42;
          },
        };
      },
    });
    expect(result.labels).toEqual({ model: 'first', studio: 'true' });
    expect([mapReads, valueReads]).toEqual([1, 1]);
  });

  it('rejects a malformed label map before making it a Studio label map', () => {
    expect(() => resolveRunOptions({ labels: ['fixture'] })).toThrow(
      'labels must be an object of strings',
    );
    expect(() => resolveRunOptions({ labels: { studio: false } })).toThrow(
      'labels.studio must be a string',
    );
  });

  it('does not let explicit undefined replace either default', () => {
    expect(resolveRunOptions({ maxErrors: undefined, runTimeoutMs: undefined })).toEqual({
      maxErrors: 10,
      runTimeoutMs: 600_000,
      labels: { studio: 'true' },
    });
  });

  it.each([null, undefined])('treats %s option fields as absent in both forms', (missing) => {
    const options = {
      labels: missing,
      maxErrors: missing,
      runTimeoutMs: missing,
      tokenBudget: missing,
      concurrency: missing,
    };
    const expected = { maxErrors: 10, runTimeoutMs: 600_000, labels: { studio: 'true' } };
    expect(resolveRunOptions(options)).toEqual(expected);
    expect(resolveRunOptions(options, { test: true })).toEqual(expected);
  });

  it.each([false, true])('validates every limit before serializing options (test=%s)', (test) => {
    for (const name of ['tokenBudget', 'maxErrors', 'runTimeoutMs']) {
      for (const value of [Infinity, Number.NaN, -5, 0, 1.5, '5']) {
        expect(() => resolveRunOptions({ [name]: value }, { test })).toThrow(
          new RegExp(`runOptions\\.${name}.*got`),
        );
      }
    }
    expect(() => resolveRunOptions({ runTimeoutMs: 2 ** 31 }, { test })).toThrow(
      /runOptions\.runTimeoutMs.*got 2147483648/,
    );
  });

  it('still rejects a set concurrency for a test-file run', () => {
    expect(() => resolveRunOptions({ concurrency: 2 }, { test: true })).toThrow(
      'runOptions.concurrency is not available with test',
    );
  });
});
