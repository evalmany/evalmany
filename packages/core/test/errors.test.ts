import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { misuse } from '../src/brands.js';
import {
  failureReason,
  infrastructureError,
  isFailure,
  isInfrastructureError,
  quietInfrastructureError,
  skipSignal,
  toErrorInfo,
} from '../src/errors.js';
import { passRates, runEval } from '../src/index.js';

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

// spec/fixtures/error-classes.json pins the shapes that both languages share
// (spec-fixtures.test.ts). These tests cover what only TypeScript has.
describe('isInfrastructureError', () => {
  it('knows both brands: the one of infrastructureError and the quiet one of the adapters', () => {
    expect(isInfrastructureError(infrastructureError('judge returned 503'))).toBe(true);
    expect(isInfrastructureError(quietInfrastructureError('0/0 trials passed'))).toBe(true);
  });

  it('reads the structure, so an error of another realm counts', () => {
    const foreign = runInNewContext("Object.assign(new Error('stopped'), { name: 'AbortError' })");
    expect(isInfrastructureError(foreign)).toBe(true);
    expect(isInfrastructureError(runInNewContext('new TypeError("fetch failed")'))).toBe(true);
  });

  it('stops at a cause chain that holds itself, and never throws', () => {
    const cycle = new Error('again');
    cycle.cause = cycle;
    expect(isInfrastructureError(cycle)).toBe(false);
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    for (const value of [new Proxy({}, { get: boom }), revoked.proxy, undefined, 7]) {
      expect(isInfrastructureError(value)).toBe(false);
    }
  });

  it('walks cycles and multiple paths, but bounds the number of array entries it reads', () => {
    const shared = { errors: [{ status: 503 }] };
    const cycle: { cause?: unknown; lastError?: unknown; errors?: unknown } = {};
    cycle.cause = cycle;
    cycle.lastError = shared;
    cycle.errors = [cycle];
    expect(isInfrastructureError(cycle)).toBe(true);

    const entries = Array.from({ length: 63 }, () => ({}));
    entries[62] = { status: 503 };
    expect(isInfrastructureError({ errors: entries })).toBe(true);
    expect(
      isInfrastructureError({ errors: [...Array.from({ length: 63 }, () => ({})), shared] }),
    ).toBe(false);
    const revoked = Proxy.revocable([], {});
    revoked.revoke();
    expect(isInfrastructureError({ cause: { errors: revoked.proxy }, lastError: shared })).toBe(
      true,
    );
  });

  it('ignores an errors array whose length trap returns a non-number', () => {
    const errors = new Proxy([], {
      get(target, key, receiver) {
        return key === 'length' ? Symbol('length') : Reflect.get(target, key, receiver);
      },
    });
    expect(isInfrastructureError({ errors })).toBe(false);
    expect(isInfrastructureError({ errors, lastError: { status: 503 } })).toBe(true);
  });

  it('continues after an unreadable errors array entry', () => {
    const errors = new Proxy([{}, { status: 503 }], {
      get(target, key, receiver) {
        if (key === '0') return boom();
        return Reflect.get(target, key, receiver);
      },
    });
    expect(isInfrastructureError({ errors })).toBe(true);
  });

  it.each([
    ['SDK timeout', { name: 'APIConnectionTimeoutError' }],
    ['wrapped HTTP error', { lastError: { status: 503 } }],
    ['exhausted SDK retries', { name: 'AI_RetryError', reason: 'maxRetriesExceeded' }],
  ])('retries %s as an error and excludes it from pass rates', async (_description, shape) => {
    let calls = 0;
    const result = await runEval({
      name: 'sdk timeout',
      dataset: {
        cases: [
          { id: 'healthy', input: 'healthy' },
          { id: 'outage', input: 'outage' },
        ],
      },
      task: (input: string) => {
        if (input === 'outage') {
          calls++;
          throw Object.assign(new Error('slow'), shape);
        }
        return 'ok';
      },
      scorers: [{ name: 'pass', version: '1', score: () => ({ value: 1, pass: true }) }],
      errorRetries: 1,
    });
    expect(calls).toBe(2);
    expect(result.cases.map(({ outcome }) => outcome)).toEqual(['pass', 'error']);
    expect(result.cases[1]).toMatchObject({ passes: 0, failures: 0, errors: 2 });
    expect(result.cases[1]?.trials.map(({ outcome }) => outcome)).toEqual(['error', 'error']);
    expect(passRates(result.cases)).toEqual({
      cases: { passes: 1, n: 1 },
      trials: { passes: 1, n: 1 },
    });
  });
});

describe('isFailure', () => {
  it('is true for a value that is not about infrastructure, a misuse or a skip', () => {
    expect(isFailure(new TypeError('x'))).toBe(true);
    expect(isFailure('x')).toBe(true);
    expect(isFailure(infrastructureError('x'))).toBe(false);
    // A mistake in the use of evalmany is an `error`, but it is not about infrastructure.
    const misused = misuse(new TypeError('run() was not awaited'));
    expect(isFailure(misused)).toBe(false);
    expect(isInfrastructureError(misused)).toBe(false);
    expect(isFailure(skipSignal('no account'))).toBe(false);
  });
});

describe('failureReason', () => {
  it('is the message, or the name when the message is empty, and never throws', () => {
    expect(failureReason(new SyntaxError('Unexpected token'))).toBe('Unexpected token');
    expect(failureReason(new RangeError(''))).toBe('RangeError');
    expect(failureReason({ message: '' })).toBe('Error');
    expect(failureReason({ message: '', name: '' })).toBe('Error');
    expect(failureReason('no answer')).toBe('"no answer"');
    expect(typeof failureReason(new Proxy({}, { get: boom }))).toBe('string');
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
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    expect(toErrorInfo(cycle).message).toBe('[object Object]');
  });

  it('keeps a thrown string as it is', () => {
    expect(toErrorInfo('plain text')).toEqual({ name: 'Error', message: 'plain text' });
  });

  it('records three levels of cause, the causes that a trial records, also of a chain that holds itself', () => {
    const chain = new Error('0', {
      cause: new Error('1', {
        cause: new Error('2', { cause: new Error('3', { cause: new Error('4') }) }),
      }),
    });
    const info = toErrorInfo(chain);
    expect(info.cause?.cause?.cause?.message).toBe('3');
    expect(info.cause?.cause?.cause?.cause).toBeUndefined();
    const loop = new Error('loop');
    loop.cause = loop;
    const looped = toErrorInfo(loop);
    expect(looped.cause?.cause?.cause?.message).toBe('loop');
    expect(looped.cause?.cause?.cause?.cause).toBeUndefined();
  });

  it('gives the JSON of a thrown plain object as its message', () => {
    expect(toErrorInfo({ code: 'x', detail: 5 })).toEqual({
      name: 'Error',
      message: '{"code":"x","detail":5}',
    });
  });
});
