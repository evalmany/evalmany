// The commands of this example started through a linked folder. Node.js runs the file that the link
// points at, so the path of the file is not the path in `process.argv`, and each command must still
// run: a `--check` that runs nothing would pass. Every command here stops at a bad argument, before
// it reads data, calls a model or writes a file.
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const example = fileURLToPath(new URL('../', import.meta.url));

let folder = '';
let link = '';

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), 'evalmany-link-'));
  link = join(folder, 'metric-recipes');
  // A junction needs no privilege on Windows; elsewhere the type is ignored and this is a symlink.
  await symlink(example, link, 'junction');
});

afterAll(async () => {
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('a command started through a linked folder', () => {
  it.each([
    ['calibrate.ts', ['--bogus'], 'Unknown option "--bogus"'],
    ['results/summarize.ts', ['--bogus'], 'Unknown option "--bogus"'],
    ['real/mtbench.ts', ['--bogus'], 'Unknown option "--bogus"'],
    ['real/ifeval.ts', ['--bogus'], 'Unknown option "--bogus"'],
    ['real/ifeval-generate.ts', [], 'needs --paid'],
  ])('%s runs, and refuses %j', (file, args, message) => {
    // One command has a 120 s hang guard. The file limit allows three of those plus 60 s.
    const result = spawnSync(process.execPath, [join(link, file), ...args], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, CI: '' },
      timeout: 120_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(message);
  });
});
