import { spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';

vi.mock('../../cases/src/parser.cjs', async () => {
  const runtime = await vi.importActual<{ createRequire: typeof createRequire }>('node:module');
  return { requireFromModule: runtime.createRequire(import.meta.url) };
});

const fixture = fileURLToPath(new URL('../../../spec/fixtures/traces/otel.jsonl', import.meta.url));
const directories: string[] = [];
async function scratch(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'trialkit-cli-traces-'));
  directories.push(path);
  return path;
}
function capture() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      stdout: (text: string) => {
        stdout += text;
      },
      stderr: (text: string) => {
        stderr += text;
      },
    },
    output: () => ({ stdout, stderr }),
  };
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

it('writes a case and its evidence with filters', async () => {
  const out = join(await scratch(), 'cases.jsonl');
  const captureOutput = capture();
  const code = await main(
    [
      'cases',
      'from-traces',
      fixture,
      '--out',
      out,
      '--no-redact',
      '--error',
      '--attribute',
      'deployment=prod',
      '--score-below',
      'quality=0.5',
    ],
    captureOutput.io,
  );
  expect(code).toBe(0);
  expect(captureOutput.output().stdout).toContain('1 cases');
  const row = JSON.parse(await readFile(out, 'utf8')) as {
    id: string;
    input: unknown;
    expected?: unknown;
  };
  const evidence = JSON.parse(await readFile(out.replace('.jsonl', '.evidence.jsonl'), 'utf8')) as {
    id: string;
    output: unknown;
  };
  expect(row.input).toEqual({ ticket: 'help' });
  expect(row.expected).toBeUndefined();
  expect(evidence.id).toBe(row.id);
  expect(evidence.output).toBe('bad answer');
});

it('loads a redaction module and leaves no files when it throws', async () => {
  const dir = await scratch();
  const out = join(dir, 'redacted.jsonl');
  const module = join(dir, 'redact.mjs');
  await writeFile(
    module,
    'export default (content) => ({ ...content, input: "safe", output: "safe", spans: [] });\n',
  );
  expect(
    await main(['cases', 'from-traces', fixture, '--out', out, '--redact', module], capture().io),
  ).toBe(0);
  expect(JSON.parse(await readFile(out, 'utf8')).input).toBe('safe');
  const failed = join(dir, 'failed.jsonl');
  await writeFile(
    join(dir, 'throw.mjs'),
    'export default () => { throw new Error("redactor failed"); };\n',
  );
  expect(
    await main(
      ['cases', 'from-traces', fixture, '--out', failed, '--redact', join(dir, 'throw.mjs')],
      capture().io,
    ),
  ).toBe(1);
  await expect(readFile(failed)).rejects.toThrow();
  await expect(readFile(join(dir, 'failed.evidence.jsonl'))).rejects.toThrow();
});

it('requires an explicit redaction decision and refuses an empty selection', async () => {
  const out = join(await scratch(), 'cases.jsonl');
  const captureOutput = capture();
  expect(await main(['cases', 'from-traces', fixture, '--out', out], captureOutput.io)).toBe(2);
  expect(captureOutput.output().stderr).toContain('--redact');
  expect(
    await main(
      ['cases', 'from-traces', fixture, '--out', out, '--no-redact', '--input', 'missing'],
      captureOutput.io,
    ),
  ).toBe(1);
  await expect(readFile(out)).rejects.toThrow();
});

it.each(['1e1', '0x10', ' 5 ', ''])('rejects a non-decimal limit %j', async (limit) => {
  const out = join(await scratch(), 'cases.jsonl');
  const captureOutput = capture();
  const code = await main(
    ['cases', 'from-traces', fixture, '--out', out, '--no-redact', '--limit', limit],
    captureOutput.io,
  );
  expect(code).toBe(2);
  expect(captureOutput.output().stderr).toContain('--limit');
});

it('removes the case draft if the evidence file already exists', async () => {
  const dir = await scratch();
  const out = join(dir, 'cases.jsonl');
  await writeFile(join(dir, 'cases.evidence.jsonl'), 'keep');
  expect(
    await main(['cases', 'from-traces', fixture, '--out', out, '--no-redact'], capture().io),
  ).toBe(1);
  await expect(readFile(out)).rejects.toThrow();
  expect(await readFile(join(dir, 'cases.evidence.jsonl'), 'utf8')).toBe('keep');
});

it('keeps other commands usable when the optional peer is missing', async () => {
  const dir = await scratch();
  const cli = join(dir, 'node_modules', 'trialkit');
  const core = join(dir, 'node_modules', '@trialkit', 'core');
  await mkdir(cli, { recursive: true });
  await mkdir(core, { recursive: true });
  await cp(fileURLToPath(new URL('../dist/', import.meta.url)), join(cli, 'dist'), {
    recursive: true,
  });
  await cp(fileURLToPath(new URL('../../core/dist/', import.meta.url)), join(core, 'dist'), {
    recursive: true,
  });
  await copyFile(
    fileURLToPath(new URL('../package.json', import.meta.url)),
    join(cli, 'package.json'),
  );
  await copyFile(
    fileURLToPath(new URL('../../core/package.json', import.meta.url)),
    join(core, 'package.json'),
  );
  const bin = join(cli, 'dist', 'esm', 'bin.js');
  const invoke = (...args: string[]) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
  expect(invoke('--version').status).toBe(0);
  expect(invoke('init', '--help').status).toBe(0);
  const missing = invoke(
    'cases',
    'from-traces',
    fixture,
    '--out',
    join(dir, 'cases.jsonl'),
    '--no-redact',
  );
  expect(missing.status).toBe(2);
  expect(missing.stderr).toContain('npm i @trialkit/cases');
});
