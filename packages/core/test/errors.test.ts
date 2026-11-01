import { describe, expect, it } from 'vitest';
import { infrastructureError, toErrorInfo } from '../src/errors.js';

const boom = (): never => {
  throw new Error('a getter or a trap ran');
};

describe('infrastructureError', () => {
  it('starts its stack at the caller, not inside the factory', () => {
    const error = infrastructureError('judge returned 503');
    const frames = (error.stack ?? '')
      .split('\n')
      .filter((line) => line.trimStart().startsWith('at '));
    expect(frames[0]).toContain('errors.test.ts');
    expect(error.stack).toMatch(/^InfrastructureError: judge returned 503/);
  });
});

describe('toErrorInfo', () => {
  it('keeps the fields it can read when other getters throw', () => {
    const thrown = {
      name: 'TypeError',
      message: 'bad input',
      get stack(): string {
        return boom();
      },
      get cause(): unknown {
        return boom();
      },
    };
    expect(toErrorInfo(thrown)).toEqual({ name: 'TypeError', message: 'bad input' });
  });

  it('describes a Proxy whose traps throw, and a revoked Proxy', () => {
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const thrown of [new Proxy({}, { get: boom, getPrototypeOf: boom }), revoked.proxy]) {
      const info = toErrorInfo(thrown);
      expect(info.name).toBe('Error');
      expect(typeof info.message).toBe('string');
    }
  });

  it('describes a thrown value with no message, and one that JSON cannot write', () => {
    expect(toErrorInfo(Object.create(null))).toEqual({ name: 'Error', message: '{}' });
    expect(toErrorInfo({ toJSON: () => undefined }).message).toBe('[object Object]');
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(toErrorInfo(cycle).message).toBe('[object Object]');
  });

  it('keeps a thrown string as it is', () => {
    expect(toErrorInfo('plain text')).toEqual({ name: 'Error', message: 'plain text' });
  });
});
