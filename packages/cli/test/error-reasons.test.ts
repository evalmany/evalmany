import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareRuns, readHistory, renderComparison } from '../src/index.js';
import { cli, useFixtures } from './helpers.js';
import { COMPLETED_SUMMARY } from './history.js';

interface ErrorRow {
  name: string;
  errorClass?: 'infrastructure' | 'misuse';
  message?: string;
  expectedMessage: string;
  category: string;
  tagged?: boolean;
}
const rows = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/error-reasons.json', import.meta.url), 'utf8'),
) as { cases: ErrorRow[] };
for (const row of rows.cases) {
  for (const [token, path] of [
    ['{unc-path}', String.raw`\\server\private\cases.json`],
    ['{windows-spaces-path}', String.raw`C:\Users\Jane Doe\secret.txt`],
    ['{posix-spaces-path}', '/home/Jane Doe/secret.txt'],
    ['{file-url}', 'file:///C:/Users/Jane%20Doe/secret.txt'],
    ['{adjacent-windows-path}', String.raw`C:\a b\c`],
  ] as const) {
    if (row.message !== undefined) row.message = row.message.replaceAll(token, path);
  }
}
let dir: string;
useFixtures('trialkit-error-reasons-', async (made) => {
  dir = made;
});

function trialFields(row: ErrorRow): Record<string, unknown> {
  return {
    ...(row.errorClass === undefined ? {} : { errorClass: row.errorClass }),
    ...(row.message === undefined ? {} : { error: { name: 'Error', message: row.message } }),
  };
}

function caseIds(side: 'base' | 'head', mode: string): string[] {
  if (mode === 'all-error') return ['problem'];
  if (mode === 'added' && side === 'base') return ['control'];
  return ['control', 'problem'];
}

function caseEvents(
  common: Record<string, unknown>,
  row: ErrorRow,
  caseId: string,
  side: 'base' | 'head',
  kind: 'case' | 'check',
  mode: string,
): Record<string, unknown>[] {
  const errored =
    kind === 'case' && caseId === 'problem' && (side === 'head' || mode === 'repeated');
  const outcome = errored ? 'error' : 'pass';
  const tags = kind === 'case' && row.tagged && caseId === 'problem' ? ['regression'] : [];
  const changed = mode === 'changed-input' && side === 'head' && caseId === 'problem';
  return [
    { ...common, type: 'CaseStarted', caseId, tags },
    { ...common, type: 'TrialStarted', caseId, trial: 1 },
    {
      ...common,
      type: 'TrialCompleted',
      caseId,
      trial: 1,
      outcome,
      scores: [],
      durationMs: 0,
      ...(errored ? trialFields(row) : {}),
    },
    {
      ...common,
      type: 'CaseCompleted',
      caseId,
      outcome,
      passes: errored ? 0 : 3,
      failures: 0,
      errors: errored ? 1 : 0,
      inputHash: `sha256:${(changed ? 'b' : 'a').repeat(64)}`,
    },
  ];
}

function checkEvents(
  common: Record<string, unknown>,
  row: ErrorRow,
  side: 'base' | 'head',
  kind: 'case' | 'check',
  mode: string,
): Record<string, unknown>[] {
  if (kind !== 'check') return [];
  if (mode === 'added' && side === 'base') return [];
  const errored = side === 'head' || mode === 'repeated';
  return [
    {
      ...common,
      type: 'CheckCompleted',
      name: 'quality',
      outcome: errored ? 'error' : 'pass',
      ...(errored && row.errorClass !== undefined ? { errorClass: row.errorClass } : {}),
      ...(errored && row.message !== undefined ? { reason: row.message } : {}),
    },
  ];
}

async function history(
  row: ErrorRow,
  side: 'base' | 'head',
  kind: 'case' | 'check',
  mode = 'paired',
) {
  const runId = `${row.name}-${kind}-${mode}-${side}`;
  const common = { schemaVersion: 1, runId, time: '2026-11-01T10:00:00.000Z' };
  const ids = caseIds(side, mode);
  const records: Record<string, unknown>[] = [
    {
      ...common,
      type: 'RunStarted',
      evalName: row.name,
      labels: {},
      dataset: {
        id: 'cases',
        hash: `sha256:${'a'.repeat(64)}`,
        size: mode === 'all-error' ? 1 : 2,
      },
      policy: { trials: 3, verdict: 'all', earlyStop: false, errorRetries: 0 },
      library: { name: '@trialkit/core', version: '0.1.0' },
    },
  ];
  for (const caseId of ids) records.push(...caseEvents(common, row, caseId, side, kind, mode));
  records.push(...checkEvents(common, row, side, kind, mode));
  records.push({ ...common, type: 'RunCompleted', summary: COMPLETED_SUMMARY });
  const file = join(dir, `${runId}.jsonl`);
  await writeFile(file, `${records.map((event) => JSON.stringify(event)).join('\n')}\n`);
  return file;
}

async function compare(row: ErrorRow, kind: 'case' | 'check', mode = 'paired') {
  const base = await history(row, 'base', kind, mode);
  const head = await history(row, 'head', kind, mode);
  const before = await readHistory([base]);
  const after = await readHistory([head]);
  expect(before.warnings).toEqual([]);
  expect(after.warnings).toEqual([]);
  return {
    base,
    head,
    model: compareRuns(before.runs, after.runs, { minCoverage: 0.5, gateRate: false }),
  };
}

describe('compare gate reasons', () => {
  for (const kind of ['case', 'check'] as const) {
    it.each(rows.cases)(
      `shows the recorded ${kind} error class and bounded message: $name`,
      async (row) => {
        const { model, base, head } = await compare(row, kind);
        expect(model.failed).toBe(true);
        expect(model.failureCategories).toEqual([row.category]);
        const series = model.evals[0];
        expect(series?.failureCategories).toEqual([row.category]);
        expect(series?.errors).toEqual([
          {
            kind,
            name: kind === 'case' ? 'problem' : 'quality',
            errorClass: row.errorClass ?? 'unclassified',
            message: row.expectedMessage,
          },
        ]);
        expect(series?.failure?.cases).toEqual([]);
        expect(series?.failure?.checks).toEqual([]);
        for (const format of ['text', 'markdown'] as const) {
          const output = renderComparison(model, format);
          expect(output).toContain(`errors (${row.errorClass ?? 'unclassified'})`);
          expect(output).not.toMatch(/\bregression\b/i);
          expect(output).not.toContain('private');
          expect(output).not.toContain('stack');
          expect(output).not.toContain('(1 cases,');
          if (row.name === 'markdown' && format === 'markdown')
            expect(output).toContain(
              '\\<unavailable\\> \\| \\*\\*retry\\*\\* \\[link\\] \\& \\`code\\`',
            );
        }
        const json = await cli(
          'compare',
          base,
          head,
          '--format',
          'json',
          '--fail-on-regression',
          '--min-coverage',
          '0.5',
          '--no-gate-rate',
        );
        expect(json.code, json.stderr).toBe(1);
        const parsed = JSON.parse(json.stdout);
        expect(parsed.failureCategories).toEqual([row.category]);
        expect(parsed.evals[0].errors).toEqual(series?.errors);
        expect(json.stderr).toContain(`errors (${row.errorClass ?? 'unclassified'})`);
        expect(json.stderr).not.toMatch(/\bregression\b/i);
      },
    );
  }

  it.each(['added', 'changed-input', 'repeated', 'all-error'])(
    'does not hide case errors when %s',
    async (mode) => {
      const row = rows.cases[0] as ErrorRow;
      const { model } = await compare(row, 'case', mode);
      expect(model.failureCategories).toEqual(
        mode === 'all-error' ? ['errors-infrastructure', 'coverage'] : ['errors-infrastructure'],
      );
      const output = renderComparison(model, 'markdown');
      expect(output).toContain('infrastructure: HTTP 503');
      expect(output).not.toMatch(/\bregression\b/i);
    },
  );

  it.each(['added', 'repeated'])('does not hide check errors when %s', async (mode) => {
    const { model } = await compare(rows.cases[2] as ErrorRow, 'check', mode);
    expect(model.failureCategories).toEqual(['errors-misuse']);
  });

  it('keeps only the paired rate table in Markdown and keeps counts together', async () => {
    const { model } = await compare(rows.cases[0] as ErrorRow, 'case');
    const markdown = renderComparison(model, 'markdown');
    expect(markdown).toContain('Paired mean case trial pass rate');
    expect(markdown).toContain('(1 case, 3 trials)');
    expect(markdown).not.toContain('Descriptive pooled');
    expect(renderComparison(model, 'text')).toContain('Descriptive pooled');
    expect(model.evals[0]?.rates.cases.base).not.toBeNull();
    expect(model.evals[0]?.rates.trials.base).not.toBeNull();
  });
});
