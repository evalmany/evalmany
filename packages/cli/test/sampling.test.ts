import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { main } from '../src/cli.js';
import {
  compareRuns,
  type HistoryRun,
  readComparisonHistory,
  readHistory,
  renderComparison,
} from '../src/index.js';

interface Rule {
  cases: number;
  seed: string;
  ids: string[];
}
interface Fixture {
  name: string;
  baseSample?: Rule;
  headSample?: Rule;
  baseIds?: string[];
  headIds?: string[];
  baseSkip?: string[];
  headSkip?: string[];
  headTags?: Record<string, string[]>;
  removed?: string[];
  headFail?: string[];
  headError?: string;
  headInputChanged?: string;
  baseMetrics?: Record<string, number>;
  headMetrics?: Record<string, number>;
  metrics?: Record<string, { base: number; head: number; change: number }>;
  guide?: boolean;
  otherSeries?: boolean;
  absentBase?: boolean;
  datasetSize?: number;
  newestDatasetSize?: boolean;
  baseline?: number;
  compared?: number;
  coverageChanges?: { added: number; removed: number };
  checkWithoutSample?: boolean;
  failed?: boolean;
  error?: string;
}
const { dataset, cases, duplicateCases, invalidNewest, invalidResults } = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/sampling.json', import.meta.url), 'utf8'),
) as {
  dataset: { id: string; tags: string[] }[];
  cases: Fixture[];
  duplicateCases: (Fixture & { duplicateSide: Side })[];
  invalidNewest: { name: string; datasetSize: boolean; sample: object }[];
  invalidResults: (Fixture & { repeatCase?: string; message: string })[];
};

type Side = 'base' | 'head';

function history(row: Fixture, side: Side, metadata?: object, newest = false): string {
  const isBase = side === 'base';
  const rule = isBase ? row.baseSample : row.headSample;
  const ids = (isBase ? row.baseIds : row.headIds) ?? rule?.ids;
  const time = isBase ? '2026-01-01T00:00:00Z' : `2026-01-0${newest ? 3 : 2}T00:00:00Z`;
  const total = row.datasetSize ?? dataset.length;
  const sample = metadata ?? (rule && { ...rule, total });
  const events: object[] = [
    {
      library: { name: 'trialkit-fixture', version: '1' },
      type: 'RunStarted',
      evalName: 'sample',
      dataset: {
        id: 'sample',
        hash: row.datasetSize === undefined ? 'same' : side,
        size: newest ? (row.newestDatasetSize ?? total) : total,
      },
      policy: { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 },
      labels: {},
      ...(sample && { sample }),
    },
  ];
  events.push(...fixtureCases(row, side, ids, rule !== undefined));
  events.push({
    type: 'RunCompleted',
    summary: { ok: isBase || (row.headFail === undefined && row.headError === undefined) },
  });
  return events
    .map((event) =>
      JSON.stringify({ ...event, runId: newest ? `${side}-newest` : side, time, schemaVersion: 1 }),
    )
    .join('\n');
}

function fixtureCases(
  row: Fixture,
  side: Side,
  ids: readonly string[] | undefined,
  sampled: boolean,
) {
  const isBase = side === 'base';
  const outcomes = new Map(
    (isBase ? row.baseSkip : row.headFail)?.map((id) => [id, isBase ? 'skip' : 'fail']),
  );
  for (const id of isBase ? [] : (row.headSkip ?? [])) outcomes.set(id, 'skip');
  if (!isBase && row.headError) outcomes.set(row.headError, 'error');
  const metrics = isBase ? row.baseMetrics : row.headMetrics;
  return dataset.flatMap((entry) => {
    if (ids && !ids.includes(entry.id)) return [];
    return caseEvents(
      { ...entry, tags: (!isBase && row.headTags?.[entry.id]) || entry.tags },
      outcomes.get(entry.id) ?? 'pass',
      !isBase && row.headInputChanged === entry.id ? 'changed' : 'same',
      sampled,
      metrics?.[entry.id],
    );
  });
}

function caseEvents(
  { id: caseId, tags }: (typeof dataset)[number],
  outcome: string,
  inputHash: string,
  sampled: boolean,
  metric?: number,
): object[] {
  const completed = {
    type: 'CaseCompleted',
    caseId,
    outcome,
    passes: Number(outcome === 'pass'),
    failures: Number(outcome === 'fail'),
    errors: Number(outcome === 'error'),
    inputHash,
  };
  if (outcome === 'skip') return [{ ...completed, ...(sampled && tags.length > 0 && { tags }) }];
  return [
    { type: 'CaseStarted', caseId, tags },
    ...(metric === undefined
      ? []
      : [
          {
            type: 'TrialCompleted',
            caseId,
            trial: 1,
            outcome: 'pass',
            durationMs: 1,
            scores: [],
            metrics: { m: metric },
          },
        ]),
    completed,
  ];
}

function guideArgs(base: string, head: string): string[] {
  const guide = readFileSync(new URL('../../../docs/guide.md', import.meta.url), 'utf8');
  const section = guide.split('### Sample cases on pull requests\n')[1]?.split('\n### ')[0];
  const command = /^npx trialkit compare main-results pr-results (.+)$/m.exec(section ?? '')?.[1];
  expect(command, 'the sampling guide must include the PR gate command').toBeDefined();
  return ['compare', base, head, ...(command ?? '').split(' '), '--format', 'json'];
}

function withSecondSeries(text: string, side: Side): string {
  return `${text}\n${history({ name: 'other' }, side)
    .split('\n')
    .map((line) => {
      const event = JSON.parse(line);
      return JSON.stringify({ ...event, evalName: 'other', runId: `${side}-other` });
    })
    .join('\n')}`;
}

async function compare(
  row: Fixture,
  format: 'json' | 'text' | 'markdown' = 'json',
  metadata?: object,
) {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-sampling-'));
  const base = join(folder, 'base.jsonl');
  const head = join(folder, 'head.jsonl');
  let stdout = '';
  let stderr = '';
  try {
    const before = history(row, 'base');
    const after = history(row, 'head');
    await writeFile(
      base,
      row.otherSeries ? withSecondSeries(row.absentBase ? '' : before, 'base') : before,
    );
    let headText = after;
    if (metadata) headText += `\n${history(row, 'head', metadata, true)}`;
    else if (row.otherSeries) headText = withSecondSeries(after, 'head');
    await writeFile(head, headText);
    const args = row.guide
      ? guideArgs(base, head)
      : ['compare', base, head, '--format', format, '--fail-on-regression'];
    const code = await main(args, {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    return { code, stdout, stderr };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

it.each(cases)('$name', async (row) => {
  const { code, stdout, stderr } = await compare(row);
  if (row.error) {
    expect(code, stderr).toBe(2);
    expect(stderr).toContain(row.error);
    expect(stdout).toBe('');
    return;
  }
  expect(code, stderr).toBe(row.failed ? 1 : 0);
  const result = JSON.parse(stdout);
  expect(result.failed).toBe(row.failed);
  const series = [...result.evals, ...result.notCompared].find(
    ({ name }: { name: string }) => name === 'sample',
  );
  expect(series?.coverage).toMatchObject({
    baseline: row.baseline,
    compared: row.compared,
    ...row.coverageChanges,
  });
  if (row.checkWithoutSample && row.baseSample) {
    const { baseSample: _, ...full } = row;
    const control = await compare(full);
    expect(control.code).toBe(code);
    expect(JSON.parse(control.stdout).coverage).toEqual(result.coverage);
  }
  if (row.metrics) expect(series.metrics).toEqual(row.metrics);
  if (row.guide) expect(series.failure.cases).toEqual(row.headFail);
  if (row.removed) expect(series.failure.removed).toEqual(row.removed);
  if (row.absentBase) {
    expect(series).toMatchObject({
      base: 'none',
      head: 'completed',
      coverage: { ratio: null },
      sample: { ...row.headSample, total: dataset.length },
    });
    expect((await compare(row, 'text')).stdout).toContain(
      'sample of 2 of 6 cases (seed "pr"); 0 compared',
    );
  }
});

it.each(['text', 'markdown'] as const)(
  'names the sample and compared count in %s',
  async (format) => {
    const row = cases[0] as Fixture;
    const { stdout } = await compare(row, format);
    expect(stdout).toContain('sample of 2 of 6 cases (seed "pr"); 2 compared');
  },
);

it('records the rule and sample size in comparison JSON', async () => {
  const row = cases[0] as Fixture;
  const { stdout } = await compare(row);
  expect(JSON.parse(stdout)).toMatchObject({
    evals: [{ sample: { cases: 2, seed: 'pr', total: 6, ids: ['a', 'd'] } }],
  });
});

it.each([
  { cases: 2, seed: 'pr', ids: ['a'], total: 6 },
  { cases: 2, seed: 'pr', ids: ['a', 'a'], total: 6 },
  { cases: 2, seed: 'pr', ids: ['a', ''], total: 6 },
  { cases: 2, seed: '', ids: ['a', 'c'], total: 6 },
  { cases: 2, seed: 'pr', ids: ['a', 'c'], total: 5 },
  { cases: 2 ** 53, seed: 'pr', ids: ['a', 'b', 'c', 'd', 'e', 'f'], total: 6 },
])(
  'rejects malformed sample %j instead of using an older run in the same file',
  async (metadata) => {
    const row = { name: 'invalid sample' };
    const { code, stderr, stdout } = await compare(row, 'json', metadata);
    expect(code, stderr).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('RunStarted: invalid sample');
    expect(stderr).toContain('head-newest');
    const [base, head] = await memoryPair(row);
    expect(() => compareRuns([base], [{ ...head, sample: metadata }])).toThrow(
      /invalid sample.*head/,
    );
  },
);

it('reports a readable run beside an unreadable sampled run in the same file', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-sampling-report-'));
  try {
    const path = join(folder, 'runs.jsonl');
    const row = { name: 'report' };
    await writeFile(path, `${history(row, 'head')}\n${history(row, 'head', { ids: [] }, true)}`);
    let stdout = '';
    let stderr = '';
    const code = await main(['report', path, '--format', 'json', '--out', '-'], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(code, stderr).toBe(0);
    expect(stderr).toMatch(/RunStarted: invalid sample.*head-newest/);
    const runs = JSON.parse(stdout).evals[0].series[0].runs as HistoryRun[];
    expect(runs.map(({ runId }) => runId)).toEqual(['head']);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

it.each(invalidNewest)(
  '$name: strict comparison does not fall back',
  async ({ name, datasetSize, sample }) => {
    const row = { name, newestDatasetSize: datasetSize };
    const { code, stdout, stderr } = await compare(row, 'json', sample);
    expect(code, stderr).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('RunStarted: invalid sample in run "head-newest"');
    const folder = await mkdtemp(join(tmpdir(), 'trialkit-invalid-sample-'));
    try {
      const path = join(folder, 'runs.jsonl');
      await writeFile(path, `${history(row, 'head')}\n${history(row, 'head', sample, true)}`);
      await expect(readComparisonHistory([path])).rejects.toThrow(
        'RunStarted: invalid sample in run "head-newest"',
      );
      const lenient = await readHistory([path]);
      expect(lenient.runs.map(({ runId }) => runId)).toEqual(['head']);
      expect(lenient.warnings.join('\n')).toContain(
        'RunStarted: invalid sample in run "head-newest"',
      );
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  },
);

it.each(duplicateCases)('$name', async (row) => {
  const [base, head] = await memoryPair(row);
  const run = row.duplicateSide === 'head' ? head : base;
  const repeated = run.cases[0];
  if (!repeated) throw new Error('expected a case to duplicate');
  run.cases.push(repeated);
  expect(() => compareRuns([base], [head])).toThrow(`duplicate case result "${repeated.caseId}"`);
  expect(() => compareRuns([], [run])).toThrow(`duplicate case result "${repeated.caseId}"`);
});

it.each(invalidResults)('$name', async (row) => {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-case-evidence-'));
  try {
    const before = join(folder, 'base.jsonl');
    const after = join(folder, 'head.jsonl');
    await writeFile(before, history(row, 'base'));
    const older = history({ ...row, headIds: row.headSample?.ids ?? [] }, 'head');
    const latest = history(row, 'head', undefined, true);
    await writeFile(after, `${older}\n${withCaseError(latest, row.repeatCase)}`);
    let stderr = '';
    let stdout = '';
    const code = await main(
      ['compare', before, after, '--by=', '--fail-on-regression', '--format', 'json'],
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
    expect(stderr).toContain(row.message);
    expect(stderr).toContain('head-newest');
    expect(stdout).toBe('');
    await expect(readComparisonHistory([after])).rejects.toThrow(row.message);
    const report = await readHistory([after]);
    expect(report.runs.map(({ runId }) => runId)).toEqual(['head']);
    expect(report.warnings.join('\n')).toContain(row.message);
    if (!row.repeatCase) {
      const [base] = (await readHistory([before])).runs;
      const [head] = report.runs;
      if (!(base && head)) throw new Error('expected valid base and older head');
      const outside = base.cases[0];
      if (!outside) throw new Error('expected base result outside the head plan');
      expect(() => compareRuns([base], [{ ...head, cases: [outside, ...head.cases] }])).toThrow(
        row.message,
      );
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

function withCaseError(text: string, caseId: string | undefined): string {
  if (caseId === undefined) return text;
  const lines = text.split('\n');
  const first = lines.findIndex((line) => {
    const event = JSON.parse(line);
    return event.type === 'CaseCompleted' && event.caseId === caseId;
  });
  const original = lines[first];
  if (original === undefined) throw new Error(`no case result for ${caseId}`);
  lines.splice(
    first,
    0,
    JSON.stringify({ ...JSON.parse(original), outcome: 'error', passes: 0, errors: 1 }),
  );
  return lines.join('\n');
}

async function memoryPair(row: Fixture): Promise<[HistoryRun, HistoryRun]> {
  const folder = await mkdtemp(join(tmpdir(), 'trialkit-sampling-memory-'));
  try {
    const paths = [join(folder, 'base.jsonl'), join(folder, 'head.jsonl')];
    await writeFile(paths[0] as string, history(row, 'base'));
    await writeFile(paths[1] as string, history(row, 'head'));
    const [base, head] = (await readHistory(paths)).runs;
    if (!(base && head)) throw new Error('expected two histories');
    return [base, head];
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

it('preserves scoped metric deltas across a history JSON round trip', async () => {
  const [base, head] = await memoryPair({
    name: 'cached metrics',
    headSample: { cases: 1, seed: 'pr', ids: ['a'] },
    baseMetrics: { a: 1, b: 100 },
    headMetrics: { a: 2 },
  });
  const expected = { m: { base: 1, head: 2, change: 1 } };
  expect(compareRuns([base], [head]).evals[0]?.metrics).toEqual(expected);
  const [storedBase, storedHead] = JSON.parse(JSON.stringify([base, head])) as [
    HistoryRun,
    HistoryRun,
  ];
  expect(compareRuns([storedBase], [storedHead]).evals[0]?.metrics).toEqual(expected);
});

it('uses supplied metric case IDs and names a metric whose provenance is missing', async () => {
  const [base, head] = await memoryPair({
    name: 'supplied metrics',
    headSample: { cases: 1, seed: 'pr', ids: ['a'] },
  });
  const result = compareRuns(
    [{ ...base, metrics: { m: [100, 1], unknown: [10] }, metricCaseIds: { m: ['b', 'a'] } }],
    [{ ...head, metrics: { m: [2] }, metricCaseIds: { m: ['a'] } }],
  );
  expect(result.evals[0]).toMatchObject({
    metrics: { m: { base: 1, head: 2, change: 1 } },
    unattributedMetrics: { base: ['unknown'], head: [] },
  });
  expect(renderComparison(result)).toContain('base trial metrics without case IDs: "unknown"');
});
