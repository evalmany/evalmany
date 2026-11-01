import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main, USAGE } from '../src/cli.js';
import { compareRuns, readHistory, renderComparison, summarizeHistory } from '../src/index.js';
import {
  type BudgetedIds,
  type MatrixIds,
  type Scenario,
  type Sides,
  withClock,
  writeBudgeted,
  writeMatrix,
  writeRenamed,
  writeScenario,
} from './compare-history.js';
import { record, recordCutOff, writeHistory } from './history.js';

let dir: string;
let scenario: Scenario;
let matrix: Sides & { ids: MatrixIds };
let renamed: Sides;
let budgeted: Sides & { ids: BudgetedIds };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'trialkit-cli-'));
  await writeHistory(join(dir, 'history'));
  scenario = await writeScenario(join(dir, 'compare'));
  matrix = await writeMatrix(join(dir, 'matrix'));
  renamed = await writeRenamed(join(dir, 'renamed'));
  budgeted = await writeBudgeted(join(dir, 'budgeted'));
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
    [['diff', 'a', 'b'], 'unknown command "diff"'],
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

  it('exits 1 for a thrown value that is no Error and cannot be converted to text', async () => {
    const stderr: string[] = [];
    const code = await main(['report', join(dir, 'history'), '--format', 'json'], {
      stdout: () => {
        throw Object.create(null);
      },
      stderr: (text) => {
        stderr.push(text);
      },
    });
    expect(code).toBe(1);
    expect(stderr.at(-1)).toBe('trialkit: {}\n');
  });

  it('exits 1 with the message of a thrown error from another realm', async () => {
    const thrown = async (value: unknown) => {
      const stderr: string[] = [];
      const code = await main(['report', join(dir, 'history'), '--format', 'json'], {
        stdout: () => {
          throw value;
        },
        stderr: (text) => {
          stderr.push(text);
        },
      });
      return { code, last: stderr.at(-1) };
    };
    // An error from a vm context (as in Jest) is no instance of Error here, but it has a message.
    const foreign = runInNewContext('new Error("from another realm")');
    expect(foreign instanceof Error).toBe(false);
    expect(await thrown(foreign)).toEqual({ code: 1, last: 'trialkit: from another realm\n' });
    expect(await thrown({ message: 'not an Error' })).toEqual({
      code: 1,
      last: 'trialkit: not an Error\n',
    });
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

describe('trialkit compare', () => {
  const compare = (...args: string[]) => cli('compare', scenario.base, scenario.head, ...args);
  const expected = async () =>
    compareRuns(
      (await readHistory([scenario.base])).runs,
      (await readHistory([scenario.head])).runs,
    );

  it('prints the usage for --help', async () => {
    expect(await cli('compare', '--help')).toEqual({ code: 0, stdout: USAGE, stderr: '' });
    expect(USAGE).toContain('trialkit compare <base> <head>');
  });

  it('writes text to stdout, and the warnings about both sides to stderr, and exits 0', async () => {
    const { code, stdout, stderr } = await compare();
    expect(code).toBe(0);
    expect(stdout).toBe(renderComparison(await expected()));
    expect(stdout.startsWith('trialkit compare\n')).toBe(true);
    // Two files in head are cut off. The comparison still runs on the completed runs.
    expect(stderr.match(/trialkit: warning: .*the line is cut off/g)).toHaveLength(2);
  });

  it('writes Markdown and JSON', async () => {
    const markdown = await compare('--format', 'markdown');
    expect(markdown.code).toBe(0);
    expect(markdown.stdout).toBe(renderComparison(await expected(), 'markdown'));
    const json = await compare('--format=json');
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toEqual(await expected());
  });

  it('compares only the eval of --eval', async () => {
    const { code, stdout } = await compare('--format=json', '--eval', 'stable');
    expect(code).toBe(0);
    const comparison = JSON.parse(stdout);
    expect(comparison.evals.map((e: { name: string }) => e.name)).toEqual(['stable']);
    expect(comparison.notCompared).toEqual([]);
  });

  it('exits 1 for a regression only with --fail-on-regression, after it wrote the output', async () => {
    // classify: two cases changed from pass to fail or error. extract: only the rate fell.
    const series = { classify: 'classify · openai:gpt-5.2', extract: 'extract · m' };
    for (const [evalName, text] of Object.entries(series)) {
      const plain = await compare('--eval', evalName);
      expect(plain.code).toBe(0);
      const gated = await compare('--eval', evalName, '--fail-on-regression');
      expect(gated.code).toBe(1);
      expect(gated.stdout).toBe(plain.stdout);
      expect(gated.stderr).toContain(`trialkit: regression in ${text}\n`);
    }
    expect((await compare('--fail-on-regression')).stderr).toContain(
      'trialkit: regression in classify · openai:gpt-5.2, extract · m\n',
    );
    const stable = await compare('--eval', 'stable', '--fail-on-regression');
    expect(stable.code).toBe(0);
    expect(stable.stdout).toContain('No regression.');
  });

  it('does not count an improvement as a regression', async () => {
    // With base and head swapped, the trial pass rate of extract rises from 33% to 100%.
    const { code, stdout } = await cli(
      'compare',
      scenario.head,
      scenario.base,
      '--eval',
      'extract',
      '--fail-on-regression',
    );
    expect(code).toBe(0);
    expect(stdout).toContain('No regression.');
  });

  it('writes --out, creates its directory, and still exits 1 for a regression', async () => {
    const out = join(dir, 'comparisons', 'deep', 'comparison.md');
    const { code, stdout, stderr } = await compare(
      '--format',
      'markdown',
      '--out',
      out,
      '--fail-on-regression',
    );
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(`trialkit: wrote ${out}`);
    expect(await readFile(out, 'utf8')).toBe(renderComparison(await expected(), 'markdown'));
  });

  it.each([
    [['compare'], 'compare needs two paths: a base and a head'],
    [['compare', 'BASE'], 'compare needs two paths: a base and a head'],
    [['compare', 'BASE', 'HEAD', 'EXTRA'], 'compare needs two paths: a base and a head'],
    [
      ['compare', 'BASE', 'HEAD', '--format', 'html'],
      '--format must be text, markdown or json, got "html"',
    ],
    [['compare', 'BASE', 'HEAD', '--mark='], '--mark is an option of report, not of compare'],
    [['compare', 'BASE', 'HEAD', '--since', '2026-10-01'], '--since is an option of report'],
    [['compare', 'BASE', 'HEAD', '--last', '3'], '--last is an option of report'],
    [['compare', 'BASE', 'HEAD', '--bogus'], "Unknown option '--bogus'"],
    [['compare', 'BASE', 'HEAD', '--out'], "Option '--out <value>' argument missing"],
    [
      ['report', 'BASE', '--fail-on-regression'],
      '--fail-on-regression is an option of compare, not of report',
    ],
  ])('exits 2 for %j', async (argv, message) => {
    const paths: Record<string, string> = { BASE: scenario.base, HEAD: scenario.head };
    const { code, stderr } = await cli(...argv.map((arg) => paths[arg] ?? arg));
    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(stderr).toContain('trialkit --help');
  });

  it('exits 2 for a path that does not exist', async () => {
    const missing = join(dir, 'missing');
    for (const argv of [
      ['compare', missing, scenario.head],
      ['compare', scenario.base, missing],
    ]) {
      const { code, stderr } = await cli(...argv);
      expect(code).toBe(2);
      expect(stderr).toContain(`${missing}: no such file or directory`);
    }
  });

  it('exits 1 when a side has no run, no completed run, or no run of the eval', async () => {
    const empty = join(dir, 'empty-side');
    await mkdir(empty);
    const noRuns = await cli('compare', empty, scenario.head);
    expect(noRuns).toMatchObject({ code: 1, stdout: '' });
    expect(noRuns.stderr).toContain(`trialkit: no runs in ${empty}\n`);

    const cutOff = join(dir, 'cut-off-side');
    await withClock(() =>
      recordCutOff(cutOff, {
        time: '2026-10-03T10:00:00.000Z',
        labels: {},
        script: { s1: ['pass', 'pass', 'pass'], s2: ['pass', 'pass', 'pass'] },
        evalName: 'stable',
      }),
    );
    const incomplete = await cli('compare', scenario.base, cutOff, '--fail-on-regression');
    expect(incomplete).toMatchObject({ code: 1, stdout: '' });
    expect(incomplete.stderr).toContain(`trialkit: no completed run in ${cutOff}\n`);
    expect(incomplete.stderr).not.toContain('regression');

    // `summarize` is only in base, so head has no run of it.
    const missing = await compare('--eval', 'summarize');
    expect(missing).toMatchObject({ code: 1, stdout: '' });
    expect(missing.stderr).toContain(
      `trialkit: no runs of eval "summarize" in ${scenario.head}; the evals are: broken, classify, extract, stable, triage\n`,
    );
    const nowhere = await compare('--eval', 'nope');
    expect(nowhere.stderr).toContain(`no runs of eval "nope" in ${scenario.base}; the evals are: `);
    expect(nowhere.stderr).toContain(`no runs of eval "nope" in ${scenario.head}; the evals are: `);
  });

  it('exits 1 when no eval has a completed run on both sides, after it wrote the output', async () => {
    // `classify` was renamed to `triage`, and `stable` did not complete in head.
    const base = join(dir, 'renamed-base');
    const head = join(dir, 'renamed-head');
    const script = { a: ['pass', 'pass', 'pass'] } as const;
    const at = (time: string, evalName: string) => ({
      time,
      labels: { model: 'm' },
      script,
      evalName,
    });
    await withClock(async () => {
      await record(base, at('2026-10-02T10:00:00.000Z', 'classify'));
      await record(base, at('2026-10-02T10:00:00.000Z', 'stable'));
      await record(head, at('2026-10-03T10:00:00.000Z', 'triage'));
      await recordCutOff(head, at('2026-10-03T10:00:00.000Z', 'stable'));
    });
    const lines = [
      '- classify · m: no run in head',
      '- stable · m: no run in head completed',
      '- triage · m: no run in base',
    ];
    const message = `trialkit: nothing was compared: no eval has a completed run in both ${base} and ${head} with a case in both:\n${lines.join('\n')}\n`;
    for (const flags of [[], ['--fail-on-regression']]) {
      const { code, stdout, stderr } = await cli('compare', base, head, ...flags);
      expect(code).toBe(1);
      expect(stdout).toContain(
        'Nothing was compared: no eval has a completed run in both base and head with a case in both.',
      );
      for (const line of lines) expect(stdout).toContain(`${line}\n`);
      // The cut-off file of head also gets a warning on stderr.
      expect(stderr).toContain(message);
    }
    const json = await cli('compare', base, head, '--format=json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ evals: [], regressed: false });
    const out = join(dir, 'renamed-out', 'comparison.txt');
    const written = await cli('compare', base, head, '--out', out);
    expect(written).toMatchObject({ code: 1, stdout: '' });
    expect(written.stderr).toContain(`trialkit: wrote ${out}\n`);
    expect(await readFile(out, 'utf8')).toContain(
      'Nothing was compared: no eval has a completed run in both base and head with a case in both.',
    );
  });

  it('pairs the runs by the model label, and by the labels of --by', async () => {
    const run = (...args: string[]) => cli('compare', matrix.base, matrix.head, ...args);
    // The default is --by model. Model A pairs with model A, and model B with model B.
    const paired = await run('--format=json', '--fail-on-regression');
    expect(paired.code).toBe(0);
    const comparison = JSON.parse(paired.stdout);
    expect(comparison.by).toEqual(['model']);
    expect(comparison.evals.map((e: { key: string[] }) => e.key)).toEqual([
      ['model-a'],
      ['model-b'],
    ]);
    expect(comparison.regressed).toBe(false);
    const text = (await run()).stdout;
    expect(text).toContain('\nmatrix · model-a\n');
    expect(text).toContain('\nmatrix · model-b\n');
    expect(text).toContain('Runs are paired by eval name and by the label model.');

    // The same flag as `report`: comma-separated, and a label that is listed twice counts once.
    const several = JSON.parse((await run('--format=json', '--by', 'model,prompt,model')).stdout);
    expect(several.by).toEqual(['model', 'prompt']);
    expect(several.evals.map((e: { key: string[] }) => e.key)).toEqual([
      ['model-a', '-'],
      ['model-b', '-'],
    ]);

    // --by= pairs the latest completed run of each side. That is model B with model A: it improved.
    const all = JSON.parse((await run('--format=json', '--by=')).stdout);
    expect(all.by).toEqual([]);
    expect(all.evals).toHaveLength(1);
    expect(all.evals[0]).toMatchObject({
      name: 'matrix',
      key: [],
      base: { runId: matrix.ids.baseB },
      head: { runId: matrix.ids.headA },
    });
    expect(all.evals[0].flips).toHaveLength(3);

    // A label whose values differ between the sides pairs nothing: the prompt of `classify` changed.
    const prompt = await compare('--eval', 'classify', '--by', 'prompt');
    expect(prompt.code).toBe(1);
    expect(prompt.stderr).toContain('- classify · triage@4+879b9a: no run in head\n');
    expect(prompt.stderr).toContain('- classify · triage@5+1c2d3e: no run in base\n');
  });

  it('exits 1 when two runs have no case in common, also without --fail-on-regression', async () => {
    const line =
      '- renamed · m: no case is in both runs (only in base: a, b, c; only in head: a1, b1, c1)';
    for (const flags of [[], ['--fail-on-regression']]) {
      const { code, stdout, stderr } = await cli('compare', renamed.base, renamed.head, ...flags);
      expect(code).toBe(1);
      expect(stdout).toContain('Nothing was compared');
      expect(stdout).toContain(line);
      expect(stdout).not.toContain('No regression');
      expect(stderr).toBe(
        `trialkit: nothing was compared: no eval has a completed run in both ${renamed.base} and ${renamed.head} with a case in both:\n${line}\n`,
      );
    }
  });

  it('exits 1 for a head run that stopped early, only with --fail-on-regression', async () => {
    const plain = await cli('compare', budgeted.base, budgeted.head);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toContain('Regression: the head run stopped early (tokenBudget).');
    const gated = await cli('compare', budgeted.base, budgeted.head, '--fail-on-regression');
    expect(gated).toMatchObject({ code: 1, stdout: plain.stdout });
    expect(gated.stderr).toContain('trialkit: regression in budgeted · m\n');
    // A base run that stopped early is not a regression.
    const swapped = await cli('compare', budgeted.head, budgeted.base, '--fail-on-regression');
    expect(swapped.code).toBe(0);
    expect(swapped.stdout).toContain('No regression.');
  });

  it('runs as the built bin, and exits 1 for a regression', () => {
    const bin = fileURLToPath(new URL('../dist/esm/bin.js', import.meta.url));
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [bin, 'compare', scenario.base, scenario.head, ...args], {
        encoding: 'utf8',
      });
    const regression = run('--eval', 'classify', '--fail-on-regression');
    expect(regression.status).toBe(1);
    expect(regression.stdout).toContain('Regression: 2 cases changed from pass to fail or error.');
    expect(run('--eval', 'stable', '--fail-on-regression').status).toBe(0);
    expect(run('--format', 'html').status).toBe(2);
  });
});
