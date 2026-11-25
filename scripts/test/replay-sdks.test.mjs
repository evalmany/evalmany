import { describe, expect, it } from 'vitest';
import { offlineEnv, runReplaySdks, sdkRows } from '../replay-sdks.mjs';

const groups = {
  'replay-httpx': ['httpx==0.28.1', 'openai==2.54.0', 'anthropic==0.125.0'],
  'replay-httpx2-floor': ['httpx2==2.12.0', 'openai==3.59.0', 'anthropic==2.14.0'],
  'replay-httpx2-current': ['httpx2==2.16.2', 'openai==3.59.0', 'anthropic==2.14.0'],
};

function fakeRun(calls, fail = false) {
  return (file, args, options) => {
    calls.push({ file, args, options });
    if (args.includes('import openai, anthropic')) return '';
    if (args.includes('-m') && fail) throw new Error('package is absent from the uv cache');
    return JSON.stringify(groups);
  };
}

describe('the offline replay SDK gate', () => {
  it('requires every generation and exact integration pins', () => {
    expect(sdkRows(groups)).toHaveLength(3);
    expect(() => sdkRows({ ...groups, 'replay-httpx': undefined })).toThrow('replay-httpx');
    expect(() =>
      sdkRows({
        ...groups,
        'replay-httpx2-floor': ['httpx2>=2.12', 'openai==3.59.0', 'anthropic==2.14.0'],
      }),
    ).toThrow('exact');
  });

  it('runs every SDK generation offline and names the expected version group', () => {
    const calls = [];
    runReplaySdks({ run: fakeRun(calls), log: () => {} });
    expect(calls).toHaveLength(4);
    expect(calls.every((call) => call.args.includes('--offline'))).toBe(true);
    expect(calls.slice(1).map((call) => call.options.env.TRIALKIT_REPLAY_SDK_GROUP)).toEqual(
      Object.keys(groups),
    );
    expect(
      calls.slice(1).every((call) => call.args.includes('python/replay/tests/test_sdks.py')),
    ).toBe(true);
  });

  it('fills the uv cache and leaves the current SDK generation synced', () => {
    const calls = [];
    runReplaySdks({ sync: true, run: fakeRun(calls), log: () => {} });
    const syncs = calls.filter((call) => call.args[0] === 'sync');
    expect(syncs.map((call) => call.args.at(-1))).toEqual(Object.keys(groups));
    expect(
      syncs.every((call) => call.args.includes('--locked') && call.args.includes('--all-packages')),
    ).toBe(true);
  });

  it('fails on a missing cache and prints the recovery command', () => {
    const calls = [];
    expect(() => runReplaySdks({ run: fakeRun(calls, true), log: () => {} })).toThrow(
      'pnpm sync:replay-sdks',
    );
    expect(calls).toHaveLength(2);
  });

  it('removes live credentials without changing the caller environment', () => {
    const env = {
      OPENAI_API_KEY: 'must-not-leak',
      ANTHROPIC_API_KEY: 'must-not-leak',
      TRIALKIT_RECORD: '1',
      PATH: 'tools',
    };
    expect(offlineEnv(env)).toEqual({ PATH: 'tools' });
    expect(env.TRIALKIT_RECORD).toBe('1');
  });
});
