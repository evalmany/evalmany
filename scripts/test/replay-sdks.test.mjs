import { describe, expect, it } from 'vitest';
import { runReplaySdks, sdkRows } from '../replay-sdks.mjs';

const groups = {
  'replay-httpx': ['httpx==0.28.1', 'openai==2.54.0', 'anthropic==0.125.0'],
  'replay-httpx2-floor': ['httpx2==2.12.0', 'openai==3.59.0', 'anthropic==2.14.0'],
  'replay-httpx2-current': ['httpx2==2.16.2', 'openai==3.59.0', 'anthropic==2.14.0'],
};

const extras = {
  httpx: ['httpx>=0.28.1,<0.29'],
  httpx2: ['httpx2>=2.12,<3'],
};

const contractFiles = [
  'test_sdks.py',
  'test_adapters.py',
  'test_cassette_setup.py',
  'test_stream_close.py',
  'test_buffered_stream.py',
  'test_buffered_save.py',
  'test_header_octets.py',
].map((file) => `python/replay/tests/${file}`);

function fakeRun(calls, fail = false) {
  return (file, args, options) => {
    calls.push({ file, args, options });
    if (args.includes('import openai, anthropic')) return '';
    if (args.includes('-m') && fail) throw new Error('package is absent from the uv cache');
    return JSON.stringify({ groups, extras });
  };
}

describe('the offline replay SDK gate', () => {
  it('requires every generation and exact integration pins', () => {
    expect(sdkRows(groups, extras)).toEqual(
      Object.entries(groups).map(([group, pins]) => ({ group, pins })),
    );
    expect(() => sdkRows({ ...groups, 'replay-httpx': undefined }, extras)).toThrow('replay-httpx');
    expect(() =>
      sdkRows(
        {
          ...groups,
          'replay-httpx2-floor': ['httpx2>=2.12', 'openai==3.59.0', 'anthropic==2.14.0'],
        },
        extras,
      ),
    ).toThrow('exact');
  });

  it('requires the published minimum, not the current exact pin', () => {
    expect(() =>
      sdkRows({ ...groups, 'replay-httpx2-floor': groups['replay-httpx2-current'] }, extras),
    ).toThrow(/replay-httpx2-floor.*httpx2==2\.12\.0/);
    expect(() =>
      sdkRows(
        { ...groups, 'replay-httpx': ['httpx==0.28.2', 'openai==2.54.0', 'anthropic==0.125.0'] },
        extras,
      ),
    ).toThrow(/replay-httpx.*httpx==0\.28\.1/);
  });

  it.each([
    { httpx2: undefined },
    { httpx2: ['httpx2~=2.12'] },
    { httpx2: ['httpx2>=2'] },
    { httpx2: ['httpx2>=2.12,,<3'] },
  ])('rejects missing or invalid public extra $httpx2', ({ httpx2 }) => {
    expect(() => sdkRows(groups, { ...extras, httpx2 })).toThrow(/published httpx2 extra/);
  });

  it('runs every SDK generation offline and names the expected version group', () => {
    const calls = [];
    runReplaySdks({ run: fakeRun(calls), env: { MARKER: 'kept' }, log: () => {} });
    expect(calls[0].args.slice(0, 5)).toEqual(['run', '--offline', '--no-sync', 'python', '-c']);
    expect(calls.slice(1)).toEqual(
      Object.entries(groups).map(([group, pins]) => ({
        file: 'uv',
        args: [
          'run',
          '--offline',
          '--no-sync',
          ...pins.flatMap((pin) => ['--with', pin]),
          'python',
          '-m',
          'pytest',
          '-q',
          '-p',
          'no:xdist',
          '-p',
          'no:cacheprovider',
          ...contractFiles,
        ],
        options: {
          cwd: expect.any(String),
          env: { MARKER: 'kept', TRIALKIT_REPLAY_SDK_GROUP: group },
          stdio: 'inherit',
        },
      })),
    );
  });

  it('fills the uv cache and leaves the current SDK generation synced', () => {
    const calls = [];
    runReplaySdks({ sync: true, run: fakeRun(calls), log: () => {} });
    const syncs = calls.filter((call) => call.args[0] === 'sync');
    expect(syncs.map((call) => call.args.at(-1))).toEqual(Object.keys(groups));
    expect(
      syncs.every((call) => call.args.includes('--locked') && call.args.includes('--all-packages')),
    ).toBe(true);
    // The venv may already satisfy a pin; an isolated run downloads every pin into the cache.
    const isolated = calls.filter((call) => call.args.includes('--isolated'));
    expect(isolated).toHaveLength(Object.keys(groups).length);
    for (const call of isolated) {
      expect(call.args).toContain('--no-project');
      expect(call.args.filter((arg) => arg === '--with')).toHaveLength(
        call.args.filter((arg) => arg.includes('==')).length,
      );
    }
  });

  it('fails on a missing cache and prints the recovery command', () => {
    const calls = [];
    expect(() => runReplaySdks({ run: fakeRun(calls, true), log: () => {} })).toThrow(
      'pnpm sync:replay-sdks',
    );
    expect(calls).toHaveLength(2);
  });
});
