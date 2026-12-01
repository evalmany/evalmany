import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { parse } from '../src/commands/args.js';
import { signedPoints } from '../src/format.js';
import { compareRuns, readHistory } from '../src/index.js';
import { type Align, escapeMarkdown, writeText } from '../src/render/document.js';
import { compareNames } from '../src/util.js';

const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const names = JSON.parse(readFileSync(new URL('name-order.json', root), 'utf8')) as Record<
  string,
  string[]
>;
const formats = JSON.parse(readFileSync(new URL('format-rules.json', root), 'utf8')) as {
  fixed: { number: string; digits: number; text: string }[];
  markdown: { input: string; text: string }[];
  tables: { header: string[]; align: Align[]; rows: string[][]; text: string }[];
};
const cases = JSON.parse(readFileSync(new URL('cases.json', root), 'utf8')) as {
  name: string;
  args: string[];
  exitCode: number;
  stderr: string[];
  expected: string;
}[];
const configSelection = JSON.parse(
  readFileSync(new URL('config-selection.json', root), 'utf8'),
) as {
  hashes: string[];
  cases: { name: string; hashes: number[]; selectors: string[]; latest: number | null }[];
};

describe('shared CLI fixtures', () => {
  it.each(cases)('$name', async (row) => {
    const previous = process.cwd();
    let stdout = '';
    let stderr = '';
    try {
      process.chdir(fileURLToPath(root));
      const code = await main(row.args, {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      });
      expect(code).toBe(row.exitCode);
      expect(Buffer.from(stderr).toString('utf8')).toBe(
        row.stderr.map((line) => `${line}\n`).join(''),
      );
      expect(Buffer.from(stdout).toString('utf8')).toBe(
        readFileSync(new URL(row.expected, root), 'utf8'),
      );
    } finally {
      process.chdir(previous);
    }
  });

  it.each([
    ['default', false],
    ['all', false],
    ['none', true],
    ['regression', false],
    ['other', true],
  ] as const)('shows the flip note only outside gate coverage: %s', async (flips, showNote) => {
    for (const format of ['text', 'markdown']) {
      let stdout = '';
      let stderr = '';
      const code = await main(
        [
          'compare',
          fileURLToPath(new URL('histories/flip-notes/base.jsonl', root)),
          fileURLToPath(new URL('histories/flip-notes/head.jsonl', root)),
          ...(flips === 'default' ? [] : [`--gate-flips=${flips}`]),
          '--format',
          format,
          '--fail-on-regression',
        ],
        {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
        },
      );
      expect(code, stderr).toBe(showNote ? 0 : 1);
      expect(
        stdout.includes('A flip that no --gate-flips tag covers does not fail the gate.'),
      ).toBe(showNote);
      expect(stdout).not.toContain('An untagged flipped case');
    }
  });

  it.each([false, true])(
    'fails an incomplete base beside a comparison, allow missing: %s',
    async (allow) => {
      const basePath = fileURLToPath(new URL('histories/gate/incomplete-base.jsonl', root));
      const headPath = fileURLToPath(new URL('histories/gate/head-configured.jsonl', root));
      const base = await readHistory([basePath]);
      const head = await readHistory([headPath]);
      const result = compareRuns(base.runs, head.runs);
      expect(result.evals.map(({ name }) => name)).toEqual(['A']);
      expect(result.notCompared).toMatchObject([
        { name: 'B', base: 'incomplete', head: 'completed', failureCategories: ['coverage'] },
      ]);
      expect(result.failed).toBe(true);
      let stdout = '';
      let stderr = '';
      const code = await main(
        [
          'compare',
          basePath,
          headPath,
          '--format',
          'json',
          '--fail-on-regression',
          '--no-gate-rate',
          '--allow-dataset-change',
          ...(allow ? ['--allow-missing-base'] : []),
        ],
        {
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
        },
      );
      expect(code, stderr).toBe(1);
      expect(JSON.parse(stdout).notCompared[0].failureCategories).toEqual(['coverage']);
    },
  );

  it('selects head configs inside the public API without allowing hidden removals', async () => {
    const [base, head] = await Promise.all([
      readHistory([fileURLToPath(new URL('histories/gate/base.jsonl', root))]),
      readHistory([fileURLToPath(new URL('histories/gate/head-configured.jsonl', root))]),
    ]);
    for (const selector of ['cohort=selected', 'cohort="selected"']) {
      for (const completed of [true, false]) {
        const runs = head.runs.map((run) => (run.evalName === 'B' ? { ...run, completed } : run));
        const result = compareRuns(base.runs, runs, {
          headConfig: [selector],
          allowRemoved: ['B'],
        });
        expect(result.evals.map(({ name }) => name)).toEqual(['A']);
        expect(result.notCompared).toMatchObject([{ name: 'B', base: 'completed', head: 'none' }]);
        expect(result.notCompared[0]?.allowedRemoval).toBeUndefined();
        expect(result.failed).toBe(true);
      }
    }
    expect(compareRuns(base.runs, head.runs)).toEqual(compareRuns(base.runs, head.runs, {}));
    const unfiltered = compareRuns(base.runs, head.runs, { allowRemoved: ['B'] });
    expect(unfiltered.evals.map(({ name }) => name)).toEqual(['A', 'B']);
    expect(unfiltered.notCompared).toEqual([]);
  });

  it('keeps genuine removals available without a redundant history argument', async () => {
    const [base, head] = await Promise.all([
      readHistory([fileURLToPath(new URL('histories/gate/base.jsonl', root))]),
      readHistory([fileURLToPath(new URL('histories/gate/head.jsonl', root))]),
    ]);
    expect(compareRuns(base.runs, head.runs).failed).toBe(true);
    const removed = compareRuns(base.runs, head.runs, { allowRemoved: ['B'] });
    expect(removed.notCompared[0]?.allowedRemoval).toBe(true);
    expect(removed.notCompared[0]?.coverage.accepted).toBe(true);
    expect(removed.failed).toBe(false);
  });

  it('selects base configs within the comparison too', async () => {
    const [base, head] = await Promise.all([
      readHistory([fileURLToPath(new URL('histories/gate/base.jsonl', root))]),
      readHistory([fileURLToPath(new URL('histories/gate/head-configured.jsonl', root))]),
    ]);
    const configuredBase = base.runs.map((run) => ({
      ...run,
      config: { cohort: run.evalName === 'A' ? 'selected' : 'hidden' },
    }));
    const result = compareRuns(configuredBase, head.runs, {
      baseConfig: ['cohort=selected'],
      headConfig: ['cohort=selected'],
      allowRemoved: ['B'],
    });
    expect(result.evals.map(({ name }) => name)).toEqual(['A']);
    expect(result.notCompared).toEqual([]);
    expect(result.failed).toBe(false);
  });

  it.each(['baseConfig', 'headConfig'] as const)('validates %s selectors', (option) => {
    expect(() => compareRuns([], [], { [option]: ['invalid'] })).toThrow(
      new RegExp(`${option}.*invalid`),
    );
  });

  describe.each(['baseConfig', 'headConfig'] as const)('%s hash selection', (option) => {
    it.each(configSelection.cases)('$name', async (row) => {
      const [base, head] = await Promise.all([
        readHistory([fileURLToPath(new URL('histories/gate/base.jsonl', root))]),
        readHistory([fileURLToPath(new URL('histories/gate/head-configured.jsonl', root))]),
      ]);
      const baseRun = base.runs[0];
      const headRun = head.runs[0];
      if (baseRun === undefined || headRun === undefined) throw new Error('missing fixture run');
      const side = option === 'baseConfig' ? 'base' : 'head';
      const source = side === 'base' ? baseRun : headRun;
      const runs = row.hashes.map((hash, index) => ({
        ...source,
        runId: `${side}-${index}`,
        configHash: configSelection.hashes[hash] as string,
        config: { cohort: hash === 0 ? 'selected' : 'hidden' },
      }));
      const compare = () =>
        compareRuns(side === 'base' ? runs : [baseRun], side === 'head' ? runs : [headRun], {
          by: [],
          [option]: row.selectors,
        });
      if (row.latest === null) {
        expect(compare).toThrow(new RegExp(`${option} sha256:ab matches 2 configs`));
      } else {
        expect(compare().evals[0]?.[side].runId).toBe(`${side}-${row.latest}`);
      }
    });
  });

  it('cannot distinguish caller-discarded runs from real removals', async () => {
    const [base, head] = await Promise.all([
      readHistory([fileURLToPath(new URL('histories/gate/base.jsonl', root))]),
      readHistory([fileURLToPath(new URL('histories/gate/head-configured.jsonl', root))]),
    ]);
    const discarded = head.runs.filter((run) => run.evalName !== 'B');
    expect(compareRuns(base.runs, discarded, { allowRemoved: ['B'] }).failed).toBe(false);
    expect(() =>
      // @ts-expect-error The old selected-head plus fourth-history API is no longer supported.
      compareRuns(base.runs, discarded, { allowRemoved: ['B'] }, head.runs),
    ).toThrow(/complete histories.*headConfig/);
  });

  it.each(['text', 'markdown'] as const)(
    'shows run and outcome evidence without rates for uncomparable cases in %s',
    async (format) => {
      for (const [base, head] of [
        ['base.jsonl', 'skipped.jsonl'],
        ['base-no-verdicts.jsonl', 'head-configured.jsonl'],
      ]) {
        let stdout = '';
        const code = await main(
          [
            'compare',
            fileURLToPath(new URL(`histories/gate/${base}`, root)),
            fileURLToPath(new URL(`histories/gate/${head}`, root)),
            '--eval',
            'B',
            '--fail-on-regression',
            '--format',
            format,
          ],
          {
            stdout: (text) => {
              stdout += text;
            },
            stderr: () => {},
          },
        );
        expect(code).toBe(1);
        expect(stdout).toContain('Base: run b-base');
        expect(stdout).toContain('Head: run b-head');
        expect(stdout).toContain('case changed outcome');
        expect(stdout).toContain('pass (1/1)');
        expect(stdout).toContain('skip');
        expect(stdout).not.toContain('Trial pass rate (passed / counted trials)');
      }
    },
  );

  it.each(['text', 'markdown', 'json'])(
    'does not mistake millions of trials of one case for independent cases in %s',
    async (format) => {
      for (const disableRate of [false, true]) {
        let stdout = '';
        let stderr = '';
        const code = await main(
          [
            'compare',
            fileURLToPath(new URL('histories/detectable-fall/base.jsonl', root)),
            fileURLToPath(new URL('histories/detectable-fall/head.jsonl', root)),
            '--format',
            format,
            '--fail-on-regression',
            ...(disableRate ? ['--no-gate-rate'] : []),
          ],
          {
            stdout: (text) => {
              stdout += text;
            },
            stderr: (text) => {
              stderr += text;
            },
          },
        );
        expect(code).toBe(0);
        expect(stderr).toBe('');
        if (format === 'json') {
          const comparison = JSON.parse(stdout);
          expect(comparison.failed).toBe(false);
          expect(comparison.evals[0].rates.paired).toMatchObject({
            cases: 1,
            change: { low: -1, high: 1 },
          });
        } else {
          expect(stdout).toContain('1 case, 10000000 trials');
          expect(stdout).toContain('Gate passed.');
        }
      }
    },
  );

  it.each([
    { command: 'report', format: 'markdown' },
    { command: 'report', format: 'json' },
    { command: 'compare', format: 'text' },
    { command: 'compare', format: 'markdown' },
    { command: 'compare', format: 'json' },
  ])('encodes unpaired surrogates in $command $format', async ({ command, format }) => {
    const base = fileURLToPath(new URL('histories/surrogate/base.jsonl', root));
    const head = fileURLToPath(new URL('histories/surrogate/head.jsonl', root));
    let stdout = '';
    let stderr = '';
    const code = await main(
      [
        command,
        ...(command === 'report' ? [head] : [base, head]),
        '--format',
        format,
        ...(command === 'compare' ? ['--fail-on-regression'] : []),
      ],
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
    );
    expect(code).toBe(command === 'report' ? 0 : 1);
    const output = Buffer.from(stdout).toString('utf8');
    expect(output).toContain(format === 'json' ? String.raw`lone\ud800-pair😀` : 'lone�-pair😀');
    if (command === 'compare')
      expect(Buffer.from(stderr).toString('utf8')).toContain('lone�-pair😀');
  });
});

describe('shared CLI output rules', () => {
  it.each(Object.entries(names))('sorts %s names without a locale', (_name, expected) => {
    expect([...expected].reverse().sort(compareNames)).toEqual(expected);
    for (const [index, first] of expected.entries()) {
      expect(compareNames(first, first)).toBe(0);
      for (const second of expected.slice(index + 1)) {
        expect(compareNames(first, second)).toBeLessThan(0);
        expect(compareNames(second, first)).toBeGreaterThan(0);
      }
    }
  });

  it.each(formats.fixed)('uses toFixed($digits) for $number', ({ number, digits, text }) => {
    expect(Number(number).toFixed(digits)).toBe(text);
  });

  it('rounds percentage points after multiplication and suppresses negative zero', () => {
    expect(signedPoints(0.0125)).toBe('+1.3');
    expect(signedPoints(-0.0125)).toBe('-1.3');
    expect(signedPoints(-0.000001)).toBe('0.0');
  });

  it.each(formats.markdown)('uses ECMAScript whitespace in Markdown: $input', ({ input, text }) => {
    expect(escapeMarkdown(input)).toBe(text);
  });

  it.each(formats.tables)('pads text columns in UTF-16 units', ({ header, align, rows, text }) => {
    expect(writeText([{ type: 'table', header, align, rows }])).toBe(text);
  });

  it('interprets a zone-less since as local time and a date as UTC', () => {
    const original = process.env['TZ'];
    process.env['TZ'] = 'America/New_York';
    try {
      const local = parse(['report', 'history', '--since', '2026-07-01T12:00']);
      const date = parse(['report', 'history', '--since', '2026-07-01']);
      const zoned = parse(['report', 'history', '--since', '2026-07-01T12:00+02:00']);
      if (typeof local === 'string' || local.command !== 'report')
        throw new Error('expected report');
      if (typeof date === 'string' || date.command !== 'report') throw new Error('expected report');
      if (typeof zoned === 'string' || zoned.command !== 'report')
        throw new Error('expected report');
      expect(local.options.since?.toISOString()).toBe('2026-07-01T16:00:00.000Z');
      expect(date.options.since?.toISOString()).toBe('2026-07-01T00:00:00.000Z');
      expect(zoned.options.since?.toISOString()).toBe('2026-07-01T10:00:00.000Z');
    } finally {
      if (original === undefined) delete process.env['TZ'];
      else process.env['TZ'] = original;
    }
  });
});
