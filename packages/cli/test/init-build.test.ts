import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe('the CLI build pin', () => {
  it('embeds a full SHA, not the source placeholder', () => {
    const source = readFileSync(
      new URL('../dist/esm/commands/init/action-commit.js', import.meta.url),
      'utf8',
    );
    expect(source).toMatch(/export const ACTION_COMMIT = ['"][a-f0-9]{40}['"]/);
    expect(source).not.toContain('__TRIALKIT_ACTION_COMMIT__');
  });

  it('fails before producing a package when there is no Git commit', () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'trialkit-build-no-git-')));
    folders.push(root);
    mkdirSync(join(root, 'scripts'));
    const copy = join(root, 'scripts/build.mjs');
    cpSync(fileURLToPath(new URL('../scripts/build.mjs', import.meta.url)), copy);
    const result = spawnSync(process.execPath, [copy], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(existsSync(join(root, 'dist'))).toBe(false);
  });
});
