import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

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
    while (true) {
      const response = await fetch(`${url.origin}/workspace`, {
        headers: { 'X-Studio-Token': url.searchParams.get('token') ?? '' },
      });
      const body = await response.text();
      if (body.includes('class="error"')) throw new Error(body);
      if (body.includes('name="config.0"')) break;
    }
  } finally {
    child.kill();
    await closed;
    await rm(folder, { recursive: true, force: true });
  }
});
