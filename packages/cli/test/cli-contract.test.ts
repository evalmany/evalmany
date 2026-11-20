import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { parse } from '../src/commands/args.js';
import { signedPoints } from '../src/format.js';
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

  it.each(['text', 'markdown', 'json'])(
    'keeps the rate gate and displays an unavailable detectable fall in %s',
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
        expect(code).toBe(disableRate ? 0 : 1);
        expect(stderr.includes('trialkit: regression')).toBe(!disableRate);
        if (format === 'json') {
          const comparison = JSON.parse(stdout);
          expect(comparison.regressed).toBe(!disableRate);
          expect(comparison.evals[0].rates.trials).toMatchObject({
            detectableFall: null,
            detectableFallReason: 'too many trials to compute',
          });
        } else {
          expect(stdout).toContain('Detectable fall not computed: too many trials to compute.');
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
