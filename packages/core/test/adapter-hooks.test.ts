import { describe, expect, it, vi } from 'vitest';
import { createTrialHooks } from '../src/adapter.js';

describe('createTrialHooks', () => {
  it('ignores an absent assertion count and refuses a count or hasAssertions once', () => {
    const state: { expectedAssertionsNumber?: number | null; isExpectingAssertions?: boolean } = {};
    const setState = vi.fn((changes: Partial<typeof state>) => Object.assign(state, changes));
    const hooks = createTrialHooks({ expect: { getState: () => state, setState } });
    expect(hooks.afterTrial?.()).toBeUndefined();
    state.expectedAssertionsNumber = 2;
    expect(hooks.afterTrial?.()).toBe('expect.assertions');
    expect(hooks.afterTrial?.()).toBeUndefined();
    state.isExpectingAssertions = true;
    expect(hooks.afterTrial?.()).toBe('expect.assertions');
    expect(setState).toHaveBeenCalledTimes(2);
    expect(setState).toHaveBeenCalledWith({
      expectedAssertionsNumber: null,
      isExpectingAssertions: false,
    });
  });

  it('detects snapshot counter changes and gives runner-specific refusals priority', () => {
    const state = { snapshotState: { added: 0, matched: 1, unmatched: 0, updated: 0 } };
    let soft = false;
    const hooks = createTrialHooks({
      expect: { getState: () => state, setState: () => {} },
      refused: () => (soft ? 'expect.soft' : undefined),
    });
    expect(hooks.afterTrial?.()).toBeUndefined();
    state.snapshotState.matched++;
    soft = true;
    expect(hooks.afterTrial?.()).toBe('expect.soft');
    soft = false;
    expect(hooks.afterTrial?.()).toBe('snapshot');
    expect(hooks.afterTrial?.()).toBeUndefined();
  });
});
