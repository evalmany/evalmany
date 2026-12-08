import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { USAGE } from '../src/commands/args.js';
import { compareRuns, readHistory, renderComparison, summarizeHistory } from '../src/index.js';
import { summaryRuns } from '../src/model/summary.js';
import {
  type BudgetedIds,
  type MatrixIds,
  type Scenario,
  type Sides,
  type UnlabeledIds,
  withClock,
  writeBudgeted,
  writeEdited,
  writeErrored,
  writeGate,
  writeMatrix,
  writeRenamed,
  writeScenario,
  writeUnlabeled,
} from './compare-history.js';
import { builtBin, cli, useFixtures } from './helpers.js';
import { record, recordCutOff, writeHistory } from './history.js';

let dir: string;
let scenario: Scenario;
let matrix: Sides & { ids: MatrixIds };
let renamed: Sides;
let edited: Sides;
let budgeted: Sides & { ids: BudgetedIds };
let gate: Sides;
let errors: Sides;
let unlabeled: Sides & { ids: UnlabeledIds };

useFixtures('trialkit-cli-', async (made) => {
  dir = made;
  await writeHistory(join(dir, 'history'));
  scenario = await writeScenario(join(dir, 'compare'));
  matrix = await writeMatrix(join(dir, 'matrix'));
  renamed = await writeRenamed(join(dir, 'renamed'));
  edited = await writeEdited(join(dir, 'edited'));
  budgeted = await writeBudgeted(join(dir, 'budgeted'));
  gate = await writeGate(join(dir, 'gate'));
  errors = await writeErrored(join(dir, 'errored'));
  unlabeled = await writeUnlabeled(join(dir, 'unlabeled'));
});

describe('trialkit', () => {
  it('prints the usage for --help', async () => {
    expect(await cli('--help')).toEqual({ code: 0, stdout: USAGE, stderr: '' });
    expect(USAGE).toContain('date-time with Z or an offset');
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
    [['report', 'history', '--since', '2026-07-01T12:00'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', '2026-07-01 12:00:00Z'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', '0001-13-29'], '--since must be an ISO 8601 date'],
    [
      ['report', 'history', '--since', '2026-07-01T12:00:00+24:00'],
      '--since must be an ISO 8601 date',
    ],
    // The month has no such day. `new Date('2026-02-30')` is valid in V8 (March 2): the option
    // must not take it for March 2.
    [['report', 'history', '--since', '2026-02-30'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', '2026-02-29'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', '2026-04-31'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', '2026-02-30T10:00:00Z'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', '2026-13-01'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', '2026-00-10'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', '2026-01-00'], '--since must be an ISO 8601 date'],
    // V8 reads these as dates, but they are not ISO 8601.
    [['report', 'history', '--since', '2026/10/02'], '--since must be an ISO 8601 date'],
    [['report', 'history', '--since', 'Oct 2 2026'], '--since must be an ISO 8601 date'],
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

  // `--mark` has the default `prompt` when `--by` does not name it, takes a list that it makes
  // unique, and `--mark=` marks nothing (the JSON summary has the list that the report used).
  it('marks prompt by default, and the labels of --mark once each', async () => {
    const marked = async (...flags: string[]) => {
      const { stdout } = await cli(
        'report',
        join(dir, 'history'),
        '--format',
        'json',
        '--by',
        'model',
        ...flags,
      );
      return JSON.parse(stdout).mark;
    };

    expect(await marked()).toEqual(['prompt']);
    expect(await marked('--mark', 'model,prompt,model')).toEqual(['model', 'prompt']);
    expect(await marked('--mark=')).toEqual([]);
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

  it('gives each run in the window a page in the HTML file, and none in Markdown', async () => {
    const pages = (page: string) => page.match(/<section class="run-page"/g)?.length ?? 0;
    const { runs } = await readHistory([join(dir, 'history')]);
    const all = summarizeHistory(runs, { by: ['model'] });
    const inWindow = (summary: typeof all) => summaryRuns(summary).length;

    const html = (...flags: string[]) =>
      cli('report', join(dir, 'history'), '--by', 'model', ...flags).then(({ stdout }) => stdout);
    expect(pages(await html('--out', '-'))).toBe(inWindow(all));
    // `--last` bounds the pages as it bounds the report.
    const last = summarizeHistory(runs, { by: ['model'], last: 1 });
    expect(pages(await html('--out', '-', '--last', '1'))).toBe(inWindow(last));
    expect(inWindow(last)).toBeLessThan(inWindow(all));
    expect(await html('--format', 'markdown')).not.toContain('run-page');
  });

  it('exits 1 when no run matches', async () => {
    const { code, stderr } = await cli('report', join(dir, 'history'), '--eval', 'nope');
    expect(code).toBe(1);
    expect(stderr).toMatch(
      /no runs of eval "nope"; the evals are: (classify, <other & "eval">|<other & "eval">, classify)\n$/,
    );
    const emptyOne = join(dir, 'history', 'empty.jsonl');
    const emptyTwo = join(dir, 'also-empty.jsonl');
    await writeFile(emptyTwo, '');
    expect((await cli('report', emptyOne)).stderr).toContain('trialkit: no runs in ');
    expect((await cli('report', emptyOne, emptyTwo)).stderr).toContain(
      `trialkit: no runs in ${emptyOne}, ${emptyTwo}\n`,
    );
  });

  it('exits 1 when --since leaves no run, and says that --since did it', async () => {
    const history = join(dir, 'history');
    for (const filter of [[], ['--eval', 'classify']]) {
      const { code, stdout, stderr } = await cli(
        'report',
        history,
        '--since',
        '2999-01-01',
        ...filter,
      );
      expect(code).toBe(1);
      expect(stdout).toBe('');
      // The warnings about the files of the history come first.
      expect(stderr).toMatch(/\ntrialkit: no runs match --since\n$/);
    }
    // An eval that is not in the history is the reason, whatever --since says.
    const { stderr } = await cli('report', history, '--since', '2999-01-01', '--eval', 'nope');
    expect(stderr).toContain('no runs of eval "nope"; the evals are: ');
  });

  it.each([
    ['a leap day', '2024-02-29'],
    ['the last day of a month', '2026-04-30'],
    ['a date-time with seconds and a zone', '2026-10-02T10:00:00.500+02:00'],
  ])('accepts %s for --since', async (_name, since) => {
    const { code } = await cli('report', join(dir, 'history'), '--format=json', '--since', since);
    expect(code).toBe(0);
  });

  it('runs as the built bin, and writes trialkit-report.html to the working directory', () => {
    const bin = builtBin();
    const result = spawnSync(process.execPath, [bin, 'report', join(dir, 'history')], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('trialkit: wrote trialkit-report.html');
    expect(existsSync(join(dir, 'trialkit-report.html'))).toBe(true);
    expect(
      spawnSync(process.execPath, [bin, 'report', '--last', 'x', 'h'], { timeout: 120_000 }).status,
    ).toBe(2);
  });

  // The zone is a property of the process, so the test runs the built bin with `TZ`.
  it.each([
    ['a date is UTC, whatever the zone', '2026-10-02', 'Asia/Tokyo', '2026-10-02T00:00:00.000Z'],
    ['a date-time with Z is UTC', '2026-10-02T11:00:00Z', 'Asia/Tokyo', '2026-10-02T11:00:00.000Z'],
    [
      'a date-time with an offset has that offset',
      '2026-10-02T11:00:00+02:00',
      'Asia/Tokyo',
      '2026-10-02T09:00:00.000Z',
    ],
  ])('reads --since as the README says: %s', (_name, since, zone, expected) => {
    const bin = builtBin();
    const result = spawnSync(
      process.execPath,
      [bin, 'report', join(dir, 'history'), '--format=json', '--since', since],
      { encoding: 'utf8', env: { ...process.env, TZ: zone }, timeout: 120_000 },
    );
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).since).toBe(expected);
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
    // classify: case b has the tag `regression` and changed from pass to fail. extract: no case
    // changed, but the trial pass rate fell for sure.
    const reasons = {
      classify:
        '- classify · openai:gpt-5.2: quality regression, errors (infrastructure); 1 case tagged regression changed from pass to fail (b); 1 case ended in error in head (c)\n',
      extract:
        '- extract · m: quality regression; the paired case mean changed by -66.7 pp (95% CI -77.1 to -34.0)\n',
    };
    for (const [evalName, line] of Object.entries(reasons)) {
      const plain = await compare('--eval', evalName);
      expect(plain.code).toBe(0);
      const gated = await compare('--eval', evalName, '--fail-on-regression');
      expect(gated.code).toBe(1);
      expect(gated.stdout).toBe(plain.stdout);
      expect(gated.stderr).toContain(
        `trialkit: gate failed in 1 eval: ${evalName === 'classify' ? 'quality regression, errors (infrastructure)' : 'quality regression'}:\n${line}`,
      );
    }
    const gated = await compare('--fail-on-regression');
    expect(gated.stderr).toContain('trialkit: gate failed in 4 evals:');
    expect(gated.stderr).toContain(reasons.classify);
    expect(gated.stderr).toContain(reasons.extract);
    expect(gated.stderr).toContain('- broken · m: gate failed: coverage; no run in head completed');
    expect(gated.stderr).toContain('- summarize · m: gate failed: coverage; no run in head');
    const stable = await compare('--eval', 'stable', '--fail-on-regression');
    expect(stable.code).toBe(0);
    expect(stable.stdout).toContain('Gate passed.');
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
    expect(stdout).toContain('Gate passed.');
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
    expect(incomplete.code).toBe(1);
    expect(incomplete.stdout).toContain('stable');
    expect(incomplete.stderr).toContain('no run in head completed');

    // `summarize` is only in base: the verdict names the missing head series.
    const missing = await compare('--eval', 'summarize', '--fail-on-regression');
    expect(missing.code).toBe(1);
    expect(missing.stdout).toContain('summarize');
    expect(missing.stderr).toContain('no run in head');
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
      '- classify · m: gate failed: coverage; no run in head',
      '- stable · m: gate failed: coverage; no run in head completed',
      '- triage · m: no run in base',
    ];
    const reason = '- stable · m: gate failed: coverage; no run in head completed\n';
    for (const flags of [[], ['--fail-on-regression']]) {
      const { code, stdout, stderr } = await cli('compare', base, head, ...flags);
      expect(code).toBe(1);
      expect(stdout).toContain(
        'Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.',
      );
      for (const line of lines) expect(stdout).toContain(`${line}\n`);
      // The cut-off file of head also gets a warning on stderr.
      expect(stderr).toContain(reason);
    }
    const json = await cli('compare', base, head, '--format=json');
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ evals: [], failed: true });
    const out = join(dir, 'renamed-out', 'comparison.txt');
    const written = await cli('compare', base, head, '--out', out);
    expect(written).toMatchObject({ code: 1, stdout: '' });
    expect(written.stderr).toContain(`trialkit: wrote ${out}\n`);
    expect(await readFile(out, 'utf8')).toContain(
      'Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.',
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
    expect(comparison.failed).toBe(false);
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
    expect(prompt.stderr).toContain(
      '- classify · triage@4+879b9a: gate failed: coverage; no run in head\n',
    );
    expect(prompt.stderr).toContain(
      '- classify · triage@5+1c2d3e: gate failed: errors (infrastructure); no run in base\n',
    );
  });

  it('exits 1 when two runs have no case in common, also without --fail-on-regression', async () => {
    const line =
      '- renamed · m: gate failed: coverage; baseline coverage 0.0% is below 80.0%; no case is in both runs (only in base: a, b, c; only in head: a1, b1, c1)';
    for (const flags of [[], ['--fail-on-regression']]) {
      const { code, stdout, stderr } = await cli('compare', renamed.base, renamed.head, ...flags);
      expect(code).toBe(1);
      expect(stdout).toContain('Nothing was compared');
      expect(stdout).toContain(line);
      expect(stdout).not.toContain('No regression');
      const message =
        flags.length > 0
          ? `trialkit: gate failed in 1 eval: coverage:\n${line}\n`
          : `trialkit: nothing was compared: no eval has a completed run in both ${renamed.base} and ${renamed.head} with a case that passed or failed in both runs:\n${line}\n`;
      expect(stderr).toBe(message);
    }
  });

  it('lists a case whose input changed, and the gate does not count it', async () => {
    // Case b has the tag `regression` and fails in head, but its input changed.
    const run = (...flags: string[]) =>
      cli(
        'compare',
        edited.base,
        edited.head,
        '--eval',
        'edited',
        '--allow-dataset-change',
        ...flags,
      );
    const gated = await run('--fail-on-regression');
    expect(gated).toMatchObject({ code: 0, stderr: '' });
    expect(gated.stdout).toContain('Cases whose input changed, so they are not compared: b.');
    expect(gated.stdout).toContain('Gate passed.');
    const { evals } = JSON.parse((await run('--format=json')).stdout);
    expect(evals[0].cases).toEqual({
      compared: 2,
      uncounted: [],
      inputChanged: ['b'],
      onlyBase: [],
      onlyHead: [],
    });
  });

  it('exits 1 when every case that both runs have has another input, and says so', async () => {
    const line =
      '- reworded · m: gate failed: coverage; baseline coverage 0.0% is below 80.0%; no case is in both runs with the same input (input changed: x, y)';
    for (const flags of [[], ['--fail-on-regression']]) {
      const { code, stdout, stderr } = await cli(
        'compare',
        edited.base,
        edited.head,
        '--eval',
        'reworded',
        ...flags,
      );
      expect(code).toBe(1);
      expect(stdout).toContain('Nothing was compared');
      expect(stdout).toContain(line);
      const message =
        flags.length > 0
          ? `trialkit: gate failed in 1 eval: coverage:\n${line}\n`
          : `trialkit: nothing was compared: no eval has a completed run in both ${edited.base} and ${edited.head} with a case that passed or failed in both runs:\n${line}\n`;
      expect(stderr).toBe(message);
    }
  });

  it('exits 1 for a head run that stopped early, only with --fail-on-regression', async () => {
    const plain = await cli('compare', budgeted.base, budgeted.head);
    expect(plain.code).toBe(0);
    expect(plain.stdout).toContain(
      'Gate failed: coverage. baseline coverage 16.7% is below 80.0%; the head run stopped early (tokenBudget).',
    );
    const gated = await cli('compare', budgeted.base, budgeted.head, '--fail-on-regression');
    expect(gated).toMatchObject({ code: 1, stdout: plain.stdout });
    expect(gated.stderr).toContain(
      'trialkit: gate failed in 1 eval: coverage:\n- budgeted · m: coverage; baseline coverage 16.7% is below 80.0%; the head run stopped early (tokenBudget)\n',
    );
    // No option turns this reason off: a run that did not run everything is not a pass.
    const lenient = await cli(
      'compare',
      budgeted.base,
      budgeted.head,
      '--fail-on-regression',
      '--gate-flips',
      'none',
      '--no-gate-rate',
    );
    expect(lenient.code).toBe(1);
    // A stopped base is incomplete evidence, not a quality regression.
    const swapped = await cli('compare', budgeted.head, budgeted.base, '--fail-on-regression');
    expect(swapped.code).toBe(1);
    expect(swapped.stdout).toContain(
      'Gate failed: coverage. the base run stopped early (tokenBudget).',
    );
  });

  it('runs as the built bin, and exits 1 for a regression', () => {
    const bin = builtBin();
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [bin, 'compare', scenario.base, scenario.head, ...args], {
        encoding: 'utf8',
        timeout: 120_000,
      });
    const regression = run('--eval', 'classify', '--fail-on-regression');
    expect(regression.status).toBe(1);
    expect(regression.stdout).toContain(
      'Gate failed: quality regression, errors (infrastructure). ',
    );
    expect(run('--eval', 'stable', '--fail-on-regression').status).toBe(0);
    expect(run('--format', 'html').status).toBe(2);
  });
});

describe('trialkit compare: the regression rule', () => {
  /** Compares one eval of the `writeGate` scenario. */
  const compare = (evalName: string, ...flags: string[]) =>
    cli('compare', gate.base, gate.head, '--eval', evalName, ...flags);

  it('passes a case that flipped within the noise, and fails it with --gate-flips all', async () => {
    // `flaky`: one case of 20 fails in head. The trial pass rate goes from 60/60 to 58/60.
    const lenient = await compare('flaky', '--fail-on-regression');
    expect(lenient).toMatchObject({ code: 0, stderr: '' });
    expect(lenient.stdout).toContain('Gate passed.');
    expect(lenient.stdout).toMatch(
      /^f07\s+pass \(3\/3\)\s+fail \(1\/3\)\s+flipped, Fisher p above cutoff \(p = 0\.200\)$/m,
    );

    const strict = await compare('flaky', '--fail-on-regression', '--gate-flips', 'all');
    expect(strict.code).toBe(1);
    expect(strict.stdout).toContain(
      'Gate failed: quality regression. 1 case changed from pass to fail (f07).',
    );
    expect(strict.stdout).toMatch(
      /^f07\s+pass \(3\/3\)\s+fail \(1\/3\)\s+regression \(p = 0\.200\)$/m,
    );
    expect(strict.stderr).toBe(
      'trialkit: gate failed in 1 eval: quality regression:\n- flaky · m: quality regression; 1 case changed from pass to fail (f07)\n',
    );
  });

  it('fails a case that has a tag of --gate-flips, also when the option repeats', async () => {
    // `tagged`: the case that fails in head has the tag `regression`. Nothing else changed.
    const plain = await compare('tagged');
    expect(plain.code).toBe(0);
    const strict = await compare('tagged', '--fail-on-regression');
    expect(strict).toMatchObject({ code: 1, stdout: plain.stdout });
    expect(strict.stdout).toContain(
      'Gate failed: quality regression. 1 case tagged regression changed from pass to fail (t07).',
    );
    expect(strict.stderr).toBe(
      'trialkit: gate failed in 1 eval: quality regression:\n- tagged · m: quality regression; 1 case tagged regression changed from pass to fail (t07)\n',
    );

    const none = await compare('tagged', '--fail-on-regression', '--gate-flips', 'none');
    expect(none.code).toBe(0);
    expect(none.stdout).toMatch(
      /^t07\s+pass \(3\/3\)\s+fail \(1\/3\)\s+flipped, Fisher p above cutoff \(p = 0\.200\)$/m,
    );

    // A tag that no case has gates nothing, so the command warns, once for each such tag.
    const other = await compare('tagged', '--fail-on-regression', '--gate-flips', 'critical');
    expect(other.code).toBe(0);
    expect(other.stderr).toBe(
      'trialkit: warning: --gate-flips "critical": no case in the base or head results has this tag\n',
    );

    // The option can repeat, and each value is a comma-separated list, as with `--by`.
    const repeated = await compare(
      'tagged',
      '--fail-on-regression',
      '--gate-flips',
      'critical',
      '--gate-flips',
      'regression',
      '--gate-flips',
      'critical',
    );
    expect(repeated.code).toBe(1);
    expect(repeated.stdout).toContain(
      'Gate failed: quality regression. 1 case tagged critical or regression changed from pass to fail (t07).',
    );
    expect(repeated.stderr.match(/warning/g)).toHaveLength(1);
    const listed = await compare(
      'tagged',
      '--fail-on-regression',
      '--gate-flips',
      'critical,regression',
    );
    expect(listed).toMatchObject({ code: 1, stdout: repeated.stdout, stderr: repeated.stderr });
  });

  it('fails a fall of the trial pass rate, unless --no-gate-rate turns the rule off', async () => {
    // `drop`: four of 10 cases fail in head, and none has a tag. The rate goes from 30/30 to 18/30.
    const strict = await compare('drop', '--fail-on-regression');
    expect(strict.code).toBe(1);
    expect(strict.stdout).toMatch(
      /^Gate failed: quality regression. the paired case mean changed by -40\.0 pp \(95% CI /m,
    );
    // The per-case test is independent of the pooled rate gate.
    expect(strict.stdout).toMatch(
      /^d01\s+pass \(3\/3\)\s+fail \(0\/3\)\s+flipped, low Fisher p \(p = 0\.050\)$/m,
    );
    expect(strict.stderr).toMatch(
      /^trialkit: gate failed in 1 eval: quality regression:\n- drop · m: quality regression; the paired case mean changed by -40\.0 pp/,
    );

    const off = await compare('drop', '--fail-on-regression', '--no-gate-rate');
    expect(off.code).toBe(0);
    expect(off.stdout).toContain('Gate passed.');
    expect(off.stdout).toMatch(
      /^d01\s+pass \(3\/3\)\s+fail \(0\/3\)\s+flipped, low Fisher p \(p = 0\.050\)$/m,
    );
    // The rate table still shows the fall.
    expect(off.stdout).toMatch(
      /^All cases\s+100\.0% \(10 cases, 30 trials\)\s+60\.0% \(10 cases, 30 trials\)\s+-40\.0 pp /m,
    );

    const both = await compare(
      'drop',
      '--fail-on-regression',
      '--no-gate-rate',
      '--gate-flips',
      'all',
    );
    expect(both.code).toBe(1);
    expect(both.stderr).toContain(
      '- drop · m: quality regression; 4 cases changed from pass to fail (d01, d02, d03, d04)\n',
    );
  });

  it('fails a set check that changed from pass to fail, which no option turns off', async () => {
    // `checked`: one billing case fails in head, so the check `no billing failures` fails. The case
    // has no tag `regression`, and the rate is within the noise: only the check regressed.
    const strict = await compare('checked', '--fail-on-regression');
    expect(strict.code).toBe(1);
    expect(strict.stdout).toContain(
      'Gate failed: quality regression. 1 set check changed from pass to fail (no billing failures).',
    );
    expect(strict.stdout).toMatch(/^no billing failures\s+pass\s+fail\s+regression$/m);
    expect(strict.stdout).toMatch(
      /^c02\s+pass \(3\/3\)\s+fail \(0\/3\)\s+flipped, low Fisher p \(p = 0\.050\)$/m,
    );
    expect(strict.stdout).not.toMatch(/^overall\s/m);
    expect(strict.stderr).toBe(
      'trialkit: gate failed in 1 eval: quality regression:\n- checked · m: quality regression; 1 set check changed from pass to fail (no billing failures)\n',
    );

    const lenient = await compare(
      'checked',
      '--fail-on-regression',
      '--gate-flips',
      'none',
      '--no-gate-rate',
    );
    expect(lenient.code).toBe(1);
  });

  it('says in JSON which rule it used and which reasons apply', async () => {
    const rule = (...flags: string[]) => compare('checked', '--format=json', ...flags);
    const defaults = JSON.parse((await rule()).stdout);
    expect(defaults.gate).toEqual({
      flips: ['regression'],
      rate: true,
      minCoverage: 0.8,
      allowDatasetChange: false,
    });
    expect(defaults.failed).toBe(true);
    expect(defaults.evals[0].failure).toEqual({
      cases: [],
      errored: [],
      checks: ['no billing failures'],
      trialPassRate: false,
      stoppedEarly: false,
    });
    expect(defaults.evals[0].checkFlips).toMatchObject([
      {
        name: 'no billing failures',
        kind: 'regression',
        base: { outcome: 'pass' },
        head: { outcome: 'fail' },
      },
    ]);
    expect(defaults.evals[0].flips.map((flip: { kind: string }) => flip.kind)).toEqual(['flipped']);

    const custom = JSON.parse(
      (await rule('--gate-flips', 'billing', '--gate-flips', 'refund', '--no-gate-rate')).stdout,
    );
    expect(custom.gate).toEqual({
      flips: ['billing', 'refund'],
      rate: false,
      minCoverage: 0.8,
      allowDatasetChange: false,
    });
    // c02 has the tag `billing`, so it is a regression now, next to the set check.
    expect(custom.evals[0].failure).toMatchObject({
      cases: ['c02'],
      checks: ['no billing failures'],
    });
    expect(JSON.parse((await rule('--gate-flips', 'all')).stdout).gate.flips).toBe('all');
    expect(JSON.parse((await rule('--gate-flips=none')).stdout).gate.flips).toBe('none');
  });

  it('changes the verdict with the options, also without --fail-on-regression', async () => {
    const { code, stdout } = await compare('flaky', '--gate-flips', 'all');
    expect(code).toBe(0);
    expect(stdout).toContain(
      'Gate failed: quality regression. 1 case changed from pass to fail (f07).',
    );
  });

  it.each([
    [['--gate-flips', ''], '--gate-flips needs a tag, "all" or "none", got ""'],
    [['--gate-flips=  '], '--gate-flips needs a tag, "all" or "none", got "  "'],
    [
      ['--gate-flips', 'a', '--gate-flips', ''],
      '--gate-flips needs a tag, "all" or "none", got ""',
    ],
    [['--gate-flips', ' , '], '--gate-flips needs a tag, "all" or "none", got " , "'],
    [
      ['--gate-flips', 'all,billing'],
      '--gate-flips "all" cannot be combined with other values, got "all", "billing"',
    ],
    [
      ['--gate-flips', 'all', '--gate-flips', 'billing'],
      '--gate-flips "all" cannot be combined with other values, got "all", "billing"',
    ],
    [
      ['--gate-flips', 'billing', '--gate-flips', 'none'],
      '--gate-flips "none" cannot be combined with other values, got "billing", "none"',
    ],
    [['--gate-flips'], "Option '--gate-flips <value>' argument missing"],
    [['--no-gate-rate=false'], "Option '--no-gate-rate' does not take an argument"],
  ])('exits 2 for %j', async (flags, message) => {
    const { code, stderr } = await compare('flaky', ...flags);
    expect(code).toBe(2);
    expect(stderr).toContain(message);
    expect(stderr).toContain('trialkit --help');
  });

  it('takes a keyword that is listed twice, and trims a tag', async () => {
    expect((await compare('flaky', '--gate-flips', 'all', '--gate-flips', 'all')).code).toBe(0);
    const { code, stdout } = await compare('tagged', '--gate-flips', ' regression , critical ');
    expect(code).toBe(0);
    expect(stdout).toContain(
      'Gate failed: quality regression. 1 case tagged regression or critical changed',
    );
  });

  it('rejects the options of compare for report', async () => {
    for (const flags of [['--gate-flips', 'all'], ['--no-gate-rate']]) {
      const { code, stderr } = await cli('report', join(dir, 'history'), ...flags);
      expect(code).toBe(2);
      expect(stderr).toContain(`${flags[0]} is an option of compare, not of report`);
    }
  });
});

describe('trialkit --version', () => {
  const versionOfPackage = async (): Promise<string> => {
    const file = fileURLToPath(new URL('../package.json', import.meta.url));
    return JSON.parse(await readFile(file, 'utf8')).version;
  };

  it('prints the version of the package, and exits 0', async () => {
    const version = await versionOfPackage();
    expect(await cli('--version')).toEqual({ code: 0, stdout: `${version}\n`, stderr: '' });
    // Like --help, it works after a command and needs no path.
    expect(await cli('report', '--version')).toEqual({
      code: 0,
      stdout: `${version}\n`,
      stderr: '',
    });
    expect(USAGE).toContain('trialkit --version');
  });

  it('runs as the built bin', async () => {
    const bin = builtBin();
    const result = spawnSync(process.execPath, [bin, '--version'], {
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`${await versionOfPackage()}\n`);
  });
});

describe('trialkit compare: cases that ended in error', () => {
  /** Compares one eval of the `writeErrored` scenario. */
  const compare = (evalName: string, ...flags: string[]) =>
    cli('compare', errors.base, errors.head, '--eval', evalName, ...flags);

  it('fails the gate when every case ended in error, as after an outage', async () => {
    // `hole`: every trial of every case errors in head. No case has a tag or a set check.
    const plain = await compare('hole');
    expect(plain.code).toBe(1);
    expect(plain.stdout).toContain('4 cases ended in error in head (h01, h02, h03, h04)');
    expect(plain.stdout).toContain('no case passed or failed in both runs');
    expect(plain.stdout).not.toContain('No regression');
    const gated = await compare('hole', '--fail-on-regression');
    expect(gated).toMatchObject({ code: 1, stdout: plain.stdout });
    expect(gated.stderr).toContain(
      '- hole · m: gate failed: errors (infrastructure), coverage; 4 cases ended in error in head (h01, h02, h03, h04)',
    );
  });

  it('fails the gate for some cases that ended in error, when no rate changed', async () => {
    // `partial`: p03 and p07 error in head. The other eight cases pass in both runs.
    const { evals } = JSON.parse((await compare('partial', '--format=json')).stdout);
    expect(evals[0].failure).toEqual({
      cases: [],
      errored: ['p03', 'p07'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    expect(evals[0].rates.paired.change.difference).toBe(0);
    // No option turns this reason off.
    const lenient = await compare(
      'partial',
      '--fail-on-regression',
      '--gate-flips',
      'none',
      '--no-gate-rate',
    );
    expect(lenient.code).toBe(1);
    expect(lenient.stderr).toBe(
      'trialkit: gate failed in 1 eval: errors (infrastructure):\n- partial · m: errors (infrastructure); 2 cases ended in error in head (p03, p07)\n',
    );
  });

  it('fails the gate for the evals with an error, also when others compare', async () => {
    const all = await cli('compare', errors.base, errors.head, '--fail-on-regression');
    expect(all.code).toBe(1);
    expect(all.stderr).toContain('trialkit: gate failed in 2 evals:');
    expect(all.stderr).toContain(
      '- hole · m: gate failed: errors (infrastructure), coverage; 4 cases ended in error in head (h01, h02, h03, h04)',
    );
    expect(all.stderr).toContain(
      '- partial · m: errors (infrastructure); 2 cases ended in error in head (p03, p07)',
    );
    expect((await compare('healthy', '--fail-on-regression')).code).toBe(0);
    expect((await cli('compare', errors.base, errors.head)).code).toBe(0);
  });

  it('lists a series without a verdict in base as not compared, and exits 1 when nothing else was', async () => {
    // `repaired`: every trial errors in base, and every case passes in head.
    const line =
      '- repaired · m: no case passed or failed in both runs (in both runs: r01, r02, r03, r04)';
    for (const flags of [[], ['--fail-on-regression']]) {
      const { code, stdout, stderr } = await compare('repaired', ...flags);
      expect(code).toBe(1);
      expect(stdout).toContain('Nothing was compared');
      expect(stdout).toContain(line);
      expect(stderr).toBe(
        `trialkit: nothing was compared: no eval has a completed run in both ${errors.base} and ${errors.head} with a case that passed or failed in both runs:\n${line}\n`,
      );
    }
    // Next to evals that compare, it is listed and the command goes on.
    const all = await cli('compare', errors.base, errors.head);
    expect(all.stdout).toContain('Not compared');
    expect(all.stdout).toContain(line);
  });
});

describe('trialkit compare: runs that no label tells apart', () => {
  const compare = (...flags: string[]) => cli('compare', unlabeled.base, unlabeled.head, ...flags);

  it('fails instead of taking the latest run, and names the runs, the side and the label', async () => {
    // The first model of head fails every case, but the latest run of each side passes.
    for (const flags of [[], ['--fail-on-regression'], ['--format=json']]) {
      const { code, stdout, stderr } = await compare(...flags);
      expect(code).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain(
        'trialkit: cannot choose a run: a side has several completed runs of one eval, and no run has a value for the label model.',
      );
      expect(stderr).toContain('- base, eval "unlabeled": 3 completed runs: ');
      expect(stderr).toContain('- head, eval "unlabeled": 3 completed runs: ');
      for (const id of [...unlabeled.ids.base, ...unlabeled.ids.head]) expect(stderr).toContain(id);
      expect(stderr).toContain('--by');
    }
    // The labels of --by are the ones that the message names.
    expect((await compare('--by', 'model,env')).stderr).toContain(
      'no run has a value for the labels model, env.',
    );
  });

  it('compares the latest completed run of each side when --by= asks for it', async () => {
    const { code, stdout } = await compare('--by=', '--fail-on-regression');
    expect(code).toBe(0);
    expect(stdout).toContain('Gate passed.');
    expect(stdout).toContain(`- Head: run ${unlabeled.ids.head[2]}, `);
  });

  it('does not fail for the runs of one model, which a history has', async () => {
    // `classify` has two completed runs in base, and they have the label model.
    const { code, stdout } = await cli(
      'compare',
      scenario.base,
      scenario.head,
      '--eval',
      'classify',
    );
    expect(code).toBe(0);
    expect(stdout).toContain('the latest completed of 2 runs');
  });
});

describe('trialkit compare --allow-missing-base', () => {
  const NOTICE =
    'Nothing was compared, and --allow-missing-base lets the command exit with code 0.';

  it('does not waive head errors when the base does not exist, and still writes the comparison', async () => {
    const missing = join(dir, 'first-pull-request', 'history');
    const out = join(dir, 'first-pull-request', 'comparison.md');
    const { code, stdout, stderr } = await cli(
      'compare',
      missing,
      scenario.head,
      '--eval',
      'classify',
      '--allow-missing-base',
      '--fail-on-regression',
      '--format=markdown',
      `--out=${out}`,
    );
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain(
      `trialkit: notice: ${missing}: no such file or directory. Nothing was compared, and --allow-missing-base permits the missing base; the head must still satisfy the gate.\n`,
    );
    const text = await readFile(out, 'utf8');
    expect(text).toContain('Nothing was compared');
    expect(text).toContain(
      '- classify · openai:gpt-5.2: gate failed: errors (infrastructure); no run in base',
    );
    // Without the option, the same command exits 2.
    const strict = await cli('compare', missing, scenario.head);
    expect(strict.code).toBe(2);
    expect(strict.stderr).toContain(`${missing}: no such file or directory`);
  });

  it('exits 0 with a notice when the base has no run, in a directory or in a file', async () => {
    const empty = join(dir, 'base-without-runs');
    await mkdir(empty);
    const file = join(dir, 'base-without-runs.jsonl');
    await writeFile(file, '');
    for (const path of [empty, file]) {
      const { code, stdout, stderr } = await cli(
        'compare',
        path,
        scenario.head,
        '--eval',
        'classify',
        '--allow-missing-base',
        '--format=json',
      );
      expect(code).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        evals: [],
        failed: true,
        failureCategories: ['errors-infrastructure'],
      });
      expect(stderr).toContain(`trialkit: notice: no runs in ${path}. ${NOTICE}\n`);
      // Without the option, the same command exits 1.
      const strict = await cli('compare', path, scenario.head);
      expect(strict.code).toBe(1);
      expect(strict.stderr).toContain(`trialkit: no runs in ${path}\n`);
    }
  });

  it('exits 0 when the base has runs, but none of the eval', async () => {
    // `triage` is only in head, as the eval of a new pull request.
    const { code, stderr } = await cli(
      'compare',
      scenario.base,
      scenario.head,
      '--eval',
      'triage',
      '--allow-missing-base',
      '--fail-on-regression',
    );
    expect(code).toBe(0);
    expect(stderr).toContain(
      `trialkit: notice: no runs of eval "triage" in ${scenario.base}; the evals are: broken, classify, extract, stable, summarize. ${NOTICE}\n`,
    );
  });

  it('still exits 1 for a head without a completed run, and 2 for a head that does not exist', async () => {
    const empty = join(dir, 'head-without-runs');
    await mkdir(empty);
    const noRuns = await cli('compare', scenario.base, empty, '--allow-missing-base');
    expect(noRuns.code).toBe(1);
    expect(noRuns.stdout).toContain('no run in head');
    expect(noRuns.stderr).toContain('nothing was compared');
    // Both sides lack runs: the head decides.
    const both = await cli('compare', join(dir, 'nowhere'), empty, '--allow-missing-base');
    expect(both).toMatchObject({ code: 1, stdout: '' });
    expect(both.stderr).toBe(`trialkit: no runs in ${empty}\n`);
    const missing = join(dir, 'head-nowhere');
    const nowhere = await cli('compare', scenario.base, missing, '--allow-missing-base');
    expect(nowhere.code).toBe(2);
    expect(nowhere.stderr).toContain(`${missing}: no such file or directory`);
    // The head has runs, but a typo in --eval leaves it with none of the eval.
    const typo = await cli(
      'compare',
      scenario.base,
      scenario.head,
      '--eval',
      'nope',
      '--allow-missing-base',
    );
    expect(typo.code).toBe(1);
    expect(typo.stderr).toContain(`no runs of eval "nope" in ${scenario.head}; the evals are: `);
    expect(typo.stderr).not.toContain(`in ${scenario.base}`);
  });

  it('still exits 1 for a base whose runs did not complete', async () => {
    const cutOff = join(dir, 'base-cut-off');
    await withClock(() =>
      recordCutOff(cutOff, {
        time: '2026-10-03T10:00:00.000Z',
        labels: {},
        script: { s1: ['pass', 'pass', 'pass'], s2: ['pass', 'pass', 'pass'] },
        evalName: 'stable',
      }),
    );
    const { code, stderr } = await cli('compare', cutOff, scenario.head, '--allow-missing-base');
    expect(code).toBe(1);
    expect(stderr).toContain(`trialkit: no completed run in ${cutOff}\n`);
    expect(stderr).not.toContain('notice');
  });

  it('changes nothing when the base has runs', async () => {
    const regressed = await cli(
      'compare',
      scenario.base,
      scenario.head,
      '--allow-missing-base',
      '--fail-on-regression',
    );
    expect(regressed.code).toBe(1);
    expect(regressed.stderr).toContain('trialkit: gate failed in 4 evals:');
    expect(regressed.stderr).not.toContain('notice');
    // Nothing compared, with a base that has runs: still exit 1.
    const same = await cli('compare', renamed.base, renamed.head, '--allow-missing-base');
    expect(same.code).toBe(1);
    expect(same.stderr).toContain('trialkit: nothing was compared');
  });

  it('is an option of compare, not of report', async () => {
    const { code, stderr } = await cli('report', join(dir, 'history'), '--allow-missing-base');
    expect(code).toBe(2);
    expect(stderr).toContain('--allow-missing-base is an option of compare, not of report');
  });
});
