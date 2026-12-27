import { spawnSync } from 'node:child_process';
import type * as FsPromises from 'node:fs/promises';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import type { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { casesCommand } from '../src/commands/cases.js';

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FsPromises>();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});

vi.mock('../../cases/src/parser.cjs', async () => {
  const runtime = await vi.importActual<{ createRequire: typeof createRequire }>('node:module');
  return { requireFromModule: runtime.createRequire(import.meta.url) };
});

const fixture = fileURLToPath(new URL('../../../spec/fixtures/traces/otel.jsonl', import.meta.url));
const rows = JSON.parse(
  await readFile(
    new URL('../../../spec/fixtures/cli/cases-from-traces.json', import.meta.url),
    'utf8',
  ),
) as {
  name: string;
  args: string[];
  exit: number;
  message?: string;
  traceFile?: string;
  extraTrace?: string;
  redact?: true | 'throw-after-kept' | 'throw-kept' | 'invalid';
  privateText?: string;
  stderr?: string;
  warnings?: string[];
  input?: unknown;
  output?: unknown;
}[];
const directories: string[] = [];
async function scratch(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'evalmany-cli-traces-'));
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

it.each(rows)('$name (shared trace case fixture)', async (row) => {
  const dir = await scratch();
  const out = join(dir, 'draft.jsonl');
  const evidencePath = out.replace('.jsonl', '.evidence.jsonl');
  const captureOutput = capture();
  const path = row.traceFile
    ? fileURLToPath(new URL(`../../../spec/fixtures/cli/${row.traceFile}`, import.meta.url))
    : fixture;
  const paths = [path];
  if (row.extraTrace) {
    paths.push(
      fileURLToPath(new URL(`../../../spec/fixtures/traces/${row.extraTrace}`, import.meta.url)),
    );
  }
  const args = [...row.args];
  if (row.redact) {
    const module = join(dir, 'redact.mjs');
    const refusal = `new Error(${JSON.stringify(row.privateText)} + ": " + content.traceId + ": " + content.reason)`;
    const bodies = {
      'throw-after-kept': `if (content.reason === undefined) kept = true; else if (kept) throw ${refusal}; return content;`,
      'throw-kept': `return Promise.reject(${refusal});`,
      invalid: 'return null;',
    };
    const body = row.redact === true ? 'return content;' : bodies[row.redact];
    await writeFile(module, `let kept = false;\nexport default (content) => { ${body} };\n`);
    args.push('--redact', module);
  }
  const code = await main(
    ['cases', 'from-traces', ...paths, '--out', out, ...args],
    captureOutput.io,
  );
  expect(code).toBe(row.exit);
  if (row.warnings) {
    const warnings = captureOutput
      .output()
      .stderr.split('\n')
      .filter((line) => line.includes('warning:'));
    expect(warnings).toEqual(
      row.warnings.map((warning) => `evalmany: warning: ${path}:${warning}`),
    );
    expect(captureOutput.output().stderr).not.toContain('PRIVATE_');
    expect(captureOutput.output().stdout).not.toContain('PRIVATE_');
  }
  if (row.exit !== 0) {
    const { stderr, stdout } = captureOutput.output();
    if (row.stderr === undefined) expect(stderr).toContain(row.message);
    else {
      expect(stderr).toBe(`${row.stderr}\n`);
      expect(stdout).toBe('');
    }
    await expect(readFile(out)).rejects.toThrow();
    await expect(readFile(evidencePath)).rejects.toThrow();
    return;
  }
  const draft = JSON.parse(await readFile(out, 'utf8')) as {
    id: string;
    input: unknown;
    expected?: unknown;
  };
  const evidence = JSON.parse(await readFile(evidencePath, 'utf8')) as {
    id: string;
    output: unknown;
  };
  expect(draft.input).toEqual(row.input);
  expect(draft).not.toHaveProperty('expected');
  expect(evidence.id).toBe(draft.id);
  expect(evidence.output).toBe(row.output);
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

it.each(['0x10', ' 5 ', ''])('rejects a non-decimal limit %j', async (limit) => {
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

it('reports a draft left behind by a failed cleanup and keeps the evidence error as its cause', async () => {
  const dir = await scratch();
  const out = join(dir, 'cases.jsonl');
  const evidence = join(dir, 'cases.evidence.jsonl');
  await writeFile(evidence, 'keep');
  vi.mocked(unlink).mockRejectedValueOnce(new Error('permission denied'));

  await expect(
    casesCommand(['from-traces', fixture, '--out', out, '--no-redact'], capture().io),
  ).rejects.toMatchObject({
    message: `could not remove partial case draft ${out} (permission denied)`,
    cause: { message: expect.stringContaining(`${evidence} already exists`) },
  });
  expect(JSON.parse(await readFile(out, 'utf8'))).toHaveProperty('input');
  expect(await readFile(evidence, 'utf8')).toBe('keep');
});

it('keeps other commands usable when the optional peer is missing', async () => {
  const dir = await scratch();
  const cli = join(dir, 'node_modules', 'evalmany');
  const core = join(dir, 'node_modules', '@evalmany', 'core');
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
    spawnSync(process.execPath, [bin, ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, OPENAI_API_KEY: 'generation-test-key' },
      timeout: 120_000,
    });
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
  expect(missing.stderr).toContain('npm i @evalmany/cases');
  const help = invoke('cases', 'generate', '--help');
  expect(help.stdout).toContain('--api-key-env');
  expect(help.stdout).toContain('https://api.openai.com/v1');
  const missingJudge = invoke(
    'cases',
    'generate',
    fixture,
    '--base-url',
    'http://127.0.0.1:1/v1',
    '--model',
    'drafter',
    '--out',
    join(dir, 'cases.jsonl'),
    '--no-redact',
  );
  expect(missingJudge.status).toBe(2);
  expect(missingJudge.stderr).toContain('npm i @evalmany/judge');
});
