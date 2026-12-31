import { describe, expect, it, vi } from 'vitest';
import { refusedForFakeTimers } from '../src/fake-timers.js';

describe('fake timer detection', () => {
  it('refuses fake setTimeout wrapped by a Vitest spy', () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    try {
      expect(refusedForFakeTimers(1)).toMatchObject({
        refused: true,
        result: { outcome: 'error', errorClass: 'misuse' },
      });
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('refuses a spy-like wrapper when another method exposes the fake timeout clock', () => {
    vi.useFakeTimers();
    const fake = globalThis.setTimeout;
    const spy = vi.fn((...args: Parameters<typeof setTimeout>) =>
      Reflect.apply(fake, globalThis, args),
    );
    // The timer mock does not expose Node's unused __promisify__ member.
    globalThis.setTimeout = spy as unknown as typeof setTimeout;
    try {
      expect('clock' in globalThis.setTimeout).toBe(false);
      expect(refusedForFakeTimers(1)).toMatchObject({
        refused: true,
        result: { outcome: 'error', errorClass: 'misuse' },
      });
    } finally {
      globalThis.setTimeout = fake;
      vi.useRealTimers();
    }
  });

  it('allows a mock that directly uses the real timeout even if other methods are fake', () => {
    const real = globalThis.setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fake = globalThis.setTimeout;
    globalThis.setTimeout = vi.fn(real) as typeof setTimeout;
    try {
      expect(refusedForFakeTimers(1)).toBeUndefined();
    } finally {
      globalThis.setTimeout = fake;
      vi.useRealTimers();
    }
  });

  it('allows a real setTimeout spy when another clock method is fake', () => {
    vi.useFakeTimers({ toFake: ['clearTimeout'] });
    const spy = vi.spyOn(globalThis, 'setTimeout');
    try {
      expect(refusedForFakeTimers(1)).toBeUndefined();
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});
