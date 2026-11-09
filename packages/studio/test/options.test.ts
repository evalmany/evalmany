import { describe, expect, it } from 'vitest';
import { resolveRunOptions } from '../src/options.js';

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

  it('does not let explicit undefined replace either default', () => {
    expect(resolveRunOptions({ maxErrors: undefined, runTimeoutMs: undefined })).toEqual({
      maxErrors: 10,
      runTimeoutMs: 600_000,
      labels: { studio: 'true' },
    });
  });
});
