import { describe, expect, it } from 'vitest';
import { clip, describeToolFailure, toolExit } from '../compilers.mjs';

describe('compiler failures', () => {
  it('accepts success and diagnostic exits but rejects silent failures and crashes', () => {
    const base = { label: 'compiler', text: '', failure: undefined, crashed: false, found: 0 };
    expect(describeToolFailure(base)).toBeUndefined();
    expect(describeToolFailure({ ...base, failure: 'exited with 1', found: 1 })).toBeUndefined();
    expect(describeToolFailure({ ...base, failure: 'exited with 1' })).toContain('named no error');
    expect(
      describeToolFailure({ ...base, failure: 'exited with 7', crashed: true, found: 1 }),
    ).toContain('errors do not count');
  });

  it('distinguishes diagnostic exits, crashes and timeouts', () => {
    expect(toolExit({ status: 1 }).crashed).toBe(false);
    expect(toolExit({ status: 2 }).crashed).toBe(false);
    expect(toolExit({ status: 7 }).crashed).toBe(true);
    expect(toolExit({ code: 'ETIMEDOUT' })).toMatchObject({
      failure: 'was stopped (ETIMEDOUT)',
      crashed: true,
    });
    expect(clip('x'.repeat(201))).toHaveLength(200);
  });
});
