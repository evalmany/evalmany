import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';
import { expect, it, vi } from 'vitest';
import { main } from '../../packages/cli/src/cli.js';
import {
  checkVersion,
  readPythonProjects,
  setVersion,
  versionReport,
} from '../release-version.mjs';
import { withVerificationScratch } from '../verify-packages.mjs';

vi.mock('../../packages/cli/src/version.js', () => ({ VERSION: '0.1.0-alpha.1' }));

it('the npm install command printed by an alpha CLI accepts its own alpha', async () => {
  await withVerificationScratch(async (dir) => {
    writeFileSync(join(dir, 'package.json'), '{}');
    let output = '';
    const code = await main(
      ['init', '--dir', dir, '--yes', '--runner', 'node-test', '--pm', 'npm', '--dry-run'],
      {
        actionCommit: '1'.repeat(40),
        stdout: (text) => {
          output += text;
        },
        stderr: (text) => {
          output += text;
        },
      },
    );
    expect(code, output).toBe(0);
    const install = output.split('\n').find((line) => line.startsWith('install '));
    for (const name of ['@evalmany/core', '@evalmany/node-test', 'evalmany']) {
      const range = install
        .split(/\s+/)
        .find((arg) => arg.startsWith(`${name}@`))
        .slice(name.length + 1);
      expect(semver.satisfies('0.1.0-alpha.1', range), range).toBe(true);
    }
  });
});

it('changes a clean checkout together, including internal extras, and refuses partial changes', async () => {
  await withVerificationScratch((base) => {
    const root = join(base, 'repo');
    execFileSync('git', ['clone', '--quiet', '--shared', '--no-checkout', '.', root]);
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('sparse-checkout', 'set', 'packages', 'python', 'scripts');
    git('checkout', '--quiet', '--detach', 'HEAD');
    const path = join(root, 'packages/core/src/version.ts');
    const original = readFileSync(path, 'utf8');
    const next = '0.91.0-alpha.77';
    const pythonNext = '0.91.0a77';
    expect(() => setVersion(root, '1.2.0-INVALID')).toThrow(/version/);
    expect(git('status', '--porcelain')).toBe('');
    writeFileSync(path, `${original} `);
    expect(() => setVersion(root, next)).toThrow(/clean/);
    expect(() =>
      execFileSync(process.execPath, [join(process.cwd(), 'scripts/release.mjs')], {
        cwd: root,
        stdio: 'pipe',
      }),
    ).toThrow(/clean checkout/);
    writeFileSync(path, original);
    const studio = join(root, 'packages/studio/package.json');
    const hidden = readFileSync(studio, 'utf8');
    writeFileSync(studio, hidden.replace('"private": true', '"private": false'));
    expect(() => checkVersion(root)).toThrow(/private/);
    writeFileSync(studio, hidden);
    for (const [readme, note] of [
      ['packages/replay/README.md', 'Until the first release, install the tarballs.'],
      ['python/cli/README.md', 'Before publication, install from a clone.'],
      [
        'packages/core/README.md',
        '[Build it](https://example.com/README.md#before-the-first-release).',
      ],
    ]) {
      const file = join(root, readme);
      const published = readFileSync(file, 'utf8');
      writeFileSync(file, `${published}\n${note}\n`);
      expect(() => checkVersion(root)).toThrow(/not released: .*README\.md/);
      writeFileSync(file, published);
    }
    const files = git(
      'ls-files',
      '-z',
      'uv.lock',
      'packages/*/package.json',
      'python/*/pyproject.toml',
      'packages/*/src/version.ts',
      'python/*/src/*/*/_version.py',
    )
      .split('\0')
      .filter(Boolean);
    const snapshot = () =>
      files.map((file) => [
        file,
        createHash('sha256')
          .update(readFileSync(join(root, file)))
          .digest('hex'),
      ]);
    const before = snapshot();
    expect(() =>
      setVersion(root, next, (file, text) => {
        if (!file.endsWith('uv.lock')) return writeFileSync(file, text);
        writeFileSync(file, 'partial lock');
        throw new Error('disk full');
      }),
    ).toThrow(/disk full/);
    expect(snapshot()).toEqual(before);
    expect(git('status', '--porcelain')).toBe('');
    const lock = join(root, 'uv.lock');
    const lines = readFileSync(lock, 'utf8').split('\n');
    setVersion(root, next);
    expect(checkVersion(root)).toBe(next);
    // Only the workspace projects move: a release must not upgrade a third-party package.
    const changed = readFileSync(lock, 'utf8')
      .split('\n')
      .flatMap((line, i) => (line === lines[i] ? [] : [`${lines[i - 1].trim()} ${line.trim()}`]));
    expect(changed.sort()).toEqual(
      readPythonProjects(root)
        .map(({ name }) => `name = "${name}" version = "${pythonNext}"`)
        .sort(),
    );
    const locked = readFileSync(lock, 'utf8');
    writeFileSync(lock, locked.replace(`version = "${pythonNext}"`, 'version = "0"'));
    expect(() => checkVersion(root)).toThrow(/uv\.lock/);
    writeFileSync(lock, locked);
    expect(readFileSync(join(root, 'python/judge/pyproject.toml'), 'utf8')).toContain(
      `[yaml]>=${pythonNext},<0.92`,
    );
    writeFileSync(path, original.replace(/'[^']+';/, "'99.0.0';"));
    expect(() => checkVersion(root)).toThrow(/version.ts/);
    expect(versionReport(root)).toEqual({
      version: undefined,
      problems: [expect.stringMatching(/version.ts/)],
    });
  });
}, 120000);
