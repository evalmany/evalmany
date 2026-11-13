import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { poll, removeFolder } from './harness.js';

const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url));

it('prints help and refuses invalid invocations with exit code 2', () => {
  const help = spawnSync(process.execPath, ['--import', loader, bin, '-h'], { encoding: 'utf8' });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('trialkit-studio <file> [--port <n>]');
  for (const args of [
    [],
    ['one', 'two'],
    ['one', '--unknown'],
    ['one', '--port', 'nan'],
    ['one', '--port', '65536'],
    ['one', '--port=-1'],
  ]) {
    const result = spawnSync(process.execPath, ['--import', loader, bin, ...args], {
      encoding: 'utf8',
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Usage:');
    if (args.includes('--port')) expect(result.stderr).toContain('--port');
  }
});

it('rejects a missing studio file without starting a server', () => {
  const missing = join(tmpdir(), `missing-studio-${process.pid}-${Date.now()}.mjs`);
  // The timeout protects the test from the old behavior, which leaves the server listening.
  const result = spawnSync(process.execPath, ['--import', loader, bin, missing], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(missing);
  expect(result.stdout).not.toContain('http://');
});

it('prints the first load error to stderr', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/invalid.studio.ts', import.meta.url));
  const child = spawn(process.execPath, ['--import', loader, bin, fixture], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  try {
    await vi.waitFor(
      () => {
        expect(stderr).toContain('must default-export');
      },
      { interval: 50, timeout: 5_000 },
    );
  } finally {
    child.kill();
    await closed;
  }
});

it.skipIf(process.platform === 'win32')(
  'Ctrl+C closes the server and its active child',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'trialkit-studio-interrupt-'));
    const store = join(folder, 'store.json');
    await writeFile(
      store,
      JSON.stringify({
        config: { prompt: 'saved', mode: 'hang-load' },
        cases: [{ id: 'a', input: 'one' }],
      }),
    );
    const fixture = fileURLToPath(new URL('./fixtures/editable.studio.ts', import.meta.url));
    const child = spawn(process.execPath, ['--import', loader, bin, fixture], {
      cwd: folder,
      env: { ...process.env, TRIALKIT_STUDIO_TEST_STORE: store },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let pid = 0;
    try {
      await vi.waitFor(
        async () => {
          const value: unknown = JSON.parse(await readFile(store, 'utf8'));
          if (typeof value !== 'object' || value === null || !('loadPid' in value)) {
            throw new Error('load has not started');
          }
          expect(typeof value.loadPid).toBe('number');
          pid = Number(value.loadPid);
        },
        { interval: 50, timeout: 10_000 },
      );
      process.kill(pid, 0);
      child.kill('SIGINT');
      const [code] = await closed;
      expect(code).toBe(130);
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      child.kill('SIGKILL');
      await closed;
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
      await removeFolder(folder);
    }
  },
);

it('starts on an ephemeral loopback port and prints a token-bearing address', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-studio-cli-'));
  const store = join(folder, 'store.json');
  const fixture = fileURLToPath(new URL('./fixtures/editable.studio.ts', import.meta.url));
  await writeFile(
    store,
    JSON.stringify({ config: { prompt: 'saved' }, cases: [{ id: 'a', input: 'one' }] }),
  );
  const child = spawn(process.execPath, ['--import', loader, bin, fixture, '--port', '0'], {
    cwd: folder,
    env: { ...process.env, TRIALKIT_STUDIO_TEST_STORE: store },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const printed = Promise.withResolvers<string>();
  let stdout = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    const newline = stdout.indexOf('\n');
    if (newline !== -1) printed.resolve(stdout.slice(0, newline).trim());
  });
  child.on('error', printed.reject);
  child.on('exit', (code) =>
    printed.reject(new Error(`CLI exited before printing an address: ${code}`)),
  );
  try {
    const address = await printed.promise;
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{64}$/);
    const url = new URL(address);
    expect(url.port).not.toBe('0');
    const initial = await fetch(address);
    expect(initial.status).toBe(200);
    const body = await poll(
      async () => {
        const response = await fetch(`${url.origin}/workspace`, {
          headers: { 'X-Studio-Token': url.searchParams.get('token') ?? '' },
        });
        return response.text();
      },
      (value) => value.includes('class="error"') || value.includes('name="config.0"'),
    );
    if (body.includes('class="error"')) throw new Error(body);
  } finally {
    child.kill();
    await closed;
    await removeFolder(folder);
  }
});
