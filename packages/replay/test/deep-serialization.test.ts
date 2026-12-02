import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { recordingFetch, replayFetch } from '../src/index.js';
import { readCassette } from '../src/node/index.js';

it('replays and records a reader-accepted 12000-level response without using the JS stack', async () => {
  const root = mkdtempSync(join(tmpdir(), 'replay-deep-'));
  const path = join(root, 'cassette.json');
  const body = `${'['.repeat(12000)}1${']'.repeat(12000)}`;
  writeFileSync(
    path,
    `{"version":1,"entries":[{"request":{"method":"GET","url":"https://model.test/"},"responses":[{"status":200,"body":${body}}]}]}`,
  );
  try {
    const rows = readCassette(path);
    expect(await (await replayFetch(rows)('https://model.test/')).text()).toBe(body);
    const recorded = recordingFetch(
      async () => new Response(body, { headers: { 'content-type': 'application/json' } }),
      [],
    );
    expect(await (await recorded('https://model.test/')).text()).toBe(body);
    await recorded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('round-trips pretty response data under a reduced JavaScript stack', () => {
  const root = mkdtempSync(join(tmpdir(), 'replay-stack-'));
  const script = `
    import { readCassette, writeCassette } from ${JSON.stringify(new URL('../dist/esm/node/index.js', import.meta.url).href)};
    const body = JSON.parse('['.repeat(600) + '1' + ']'.repeat(600));
    const path = ${JSON.stringify(join(root, 'cassette.json'))};
    writeCassette(path, [{request:{method:'GET',url:'https://model.test/'},responses:[{status:200,body}]}]);
    let value = readCassette(path)[0].responses[0].body;
    for (let index = 0; index < 600; index++) value = value[0];
    if (value !== 1) throw new Error('changed response');
  `;
  try {
    const result = spawnSync(
      process.execPath,
      ['--stack-size=128', '--input-type=module', '-e', script],
      { encoding: 'utf8' },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
