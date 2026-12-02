import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, toNamespacedPath } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { cli, symlinkForTest } from './helpers.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const fixture = JSON.parse(readFileSync(new URL('output-aliases.json', root), 'utf8')) as {
  aliases: string[];
  cycle: { link: string; out: string };
  windowsDangling: { target: string; out: string }[];
  waived: {
    name: string;
    base: string;
    out: string;
    exit: 0 | 2;
    windows?: true;
    verbatim?: 'base' | 'out';
  }[];
};
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const rows = fixture.aliases.flatMap((alias) =>
  ['report', 'compare'].map((command) => ({ alias, command })),
);
it.for(rows)('$command refuses the $alias output alias', async ({ command, alias }, { skip }) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-output-safety-'));
  folders.push(folder);
  const source = join(folder, 'history.jsonl');
  const bytes = readFileSync(new URL('replay-reports/passed.jsonl', root));
  writeFileSync(source, bytes);
  const head = join(folder, 'head.txt');
  writeFileSync(head, bytes.toString('utf8').replaceAll('"recorded"', '"head"'));
  mkdirSync(join(folder, 'child'));
  let output = source;
  let input = source;
  let absent: string | undefined;
  let dangling: string | undefined;
  switch (alias) {
    case 'same-path':
      break;
    case 'second-spelling':
      output = `${folder}/child/../history.jsonl`;
      break;
    case 'hard-link':
      output = join(folder, 'alias.html');
      linkSync(source, output);
      break;
    case 'live-symlink':
      output = join(folder, 'alias.html');
      symlinkForTest(source, output, 'file', skip);
      break;
    case 'directory-input':
      input = folder;
      break;
    case 'dangling-entry':
    case 'dangling-target':
    case 'dangling-parent':
      input = folder;
      absent = join(folder, 'missing');
      dangling = join(folder, 'dangling.jsonl');
      symlinkForTest(absent, dangling, 'file', skip);
      output = absent;
      if (alias === 'dangling-entry') output = dangling;
      if (alias === 'dangling-parent') output = join(absent, 'report.md');
      break;
    case 'dangling-chain': {
      input = folder;
      const real = join(folder, 'real');
      const parent = join(real, 'nested');
      mkdirSync(parent, { recursive: true });
      symlinkForTest(parent, join(folder, 'through'), 'dir', skip);
      symlinkForTest('../missing', join(parent, 'second'), 'file', skip);
      dangling = join(folder, 'dangling.jsonl');
      symlinkForTest('through/second', dangling, 'file', skip);
      absent = join(real, 'missing');
      output = absent;
      break;
    }
    default:
      throw new Error(`unknown output alias fixture: ${alias}`);
  }
  const linkBefore = dangling && readlinkSync(dangling);
  let stderr = '';
  const code = await main(
    [command, input, ...(command === 'compare' ? [head] : []), '--format', 'json', '--out', output],
    {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  expect(code, `${alias}: ${stderr}`).toBe(2);
  expect(stderr).toContain('--out');
  expect(readFileSync(source)).toEqual(bytes);
  if (absent) expect(existsSync(absent)).toBe(false);
  if (absent) expect(existsSync(output)).toBe(false);
  if (dangling) expect(readlinkSync(dangling)).toBe(linkBefore);
});

it.for(fixture.windowsDangling)(
  'protects a Windows link target from $out',
  async (row, { skip }) => {
    if (process.platform !== 'win32') return skip('requires Win32 path resolution');
    const folder = mkdtempSync(join(tmpdir(), 'trialkit-output-safety-'));
    folders.push(folder);
    const bytes = readFileSync(new URL('replay-reports/passed.jsonl', root));
    const source = join(folder, 'history.jsonl');
    writeFileSync(source, bytes);
    const link = join(folder, 'dangling.jsonl');
    symlinkForTest(row.target, link, 'file', skip);
    expect(readlinkSync(link)).toBe(row.target);
    expect(existsSync(link)).toBe(false);

    const result = await cli('report', folder, '--format', 'json', '--out', join(folder, row.out));
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toContain('--out');
    expect(readdirSync(folder).sort()).toEqual(['dangling.jsonl', 'history.jsonl']);
    expect(readlinkSync(link)).toBe(row.target);
    expect(readFileSync(source)).toEqual(bytes);
  },
);

it.for(fixture.waived)('waived base: $name', async (row, { skip }) => {
  if (row.windows && process.platform !== 'win32') return skip('requires Win32 path resolution');
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-output-safety-'));
  folders.push(folder);
  const bytes = readFileSync(new URL('replay-reports/passed.jsonl', root));
  const head = join(folder, 'head.jsonl');
  writeFileSync(head, bytes);
  const basePath = join(folder, row.base);
  const outputPath = join(folder, row.out);
  const base = row.verbatim === 'base' ? toNamespacedPath(basePath) : basePath;
  const output = row.verbatim === 'out' ? toNamespacedPath(outputPath) : outputPath;
  let stderr = '';
  const code = await main(
    ['compare', base, head, '--allow-missing-base', '--format', 'json', '--out', output],
    {
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    },
  );
  expect(code, stderr).toBe(row.exit);
  expect(readFileSync(head)).toEqual(bytes);
  if (row.exit === 2) {
    expect(stderr).toContain('--out');
    if (row.verbatim) expect(stderr).toContain('verbatim');
    expect(readdirSync(folder)).toEqual(['head.jsonl']);
  } else {
    expect(JSON.parse(readFileSync(output, 'utf8')).failed).toBe(false);
    // A case-insensitive filesystem can also look up the output under the absent spelling.
    expect(readdirSync(folder)).not.toContain(row.base);
  }
});

it('writes a separate report twice beside a dangling input link', async ({ skip }) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-output-safety-'));
  folders.push(folder);
  writeFileSync(
    join(folder, 'history.jsonl'),
    readFileSync(new URL('replay-reports/passed.jsonl', root)),
  );
  const missing = join(folder, 'missing.jsonl');
  const link = join(folder, 'dangling.jsonl');
  symlinkForTest(missing, link, 'file', skip);
  const linkBefore = readlinkSync(link);
  const output = join(folder, 'report.html');
  for (let index = 0; index < 2; index++) {
    expect(
      await main(['report', folder, '--out', output], { stdout: () => {}, stderr: () => {} }),
    ).toBe(0);
  }
  expect(existsSync(missing)).toBe(false);
  expect(readlinkSync(link)).toBe(linkBefore);
  expect(readFileSync(output, 'utf8').toLowerCase()).toContain('<!doctype html>');
});

it('refuses a file output when a cyclic input link makes its identity uncertain', async ({
  skip,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'trialkit-output-cycle-'));
  folders.push(folder);
  const inputs = join(folder, 'hist');
  mkdirSync(inputs);
  const valid = join(inputs, 'valid.jsonl');
  const bytes = readFileSync(new URL('replay-reports/passed.jsonl', root));
  writeFileSync(valid, bytes);
  const link = join(inputs, fixture.cycle.link);
  symlinkForTest(fixture.cycle.link, link, 'file', skip);
  const linkBefore = readlinkSync(link);

  const args = ['report', inputs, '--format', 'json', '--out'];
  const stdout = await cli(...args, '-');
  expect(stdout.code, stdout.stderr).toBe(0);
  expect(stdout.stdout).toContain('probe');
  expect(stdout.stderr).toContain(fixture.cycle.link);

  const output = join(folder, fixture.cycle.out);
  const report = await cli(...args, output);
  expect(report.code).toBe(1);
  expect(report.stderr).toContain('--out');
  expect(report.stderr).toContain('could not verify');
  expect(report.stderr).toContain('--out -');
  expect(readdirSync(folder)).toEqual(['hist']);
  expect(readFileSync(valid)).toEqual(bytes);
  expect(readlinkSync(link)).toBe(linkBefore);
});

it.skipIf(process.platform !== 'win32')(
  'waives an absent drive when writing output',
  async ({ skip }) => {
    const drive = [...'ZYXWVUTSRQPONMLKJIHGF'].find((letter) => !existsSync(`${letter}:\\`));
    if (drive === undefined) return skip('no absent drive letter is available');
    const folder = mkdtempSync(join(tmpdir(), 'trialkit-output-safety-'));
    folders.push(folder);
    const head = join(folder, 'head.jsonl');
    writeFileSync(head, readFileSync(new URL('replay-reports/passed.jsonl', root)));
    const base = join(`${drive}:\\`, 'history', 'baseline.jsonl');
    const out = join(folder, 'reports', 'comparison.json');
    let stderr = '';
    const code = await main(
      ['compare', base, head, '--allow-missing-base', '--format', 'json', '--out', out],
      {
        stdout: () => {},
        stderr: (text) => {
          stderr += text;
        },
      },
    );
    expect(code, stderr).toBe(0);
    expect(JSON.parse(readFileSync(out, 'utf8')).failed).toBe(false);
  },
);
