import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

it.each(['cjs', 'cts'])(
  'runs a generated Vitest %s eval in a CommonJS project',
  async (extension) => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'evalmany-init-commonjs-')));
    folders.push(root);
    const repo = fileURLToPath(new URL('../../../', import.meta.url));
    for (const [name, source] of [
      ['@evalmany/core', 'packages/core'],
      ['@evalmany/vitest', 'packages/vitest'],
      ['vitest', 'node_modules/vitest'],
    ]) {
      const destination = join(root, 'node_modules', name ?? '');
      mkdirSync(dirname(destination), { recursive: true });
      symlinkSync(join(repo, source ?? ''), destination, 'junction');
    }
    writeFileSync(join(root, 'package.json'), '{"private":true,"type":"commonjs"}\n');
    writeFileSync(join(root, `existing.test.${extension}`), '');
    let error = '';
    let output = '';
    const code = await main(
      ['init', '--dir', root, '--runner', 'vitest', '--ci', 'none', '--yes'],
      {
        stdout: (text) => {
          output += text;
        },
        stderr: (text) => {
          error += text;
        },
      },
    );
    expect({ code, error }).toEqual({ code: 0, error: '' });
    expect(output).toContain('Vitest uses ESM');
    expect(
      existsSync(join(root, `evals/example.eval.test.${extension === 'cts' ? 'ts' : 'mjs'}`)),
    ).toBe(true);
    const cli = join(repo, 'node_modules/vitest/vitest.mjs');
    const result = spawnSync(process.execPath, [cli, 'run', 'evals'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    const results = join(root, 'eval-results');
    const runs = readdirSync(results).filter((name) => name.endsWith('.jsonl'));
    expect(runs).toHaveLength(1);
    const events = readFileSync(join(results, runs[0] ?? ''), 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'CaseCompleted',
        caseId: 'routes-billing',
        outcome: 'pass',
        passes: 3,
      }),
    );
  },
);
