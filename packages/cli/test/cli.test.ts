import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main, USAGE } from '../src/cli.js';
import { readHistory, summarizeHistory } from '../src/index.js';
import { writeHistory } from './history.js';

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trialkit-cli-'));
  await writeHistory(join(dir, 'history'));
});
afterAll(() => rm(dir, { recursive: true, force: true }));

/** Runs `main` and keeps what it writes. */
async function cli(...argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const output = { stdout: '', stderr: '' };
  const code = await main(argv, {
    stdout: (text) => {
      output.stdout += text;
    },
    stderr: (text) => {
      output.stderr += text;
    },
  });
  return { code, ...output };
}

describe('trialkit', () => {
  it('prints the usage for --help', async () => {
    expect(await cli('--help')).toEqual({ code: 0, stdout: USAGE, stderr: '' });
    expect((await cli('report', '-h')).code).toBe(0);
  });

  it('prints the usage and exits 2 without arguments', async () => {
    const { code, stderr } = await cli();
    expect(code).toBe(2);
    expect(stderr).toContain('missing command');
    expect(stderr).toContain(USAGE);
  });

  it.each([
    [['compare', 'a', 'b'], 'unknown command "compare"'],
    [['report'], 'report needs at least one path'],
    [
      ['report', 'history', '--format', 'xml'],
      '--format must be html, markdown or json, got "xml"',
    ],
    [['report', 'history', '--last', '0'], '--last must be an integer >= 1, got "0"'],
    [['report', 'history', '--last', 'two'], '--last must be an integer >= 1, got "two"'],
    [['report', 'history', '--since', 'yesterday'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--bogus'], "Unknown option '--bogus'"],
    [['report', 'history', '--eval'], "Option '--eval <value>' argument missing"],
  ])('exits 2 for %j', async (argv, message) => {
    const { code, stderr } = await cli(...argv.map((arg) => (arg === 'history' ? dir : arg)));
    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(stderr).toContain('trialkit --help');
  });

  it('exits 2 for a path that does not exist', async () => {
    const missing = join(dir, 'missing');
    const { code, stderr } = await cli('report', missing);
    expect(code).toBe(2);
    expect(stderr).toContain(`${missing}: no such file or directory`);
  });

  it('writes Markdown to stdout and the warnings to stderr', async () => {
    const { code, stdout, stderr } = await cli(
      'report',
      join(dir, 'history'),
      '--format',
      'markdown',
    );
    expect(code).toBe(0);
    expect(stdout).toContain('## trialkit report');
    expect(stdout).toContain('| model-a · p@1 | 2 |');
    expect(stderr).toContain('trialkit: warning: ');
    expect(stderr).toContain('the file is empty; skipped');
  });

  it('writes the summary as JSON', async () => {
    const { code, stdout } = await cli(
      'report',
      join(dir, 'history'),
      '--format=json',
      '--by',
      'model',
      '--mark=',
      '--eval',
      'classify',
      '--since',
      '2026-10-02',
      '--last',
      '5',
    );
    expect(code).toBe(0);
    const { runs } = await readHistory([join(dir, 'history')]);
    expect(JSON.parse(stdout)).toEqual(
      summarizeHistory(runs, {
        by: ['model'],
        mark: [],
        evalName: 'classify',
        since: new Date('2026-10-02T00:00:00Z'),
        last: 5,
      }),
    );
  });

  it('makes one series per eval with --by=', async () => {
    const { stdout } = await cli('report', join(dir, 'history'), '--format', 'json', '--by=');
    const summary = JSON.parse(stdout);
    expect(summary.by).toEqual([]);
    expect(summary.evals[1].series.map((s: { name: string }) => s.name)).toEqual(['all']);
  });

  it('writes HTML to --out and creates its directory', async () => {
    const out = join(dir, 'reports', 'deep', 'report.html');
    const { code, stdout, stderr } = await cli('report', join(dir, 'history'), '--out', out);
    expect(code).toBe(0);
    expect(stdout).toBe('');
    expect(stderr).toContain(`trialkit: wrote ${out}`);
    expect(await readFile(out, 'utf8')).toContain('<svg');
  });

  it('exits 1 when no run matches', async () => {
    const { code, stderr } = await cli('report', join(dir, 'history'), '--eval', 'nope');
    expect(code).toBe(1);
    expect(stderr).toContain('no runs of eval "nope"; the evals are: ');
    expect((await cli('report', join(dir, 'history', 'empty.jsonl'))).stderr).toContain(
      'trialkit: no runs in ',
    );
  });

  it('runs as the built bin, and writes trialkit-report.html to the working directory', () => {
    const bin = fileURLToPath(new URL('../dist/esm/bin.js', import.meta.url));
    const result = spawnSync(process.execPath, [bin, 'report', join(dir, 'history')], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('trialkit: wrote trialkit-report.html');
    expect(existsSync(join(dir, 'trialkit-report.html'))).toBe(true);
    expect(spawnSync(process.execPath, [bin, 'report', '--last', 'x', 'h']).status).toBe(2);
  });
});
