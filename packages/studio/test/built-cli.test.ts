import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { poll, removeFolder } from './harness.js';

it('loads a studio file through the built bin and child', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-studio-built-'));
  const bin = fileURLToPath(new URL('../dist/esm/bin.js', import.meta.url));
  const fixture = fileURLToPath(new URL('./fixtures/built.studio.mjs', import.meta.url));
  const child = spawn(process.execPath, [bin, fixture, '--port', '0'], {
    cwd: folder,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const printed = Promise.withResolvers<string>();
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    const newline = stdout.indexOf('\n');
    if (newline !== -1) printed.resolve(stdout.slice(0, newline).trim());
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.on('error', printed.reject);
  child.on('exit', (code) => printed.reject(new Error(`Studio exited ${code}: ${stderr}`)));
  try {
    const address = await printed.promise;
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]{64}$/);
    const url = new URL(address);
    const page = await fetch(address);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('trialkit studio');
    expect((await fetch(address)).status).toBe(200);
    const body = await poll(
      async () => {
        const response = await fetch(`${url.origin}/workspace`, {
          headers: { 'X-Studio-Token': url.searchParams.get('token') ?? '' },
        });
        expect(response.status).toBe(200);
        return response.text();
      },
      (value) => value.includes('class="error"') || value.includes('built config'),
    );
    if (body.includes('class="error"')) throw new Error(body);
    expect(body).toContain('built-case');
  } finally {
    child.kill();
    await closed;
    await removeFolder(folder);
  }
});
