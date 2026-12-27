import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { poll, removeFolder } from './harness.js';

const loader = new URL('./fixtures/loader.mjs', import.meta.url).href;
const bin = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const CLI_LIMIT_MS = 120_000;

// One help process and six invalid invocations, 120 s each, plus 60 s for the assertions.
it('prints help and refuses invalid invocations with exit code 2', {
  timeout: 7 * CLI_LIMIT_MS + 60_000,
}, () => {
  const help = spawnSync(process.execPath, ['--import', loader, bin, '-h'], {
    encoding: 'utf8',
    timeout: CLI_LIMIT_MS,
  });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('evalmany-studio <file> [--port <n>]');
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
      timeout: CLI_LIMIT_MS,
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Usage:');
    if (args.includes('--port')) expect(result.stderr).toContain('--port');
  }
});

it('rejects a missing studio file without starting a server', () => {
  const missing = join(tmpdir(), `missing-studio-${process.pid}-${Date.now()}.mjs`);
  // A missing file must exit. This only stops the old bug that leaves the server listening.
  const result = spawnSync(process.execPath, ['--import', loader, bin, missing], {
    encoding: 'utf8',
    timeout: CLI_LIMIT_MS,
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain(missing);
  expect(result.stdout).not.toContain('http://');
});

it('exits with code 1 when the loopback port is occupied', async () => {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  try {
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback port');
    const fixture = fileURLToPath(new URL('./fixtures/invalid.studio.ts', import.meta.url));
    const result = spawnSync(
      process.execPath,
      ['--import', loader, bin, fixture, '--port', String(address.port)],
      { encoding: 'utf8', timeout: CLI_LIMIT_MS },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('EADDRINUSE');
    expect(result.stdout).not.toContain('http://');
  } finally {
    const closing = Promise.withResolvers<void>();
    listener.close((error) => (error ? closing.reject(error) : closing.resolve()));
    await closing.promise;
  }
});

it('reports a failed temporary-folder cleanup on CLI shutdown', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'evalmany-studio-cli-cleanup-'));
  const store = join(folder, 'store.json');
  await writeFile(
    store,
    JSON.stringify({
      config: { prompt: 'saved', mode: 'hang' },
      cases: [{ id: 'a', input: 'one' }],
    }),
  );
  const bootstrap = fileURLToPath(new URL('./fixtures/cleanup-cli.mjs', import.meta.url));
  const fixture = fileURLToPath(new URL('./fixtures/editable.studio.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', loader, bootstrap, fixture], {
    cwd: folder,
    env: { ...process.env, EVALMANY_STUDIO_TEST_STORE: store },
    encoding: 'utf8',
    timeout: CLI_LIMIT_MS,
  });
  try {
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Could not remove temporary directory');
    expect(result.stderr).toContain('cleanup fixture failure');
  } finally {
    const leftover = /CLEANUP_PATH ([^\r\n]+)/.exec(result.stderr)?.[1];
    if (leftover) await removeFolder(leftover);
    await removeFolder(folder);
  }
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
      // The load error is the signal that the process reached the check.
      { interval: 50, timeout: 60_000 },
    );
  } finally {
    child.kill();
    await closed;
  }
});

it.skipIf(process.platform === 'win32')(
  'Ctrl+C closes the server and its active child',
  async () => {
    const folder = await mkdtemp(join(tmpdir(), 'evalmany-studio-interrupt-'));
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
      env: { ...process.env, EVALMANY_STUDIO_TEST_STORE: store },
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
        // loadPid is the signal that the child has started. The interrupt comes after it.
        { interval: 50, timeout: 60_000 },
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
  const folder = await mkdtemp(join(tmpdir(), 'evalmany-studio-cli-'));
  const store = join(folder, 'store.json');
  const fixture = fileURLToPath(new URL('./fixtures/editable.studio.ts', import.meta.url));
  await writeFile(
    store,
    JSON.stringify({ config: { prompt: 'saved' }, cases: [{ id: 'a', input: 'one' }] }),
  );
  const child = spawn(process.execPath, ['--import', loader, bin, fixture, '--port', '0'], {
    cwd: folder,
    env: { ...process.env, EVALMANY_STUDIO_TEST_STORE: store },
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
